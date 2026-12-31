// D122: a daemon whose data folder or lock is gone drops the keys in its memory and ends by itself, so it does not keep the web
// port and a vault key for ever (pid 19927 kept the port 40 minutes after its folder was removed). Only a lock that is missing
// or another daemon's, seen several checks in a row, ends it: a busy or unreadable file never does, and the lock of another
// daemon is left alone. Module under test: src/daemon-gone.ts, wired in src/daemon.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/daemon";
import { GONE_CONFIRMATIONS, createGoneWatch, lookAtLock, type LockSight } from "../src/daemon-gone";
import { PASSWORD, makeFixture, type Fixture } from "./helpers/core-fixture";

setDefaultTimeout(30_000);

const errno = (code: string): Error => Object.assign(new Error(code), { code });
const mine = JSON.stringify({ pid: 1, nonce: "aaaa", startedAt: 1, bootAt: 1 });

describe("what one look at the lock file says", () => {
  const sight = (read: () => Promise<string>): Promise<LockSight> => lookAtLock("x/daemon.lock", "aaaa", read);

  test("its own nonce is mine, another nonce is another daemon's, no file is missing", async () => {
    expect(await sight(async () => mine)).toBe("mine");
    expect(await sight(async () => JSON.stringify({ pid: 2, nonce: "bbbb" }))).toBe("other");
    expect(await sight(() => Promise.reject(errno("ENOENT")))).toBe("missing");
  });

  test("a busy, refused or broken read, an empty file and a half-written file are unsure, never missing", async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY", "EIO", "EMFILE", "ENOTDIR"]) expect(await sight(() => Promise.reject(errno(code)))).toBe("unsure");
    expect(await sight(() => Promise.reject(new Error("no code")))).toBe("unsure");
    for (const raw of ["", "{", "[]", "null", JSON.stringify({ pid: 1 }), JSON.stringify({ nonce: 7 })]) expect(await sight(async () => raw)).toBe("unsure");
  });
});

describe("how many looks in a row it takes", () => {
  const verdicts = async (sights: LockSight[]): Promise<boolean[]> => {
    const queue = [...sights];
    const watch = createGoneWatch({ look: async () => queue.shift() ?? "mine" });
    const out: boolean[] = [];
    for (let i = 0; i < sights.length; i++) out.push(await watch.check());
    return out;
  };
  const times = (n: number, sight: LockSight): LockSight[] => Array.from({ length: n }, () => sight);

  test("a missing lock ends it only at the last of the checks in a row", async () => {
    expect(GONE_CONFIRMATIONS).toBeGreaterThanOrEqual(3);
    expect(await verdicts(times(GONE_CONFIRMATIONS, "missing"))).toEqual([...Array(GONE_CONFIRMATIONS - 1).fill(false), true]);
  });

  test("another daemon's lock ends it the same way", async () => {
    expect(await verdicts(times(GONE_CONFIRMATIONS, "other"))).toEqual([...Array(GONE_CONFIRMATIONS - 1).fill(false), true]);
  });

  test("a lock that comes back, or a look that is unsure, starts the count again", async () => {
    const gap = GONE_CONFIRMATIONS - 1;
    for (const between of ["mine", "unsure"] as const) {
      expect((await verdicts([...times(gap, "missing"), between, ...times(gap, "missing"), between, ...times(gap, "missing")])).some(Boolean)).toBe(false);
    }
  });

  test("a missing lock and another daemon's lock do not add up", async () => {
    const mixed: LockSight[] = [];
    for (let i = 0; i < GONE_CONFIRMATIONS * 3; i++) mixed.push(i % 2 === 0 ? "missing" : "other");
    expect((await verdicts(mixed)).some(Boolean)).toBe(false);
  });

  test("any number of unsure looks never ends it", async () => {
    expect((await verdicts(times(200, "unsure"))).some(Boolean)).toBe(false);
  });

  test("a look that is still running when the next check comes is not counted twice", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let looks = 0;
    const watch = createGoneWatch({
      look: async () => {
        looks += 1;
        await gate;
        return "missing";
      },
    });
    const first = watch.check();
    expect(await watch.check()).toBe(false); // skipped: the first look has not come back
    release();
    await first;
    expect(looks).toBe(1);
  });
});

describe("a real daemon with a temporary data folder", () => {
  let fx: Fixture & { dispose(): void };
  const savedHome = process.env.KEYREF_HOME;
  let home = "";
  const daemons: Awaited<ReturnType<typeof startDaemon>>[] = [];
  const posixOnly = process.platform === "win32" || process.getuid?.() === 0 ? test.skip : test;
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.dispose());
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "kr-gone-"));
    process.env.KEYREF_HOME = home;
  });
  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.close();
    try {
      chmodSync(home, 0o755);
    } catch {
      // the folder is gone
    }
    rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.KEYREF_HOME;
    else process.env.KEYREF_HOME = savedHome;
  });

  async function startUnlocked(): Promise<Awaited<ReturnType<typeof startDaemon>>> {
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    const d = await startDaemon({ openBrowser: async () => {}, goneCheckMs: 15 });
    daemons.push(d);
    await d.core.unlock(PASSWORD);
    expect(d.core.keys()).not.toBeNull();
    // R1: the unlock answers before the computer's own name is written; these tests are about the lock, so that write is done first.
    const names = join(home, "vault", "devices");
    for (let waited = 0; !existsSync(names) && waited < 5000; waited += 10) await Bun.sleep(10);
    await d.core.enqueue(async () => undefined); // and the write line is free again
    return d;
  }
  const endsWithin = (d: { closed: Promise<void> }, ms: number): Promise<boolean> => Promise.race([d.closed.then(() => true), Bun.sleep(ms).then(() => false)]);

  test("the data folder is removed: the keys are dropped, the daemon ends, and the folder is not made again", async () => {
    const d = await startUnlocked();
    rmSync(home, { recursive: true, force: true });
    expect(await endsWithin(d, 5000)).toBe(true);
    expect(d.core.keys()).toBeNull();
    expect(existsSync(home)).toBe(false);
  });

  test("only the lock file is removed: it ends too", async () => {
    const d = await startUnlocked();
    rmSync(join(home, "daemon.lock"));
    expect(await endsWithin(d, 5000)).toBe(true);
    expect(d.core.keys()).toBeNull();
  });

  test("another daemon's lock is in its place: it ends and leaves that lock as it is", async () => {
    const d = await startUnlocked();
    const theirs = JSON.stringify({ pid: process.pid + 1, nonce: "someone-else", startedAt: Date.now(), bootAt: 1 });
    writeFileSync(join(home, "daemon.lock"), theirs);
    expect(await endsWithin(d, 5000)).toBe(true);
    expect(d.core.keys()).toBeNull();
    expect(readFileSync(join(home, "daemon.lock"), "utf8")).toBe(theirs);
  });

  posixOnly("a folder that cannot be read for a while does not end it, and it carries on when it can be read again", async () => {
    const d = await startUnlocked();
    chmodSync(home, 0o000); // the lock file answers EACCES, not ENOENT
    expect(await endsWithin(d, 600)).toBe(false); // about forty checks
    chmodSync(home, 0o755);
    expect(await endsWithin(d, 300)).toBe(false);
    expect(d.core.keys()).not.toBeNull();
  });

  test("a daemon that keeps its lock is left running", async () => {
    const d = await startUnlocked();
    expect(await endsWithin(d, 400)).toBe(false);
    expect(d.core.keys()).not.toBeNull();
  });
});
