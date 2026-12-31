// The compiled keyref exe, started through a shell that captures its output (D87, D91). `keyref status` starts the daemon
// when none runs; the daemon must not keep the caller's output pipe open, or the shell never sees the end of the output
// (found on Windows with PowerShell and cmd: the command ended, its output did not). Every case has a limit that also
// stops the reading, so a regression fails the test instead of hanging it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLimited } from "../scripts/run-limited";
import { buildExe } from "../src/install-build";
import { daemonEnv } from "../src/client";
import { pidAliveNow, readLockInfo } from "../src/lock";
import { startDetached } from "../src/win-spawn";
import { loadKernel32 } from "../src/win-spawn-ffi";
import { removeDir } from "./helpers/remove-dir";

setDefaultTimeout(180_000);

const win = process.platform === "win32";
const LIMIT_MS = 45_000; // a first start took 7 s on a Windows runner
const FALLBACK_LINE = "without CreateProcessW"; // printed when Windows had to start the daemon the old way (D91)
const fwd = (path: string): string => path.replaceAll("\\", "/");

let buildDir = "";
let exe = "";
let work = "";
let data = "";
const savedEnv = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined));

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), "kr-exe-pipe-build-"));
  exe = join(buildDir, win ? "keyref.exe" : "keyref");
  await buildExe(join(import.meta.dir, ".."), exe);
  if (process.platform === "darwin") {
    for (const args of [["--remove-signature"], ["--force", "--sign", "-"]]) await runLimited(["/usr/bin/codesign", ...args, exe], savedEnv, 30_000);
  }
});
afterAll(async () => {
  if (buildDir !== "") await removeDir(buildDir);
});
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "kr-exe-pipe-"));
  data = join(work, "data");
});
afterEach(async () => {
  const info = await readLockInfo(data).catch(() => null);
  if (info !== null && pidAliveNow(info.pid)) process.kill(info.pid); // only the daemon this test started
  for (let i = 0; i < 40 && info !== null && pidAliveNow(info.pid); i++) await new Promise((resolve) => setTimeout(resolve, 250));
  // a live daemon holds its program and folder: say so, rather than fail later on the removal with EACCES
  if (info !== null && pidAliveNow(info.pid)) throw new Error(`the daemon (pid ${info.pid}) still runs 10 s after it was stopped`);
  await removeDir(work);
});

// outFile: the shell sends the output to that file instead of the pipe
async function statusThrough(command: string[], program = exe, outFile?: string): Promise<void> {
  const env = { ...savedEnv, KEYREF_HOME: data, HOME: join(work, "home"), USERPROFILE: join(work, "home"), KR_EXE: program, KR_OUT: outFile ?? "" };
  const res = await runLimited(command, env, LIMIT_MS);
  expect(res.timedOut ? `timed out (the process ended: ${res.exitedAtMs !== null})` : "ended with its output closed").toBe("ended with its output closed");
  expect(res.code).toBe(0);
  const out = outFile !== undefined && existsSync(outFile) ? readFileSync(outFile, "utf8") : res.out;
  expect(out).toContain("state: ");
  expect(out).not.toContain(FALLBACK_LINE); // on Windows: the exe really used CreateProcessW
  // the daemon outlives the command that started it, and answers the next one
  const info = await readLockInfo(data);
  expect(info).not.toBeNull();
  expect(pidAliveNow(info!.pid)).toBe(true);
  const again = await runLimited([program, "status"], env, LIMIT_MS);
  expect(again.timedOut).toBe(false);
  expect(again.out).toContain("state: ");
}

// A batch file of plain ASCII: the program path comes from %KR_EXE%, so cmd's code page never touches it.
function batch(body: string): string {
  const file = join(work, "run.cmd");
  writeFileSync(file, `@${body}\r\n@exit /b %ERRORLEVEL%\r\n`);
  return file;
}

test("bash capturing the output, no daemon yet", () => statusThrough(["bash", "-c", `'${fwd(exe)}' status`]));

test("bash with stdin and stdout both pipes, no daemon yet", () => statusThrough(["bash", "-c", `echo | '${fwd(exe)}' status | cat`]));

// The program, its data folder (environment and working directory of the daemon) under names with a space and Korean letters.
test("program and data folder under a path with a space and Korean letters, no daemon yet", () => {
  const dir = join(work, "키 exe");
  mkdirSync(dir);
  const copy = join(dir, win ? "keyref.exe" : "keyref");
  copyFileSync(exe, copy);
  data = join(work, "키 폴더");
  return statusThrough([copy, "status"], copy);
});

test.skipIf(!win)("PowerShell, output shown, no daemon yet", () =>
  statusThrough(["powershell", "-NoProfile", "-NonInteractive", "-Command", `& '${exe}' status; exit $LASTEXITCODE`]),
);

test.skipIf(!win)("PowerShell, output put into a variable, no daemon yet", () =>
  statusThrough(["powershell", "-NoProfile", "-NonInteractive", "-Command", `$o = & '${exe}' status; $o; exit $LASTEXITCODE`]),
);

test.skipIf(!win)("PowerShell, stdin piped in, no daemon yet", () =>
  statusThrough(["powershell", "-NoProfile", "-NonInteractive", "-Command", `'' | & '${exe}' status; exit $LASTEXITCODE`]),
);

test.skipIf(!win)("cmd capturing the output, no daemon yet", () => statusThrough(["cmd", "/d", "/c", batch(`"%KR_EXE%" status`)]));

// D91: this one hung too, so what leaked was not keyref's own standard handles
test.skipIf(!win)("cmd sending the output to a file, no daemon yet", () => {
  const out = join(work, "out.txt");
  return statusThrough(["cmd", "/d", "/c", batch(`"%KR_EXE%" status > "%KR_OUT%" 2>&1`)], exe, out);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const CTRL_BREAK_EVENT = 1;
const CREATE_NEW_PROCESS_GROUP_ONLY = 0x200 | 0x400; // with CREATE_UNICODE_ENVIRONMENT: stays on this process's console

// D97: the daemon has a hidden console of its own, not the caller's, so closing the caller's console or pressing
// Ctrl+C/Ctrl+Break there cannot stop it. A Ctrl+Break sent to the daemon's process group on this console must leave it
// running. The same event stops a control process that does share this console, so the check is not empty.
test.skipIf(!win)("a Ctrl+Break on the caller's console stops a process attached to it, but not the daemon", async () => {
  const { dlopen, FFIType } = await import("bun:ffi");
  const console32 = dlopen("kernel32.dll", {
    AllocConsole: { args: [], returns: FFIType.i32 },
    GenerateConsoleCtrlEvent: { args: [FFIType.u32, FFIType.u32], returns: FFIType.i32 },
  }).symbols;
  console32.AllocConsole(); // fails harmlessly when this process already has a console
  await statusThrough([exe, "status"]); // the daemon is started the real way and answers
  const daemon = (await readLockInfo(data))!.pid;

  const controlHome = join(work, "control");
  mkdirSync(controlHome);
  const env = { ...daemonEnv(savedEnv), KEYREF_HOME: controlHome };
  const control = startDetached((await loadKernel32())!, [exe, "daemon"], env, controlHome, CREATE_NEW_PROCESS_GROUP_ONLY);
  try {
    for (let i = 0; i < 80 && (await readLockInfo(controlHome).catch(() => null)) === null; i++) await sleep(250);
    console32.GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, control);
    for (let i = 0; i < 40 && pidAliveNow(control); i++) await sleep(250);
    expect(pidAliveNow(control)).toBe(false); // the event works on this console

    console32.GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, daemon);
    await sleep(3000);
    expect(pidAliveNow(daemon)).toBe(true);
    const again = await runLimited([exe, "status"], { ...savedEnv, KEYREF_HOME: data, HOME: join(work, "home"), USERPROFILE: join(work, "home") }, LIMIT_MS);
    expect(again.out).toContain("state: ");
  } finally {
    if (pidAliveNow(control)) process.kill(control); // only the control this test started
    for (let i = 0; i < 40 && pidAliveNow(control); i++) await sleep(250);
  }
});
