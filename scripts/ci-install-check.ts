// CI only: installs keyref for real into a temp data folder and a temp HOME, then reinstalls it, and checks the installed command.
//   1. bun run install-app            4. snapshot the data files (hashes are compared, never printed)
//   2. `keyref status` found by name in a new shell (PATH read the way a new terminal would)
//   3. bun run install-app again      5. the data files are unchanged and `keyref status` answers again
// Steps 3 to 5 run REINSTALLS times, each with the daemon running (D101: the swap failed once with EPERM then); every
// reinstall must say that it stopped that daemon.
// Windows also (D98): an old Run key value is replaced by the first reinstall; the command in the Run key, run as login runs
// it, starts the daemon and ends; removing autostart removes the value. The registry is changed only on the CI runner.
// It refuses to run outside a GitHub Actions runner: the install registers autostart and changes the user PATH of whoever runs it.
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pidAliveNow, readLockInfo } from "../src/lock";
import { runTool, setAutostart, windowsAutostartCommand } from "../src/platform";
import { runLimited } from "./run-limited";

const REINSTALLS = 3;
// Limits add up to under the limit of the CI step: 4 installs x 60 s + 5 status runs x 20 s = 340 s.
const STATUS_TIMEOUT_MS = 20_000;
const RUN_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const INSTALL_TIMEOUT_MS = 60_000;
const STOPPED_NOTE = "stopped the running daemon";
// Files the daemon and the installer own and rewrite on purpose: not data.
const VOLATILE_NAMES = new Set(["daemon.lock", "daemon.sock", "ipc-name"]);

export type Snapshot = ReadonlyMap<string, string>;

export function assertCi(env: Readonly<Record<string, string | undefined>>): void {
  // CI=true alone can be set by hand on any computer: only a GitHub Actions runner has both of these (N3)
  if (env.GITHUB_ACTIONS !== "true" || !env.RUNNER_TEMP) {
    throw new Error("ci-install-check runs only in CI (GITHUB_ACTIONS=true and RUNNER_TEMP): it registers autostart and edits the user PATH");
  }
}

export function isVolatile(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/);
  return parts[0] === "app" || parts.some((part) => VOLATILE_NAMES.has(part) || part.startsWith("daemon.lock") || part.endsWith(".log"));
}

// Relative path -> sha256 of the file. The contents never leave this function.
export async function snapshotData(dir: string): Promise<Snapshot> {
  const found = new Map<string, string>();
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await fsp.readdir(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      const rel = relative(dir, full);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && !isVolatile(rel)) found.set(rel.replaceAll("\\", "/"), createHash("sha256").update(await fsp.readFile(full)).digest("hex"));
    }
  };
  await walk(dir);
  return found;
}

// Names only: a changed file is reported by name, never by hash or content.
export function diffSnapshots(before: Snapshot, after: Snapshot): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name)).sort();
}

// The value of the keyref entry in `reg query` output, or null when there is none (D98).
export function runKeyValue(regQueryOut: string): string | null {
  const line = regQueryOut.split(/\r?\n/).find((l) => /^\s+keyref\s+REG_SZ\s+/.test(l));
  return line === undefined ? null : line.replace(/^\s+keyref\s+REG_SZ\s+/, "").trim();
}

// `"<program>" <args>` as the installer writes it, split the way login starts it. Any other form is refused.
export function commandOfRunValue(value: string): string[] {
  const match = /^"([^"]+)" (\S.*)$/.exec(value);
  if (match === null) throw new Error("the Run key value is not a quoted program followed by its arguments");
  return [match[1]!, ...match[2]!.split(" ")];
}

// Every command has a time limit; at the limit the reading stops too and the step fails by its name (D84).
export async function run(label: string, cmd: string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number; out: string }> {
  const res = await runLimited(cmd, env, timeoutMs);
  if (res.timedOut) throw new Error(`${label}: timed out after ${timeoutMs / 1000}s (process ended: ${res.exitedAtMs === null ? "no" : "yes"}, output closed: no)`);
  return { code: res.code ?? -1, out: res.out };
}

// A new shell that finds `keyref` by name. macOS: the link is in ~/.local/bin, which a profile puts on PATH.
// Windows: the installer wrote the user PATH to the registry; a new terminal reads it from there.
function statusInNewShell(label: string, home: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  if (process.platform === "win32") {
    const script = "$env:Path = [Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine'); keyref status; exit $LASTEXITCODE";
    return run(label, ["powershell", "-NoProfile", "-NonInteractive", "-Command", script], env, STATUS_TIMEOUT_MS);
  }
  return run(label, ["/bin/bash", "-c", "keyref status"], { ...env, PATH: `${join(home, ".local", "bin")}:${env.PATH ?? ""}` }, STATUS_TIMEOUT_MS);
}

// Only the version line and the state line are printed: nothing else of the output reaches the log.
export async function expectStatus(label: string, home: string, env: Record<string, string>): Promise<void> {
  const res = await statusInNewShell(label, home, env);
  const lines = res.out.split(/\r?\n/).filter((line) => /^keyref \S+$/.test(line) || line.startsWith("state: "));
  if (res.code !== 0 || lines.length < 2) throw new Error(`${label}: keyref status failed (exit ${res.code}, ${lines.length} of 2 expected lines)`);
  process.stdout.write(`${label}: ${lines.join(" | ")}\n`);
}

async function install(label: string, env: Record<string, string>, daemonRuns: boolean): Promise<void> {
  const res = await run(label, ["bun", "run", "install-app"], env, INSTALL_TIMEOUT_MS);
  if (res.code !== 0) throw new Error(`${label}: install-app failed (exit ${res.code})\n${res.out}`);
  const stopped = res.out.split(/\r?\n/).find((line) => line.startsWith(STOPPED_NOTE));
  if (daemonRuns && stopped === undefined) throw new Error(`${label}: the installer did not stop the running daemon`);
  process.stdout.write(`${label}: installed${stopped === undefined ? "" : ` (${stopped})`}\n`);
}

export async function stopDaemon(dataDir: string): Promise<void> {
  const info = await readLockInfo(dataDir).catch(() => null);
  if (info !== null && pidAliveNow(info.pid)) process.kill(info.pid); // only the daemon of this temp folder
}

export async function waitUntilStopped(dataDir: string): Promise<void> {
  const info = await readLockInfo(dataDir).catch(() => null);
  for (let i = 0; i < 40 && info !== null && pidAliveNow(info.pid); i++) await new Promise((resolve) => setTimeout(resolve, 250));
}

async function runKey(): Promise<string | null> {
  return runKeyValue((await runTool("reg", ["query", RUN_REG_KEY, "/v", "keyref"])).stdout);
}

// What login does with the Run key (D98): the command must start the daemon and end, its output closed.
async function checkLoginStart(exe: string, dataDir: string, env: Record<string, string>): Promise<void> {
  const value = await runKey();
  if (value !== windowsAutostartCommand(exe)) throw new Error(`the Run key does not hold the new command (found: ${value === null ? "nothing" : "another value"})`);
  await stopDaemon(dataDir);
  await waitUntilStopped(dataDir);
  const res = await run("login start (Run key command)", commandOfRunValue(value), env, STATUS_TIMEOUT_MS);
  if (res.code !== 0) throw new Error(`login start: the Run key command failed (exit ${res.code})`);
  const info = await readLockInfo(dataDir).catch(() => null);
  if (info === null || !pidAliveNow(info.pid)) throw new Error("login start: no daemon runs after the Run key command ended");
  process.stdout.write("login start: the Run key command started the daemon and ended\n");
  await setAutostart(false);
  if ((await runKey()) !== null) throw new Error("removing autostart left the Run key value");
  process.stdout.write("autostart removed: the Run key value is gone\n");
}

async function main(): Promise<void> {
  assertCi(process.env);
  const root = await fsp.mkdtemp(join(tmpdir(), "keyref-ci-install-"));
  const dataDir = join(root, "data");
  const home = join(root, "home");
  await fsp.mkdir(dataDir);
  await fsp.mkdir(home);
  // The installer and the platform code read these from process.env, so set them for this process too.
  Object.assign(process.env, { KEYREF_HOME: dataDir, HOME: home, USERPROFILE: home });
  const env = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined));
  try {
    await fsp.writeFile(join(dataDir, "canary.txt"), "ci canary, not a secret\n");
    await install("first install", env, false);
    await expectStatus("after first install", home, env); // starts a daemon, which writes its files
    const before = await snapshotData(dataDir);
    if (!before.has("canary.txt")) throw new Error("the canary file is gone after the first install");
    const exe = join(dataDir, "app", "keyref.exe");
    if (process.platform === "win32") {
      // the value an older keyref wrote: the first reinstall must replace it
      const old = await runTool("reg", ["add", RUN_REG_KEY, "/v", "keyref", "/t", "REG_SZ", "/d", `"${exe}" daemon`, "/f"]);
      if (old.code !== 0) throw new Error(`could not write the old Run key value (exit ${old.code})`);
    }
    for (let i = 1; i <= REINSTALLS; i++) {
      await install(`reinstall ${i}`, env, true); // stops the daemon the last status started, swaps the exe
      const changed = diffSnapshots(before, await snapshotData(dataDir));
      if (changed.length > 0) throw new Error(`reinstall ${i} changed data files: ${changed.join(", ")}`);
      await expectStatus(`after reinstall ${i}`, home, env); // starts the daemon again
    }
    process.stdout.write(`data files unchanged (${before.size} files compared)\n`);
    if (process.platform === "win32") await checkLoginStart(exe, dataDir, env);
  } finally {
    await stopDaemon(dataDir);
    await setAutostart(false).catch(() => {});
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {}); // the runner is thrown away anyway
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`ci-install-check failed: ${err instanceof Error ? err.message : "unexpected error"}\n`);
    process.exit(1);
  });
}
