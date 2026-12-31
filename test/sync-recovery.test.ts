// Plan task 10, second rework (D76): idle devices make no commits, hidden records still travel, and a run that died
// (SIGKILL, stale lock, open merge, half-written file) is repaired by the next run without losing a value.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWrite } from "../src/platform";
import { gitRunsIn, removeStaleTemps } from "../src/sync-recover";
import { removeDir } from "./helpers/remove-dir";
import { fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes: a slow machine (Windows CI) needs more than 5 s (D67)
const posixOnly = process.platform === "win32" ? test.skip : test;
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const values = (m: Map<string, { value: string }>): Record<string, string> => Object.fromEntries([...m].map(([k, v]) => [k, v.value]));
const remoteFiles = async (): Promise<string[]> => (await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault")).trim().split("\n");
const commitCount = async (): Promise<number> => Number((await world.git(world.bare, "rev-list", "--count", "vault")).trim());
const head = async (d: Device): Promise<string> => (await d.git("rev-parse", "HEAD")).trim();
const pushes = (d: Device): number => d.calls.filter((c) => c.args.includes("push")).length;
const STALE = (Date.now() - 10 * 60_000) / 1000; // ten minutes ago, in seconds for utimes

async function devices(n: number): Promise<Device[]> {
  const all: Device[] = [];
  for (let i = 0; i < n; i++) all.push(await world.device(`d${i}`));
  return all;
}

// A raw clone that commits whatever it is given, like a careless or older writer of the branch.
async function rawWriter(): Promise<{ dir: string; commit(): Promise<void> }> {
  const dir = join(world.root, "raw");
  await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, dir);
  return {
    dir,
    commit: async () => {
      await world.git(dir, "add", "--all", "--force");
      await world.git(dir, "commit", "--quiet", "-m", "raw");
      await world.git(dir, "push", "--quiet", "origin", "vault:refs/heads/vault");
    },
  };
}

describe("idle devices (D76 1)", () => {
  for (const n of [2, 3]) {
    test(`${n} devices that only sync stop making commits once they agree`, async () => {
      const all = await devices(n);
      const value = fakeValue();
      await all[0]?.put(REF_A, value);
      for (let round = 0; round < 2; round++) for (const d of all) await d.sync.syncNow();
      const count = await commitCount();
      const pushed = all.map(pushes);
      for (let round = 0; round < 4; round++) {
        for (const d of all) expect(await d.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
      }
      expect(await commitCount()).toBe(count);
      expect(all.map(pushes)).toEqual(pushed);
      for (const d of all) {
        expect(await head(d)).toBe(await world.remoteHead());
        expect(values(await d.secrets())).toEqual({ [REF_A]: value });
      }
    });
  }

  test("a device that is only behind moves to the remote commit itself and pushes nothing", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    const value = fakeValue();
    await a.put(REF_A, value);
    await a.sync.syncNow();
    const before = pushes(b);
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "synced", problem: null, lastSeenRemote: await world.remoteHead() });
    expect(await head(b)).toBe(await world.remoteHead());
    expect(pushes(b)).toBe(before);
    expect(values(await b.secrets())).toEqual({ [REF_A]: value });
    expect((await b.git("status", "--porcelain", "--untracked-files=all", "--ignored")).trim()).toBe("");
    expect(existsSync(join(b.dir, ".git", "MERGE_HEAD"))).toBe(false);
  });

  test("behind, but the remote holds a file that is not a record: a merge commit leaves it out, as before", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    const raw = await rawWriter();
    writeFileSync(join(raw.dir, "records", "notes.txt"), "hello");
    await raw.commit();
    const junk = await world.remoteHead();
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: "corrupt" });
    expect(await world.remoteHead()).toBe(await head(b));
    expect((await b.git("rev-parse", "HEAD^2")).trim()).toBe(junk);
    expect(await remoteFiles()).not.toContain("records/notes.txt");
    expect(existsSync(join(b.dir, "records", "notes.txt"))).toBe(false);
    // The next behind device takes that checked commit as it is.
    const count = await commitCount();
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await head(a)).toBe(await world.remoteHead());
    expect(await commitCount()).toBe(count);
  });
});

describe("records that git is told to ignore still travel (D76 2)", () => {
  const travels = async (a: Device, b: Device): Promise<void> => {
    const value = fakeValue();
    await a.put(REF_B, value);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect((await remoteFiles()).filter((p) => p.startsWith("records/"))).toHaveLength(2);
    await b.sync.syncNow();
    expect(values(await b.secrets())[REF_B]).toBe(value);
  };

  test("a core.excludesFile, global or of the folder, that hides records", async () => {
    await world.dispose();
    world = await makeWorld({ gitconfig: "[core]\n\texcludesFile = ~/ignore\n" });
    writeFileSync(join(world.root, "home", "ignore"), "records/*\n*.json\n");
    const [a, b] = (await devices(2)) as [Device, Device];
    for (const dev of [a, b]) await dev.git("config", "core.excludesFile", join(world.root, "home", "ignore")); // the global one is not read any more (ADR-013)
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await travels(a, b);
  });

  test("a .gitignore that came with the branch when the device cloned it", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const raw = await rawWriter();
    writeFileSync(join(raw.dir, ".gitignore"), "records/\n");
    await raw.commit();
    const b = await world.device("b");
    expect(existsSync(join(b.dir, ".gitignore"))).toBe(true);
    await travels(b, a);
  });

  test("the folder's own info/exclude", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    writeFileSync(join(a.dir, ".git", "info", "exclude"), "records\n");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await travels(a, b);
  });
});

describe("a run that died (D76 3)", () => {
  test("a stale index.lock that no git holds is removed and the run goes on", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    const lock = join(a.dir, ".git", "index.lock");
    writeFileSync(lock, "");
    utimesSync(lock, STALE, STALE);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(existsSync(lock)).toBe(false);
    expect(await world.remoteHead()).toBe(await head(a));
  });

  test("stale locks under refs and beside HEAD go too", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    const locks = [join(a.dir, ".git", "ORIG_HEAD.lock"), join(a.dir, ".git", "refs", "remotes", "origin", "vault.lock")];
    for (const lock of locks) {
      mkdirSync(join(lock, ".."), { recursive: true });
      writeFileSync(lock, "");
      utimesSync(lock, STALE, STALE);
    }
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    for (const lock of locks) expect(existsSync(lock)).toBe(false);
  });

  test("a lock a live git may hold is kept, and the problem says stuck, not offline", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    const lock = join(a.dir, ".git", "index.lock");
    writeFileSync(lock, ""); // just made: its git may still be running
    expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    expect(existsSync(lock)).toBe(true);
    // Old, but a git in this folder is still running: a child of a daemon that died lives on.
    utimesSync(lock, STALE, STALE);
    const live = Bun.spawn(["git", "-C", a.dir, "cat-file", "--batch"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    try {
      expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
      expect(existsSync(lock)).toBe(true);
    } finally {
      // End of input ends cat-file --batch. A kill would end only Git for Windows' git.exe launcher: the git it
      // started would hold the folder on (D85). The launcher exits once that git has.
      await live.stdin.end();
      await live.exited;
    }
    expect(await gitRunsIn(a.dir)).toBe(false); // no git of this test is left in the folder
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(existsSync(lock)).toBe(false);
  });

  test("an open merge whose record was written again: kept aside, undone, put back by the merge rules, nothing lost", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    const [a1, a2, b1, b2] = [fakeValue(), fakeValue(), fakeValue(), fakeValue()];
    await a.put(REF_A, a1);
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.put(REF_A, a2);
    await a.sync.syncNow();
    await b.put(REF_A, b1);
    // What a run did before it died: committed, fetched, opened the merge, wrote the remote record and staged it.
    await b.git("add", "--all");
    await b.git("commit", "--quiet", "-m", "sync");
    await b.git("fetch", "--quiet", "origin", "vault");
    await b.git("merge", "--strategy=ours", "--no-ff", "--no-commit", "FETCH_HEAD");
    const rec = (await b.git("ls-tree", "--name-only", "-r", "FETCH_HEAD", "records/")).trim();
    writeFileSync(join(b.dir, rec), await b.git("show", `FETCH_HEAD:${rec}`));
    await b.git("add", "--all", "--force");
    await b.put(REF_A, b2); // the person edits the same secret before the next run
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "synced", problem: null });
    expect(existsSync(join(b.dir, ".git", "MERGE_HEAD"))).toBe(false);
    const mine = (await b.secrets()).get(REF_A);
    expect(mine?.value).toBe(b2);
    expect(mine?.conflicts.map((c) => c.value)).toContain(a2);
    await a.sync.syncNow();
    expect(values(await a.secrets())).toEqual({ [REF_A]: b2 });
    expect(await head(a)).toBe(await world.remoteHead());
    expect(readdirSync(join(world.root, "d1", "sync-kept"))).toEqual([]); // kept aside, then gone once they are back
  });

  test("died after the reset, before the kept records came back: the next run brings them back", async () => {
    const [a] = (await devices(1)) as [Device];
    const [v1, v2] = [fakeValue(), fakeValue()];
    await a.put(REF_A, v1);
    await a.sync.syncNow();
    await a.put(REF_A, v2);
    const name = (await a.git("ls-files", "records")).trim();
    const kept = join(world.root, "d0", "sync-kept", "1-1");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, name.slice("records/".length)), await Bun.file(join(a.dir, name)).text());
    writeFileSync(join(kept, "notes.txt"), "not a record");
    await a.git("checkout", "--", "records"); // what the reset did: v2 is only in the kept folder now
    expect(values(await a.secrets())).toEqual({ [REF_A]: v1 });
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(values(await a.secrets())).toEqual({ [REF_A]: v2 });
    expect(existsSync(kept)).toBe(false);
    expect((await world.git(world.bare, "show", `vault:${name}`)).trim()).toBe((await Bun.file(join(a.dir, name)).text()).trim());
  });

  test("a git command that fails in the folder is shown as stuck, not offline", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    a.hook.current = async (args) => (args[0] === "commit-tree" ? { code: 128, stdout: "", stderr: "fatal: cannot write the index" } : null);
    expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    a.hook.current = null;
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
  });
});

describe("temporary files of an interrupted write (D76 4)", () => {
  const tmpName = (pid: number): string => `.keyref-${pid}-0123456789abcdef.tmp`;

  test("are never committed; one that is being written now stays on disk, and its write ends well", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    const target = join(a.dir, "records", "slow.json");
    const [atRename, free] = [Promise.withResolvers<string>(), Promise.withResolvers<void>()];
    const rename = fsp.rename;
    const spy = spyOn(fsp, "rename").mockImplementation((async (from: string, to: string) => {
      if (to === target) {
        atRename.resolve(from);
        await free.promise;
      }
      return rename(from, to);
    }) as typeof fsp.rename);
    try {
      const writing = atomicWrite(target, "{whole}");
      const mine = await atRename.promise;
      expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
      expect((await remoteFiles()).filter((p) => p.endsWith(".tmp"))).toEqual([]);
      expect(existsSync(mine)).toBe(true);
      expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null }); // and they do not keep the run busy
      free.resolve();
      await writing;
      expect(readFileSync(target, "utf8")).toBe("{whole}");
    } finally {
      free.resolve();
      spy.mockRestore();
    }
  });

  // Windows gives the number of a process that ended to a new one soon, so a living process with that number says nothing. Only the
  // daemon writes in these folders, and there is one: what it is not writing now was left by one that ended.
  test("one whose number now belongs to another program, or to this one, is removed", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    const left = [process.ppid, process.pid].map((pid) => join(a.dir, "records", tmpName(pid)));
    for (const path of left) writeFileSync(path, "{partial");
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(left.filter((path) => existsSync(path))).toEqual([]);
  });

  test("one left by a process that is gone is removed", async () => {
    const [a] = (await devices(1)) as [Device];
    const gone = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await gone.exited;
    await a.put(REF_A, fakeValue());
    const stale = join(a.dir, "records", tmpName(gone.pid));
    writeFileSync(stale, "{partial");
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(existsSync(stale)).toBe(false);
    expect((await remoteFiles()).filter((p) => p.endsWith(".tmp"))).toEqual([]);
  });

  test("one left by a process that is gone is removed from every folder the app writes in, and nothing else is", async () => {
    const [a] = (await devices(1)) as [Device];
    const gone = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await gone.exited;
    await a.put(REF_A, fakeValue());
    mkdirSync(join(a.dir, "devices"), { recursive: true });
    const folders = [dirname(a.dir), a.dir, join(a.dir, "records"), join(a.dir, "devices"), join(a.dir, ".git", "info")];
    const kept = [`.keyref-${gone.pid}-0123.tmp.txt`, `keyref-${gone.pid}-0123.tmp`];
    for (const folder of folders) for (const name of [tmpName(gone.pid), ...kept]) writeFileSync(join(folder, name), "{partial");
    await a.sync.syncNow();
    for (const folder of folders) {
      expect({ folder, stale: existsSync(join(folder, tmpName(gone.pid))) }).toEqual({ folder, stale: false });
      expect({ folder, kept: kept.filter((name) => existsSync(join(folder, name))) }).toEqual({ folder, kept });
    }
  });

  test("a folder that is a link is not followed, and a link with such a name stays", async () => {
    const [a] = (await devices(1)) as [Device];
    const gone = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await gone.exited;
    const outside = mkdtempSync(join(tmpdir(), "kr-temps-"));
    try {
      writeFileSync(join(outside, tmpName(gone.pid)), "someone else's");
      await removeDir(join(a.dir, "devices"));
      symlinkSync(outside, join(a.dir, "devices"), "junction");
      const link = join(dirname(a.dir), tmpName(gone.pid));
      symlinkSync(outside, link, "junction");
      await removeStaleTemps(a.dir);
      expect(readFileSync(join(outside, tmpName(gone.pid)), "utf8")).toBe("someone else's");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    } finally {
      await removeDir(outside);
    }
  });

  test("one on the remote branch is ignored without a warning", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const raw = await rawWriter();
    writeFileSync(join(raw.dir, "records", tmpName(4242)), "{partial");
    await raw.commit();
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(existsSync(join(b.dir, "records", tmpName(4242)))).toBe(false);
  });
});

describe("only vault.json, .gitattributes and records/<64 hex>.json are committed (D80)", () => {
  const KNOWN = /^(?:vault\.json|\.gitattributes|records\/[0-9a-f]{64}\.json)$/;
  const unknownOnRemote = async (): Promise<string[]> => (await remoteFiles()).filter((p) => !KNOWN.test(p));

  test("a plain .env left in the vault folder never reaches the remote, even when git ignores it, and stays on disk", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    const plain = `API_KEY=${fakeValue()}\n`;
    writeFileSync(join(a.dir, ".env"), plain);
    writeFileSync(join(a.dir, ".git", "info", "exclude"), ".env\n"); // add --force must still not take it
    mkdirSync(join(a.dir, "notes"));
    writeFileSync(join(a.dir, "notes", "todo.txt"), "x");
    await a.put(REF_A, fakeValue());
    writeFileSync(join(a.dir, "records", "notes.txt"), "x");
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await unknownOnRemote()).toEqual([]);
    expect(await world.git(world.bare, "grep", "-c", plain.trim(), "vault").catch(() => "no match")).toBe("no match");
    expect(await Bun.file(join(a.dir, ".env")).text()).toBe(plain);
    expect(existsSync(join(a.dir, "notes", "todo.txt"))).toBe(true);
    const count = await commitCount();
    for (let i = 0; i < 2; i++) for (const d of [a, b]) expect(await d.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await commitCount()).toBe(count);
    await a.put(REF_B, fakeValue()); // a later commit too
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await unknownOnRemote()).toEqual([]);
  });

  test("a file that is already tracked leaves the tree with the next commit and stays on disk", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const raw = await rawWriter();
    writeFileSync(join(raw.dir, "README.md"), "hello");
    await raw.commit();
    const b = await world.device("b"); // its clone tracks README.md
    await b.put(REF_B, fakeValue());
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await unknownOnRemote()).toEqual([]);
    expect(await Bun.file(join(b.dir, "README.md")).text()).toBe("hello");
  });

  test("devices with different unknown files stop making commits once they agree", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const raw = await rawWriter();
    writeFileSync(join(raw.dir, "README.md"), "hello");
    await raw.commit();
    const b = await world.device("b"); // tracks README.md, a does not
    writeFileSync(join(a.dir, "local.txt"), "only on a");
    for (let round = 0; round < 2; round++) for (const d of [a, b]) await d.sync.syncNow();
    const count = await commitCount();
    for (let round = 0; round < 3; round++) {
      for (const d of [a, b]) expect(await d.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    }
    expect(await commitCount()).toBe(count);
    expect(await unknownOnRemote()).toEqual([]);
    expect(existsSync(join(b.dir, "README.md"))).toBe(true);
    expect(existsSync(join(a.dir, "local.txt"))).toBe(true);
  });

  test("the reset of a merge that could not be undone leaves unknown files on disk", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.put(REF_A, fakeValue());
    await b.git("add", "--all");
    await b.git("commit", "--quiet", "-m", "sync");
    await b.git("fetch", "--quiet", "origin", "vault");
    await b.git("merge", "--strategy=ours", "--no-ff", "--no-commit", "FETCH_HEAD");
    const rec = (await b.git("ls-tree", "--name-only", "-r", "FETCH_HEAD", "records/")).trim();
    writeFileSync(join(b.dir, rec), await b.git("show", `FETCH_HEAD:${rec}`));
    await b.git("add", "--all", "--force");
    const last = fakeValue();
    await b.put(REF_A, last); // merge --abort now refuses: the folder is reset
    writeFileSync(join(b.dir, ".env"), "KEEP=1\n");
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await Bun.file(join(b.dir, ".env")).text()).toBe("KEEP=1\n");
    expect((await b.secrets()).get(REF_A)?.value).toBe(last);
    expect(await unknownOnRemote()).toEqual([]);
  });
});

describe("no synced before the remote has the write (verification, task 11)", () => {
  test("a write shows pending from the moment it lands until the run confirms the push", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    expect((await a.sync.syncNow()).status).toBe("synced");
    expect(a.sync.state().status).toBe("synced");
    await a.put(REF_B, fakeValue());
    expect(a.sync.state().status).toBe("pending"); // before anyone asks for a run (audit and project files come first)
    let during: string | null = null;
    a.hook.current = async (args) => {
      if (args.includes("push") && during === null) during = a.sync.state().status;
      return null;
    };
    const run = a.sync.syncNow();
    expect(await run).toMatchObject({ status: "synced", problem: null });
    expect(during as string | null).toBe("pending");
    expect(a.sync.state().status).toBe("synced");
  });

  test("a poll with nothing new does not flicker to pending", async () => {
    let fire: (() => void) | null = null;
    const timers = { setTimeout: (fn: () => void) => void (fire = fn), clearTimeout: () => {} };
    const a = await world.device("a", { timers });
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const seen: string[] = [];
    a.hook.current = async () => {
      seen.push(a.sync.state().status);
      return null;
    };
    const stop = a.sync.startPolling();
    const tick = fire as unknown as () => void;
    fire = null;
    tick();
    for (let i = 0; i < 500 && fire === null; i++) await sleep(10); // the poll schedules the next one when its run is over
    stop();
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["synced"]));
  });
});

describe("isAncestor (D76 5)", () => {
  test("a git failure while comparing history is not reported as a rollback", async () => {
    const [a, b] = (await devices(2)) as [Device, Device];
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.put(REF_B, fakeValue());
    await b.sync.syncNow();
    a.hook.current = async (args) => (args.includes("--is-ancestor") ? { code: 124, stdout: "", stderr: "git timed out" } : null);
    const state = await a.sync.syncNow();
    expect(state.problem).not.toBe("rollback");
    expect(state).toMatchObject({ status: "pending", problem: "stuck" });
    a.hook.current = null;
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
  });
});

describe("what the surviving mutants of the verification changed (D76 6)", () => {
  test("locked in the middle of a run: the merge step does not run and nothing is pushed", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.sync.syncNow();
    const before = await world.remoteHead();
    await a.put(REF_A, fakeValue());
    a.hook.current = async (args) => {
      if (args.includes("fetch")) a.locked.current = true;
      return null;
    };
    await a.sync.syncNow();
    expect(await world.remoteHead()).toBe(before);
    expect(pushes(a)).toBe(0);
  });

  test("a write made after the run committed is sent by one more run", async () => {
    const [a] = (await devices(1)) as [Device];
    await a.put(REF_A, fakeValue());
    let late: Promise<unknown> | null = null;
    a.hook.current = async (args) => {
      if (args.includes("push") && late === null) {
        await a.put(REF_B, fakeValue());
        late = a.sync.syncNow();
      }
      return null;
    };
    await a.sync.syncNow();
    await late;
    expect((await remoteFiles()).filter((p) => p.startsWith("records/"))).toHaveLength(2);
    expect(await world.remoteHead()).toBe(await head(a));
  });
});

// Real processes killed with SIGKILL at random moments, git children included: the folders are left with locks, open
// merges and half-made commits. The devices' next runs must repair them on their own and keep every value.
describe("SIGKILL (D76 6)", () => {
  function rng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) % 2147483648;
      return s / 2147483648;
    };
  }

  async function killedRun(d: Device, killAfterMs: number): Promise<void> {
    const keys = JSON.stringify({ record: d.keys.record.toString("hex"), id: d.keys.id.toString("hex"), vaultId: d.keys.vaultId });
    const child = Bun.spawn(["bun", join(import.meta.dir, "helpers", "sync-child.ts"), d.dir, join(world.root, "home")], {
      env: { ...process.env, KR_KEYS: keys },
      stdout: "ignore",
      stderr: "ignore",
      detached: true, // its own process group: the kill takes its git children too, like a power cut
    });
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL"); // only the group of the child this test started
      } catch {
        // already gone
      }
    }, killAfterMs);
    await child.exited;
    clearTimeout(timer);
  }

  posixOnly("random kills during runs on two devices: every value arrives everywhere, no manual repair", async () => {
    mkdirSync(join(world.root, "home", "child-state"), { recursive: true });
    const [a, b] = (await devices(2)) as [Device, Device];
    const random = rng(76);
    const expected: Record<string, string> = {};
    for (let round = 0; round < 14; round++) {
      const d = random() < 0.5 ? a : b;
      const ref = round % 3 === 0 ? REF_A : `keyref://svc/k${round}?mcp=keyref`; // REF_A is edited on both devices
      const value = fakeValue();
      await d.put(ref, value);
      expected[ref] = value;
      await killedRun(d, Math.floor(random() * 400));
    }
    let settled = false;
    for (let i = 0; i < 40 && !settled; i++) {
      const sa = await a.sync.syncNow();
      const sb = await b.sync.syncNow();
      settled = sa.status === "synced" && sb.status === "synced" && (await head(a)) === (await head(b));
      if (!settled) await sleep(250);
    }
    expect(settled).toBe(true);
    for (const d of [a, b]) {
      const secrets = await d.secrets();
      for (const [ref, value] of Object.entries(expected)) {
        const seen = [secrets.get(ref)?.value, ...(secrets.get(ref)?.conflicts.map((c) => c.value) ?? [])];
        expect([ref, seen.includes(value)]).toEqual([ref, true]);
      }
      expect(secrets.get(REF_A)?.value).toBe(expected[REF_A]); // the last edit of the shared key is the current one
      expect(readdirSync(join(d.dir, ".git")).filter((f) => f.endsWith(".lock"))).toEqual([]);
    }
  });
});
