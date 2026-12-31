// Autostart prepares the data folder and reports why a daemon could not start (D47, item 2).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, defaultSpawnDaemon } from "../src/client";
import { KeyrefError } from "../src/errors";
import type { Kernel32 } from "../src/win-spawn";
import { removeDir } from "./helpers/remove-dir";

const savedHome = process.env.KEYREF_HOME;
let base = "";
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "kr-auto-"));
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env.KEYREF_HOME;
  else process.env.KEYREF_HOME = savedHome;
  await removeDir(base);
});

async function failureOf(work: Promise<unknown>): Promise<KeyrefError> {
  try {
    await work;
  } catch (err) {
    if (err instanceof KeyrefError) return err;
    throw err;
  }
  throw new Error("expected a KeyrefError");
}

async function stderrOf(work: () => Promise<unknown>): Promise<string> {
  const original = process.stderr.write;
  let text = "";
  process.stderr.write = ((chunk: string | Uint8Array) => ((text += String(chunk)), true)) as typeof process.stderr.write;
  try {
    await work();
  } finally {
    process.stderr.write = original;
  }
  return text;
}

describe("defaultSpawnDaemon", () => {
  test("a command that cannot start is reported with its cause, not swallowed", async () => {
    process.env.KEYREF_HOME = join(base, "data");
    const err = await failureOf(defaultSpawnDaemon([join(base, "no-such-program"), "daemon"]));
    expect(err.code).toBe("unavailable");
    expect(err.message).toContain("cannot start the keyref daemon");
    expect(err.message).toContain("ENOENT");
    expect((err.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
  });

  // D91: on Windows the daemon is started by CreateProcessW with no inherited handle. A fake kernel32 stands in here.
  test("with kernel32 the daemon is started by CreateProcessW in the data folder, with only the daemon's variables", async () => {
    const data = join(base, "data");
    process.env.KEYREF_HOME = data;
    process.env.KEYREF_TOKEN = "not-for-the-daemon";
    const seen: { cmd: string; env: string; cwd: string }[] = [];
    const k: Kernel32 = {
      CreateProcessW: (_app, cmd, _pa, _ta, _inherit, _flags, env, cwd) => (seen.push({ cmd: cmd.toString("utf16le"), env: env.toString("utf16le"), cwd: cwd.toString("utf16le") }), 1),
      CloseHandle: () => 1,
      GetLastError: () => 0,
    };
    try {
      // the program does not exist: only CreateProcessW (faked) can make this succeed, the old way would fail with ENOENT
      const stderr = await stderrOf(() => defaultSpawnDaemon([join(base, "no-such-program"), "daemon"], async () => k));
      expect(stderr).toBe("");
    } finally {
      delete process.env.KEYREF_TOKEN;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cmd).toContain("daemon");
    expect(seen[0]!.cwd).toBe(`${data}\0`);
    expect(seen[0]!.env).toContain(`KEYREF_HOME=${data}\0`);
    expect(seen[0]!.env).not.toContain("KEYREF_TOKEN");
  });

  test("when kernel32 cannot be used the daemon is started the old way and one line on stderr says so", async () => {
    process.env.KEYREF_HOME = join(base, "data");
    const broken = async (): Promise<Kernel32> => {
      throw new Error("dlopen failed");
    };
    let err: KeyrefError | null = null;
    const stderr = await stderrOf(async () => {
      err = await failureOf(defaultSpawnDaemon([join(base, "no-such-program"), "daemon"], broken));
    });
    expect(stderr).toBe("keyref: the daemon was started without CreateProcessW (dlopen failed); it may keep this command's output open\n");
    expect(err!.message).toContain("ENOENT"); // the old way ran: it is what reports the missing program
  });

  test("a failing CreateProcessW also falls back with the line on stderr", async () => {
    process.env.KEYREF_HOME = join(base, "data");
    const k: Kernel32 = { CreateProcessW: () => 0, CloseHandle: () => 1, GetLastError: () => 5 };
    const stderr = await stderrOf(() => failureOf(defaultSpawnDaemon([join(base, "no-such-program"), "daemon"], async () => k)));
    expect(stderr).toContain("(CreateProcessW failed (win32 error 5))");
  });

  test("off Windows (no kernel32) nothing is written to stderr", async () => {
    process.env.KEYREF_HOME = join(base, "data");
    const stderr = await stderrOf(() => defaultSpawnDaemon([process.execPath, "-e", "0"], async () => null));
    expect(stderr).toBe("");
  });

  test("a data folder path that is a file stops the start at once with the folder error", async () => {
    const file = join(base, "not-a-folder");
    writeFileSync(file, "x");
    process.env.KEYREF_HOME = file;
    const started = Date.now();
    const err = await failureOf(call("/v1/status", {}));
    expect(err.message).not.toContain("did not start in time");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  // The autostarted daemon keeps the data folder as its working directory; Windows frees it ~150 ms after the
  // process ends, so the clean-up below waits for the exit and removeDir retries (D50).
  test("a missing data folder is created, then the daemon starts in it", async () => {
    const data = join(base, "new", "keyref");
    process.env.KEYREF_HOME = data;
    let pid: number | null = null;
    try {
      const status = await call("/v1/status", {});
      expect(status.state).toBe("setup-required");
      expect(existsSync(data)).toBe(true);
      pid = (JSON.parse(readFileSync(join(data, "daemon.lock"), "utf8")) as { pid: number }).pid;
    } finally {
      if (pid !== null) {
        process.kill(pid, "SIGKILL");
        for (let i = 0; i < 100; i++) {
          try {
            process.kill(pid, 0);
          } catch {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
  }, 30_000);
});
