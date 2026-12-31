// Windows only (D91). The daemon is started with CreateProcessW and bInheritHandles=FALSE, so it gets no handle at all
// from the process that starts it. node:child_process (libuv) always starts children with inheritance on, and a shell
// (PowerShell, cmd) can hand keyref inheritable pipe handles that are not its standard handles: the daemon then kept the
// shell's output pipe open for as long as it lived, and the reader never saw the end of the output (D84, D87).
// Everything here is plain data, so it is tested on every OS; win-spawn-ffi.ts binds the real kernel32 calls.
import { win32 } from "node:path";

export type Kernel32 = {
  CreateProcessW(
    app: Buffer,
    cmdLine: Buffer,
    processAttrs: null,
    threadAttrs: null,
    inheritHandles: number,
    flags: number,
    env: Buffer,
    cwd: Buffer,
    startupInfo: Buffer,
    processInfo: Buffer,
  ): number;
  CloseHandle(handle: bigint): number;
  GetLastError(): number;
};

// A hidden console of its own, not the caller's: closing the caller's console or Ctrl+C there does not reach the daemon,
// and the console tools it runs (PowerShell, whoami, icacls, git) share that console. With DETACHED_PROCESS (no console)
// each of them got a new console, and a daemon start took 3 s instead of 0.6 s (D97).
const CREATE_NO_WINDOW = 0x08000000;
const CREATE_NEW_PROCESS_GROUP = 0x200; // a Ctrl+C in the caller's console does not reach the daemon
const CREATE_UNICODE_ENVIRONMENT = 0x400;
export const CREATION_FLAGS = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT;

// 64-bit layouts (Bun on Windows is x64 or arm64 only).
export const STARTUPINFOW_SIZE = 104;
export const PROCESS_INFORMATION_SIZE = 24;
const STARTF_USESHOWWINDOW = 0x1;
const STARTF_USESTDHANDLES = 0x100;
const SW_HIDE = 0;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

// The C runtime rules for one argument: quoted only when needed; backslashes are doubled only before a quote.
export function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[ \t\n\v"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
      continue;
    }
    out += ch === '"' ? `${"\\".repeat(backslashes * 2 + 1)}"` : `${"\\".repeat(backslashes)}${ch}`;
    backslashes = 0;
  }
  return `${out}${"\\".repeat(backslashes * 2)}"`;
}

export function windowsCommandLine(argv: readonly string[]): string {
  return argv.map(quoteWindowsArg).join(" ");
}

const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

// NAME=value\0 ... \0, sorted by name without regard to case, as CreateProcessW documents.
export function windowsEnvBlock(env: Record<string, string>): Buffer {
  const names = Object.keys(env).sort((a, b) => {
    const [x, y] = [a.toUpperCase(), b.toUpperCase()];
    return x < y ? -1 : x > y ? 1 : 0;
  });
  for (const name of names) {
    if (name === "" || name.includes("=") || name.includes("\0") || env[name]!.includes("\0")) throw new Error("an environment entry cannot be put in a Windows environment block");
  }
  return Buffer.from(`${names.map((name) => `${name}=${env[name]}\0`).join("")}\0${names.length === 0 ? "\0" : ""}`, "utf16le");
}

// A hidden window, and the three standard handles explicitly invalid (what the daemon got before with stdio "ignore").
export function startupInfo(): Buffer {
  const si = Buffer.alloc(STARTUPINFOW_SIZE);
  si.writeUInt32LE(STARTUPINFOW_SIZE, 0); // cb
  si.writeUInt32LE(STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW, 60); // dwFlags
  si.writeUInt16LE(SW_HIDE, 64); // wShowWindow
  for (const offset of [80, 88, 96]) si.writeBigUInt64LE(INVALID_HANDLE_VALUE, offset); // hStdInput, hStdOutput, hStdError
  return si;
}

// Returns the new process id. The program path must be absolute: with a bare name the system would search for it.
// flags: other values only for tests (D97).
export function startDetached(k: Kernel32, argv: readonly string[], env: Record<string, string>, cwd: string, flags = CREATION_FLAGS): number {
  const program = argv[0] ?? "";
  if (!win32.isAbsolute(program)) throw new Error("the daemon program path is not absolute");
  const pi = Buffer.alloc(PROCESS_INFORMATION_SIZE);
  const ok = k.CreateProcessW(wide(program), wide(windowsCommandLine(argv)), null, null, 0, flags, windowsEnvBlock(env), wide(cwd), startupInfo(), pi);
  if (ok === 0) throw new Error(`CreateProcessW failed (win32 error ${k.GetLastError()})`);
  k.CloseHandle(pi.readBigUInt64LE(0)); // hProcess: the daemon is not waited for
  k.CloseHandle(pi.readBigUInt64LE(8)); // hThread
  return pi.readUInt32LE(16);
}
