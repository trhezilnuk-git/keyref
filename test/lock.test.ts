import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyrefError } from "../src/errors";
import { acquireDaemonLock, nodeLockFs, type LockDeps, type LockFs, type LockInfo } from "../src/lock";

const tempDirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "keyref-lock-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const BOOT = 1_700_000_000_000;
const lockPath = (dir: string): string => join(dir, "daemon.lock");
const takeoverPath = (dir: string): string => join(dir, "daemon.lock.takeover");

function fakeClock(start = Date.now()) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function deps(over: Partial<LockDeps> = {}): Partial<LockDeps> {
  const clock = fakeClock();
  return {
    probe: async () => null,
    pidAlive: (pid) => pid === process.pid, // only this test process is alive
    pidStartedAt: async () => 0, // and it began before every lock here
    now: clock.now,
    bootAt: () => BOOT,
    sleep: clock.sleep,
    ...over,
  };
}

function writeLock(dir: string, over: Partial<LockInfo> = {}, mtimeMs?: number): LockInfo {
  const info: LockInfo = {
    pid: 4_000_001,
    nonce: randomBytes(16).toString("hex"),
    startedAt: Date.now() - 60_000,
    bootAt: BOOT,
    ...over,
  };
  writeFileSync(lockPath(dir), JSON.stringify(info));
  if (mtimeMs !== undefined) utimesSync(lockPath(dir), mtimeMs / 1000, mtimeMs / 1000);
  return info;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err instanceof KeyrefError ? err.code : `other:${String(err)}`;
  }
}

describe("acquireDaemonLock", () => {
  test("creates the lock file with pid, nonce, startedAt and bootAt, mode 0600", async () => {
    const dir = tmp();
    const lock = await acquireDaemonLock(dir, deps());
    const onDisk = JSON.parse(readFileSync(lockPath(dir), "utf8")) as LockInfo;
    expect(onDisk).toEqual(lock.info);
    expect(lock.info.pid).toBe(process.pid);
    expect(lock.info.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(lock.info.bootAt).toBe(BOOT);
    if (process.platform !== "win32") expect(statSync(lockPath(dir)).mode & 0o777).toBe(0o600);
    await lock.release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  test("10 simultaneous starters: exactly one acquires, the rest see a live daemon", async () => {
    const dir = tmp();
    let winner: string | null = null;
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, async () => {
        const lock = await acquireDaemonLock(
          dir,
          deps({
            probe: async () => winner,
            sleep: () => new Promise((r) => setTimeout(r, 2)),
            now: () => Date.now(),
          }),
        );
        winner = lock.info.nonce;
        return lock;
      }),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won.length).toBe(1);
    expect(lost.length).toBe(9);
    for (const l of lost) expect((l.reason as KeyrefError).code).toBe("conflict");
  });

  test("an empty lock file younger than 10 s is waited for, not taken", async () => {
    const dir = tmp();
    const now = Date.now();
    writeFileSync(lockPath(dir), "");
    utimesSync(lockPath(dir), (now - 1000) / 1000, (now - 1000) / 1000);
    const waited = new Error("waited");
    const p = acquireDaemonLock(dir, deps({ now: () => now, sleep: async () => { throw waited; } }));
    await expect(p).rejects.toBe(waited);
  });

  test("an empty lock file older than 10 s is stale and replaced", async () => {
    const dir = tmp();
    const now = Date.now();
    writeFileSync(lockPath(dir), "");
    utimesSync(lockPath(dir), (now - 11_000) / 1000, (now - 11_000) / 1000);
    const lock = await acquireDaemonLock(dir, deps({ now: () => now }));
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(lock.info.nonce);
  });

  test("a garbage lock file follows the same age rule", async () => {
    const dir = tmp();
    const now = Date.now();
    writeFileSync(lockPath(dir), "{not json");
    utimesSync(lockPath(dir), (now - 20_000) / 1000, (now - 20_000) / 1000);
    expect(await codeOf(acquireDaemonLock(dir, deps({ now: () => now })))).toBe("ok");
  });

  test("a lock from an earlier boot is stale when nothing answers", async () => {
    const dir = tmp();
    writeLock(dir, { bootAt: BOOT - 3_600_000, pid: process.pid });
    expect(await codeOf(acquireDaemonLock(dir, deps({ pidAlive: () => true })))).toBe("ok");
  });

  test("a lock whose pid is dead is stale", async () => {
    const dir = tmp();
    writeLock(dir);
    expect(await codeOf(acquireDaemonLock(dir, deps({ pidAlive: () => false })))).toBe("ok");
  });

  test("a live pid that does not answer is never taken: unavailable", async () => {
    const dir = tmp();
    const info = writeLock(dir);
    expect(await codeOf(acquireDaemonLock(dir, deps({ pidAlive: () => true })))).toBe("unavailable");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(info.nonce);
  });

  test("a daemon that answers with the lock's nonce is a conflict", async () => {
    const dir = tmp();
    const info = writeLock(dir);
    expect(await codeOf(acquireDaemonLock(dir, deps({ probe: async () => info.nonce })))).toBe("conflict");
  });

  test("S8: a boot time off by 300 s does not make a live daemon's lock stale", async () => {
    const dir = tmp();
    const info = writeLock(dir, { bootAt: BOOT - 300_000 });
    const result = await codeOf(acquireDaemonLock(dir, deps({ probe: async () => info.nonce, pidAlive: () => true })));
    expect(result).toBe("conflict");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(info.nonce);
  });

  test("a young lock with no answer is waited for (daemon may not listen yet)", async () => {
    const dir = tmp();
    const now = Date.now();
    writeLock(dir, { startedAt: now - 2000, pid: process.pid });
    const waited = new Error("waited");
    const p = acquireDaemonLock(dir, deps({ now: () => now, pidAlive: () => true, sleep: async () => { throw waited; } }));
    await expect(p).rejects.toBe(waited);
  });

  test("two starters clearing the same stale lock: one wins, the other sees it", async () => {
    const dir = tmp();
    writeLock(dir);
    let winner: string | null = null;
    const start = () =>
      acquireDaemonLock(
        dir,
        deps({ probe: async () => winner, sleep: () => new Promise((r) => setTimeout(r, 2)), now: () => Date.now() }),
      ).then((l) => {
        winner = l.info.nonce;
        return l;
      });
    const results = await Promise.allSettled([start(), start()]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    const lost = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    expect((lost?.reason as KeyrefError).code).toBe("conflict");
  });

  test("S9: the stale lock is re-read before removal and a fresh lock survives", async () => {
    const dir = tmp();
    const stale = writeLock(dir);
    const fresh: LockInfo = { pid: 4_000_002, nonce: "f".repeat(32), startedAt: Date.now(), bootAt: BOOT };
    let probes = 0;
    const lock = acquireDaemonLock(
      dir,
      deps({
        pidAlive: () => false,
        probe: async () => {
          probes += 1;
          if (probes === 1) {
            // Another process cleaned up and started between our verdict and our removal.
            writeFileSync(lockPath(dir), JSON.stringify(fresh));
            return null;
          }
          return fresh.nonce;
        },
      }),
    );
    expect(await codeOf(lock)).toBe("conflict");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(fresh.nonce);
    expect(stale.nonce).not.toBe(fresh.nonce);
  });

  test("S9: a takeover file whose owner pid is dead is cleared; a live owner is waited for", async () => {
    const dir = tmp();
    writeLock(dir);
    writeFileSync(takeoverPath(dir), JSON.stringify({ pid: 4_000_003 }));
    const lock = await acquireDaemonLock(dir, deps({ pidAlive: () => false }));
    expect(lock.info.pid).toBe(process.pid);
    expect(existsSync(takeoverPath(dir))).toBe(false);

    const dir2 = tmp();
    writeLock(dir2);
    writeFileSync(takeoverPath(dir2), JSON.stringify({ pid: 4_000_004 }));
    const waited = new Error("waited");
    const p = acquireDaemonLock(dir2, deps({ pidAlive: (pid) => pid === 4_000_004, sleep: async () => { throw waited; } }));
    await expect(p).rejects.toBe(waited);
  });

  // Windows gives the number of a process that ended to a new one soon: a daemon that was ended leaves its lock, and that number may live on.
  // The clock may step back between the start of a daemon and its lock: a few seconds later is still the daemon itself.
  test("a lock whose pid now belongs to a program that started clearly later is taken; one that started before the lock or about then is not", async () => {
    for (const [later, expected] of [[10_001, "ok"], [10_000, "unavailable"], [5_000, "unavailable"], [0, "unavailable"], [-60_000, "unavailable"], [null, "unavailable"]] as const) {
      const dir = tmp();
      const { startedAt } = writeLock(dir);
      const code = await codeOf(acquireDaemonLock(dir, deps({ pidAlive: () => true, pidStartedAt: async () => (later === null ? null : startedAt + later) })));
      expect({ later, code }).toEqual({ later, code: expected });
    }
  });

  test("a takeover file whose pid now belongs to a program that started later is removed", async () => {
    const dir = tmp();
    writeLock(dir);
    writeFileSync(takeoverPath(dir), JSON.stringify({ pid: 4_000_006 }));
    const clock = fakeClock();
    const over = { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => pid === 4_000_006, pidStartedAt: async () => Date.now() + 11_000 };
    expect(await codeOf(acquireDaemonLock(dir, deps(over)))).toBe("ok");
    expect(existsSync(takeoverPath(dir))).toBe(false);
  });

  test("a takeover file stays with a living owner that seems to have started a few seconds after it", async () => {
    const dir = tmp();
    writeLock(dir);
    writeFileSync(takeoverPath(dir), JSON.stringify({ pid: 4_000_007 }));
    const clock = fakeClock();
    const over = { now: clock.now, sleep: clock.sleep, pidAlive: (pid: number) => pid === 4_000_007, pidStartedAt: async () => Date.now() + 5_000 };
    expect(await codeOf(acquireDaemonLock(dir, deps(over)))).toBe("unavailable");
    expect(existsSync(takeoverPath(dir))).toBe(true);
  });

  test("gives up with unavailable after 15 s of waiting", async () => {
    const dir = tmp();
    writeLock(dir);
    writeFileSync(takeoverPath(dir), JSON.stringify({ pid: 4_000_005 }));
    const clock = fakeClock();
    const code = await codeOf(
      acquireDaemonLock(dir, deps({ now: clock.now, sleep: clock.sleep, pidAlive: (pid) => pid === 4_000_005 })),
    );
    expect(code).toBe("unavailable");
    expect(clock.now()).toBeGreaterThanOrEqual(Date.now() + 14_000);
  });
});

describe("DaemonLock", () => {
  test("release never removes a lock that belongs to someone else", async () => {
    const dir = tmp();
    const lock = await acquireDaemonLock(dir, deps());
    const other = writeLock(dir, { nonce: "e".repeat(32) });
    await lock.release();
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(other.nonce);
  });

  test("verify is true only while the file holds our nonce", async () => {
    const dir = tmp();
    const lock = await acquireDaemonLock(dir, deps());
    expect(await lock.verify()).toBe(true);
    writeLock(dir, { nonce: "d".repeat(32) });
    expect(await lock.verify()).toBe(false);
    rmSync(lockPath(dir));
    expect(await lock.verify()).toBe(false);
    await lock.release();
  });

  test("release twice is harmless", async () => {
    const dir = tmp();
    const lock = await acquireDaemonLock(dir, deps());
    await lock.release();
    await lock.release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });
});

// D102: on Windows a file another process is deleting answers EPERM, EACCES or EBUSY for a moment instead of
// ENOENT or EEXIST. Those mean "not known yet": the whole decision is made again within the 15 s budget.
function failing(codes: string[], op: keyof LockFs, path?: string): LockFs {
  const fail = (p: string): void => {
    if (path !== undefined && p !== path) return;
    const code = codes.length === 1 && codes[0] === "always" ? "EPERM" : codes.shift();
    if (code !== undefined) throw Object.assign(new Error(`${code}: fake`), { code });
  };
  return {
    open: async (p, flags, mode) => (op === "open" && fail(p), nodeLockFs.open(p, flags, mode)),
    readFile: async (p) => (op === "readFile" && fail(p), nodeLockFs.readFile(p)),
    stat: async (p) => (op === "stat" && fail(p), nodeLockFs.stat(p)),
    rm: async (p) => (op === "rm" && fail(p), nodeLockFs.rm(p)),
  };
}

describe("acquireDaemonLock on Windows while a lock file is being deleted (D102)", () => {
  test("EPERM then EACCES on create, then the lock is created", async () => {
    const dir = tmp();
    const lock = await acquireDaemonLock(dir, deps({ platform: "win32", fs: failing(["EPERM", "EACCES"], "open") }));
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(lock.info.nonce);
  });

  test("EBUSY then EPERM while reading a live daemon's lock, then conflict as usual", async () => {
    const dir = tmp();
    const info = writeLock(dir);
    const fs = failing(["EBUSY", "EPERM"], "readFile");
    expect(await codeOf(acquireDaemonLock(dir, deps({ platform: "win32", fs, probe: async () => info.nonce })))).toBe("conflict");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(info.nonce);
  });

  test("EPERM that never ends gives io with the original error after 15 s, and the lock is never taken", async () => {
    const dir = tmp();
    const info = writeLock(dir); // stale by every rule, but it cannot be read
    const clock = fakeClock();
    const err = await acquireDaemonLock(dir, deps({ platform: "win32", fs: failing(["always"], "readFile"), now: clock.now, sleep: clock.sleep })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KeyrefError);
    expect((err as KeyrefError).code).toBe("io");
    expect(((err as KeyrefError).cause as { code?: string }).code).toBe("EPERM");
    expect(clock.now() - Date.now()).toBeGreaterThanOrEqual(15_000 - 1000);
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(info.nonce);
  });

  test("a busy takeover file is still removed, so the stale lock is cleared", async () => {
    const dir = tmp();
    writeLock(dir);
    const lock = await acquireDaemonLock(dir, deps({ platform: "win32", fs: failing(["EPERM"], "rm", takeoverPath(dir)) }));
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(lock.info.nonce);
    expect(existsSync(takeoverPath(dir))).toBe(false);
  });

  test("macOS and Linux are unchanged: EPERM is io at once", async () => {
    const dir = tmp();
    let opens = 0;
    const fs: LockFs = { ...nodeLockFs, open: async () => { opens += 1; throw Object.assign(new Error("EPERM: fake"), { code: "EPERM" }); } };
    expect(await codeOf(acquireDaemonLock(dir, deps({ platform: "darwin", fs })))).toBe("io");
    expect(opens).toBe(1);
  });

  test("two starters on one stale lock, 20 rounds: always one winner and one conflict", async () => {
    for (let round = 0; round < 20; round++) {
      const dir = tmp();
      writeLock(dir);
      let winner: string | null = null;
      const start = () =>
        acquireDaemonLock(dir, deps({ probe: async () => winner, sleep: () => new Promise((r) => setTimeout(r, 2)), now: () => Date.now() })).then((l) => {
          winner = l.info.nonce;
          return l;
        });
      const results = await Promise.allSettled([start(), start()]);
      expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
      const lost = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      expect((lost?.reason as KeyrefError).code).toBe("conflict");
    }
  });
});

describe("acquireDaemonLock: a lock file this start left behind (L1)", () => {
  test("a failed write whose removal also failed does not block this start", async () => {
    const dir = tmp();
    let syncFails = 1;
    let rmFails = 1;
    const fs: LockFs = {
      ...nodeLockFs,
      open: async (p, flags, mode) => {
        const handle = await nodeLockFs.open(p, flags, mode);
        if (p === lockPath(dir) && syncFails-- > 0) handle.sync = async () => { throw Object.assign(new Error("EIO: fake"), { code: "EIO" }); };
        return handle;
      },
      rm: async (p) => {
        if (p === lockPath(dir) && rmFails-- > 0) throw Object.assign(new Error("EPERM: fake"), { code: "EPERM" });
        return nodeLockFs.rm(p);
      },
    };
    const lock = await acquireDaemonLock(dir, deps({ platform: "win32", fs }));
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(lock.info.nonce);
  });

  test("another start's lock with this process's pid is not taken (two daemons in one test process)", async () => {
    const dir = tmp();
    const other = writeLock(dir, { pid: process.pid });
    expect(await codeOf(acquireDaemonLock(dir, deps({ pidAlive: () => true })))).toBe("unavailable");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8")).nonce).toBe(other.nonce);
  });
});

