// CI only: runs install.ps1 for real with the PowerShell 5.1 of Windows, in a temp LOCALAPPDATA and a temp HOME, the way a person does
// who downloaded the ZIP: the code is a folder without git, with a space and Korean letters in its name, and every file has the mark of a
// file from the internet.
//   0. without -AllowAdmin it stops: the runner's account is an administrator
//   1. `-Check` before anything is installed: it reports problems and changes nothing
//   2. install without git and Bun on PATH: both come from their official releases, and `keyref status` answers in a new window
//   3. first setup and one made-up key on the screen's own addresses, so git really saves a vault (keys and password are made here, never printed)
//   4. install again with git and Bun on PATH (the update): the data files are the same, `-Check` reports 0 problems
// It refuses to run outside a GitHub Actions runner: the install registers autostart and changes the user PATH of whoever runs it.
import { randomBytes } from "node:crypto";
import { existsSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setAutostart } from "../src/platform";
import { WEB_PORT } from "../src/protocol";
import { ACCESS_KEY_FILE, ACCESS_KEY_HEADER } from "../src/web-access";
import { assertCi, diffSnapshots, expectStatus, run, snapshotData, stopDaemon, waitUntilStopped, type Snapshot } from "./ci-install-check";

const INSTALL_TIMEOUT_MS = 240_000; // two downloads of about 50 MB, the packages and the build
const CHECK_TIMEOUT_MS = 60_000;
const TOOL_TIMEOUT_MS = 60_000;
const QUIET_TRIES = 10;
const NOT_IN_THE_ZIP = new Set([".git", "node_modules", "dist"]);
const PATH_ENTRY = "%USERPROFILE%\\keyref-ci-entry"; // a name in the user PATH must stay a name

type Env = Record<string, string>;

// The environment of an ordinary PowerShell window. PSModulePath of the runner's PowerShell 7 would make 5.1 load the wrong modules.
export function windowEnv(base: Readonly<Record<string, string | undefined>>, over: Env): Env {
  const replaced = new Set([...Object.keys(over).map((name) => name.toLowerCase()), "psmodulepath", "keyref_home"]);
  const kept = Object.entries(base).filter((pair): pair is [string, string] => pair[1] !== undefined && !replaced.has(pair[0].toLowerCase()));
  return { ...Object.fromEntries(kept), ...over };
}

export const systemPath = (root: string): string => [`${root}\\System32`, root, `${root}\\System32\\WindowsPowerShell\\v1.0`].join(";");

async function powershell(label: string, script: string, env: Env): Promise<string> {
  const res = await run(label, ["powershell", "-NoProfile", "-NonInteractive", "-Command", script], env, TOOL_TIMEOUT_MS);
  if (res.code !== 0) throw new Error(`${label} failed (exit ${res.code})\n${res.out}`);
  return res.out.trim();
}

// The command of the guide, in the folder of the code (main() went there).
async function installPs1(label: string, env: Env, args: readonly string[], code: number, timeoutMs: number): Promise<string> {
  const res = await run(label, ["powershell", "-ExecutionPolicy", "Bypass", "-File", "install.ps1", ...args], env, timeoutMs);
  process.stdout.write(`--- ${label} (exit ${res.code})\n${res.out}\n`);
  if (res.code !== code) throw new Error(`${label}: exit ${res.code}, expected ${code}`);
  return res.out;
}

function mustSay(label: string, out: string, words: readonly string[]): void {
  const missing = words.filter((w) => !out.includes(w));
  if (missing.length > 0) throw new Error(`${label} did not say: ${missing.join(" | ")}`);
}

// The first sync starts after the setup has answered, and it writes into the vault folder. `sync` ends when no sync runs any more, so
// the data is at rest when one more sync changes nothing.
export async function quietSnapshot(sync: () => Promise<unknown>, snapshot: () => Promise<Snapshot>): Promise<Snapshot> {
  let last: Snapshot = new Map();
  let changed: string[] = [];
  for (let i = 0; i < QUIET_TRIES; i++) {
    await sync();
    const next = await snapshot();
    changed = diffSnapshots(last, next);
    if (changed.length === 0) return next;
    last = next;
  }
  throw new Error(`the data does not get quiet: ${changed.join(", ")}`);
}

// Returns the call that syncs, as the sync button does.
async function firstSetup(dataDir: string): Promise<() => Promise<unknown>> {
  const origin = `http://127.0.0.1:${WEB_PORT}`;
  const key = (await fsp.readFile(join(dataDir, ACCESS_KEY_FILE), "utf8")).trim();
  let session = "";
  const post = async (path: string, body: object): Promise<Record<string, unknown>> => {
    const headers = { [ACCESS_KEY_HEADER]: key, origin, "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) };
    const res = await fetch(`${origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`first setup: ${path} answered ${res.status}`); // the body is never printed: it can hold the initial key
    return (await res.json()) as Record<string, unknown>;
  };
  const { pendingId, initialKey } = await post("/web/setup/new", {});
  session = String((await post("/web/setup/new/confirm", { pendingId, initialKey, password: randomBytes(18).toString("base64url"), places: ["paper", "safe"] })).session);
  await post("/web/secrets", { service: "ci", name: "made-up", value: randomBytes(18).toString("base64url"), description: "made up in CI", envName: null });
  process.stdout.write("first setup: the vault was made with the git that install.ps1 installed, and it holds one key\n");
  return () => post("/web/sync", {});
}

async function main(): Promise<void> {
  assertCi(process.env);
  const root = await fsp.mkdtemp(join(tmpdir(), "keyref-ci-ps1-"));
  const local = join(root, "local");
  const home = join(root, "home");
  const folder = join(root, "keyref main 한글");
  const dataDir = join(local, "keyref");
  for (const dir of [local, home]) await fsp.mkdir(dir);
  const repo = resolve(import.meta.dir, "..");
  await fsp.cp(repo, folder, { recursive: true, filter: (from) => !NOT_IN_THE_ZIP.has(basename(from)) });
  const own = { HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: join(root, "roaming"), KEYREF_NO_BROWSER: "1" };
  const full = windowEnv(process.env, own);
  const bare = windowEnv(process.env, { ...own, PATH: systemPath(process.env.SystemRoot ?? "C:\\Windows") });
  // the platform code this script uses (the end) reads these from process.env
  Object.assign(process.env, own);
  process.chdir(folder);
  try {
    await powershell("mark the files", `Get-ChildItem -LiteralPath '${folder}' -Recurse -File | ForEach-Object { Set-Content -LiteralPath $_.FullName -Stream Zone.Identifier -Value '[ZoneTransfer]','ZoneId=3' }`, full);
    await powershell("add a PATH entry", `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $k.SetValue('Path', ([string]$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')).TrimEnd(';') + ';${PATH_ENTRY}', 'ExpandString')`, full);
    // for the guide: what a person sees who leaves -ExecutionPolicy Bypass out. The answer depends on the computer, so it is only printed.
    const plain = await run("without Bypass", ["powershell", "-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-File", "install.ps1", "-Check", "-AllowAdmin"], full, CHECK_TIMEOUT_MS);
    process.stdout.write(`--- with RemoteSigned instead of Bypass (exit ${plain.code})\n${plain.out.slice(0, 400)}\n`);

    // the account of the runner is an administrator, so without the option both must stop, and -Yes must not get past it
    for (const mode of ["-Yes", "-Check"]) {
      const stopped = await installPs1(`${mode} in an administrator window`, bare, [mode, "-Lang", "en"], 1, CHECK_TIMEOUT_MS);
      mustSay(`${mode} in an administrator window`, stopped, ["This is an administrator window.", "add -AllowAdmin"]);
      if (existsSync(dataDir) || existsSync(join(local, "keyref-install"))) throw new Error(`${mode} in an administrator window made a folder`);
    }

    mustSay("check before the install", await installPs1("check before the install", bare, ["-Check", "-AllowAdmin", "-Lang", "en"], 1, CHECK_TIMEOUT_MS), ["The keyref app is not installed.", "git is missing"]);
    if (existsSync(dataDir) || existsSync(join(local, "keyref-install"))) throw new Error("the check made a folder");

    const first = await installPs1("install without git and Bun", bare, ["-Yes", "-AllowAdmin", "-Lang", "ko"], 0, INSTALL_TIMEOUT_MS);
    mustSay("install without git and Bun", first, ["받는 중: git", "받는 중: Bun", "첫 설정 화면을 엽니다", "[5/5] 점검과 첫 설정 … 됨"]);
    await expectStatus("new window after the install", home, bare);
    const sync = await firstSetup(dataDir);
    await fsp.writeFile(join(dataDir, "canary.txt"), "ci canary, not a secret\n");
    const before = await quietSnapshot(sync, () => snapshotData(dataDir));
    for (const part of [/^vault\/records\/[0-9a-f]{64}\.json$/, /^vault\/\.git\/refs\/heads\/vault$/, /^canary\.txt$/]) {
      if (![...before.keys()].some((name) => part.test(name))) throw new Error(`nothing to compare: ${part.source}`);
    }

    const again = await installPs1("update with git and Bun on PATH", full, ["-Yes", "-AllowAdmin", "-Lang", "en"], 0, INSTALL_TIMEOUT_MS);
    mustSay("update", again, ["[2/5] git … already done", "[3/5] Bun … already done", "stopped the running daemon", "This computer is already set up."]);
    const changed = diffSnapshots(before, await snapshotData(dataDir));
    if (changed.length > 0) throw new Error(`the update changed data files: ${changed.join(", ")}`);
    process.stdout.write(`data files unchanged (${before.size} files compared)\n`);
    await expectStatus("new window after the update", home, full);
    mustSay("check after the update", await installPs1("check after the update", full, ["-Check", "-AllowAdmin", "-Lang", "en"], 0, CHECK_TIMEOUT_MS), ["Check result: 0 problem(s)", "Set up. It is locked now.", "Kept on this computer only."]);

    const userPath = await powershell("read the user PATH", "[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')", full);
    const entries = userPath.split(";");
    if (!entries.includes(PATH_ENTRY)) throw new Error("the install replaced a name in the user PATH by its value");
    if (entries.filter((e) => e === join(dataDir, "app")).length !== 1) throw new Error("the app folder is not in the user PATH exactly once");
    process.stdout.write("user PATH: the app folder is there once and the other entries are as they were\n");
  } finally {
    await stopDaemon(dataDir);
    await waitUntilStopped(dataDir);
    await setAutostart(false).catch(() => {});
    process.chdir(repo);
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {}); // the runner is thrown away anyway
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`ci-install-ps1 failed: ${err instanceof Error ? err.message : "unexpected error"}\n`);
    process.exit(1);
  });
}
