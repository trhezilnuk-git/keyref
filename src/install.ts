// Installer logic (task 11). Every side effect is injected, so tests run in temp folders and never touch the real machine.
// Data files in the data folder are never read or written here: only <data>/app/ changes.
import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { retryBusy, type RetryOptions } from "./retry";
import { atomicWrite, type RunTool } from "./platform";
import type { LockInfo } from "./lock";
import { CHECKOUT_FILE } from "./sync"; // the folder of the code this app was built from; never where the data goes (design 5.5)

const STOP_POLL_MS = 100;
const DEFAULT_STOP_WAIT_MS = 10_000;
// D101: on a Windows CI runner the old exe stayed in use for over 5 s, so there the swap waits up to 20 s (x 100 ms
// steps). Elsewhere the usual busy retry applies (L2).
const SWAP_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);
const SWAP_TRIES = 200;

export type InstallDeps = {
  repoRoot: string;
  dataDir: string;
  home: string;
  platform: NodeJS.Platform;
  build(outfile: string): Promise<void>;
  sign(file: string): Promise<void>; // macOS only: a copied binary needs a fresh ad-hoc signature
  probeInstance(): Promise<string | null>; // the answering daemon's instance, or null when none answers
  readLock(): Promise<LockInfo | null>;
  killPid(pid: number): void;
  pidAlive(pid: number): boolean;
  setAutostart(on: boolean): Promise<void>;
  autostartOn(): Promise<boolean>; // whether login starts keyref now, so a failed install can leave it as it was
  secureDataDir(): Promise<unknown>; // makes the data folder, or refuses one that is not this user's, and closes it to others
  secureDir(path: string, what: string): Promise<unknown>; // the same for one more folder
  restrict(path: string): Promise<void>; // closes one file or folder to others
  startDaemon(exe: string): Promise<void>; // starts the daemon of that exe and returns when the start has ended
  run: RunTool;
  sleep(ms: number): Promise<void>;
  retry?: RetryOptions;
  replaceFile?: (from: string, to: string) => Promise<void>;
  stopWaitMs?: number;
  pathEnv?: string;
};

export type InstallResult = { exe: string; notes: readonly string[] };

export function exeName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "keyref.exe" : "keyref";
}

// The PATH is read and written in the registry, as it is stored: [Environment] gives the values of names such as
// %USERPROFILE%, and writing those back would lose the names. The folder comes in KEYREF_APP_DIR, never in the command text:
// PowerShell ends a text at curly quotes too. `key` is another key only in tests.
export function powershellAddToPath(key = "Environment"): string {
  return [
    "$ErrorActionPreference = 'Stop'", // a refused write must end with an error code
    "$d = $env:KEYREF_APP_DIR",
    `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${key}')`,
    "$p = [string]$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
    "if (([Environment]::ExpandEnvironmentVariables($p) -split ';') -notcontains $d) {",
    "  $kind = if ($k.GetValueNames() -contains 'Path') { $k.GetValueKind('Path') } else { 'ExpandString' }",
    "  $sep = if ($p -eq '' -or $p.EndsWith(';')) { '' } else { ';' }",
    "  $k.SetValue('Path', $p + $sep + $d, $kind)",
    "  [Environment]::SetEnvironmentVariable('KEYREF_INSTALL', '', 'User')", // removes a name that is not there: this tells Windows to read PATH again
    "}",
    "$k.Close()",
  ].join("\n");
}

// Ends the daemon only when the process that answers on the socket is the one the lock names: a stale lock or a
// recycled pid is never signalled, and nothing is ever ended by name.
// Returns the pid it ended, or null when no daemon of this data folder answered.
async function stopDaemon(deps: InstallDeps): Promise<number | null> {
  const instance = await deps.probeInstance();
  if (instance === null) return null;
  const lock = await deps.readLock();
  if (lock === null || lock.nonce !== instance) return null;
  deps.killPid(lock.pid);
  const steps = Math.ceil((deps.stopWaitMs ?? DEFAULT_STOP_WAIT_MS) / STOP_POLL_MS);
  for (let i = 0; i <= steps; i += 1) {
    if (!deps.pidAlive(lock.pid)) return lock.pid;
    if (i < steps) await deps.sleep(STOP_POLL_MS);
  }
  throw new Error("the running daemon did not end; stop it and run the installer again");
}

// The old exe stays in place when the swap fails; the caller reports the original error. Before each new try `stopAgain` ends a
// daemon that came back from the old exe: a client that met the first one while it was starting had started one more, which takes over.
async function swapExe(deps: InstallDeps, built: string, target: string, stopAgain: () => Promise<void>): Promise<void> {
  const staged = `${target}.new-${randomBytes(6).toString("hex")}`;
  try {
    await fsp.copyFile(built, staged);
    if (deps.platform !== "win32") await fsp.chmod(staged, 0o755);
    const rename = deps.replaceFile ?? ((from, to) => fsp.rename(from, to));
    const replace = async (): Promise<void> => {
      try {
        await rename(staged, target);
      } catch (err) {
        await stopAgain();
        throw err;
      }
    };
    const retry = deps.platform === "win32" ? { codes: SWAP_CODES, tries: SWAP_TRIES, ...deps.retry } : deps.retry;
    await retryBusy(replace, retry);
  } catch (err) {
    await fsp.rm(staged, { force: true }).catch(() => {});
    throw err;
  }
}

// Says what was kept and what the user can do; the original error stays as the cause.
async function swapFailure(deps: InstallDeps, err: unknown, target: string, stopped: number | null, autostartWasOn: boolean): Promise<Error> {
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  const text = err instanceof Error ? err.message : String(err);
  const why = code === "" || text.startsWith(code) ? text : `${code}: ${text}`; // Bun's message already starts with the code
  const daemon = stopped === null ? "no running daemon answered, so none was stopped" : `the daemon pid ${stopped} had ended`;
  let message = `could not replace ${target} (${why}); ${daemon}.`;
  if (await exists(target)) {
    // Best effort: the old exe is still there, so login and the daemon are put back as they were.
    if (autostartWasOn) await deps.setAutostart(true).catch(() => {});
    const restarted = stopped !== null && (await deps.startDaemon(target).then(() => true, () => false));
    const again = stopped === null ? "" : restarted ? " and started again" : ", but could not be started again (run `keyref status`)";
    message += ` The old keyref was kept${again}. Close your AI programs (they keep keyref running) and any other program that uses this file, or sign out and back in, then run the installer again.`;
  }
  return new Error(message, { cause: err });
}

// L3: an install cut off during the swap retry leaves `<exe>.new-<hex>`; nothing else in the folder is touched.
async function removeStaleStaged(appDir: string, exe: string): Promise<void> {
  const staged = new RegExp(`^${exe.replaceAll(".", "\\.")}\\.new-[0-9a-f]{12}$`);
  const names = await fsp.readdir(appDir).catch(() => [] as string[]);
  await Promise.all(names.filter((name) => staged.test(name)).map((name) => fsp.rm(join(appDir, name), { force: true }).catch(() => {})));
}

async function exists(path: string): Promise<boolean> {
  return fsp.access(path).then(
    () => true,
    () => false,
  );
}

async function linkOnMac(deps: InstallDeps, exe: string): Promise<string[]> {
  const binDir = join(deps.home, ".local", "bin");
  const link = join(binDir, "keyref");
  await fsp.mkdir(binDir, { recursive: true });
  const found = await fsp.lstat(link).catch(() => null);
  if (found !== null) {
    const ours = found.isSymbolicLink() && (await fsp.readlink(link)).endsWith(join("app", "keyref"));
    if (!ours) return [`${link} already exists and is not a link to keyref; it was left alone.`];
    await fsp.unlink(link);
  }
  await fsp.symlink(exe, link);
  const onPath = (deps.pathEnv ?? process.env.PATH ?? "").split(delimiter).includes(binDir);
  return onPath ? [`keyref command: ${link}`] : [`keyref command: ${link}`, `${binDir} is not on your PATH; add it to your shell profile.`];
}

async function registerOnWindows(deps: InstallDeps, appDir: string): Promise<string[]> {
  const res = await deps.run("powershell", ["-NoProfile", "-NonInteractive", "-Command", powershellAddToPath()], { ...process.env, KEYREF_APP_DIR: appDir });
  return res.code === 0
    ? [`${appDir} was added to your user PATH; open a new terminal to use keyref.`]
    : [`Could not add ${appDir} to your user PATH; add it by hand.`];
}

export async function install(deps: InstallDeps): Promise<InstallResult> {
  const appDir = join(deps.dataDir, "app");
  const target = join(appDir, exeName(deps.platform));
  // First, so nobody else can change the exe between its making and its start (KEYREF_HOME may be a place others can write in).
  // The exe that is there may have rights of its own, and it stays when the swap fails. On macOS the mode of a private file has no right to run.
  await deps.secureDataDir();
  await deps.secureDir(appDir, "app folder");
  if (deps.platform === "win32" && (await exists(target))) await deps.restrict(target);

  const built = join(deps.repoRoot, "dist", exeName(deps.platform));
  await fsp.mkdir(dirname(built), { recursive: true });
  await deps.build(built);
  if (deps.platform === "darwin") await deps.sign(built);

  const autostartWasOn = await deps.autostartOn();
  let stopped = await stopDaemon(deps);
  await deps.setAutostart(false);

  await removeStaleStaged(appDir, exeName(deps.platform));
  try {
    await swapExe(deps, built, target, async () => {
      stopped = (await stopDaemon(deps).catch(() => null)) ?? stopped; // one that does not end: the error of the swap says what to do
    });
  } catch (err) {
    throw await swapFailure(deps, err, target, stopped, autostartWasOn);
  }
  await atomicWrite(join(appDir, CHECKOUT_FILE), deps.repoRoot);
  await deps.setAutostart(true);

  const stopNote = stopped === null ? [] : [`stopped the running daemon (pid ${stopped}) to replace the app`];
  const notes = deps.platform === "win32" ? await registerOnWindows(deps, appDir) : await linkOnMac(deps, target);
  return { exe: target, notes: [...stopNote, ...notes] };
}
