// src/win-spawn.ts: the pieces of a Windows CreateProcessW call that starts the daemon without handing it any handle (D91).
// Pure functions, so they run on every OS; the real kernel32 call is exercised by test/cli-exe-pipe.test.ts on Windows CI.
import { describe, expect, test } from "bun:test";
import {
  CREATION_FLAGS,
  PROCESS_INFORMATION_SIZE,
  STARTUPINFOW_SIZE,
  quoteWindowsArg,
  startDetached,
  startupInfo,
  windowsCommandLine,
  windowsEnvBlock,
  type Kernel32,
} from "../src/win-spawn";

// The rules a program's C runtime (and CommandLineToArgvW) use to split the command line after the program name.
function parseArgs(line: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inArg = false;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\") {
      let n = 0;
      while (line[i] === "\\") (n++, i++);
      if (line[i] === '"') {
        cur += "\\".repeat(Math.floor(n / 2));
        if (n % 2 === 1) cur += '"';
        else quoted = !quoted;
      } else {
        cur += "\\".repeat(n);
        i--;
      }
      inArg = true;
    } else if (ch === '"') {
      quoted = !quoted;
      inArg = true;
    } else if ((ch === " " || ch === "\t") && !quoted) {
      if (inArg) args.push(cur);
      cur = "";
      inArg = false;
    } else {
      cur += ch;
      inArg = true;
    }
  }
  if (inArg) args.push(cur);
  return args;
}

describe("quoteWindowsArg", () => {
  test("a plain word is left as it is", () => {
    expect(quoteWindowsArg("daemon")).toBe("daemon");
    expect(quoteWindowsArg("C:\\keyref\\keyref.exe")).toBe("C:\\keyref\\keyref.exe");
  });

  test("a path with a space or Korean letters and a space is quoted", () => {
    expect(quoteWindowsArg("C:\\Program Files\\keyref\\keyref.exe")).toBe('"C:\\Program Files\\keyref\\keyref.exe"');
    expect(quoteWindowsArg("C:\\사용자 폴더\\keyref.exe")).toBe('"C:\\사용자 폴더\\keyref.exe"');
  });

  test("an empty argument stays an argument", () => {
    expect(quoteWindowsArg("")).toBe('""');
  });

  test("quotes and the backslashes before them are escaped; a trailing backslash does not end the quoting", () => {
    expect(quoteWindowsArg('a"b')).toBe('"a\\"b"');
    expect(quoteWindowsArg('a\\"b')).toBe('"a\\\\\\"b"');
    expect(quoteWindowsArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
  });

  test("every argument comes back unchanged through the C runtime rules", () => {
    const tricky = ["daemon", "", " ", "a b", 'say "hi"', "C:\\a b\\", "C:\\a b\\\\", '\\"', '\\\\"x', "tab\there", "한글 경로", "'single'", "end\\"];
    expect(parseArgs(windowsCommandLine(["C:\\k.exe", ...tricky])).slice(1)).toEqual(tricky);
  });
});

describe("windowsCommandLine", () => {
  test("the program and its arguments, each quoted only when needed", () => {
    expect(windowsCommandLine(["C:\\Program Files\\k\\keyref.exe", "daemon"])).toBe('"C:\\Program Files\\k\\keyref.exe" daemon');
  });
});

const fromWide = (buf: Buffer): string => buf.toString("utf16le");

describe("windowsEnvBlock", () => {
  test("NAME=value entries in UTF-16, sorted without regard to case, ended by an empty entry", () => {
    const block = windowsEnvBlock({ PATH: "C:\\bin", SystemRoot: "C:\\Windows", APPDATA: "a", KEYREF_HOME: "C:\\사용자 폴더\\data", b: "1" });
    expect(fromWide(block)).toBe("APPDATA=a\0b=1\0KEYREF_HOME=C:\\사용자 폴더\\data\0PATH=C:\\bin\0SystemRoot=C:\\Windows\0\0");
  });

  test("an empty environment is still a valid block", () => {
    expect(fromWide(windowsEnvBlock({}))).toBe("\0\0");
  });

  test("a value with a NUL or a name with '=' would break the block and is refused", () => {
    expect(() => windowsEnvBlock({ A: "x\0y" })).toThrow();
    expect(() => windowsEnvBlock({ "A=B": "x" })).toThrow();
    expect(() => windowsEnvBlock({ "": "x" })).toThrow();
  });
});

describe("startupInfo", () => {
  test("a 64-bit STARTUPINFOW: its own size, hidden window, the three standard handles invalid", () => {
    const si = startupInfo();
    expect(STARTUPINFOW_SIZE).toBe(104);
    expect(si.length).toBe(104);
    expect(si.readUInt32LE(0)).toBe(104); // cb
    expect(si.readUInt32LE(60)).toBe(0x100 | 0x1); // dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
    expect(si.readUInt16LE(64)).toBe(0); // wShowWindow: SW_HIDE
    for (const offset of [80, 88, 96]) expect(si.readBigUInt64LE(offset)).toBe(0xffffffffffffffffn);
  });
});

type Call = { app: string; cmd: string; inherit: number; flags: number; env: string; cwd: string; siSize: number; piSize: number };

function fakeKernel32(result: { ok: boolean; error?: number }): { k: Kernel32; calls: Call[]; closed: bigint[] } {
  const calls: Call[] = [];
  const closed: bigint[] = [];
  const k: Kernel32 = {
    CreateProcessW: (app, cmd, _pa, _ta, inherit, flags, env, cwd, si, pi) => {
      calls.push({ app: fromWide(app), cmd: fromWide(cmd), inherit, flags, env: fromWide(env), cwd: fromWide(cwd), siSize: si.readUInt32LE(0), piSize: pi.length });
      if (!result.ok) return 0;
      pi.writeBigUInt64LE(0x11n, 0); // hProcess
      pi.writeBigUInt64LE(0x22n, 8); // hThread
      pi.writeUInt32LE(4242, 16); // dwProcessId
      return 1;
    },
    CloseHandle: (handle) => (closed.push(handle), 1),
    GetLastError: () => result.error ?? 0,
  };
  return { k, calls, closed };
}

describe("startDetached", () => {
  test("no handle is inherited, the child is detached with a Unicode environment, and both returned handles are closed", () => {
    const { k, calls, closed } = fakeKernel32({ ok: true });
    const pid = startDetached(k, ["C:\\Program Files\\k\\keyref.exe", "daemon"], { PATH: "C:\\bin", KEYREF_HOME: "C:\\d d" }, "C:\\d d");
    expect(pid).toBe(4242);
    expect(calls).toEqual([
      {
        app: "C:\\Program Files\\k\\keyref.exe\0",
        cmd: '"C:\\Program Files\\k\\keyref.exe" daemon\0',
        inherit: 0,
        flags: CREATION_FLAGS,
        env: "KEYREF_HOME=C:\\d d\0PATH=C:\\bin\0\0",
        cwd: "C:\\d d\0",
        siSize: 104,
        piSize: PROCESS_INFORMATION_SIZE,
      },
    ]);
    // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT. Not DETACHED_PROCESS (0x8): with no console at
    // all, every console tool the daemon runs (PowerShell, whoami, icacls, git) got a new console of its own, and a start
    // took 3 s instead of 0.6 s on Windows (D97). A hidden console of its own is shared by those tools.
    expect(CREATION_FLAGS).toBe(0x08000000 | 0x200 | 0x400);
    expect(CREATION_FLAGS & 0x8).toBe(0);
    expect(closed).toEqual([0x11n, 0x22n]);
  });

  test("a failed call is an error with the system's error number, and nothing is closed", () => {
    const { k, closed } = fakeKernel32({ ok: false, error: 2 });
    expect(() => startDetached(k, ["C:\\nope\\keyref.exe", "daemon"], {}, "C:\\d")).toThrow("CreateProcessW failed (win32 error 2)");
    expect(closed).toEqual([]);
  });

  test("a program path that is not absolute is refused before any call: the system would search for it", () => {
    const { k, calls } = fakeKernel32({ ok: true });
    expect(() => startDetached(k, ["keyref.exe", "daemon"], {}, "C:\\d")).toThrow("absolute");
    expect(calls).toEqual([]);
  });
});
