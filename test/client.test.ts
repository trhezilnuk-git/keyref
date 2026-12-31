import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { call, daemonCommand, daemonEnv } from "../src/client";
import { KeyrefError } from "../src/errors";
import { assertSocketPathFits } from "../src/platform";

describe("daemonEnv (S15)", () => {
  test("keeps only the allow-listed variables", () => {
    const env = daemonEnv({
      HOME: "/h",
      USERPROFILE: "C:\\u",
      LOCALAPPDATA: "C:\\l",
      APPDATA: "C:\\a",
      ProgramFiles: "C:\\p",
      "ProgramFiles(x86)": "C:\\p86",
      SystemDrive: "C:",
      OneDrive: "D:\\o",
      OneDriveConsumer: "D:\\o",
      OneDriveCommercial: "D:\\w",
      PATH: "/bin",
      SystemRoot: "C:\\Windows",
      TEMP: "/t",
      TMPDIR: "/t",
      KEYREF_HOME: "/k",
      KEYREF_NO_BROWSER: "1",
      KEYREF_TOKEN: "krt_secret",
      NODE_OPTIONS: "--require /evil.js",
      BUN_OPTIONS: "--preload /evil.ts",
      GIT_SSH_COMMAND: "evil",
      GIT_CONFIG_GLOBAL: "/evil",
      OPENAI_API_KEY: "x",
    });
    expect(Object.keys(env).sort()).toEqual(["APPDATA", "HOME", "KEYREF_HOME", "KEYREF_NO_BROWSER", "LOCALAPPDATA", "OneDrive", "OneDriveCommercial", "OneDriveConsumer", "PATH", "ProgramFiles", "ProgramFiles(x86)", "SystemDrive", "SystemRoot", "TEMP", "TMPDIR", "USERPROFILE"]);
  });
  test("skips allow-listed variables that are not set", () => {
    expect(daemonEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
});

describe("daemonCommand", () => {
  test("runs the daemon subcommand of this program", () => {
    const cmd = daemonCommand();
    expect(cmd[cmd.length - 1]).toBe("daemon");
    expect(cmd[0]).toBe(process.execPath);
  });
});

// D128: a data folder whose path is too long for a Unix socket is told at once; before, the daemon ended quietly and the command waited.
describe.skipIf(process.platform === "win32")("a data folder path that is too long for a socket", () => {
  const longHome = (): string => join(tmpdir(), "kr-long-".padEnd(120, "x"));
  const withHome = async <T>(home: string, run: () => Promise<T>): Promise<T> => {
    const saved = process.env.KEYREF_HOME;
    process.env.KEYREF_HOME = home;
    try {
      return await run();
    } finally {
      if (saved === undefined) delete process.env.KEYREF_HOME;
      else process.env.KEYREF_HOME = saved;
    }
  };
  test("assertSocketPathFits names the limit and the way out, and a short path passes", async () => {
    await withHome(join(tmpdir(), "kr-short"), async () => assertSocketPathFits());
    const err = await withHome(longHome(), async () => {
      try {
        assertSocketPathFits();
      } catch (e) {
        return e;
      }
      return null;
    });
    expect(err).toBeInstanceOf(KeyrefError);
    expect((err as KeyrefError).message).toContain("too long");
    expect((err as KeyrefError).message).toContain("KEYREF_HOME");
  });
  test("call does not start a daemon for it and does not wait", async () => {
    let started = 0;
    const began = Date.now();
    const err = await withHome(longHome(), () =>
      call("/v1/status", {}, undefined, { spawnDaemon: async () => void (started += 1), autostartWaitMs: 20_000 }).then(
        () => null,
        (e: unknown) => e,
      ),
    );
    expect(err).toBeInstanceOf(KeyrefError);
    expect((err as KeyrefError).message).toContain("too long");
    expect(started).toBe(0);
    expect(Date.now() - began).toBeLessThan(5000);
  });
  test("keyref status says it and ends with a code, in seconds", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "status"], {
      env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), KEYREF_HOME: longHome(), KEYREF_NO_BROWSER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000); // the process this test started
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    expect(code).toBe(1);
    expect(err).toContain("too long");
  }, 20_000);
});
