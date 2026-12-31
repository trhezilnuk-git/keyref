// Getting keys back from a backup file (design 5.9): on a computer without a vault, and on one that has changed since. The real
// core, sync and git; only the first setup from a bundle is a stand-in (test/helpers/bundle-setup.ts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { openRecordText, recordId } from "../src/store";
import type { Secret } from "../src/types";
import { makeBackupWorld, ref, type BackupWorld, type Computer } from "./helpers/backup-world";
import { fakeValue, makeFixture, PASSWORD, type Fixture } from "./helpers/core-fixture";

setDefaultTimeout(60_000);
let fx: Fixture & { dispose(): void };
let world: BackupWorld;
let a: Computer;
let usb: string;
beforeAll(async () => void (fx = await makeFixture()));
afterAll(() => fx.dispose());
beforeEach(async () => {
  world = await makeBackupWorld(fx);
  usb = join(world.root, "Volumes", "USB");
  await fsp.mkdir(usb, { recursive: true });
  world.places.push({ name: "USB", path: usb, freeBytes: 1 });
  a = await world.computer("a");
});
afterEach(() => world.dispose());

async function backupOf(c: Computer): Promise<string> {
  await c.backup.setFolder(usb, false);
  c.clock.advance(1000);
  return join(usb, "keyref-backup", (await c.backup.now()).file);
}
const head = async (c: Computer): Promise<string> => (await c.git("rev-parse", "HEAD")).trim();
const temps = (c: Computer): string[] => readdirSync(c.home).filter((n) => n.startsWith(".restore-"));
const refs = async (c: Computer): Promise<string> => (await c.git("for-each-ref", "--format=%(refname)", "refs/keyref")).trim();
const revOf = (c: Computer, at: string): number => {
  const id = recordId(at, fx.keys);
  return openRecordText(readFileSync(join(c.dir, "records", `${id}.json`), "utf8"), id, fx.keys)?.rev ?? 0;
};
const shown = (s: Map<string, Secret>): unknown => [...s.values()].sort((x, y) => (x.ref < y.ref ? -1 : 1));

describe("TC-044 a computer without a vault", () => {
  const NEW_PASSWORD = "another horse battery staple";
  const empty = (): Promise<Computer> => world.computer("new", { empty: true });

  test("the same names, values, number and deleted keys as on the computer the backup is of, without a network command", async () => {
    for (let i = 0; i < 5; i++) await a.put(ref(`k${i}`), fakeValue(), { description: `note ${i}`, envName: i === 1 ? "API_KEY" : null, exposed: i === 2 });
    await a.sync.syncNow();
    await a.change(ref("k1"), { value: fakeValue() });
    await a.change(ref("k3"), { deleted: true });
    await a.change(ref("k4"), { conflicts: [{ value: fakeValue(), updatedAt: "2026-12-25T00:00:00.000Z", deviceId: "other" }] });
    const file = await backupOf(a);
    const n = await empty();
    expect((await n.restore.files()).map((f) => [f.path, f.disk, f.thisComputer])).toEqual([[file, "USB", false]]);

    const seen = await n.restore.previewEmpty(file, fx.initialKey);
    expect(seen).toMatchObject({ createdAt: "2026-12-30T06:00:01.000Z", keys: 4, unreadable: 0 });
    expect(readdirSync(n.home).filter((f) => !f.startsWith(".restore-"))).toEqual([]);
    await n.restore.applyEmpty(seen.token, fx.initialKey, NEW_PASSWORD);

    expect(shown(await n.secrets())).toEqual(shown(await a.secrets()));
    await n.core.unlock(NEW_PASSWORD);
    expect(n.core.list().map((s) => s.name).sort()).toEqual(["k0", "k1", "k2", "k4"]);
    const id = n.core.list().find((s) => s.name === "k1")?.id as string;
    expect(await n.core.reveal(id, NEW_PASSWORD)).toBe((await a.secrets()).get(ref("k1"))?.value as string);
    expect(existsSync(join(n.home, "remote.json"))).toBe(false);
    expect(temps(n)).toEqual([]);
    expect(n.calls.map((c) => c.join(" ")).filter((c) => /https?:|ssh:|push|ls-remote/.test(c))).toEqual([]);
    await expect(n.restore.previewEmpty(file, fx.initialKey)).rejects.toMatchObject({ code: "conflict" });
  });

  test("a wrong initial key, and one that is no key: nothing is made", async () => {
    const other = await makeFixture();
    try {
      const file = await backupOf(a);
      const n = await empty();
      for (const key of [other.initialKey, "not a key"]) await expect(n.restore.previewEmpty(file, key)).rejects.toMatchObject({ code: "wrong_initial_key" });
      const { token } = await n.restore.previewEmpty(file, fx.initialKey);
      await expect(n.restore.applyEmpty("0".repeat(64), fx.initialKey, NEW_PASSWORD)).rejects.toMatchObject({ code: "not_found" });
      n.free.bytes = 10;
      await expect(n.restore.applyEmpty(token, fx.initialKey, NEW_PASSWORD)).rejects.toMatchObject({ code: "unavailable", reason: "no-space" });
      expect(readdirSync(n.home).filter((f) => !f.startsWith(".restore-"))).toEqual([]);
      await n.restore.forget();
      expect(readdirSync(n.home)).toEqual([]);
    } finally {
      other.dispose();
    }
  });

  test("TC-109 a link in the bundle does not become a link", async () => {
    await a.put(ref("k"), fakeValue());
    await a.sync.syncNow();
    const victim = join(world.root, "victim");
    writeFileSync(victim, "mine");
    await fsp.symlink(victim, join(a.dir, "evil"));
    const id = (await a.git("hash-object", "-w", "--no-filters", "vault.json")).trim();
    await a.git("update-index", "--add", "--cacheinfo", `120000,${id},evil`);
    await a.git("update-index", "--add", "--cacheinfo", `120000,${id},records/${"a".repeat(64)}.json`);
    const tree = (await a.git("write-tree")).trim();
    const commit = (await a.git("commit-tree", tree, "-p", "HEAD", "-m", "sync")).trim();
    await a.git("update-ref", "refs/heads/vault", commit);
    const { writeBackupFile } = await import("../src/backup-file");
    const { createLocalGit } = await import("../src/git-tools");
    const file = join(usb, "evil.krbak");
    await writeBackupFile({ git: createLocalGit(), home: a.home, vaultDir: a.dir, keys: fx.keys, head: commit, at: new Date(), target: file });
    const n = await empty();
    const seen = await n.restore.previewEmpty(file, fx.initialKey);
    expect(seen.keys).toBe(1);
    await n.restore.applyEmpty(seen.token, fx.initialKey, NEW_PASSWORD);
    for (const path of ["evil", join("records", `${"a".repeat(64)}.json`)]) expect(lstatSync(join(n.dir, path)).isSymbolicLink()).toBe(false);
    expect(readFileSync(victim, "utf8")).toBe("mine");
  });
});

describe("TC-044 the preview on a computer that is in use", () => {
  test("shows every group and changes nothing", async () => {
    for (const name of ["changed", "conflict", "gone-here", "gone-there", "same"]) await a.put(ref(name), fakeValue());
    await a.sync.syncNow();
    const b = await world.computer("b", { from: a });
    await b.put(ref("new"), fakeValue());
    await b.change(ref("changed"), { value: fakeValue() });
    for (const c of [a, b]) await c.change(ref("conflict"), { value: fakeValue() });
    const deleted = await a.change(ref("gone-here"), { deleted: true });
    await b.change(ref("gone-there"), { deleted: true });
    const file = await backupOf(b);
    await a.sync.syncNow();
    const before = [a.files(), await head(a), await a.git("status", "--porcelain"), await refs(a)];

    const seen = await a.restore.preview(file);

    expect(seen).toEqual({
      token: expect.stringMatching(/^[0-9a-f]{64}$/),
      createdAt: "2026-12-30T06:00:01.000Z",
      relation: "diverged",
      add: [ref("new")],
      change: [ref("changed")],
      conflict: [ref("conflict")],
      deletedHere: [{ ref: ref("gone-here"), deletedAt: deleted.updatedAt }],
      remove: [ref("gone-there")],
      same: 1,
    });
    expect([a.files(), await head(a), await a.git("status", "--porcelain"), await refs(a)]).toEqual(before);
    expect(existsSync(join(a.home, "restore-kept"))).toBe(false);
  });

  test("the relation: same, older, newer", async () => {
    await a.put(ref("k"), fakeValue());
    const file = await backupOf(a);
    expect((await a.restore.preview(file)).relation).toBe("same");
    const b = await world.computer("b", { from: a });
    await b.sync.syncNow();
    await b.put(ref("later"), fakeValue());
    await b.sync.syncNow();
    expect((await b.restore.preview(file)).relation).toBe("older");
    expect((await a.restore.preview(await backupOf(b))).relation).toBe("newer");
  });

  test("the files that are found: this vault's of every computer, not another vault's", async () => {
    const mine = await backupOf(a);
    const b = await world.computer("b", { from: a });
    b.clock.advance(60_000);
    const theirs = await backupOf(b);
    writeFileSync(join(usb, "keyref-backup", "keyref-backup-00000000-11111111-20200101-000000Z.krbak"), "x");
    expect((await a.restore.files()).map((f) => [f.path, f.thisComputer])).toEqual([[theirs, false], [mine, true]]);
  });
});

describe("TC-045 applying it", () => {
  test("a backup of before: what was deleted stays deleted, what is chosen comes back, what is newer here stays", async () => {
    for (const name of ["stay", "back", "edited"]) await a.put(ref(name), fakeValue());
    const old = await a.secrets();
    const file = await backupOf(a);
    for (const name of ["stay", "back"]) await a.change(ref(name), { deleted: true });
    const edited = await a.change(ref("edited"), { value: fakeValue() });
    const seen = await a.restore.preview(file);
    expect(seen.relation).toBe("older");

    const done = await a.restore.apply(seen.token, [ref("back"), ref("never-seen")]);

    expect(done).toMatchObject({ added: 0, changed: 0, conflicts: 0, revived: 1, removed: 0, problem: null });
    const now = await a.secrets();
    expect(now.get(ref("stay"))?.deleted).toBe(true);
    expect(now.get(ref("back"))).toMatchObject({ value: old.get(ref("back"))?.value as string, deleted: false });
    expect(now.get(ref("edited"))?.value).toBe(edited.value);
    expect(a.core.list().map((s) => s.name).sort()).toEqual(["back", "edited"]); // the screen shows it at once
    // what the vault was before is kept, and it can be restored from in the same way
    expect(await fsp.readdir(join(a.home, "restore-kept"))).toEqual(["before-20261230-060001Z.krbak"]);
    expect(done.keptAt).toBe(join(a.home, "restore-kept", "before-20261230-060001Z.krbak"));
    expect((await a.restore.preview(done.keptAt)).relation).toBe("older");
  });

  test("another computer's backup: both values of a conflict stay, new keys come, the kept copies are three", async () => {
    await a.put(ref("both"), fakeValue());
    await a.put(ref("gone-there"), fakeValue());
    await a.sync.syncNow();
    const b = await world.computer("b", { from: a });
    const [here, there] = [await a.change(ref("both"), { value: fakeValue() }), await b.change(ref("both"), { value: fakeValue() })];
    const fresh = await b.put(ref("new"), fakeValue());
    await b.change(ref("gone-there"), { deleted: true });
    const file = await backupOf(b);
    const done = await a.restore.apply((await a.restore.preview(file)).token, []);
    expect(done).toMatchObject({ added: 1, changed: 0, conflicts: 1, revived: 0, removed: 1, problem: null });
    const now = await a.secrets();
    const both = now.get(ref("both")) as Secret;
    expect([both.value, ...both.conflicts.map((c) => c.value)].sort()).toEqual([here.value, there.value].sort());
    expect(now.get(ref("new"))?.value).toBe(fresh.value);
    expect(now.get(ref("gone-there"))?.deleted).toBe(true);
    for (let i = 0; i < 4; i++) {
      a.clock.advance(60_000);
      await a.restore.apply((await a.restore.preview(file)).token, []);
    }
    expect(await fsp.readdir(join(a.home, "restore-kept"))).toHaveLength(3);
    expect([temps(a), await refs(a), existsSync(join(a.home, "restore-pending.json"))]).toEqual([[], "", false]);
  });

  test("a newer backup is taken as it is: the same commit", async () => {
    await a.put(ref("k"), fakeValue());
    await a.sync.syncNow();
    const b = await world.computer("b", { from: a });
    await b.put(ref("new"), fakeValue());
    await a.restore.apply((await a.restore.preview(await backupOf(b))).token, []);
    expect(await head(a)).toBe(await head(b));
    expect(shown(await a.secrets())).toEqual(shown(await b.secrets()));
  });

  // The backup's rev against the deletion here: below, the same, above (r2-m.ts of the security check).
  test.each([[1], [2], [3]])("a key deleted here and edited %i time(s) there stays deleted, above both revs", async (edits) => {
    await a.put(ref("k"), fakeValue());
    await a.sync.syncNow();
    const b = await world.computer("b", { from: a });
    await a.put(ref("k"), fakeValue());
    await a.change(ref("k"), { deleted: true });
    for (let i = 0; i < edits; i++) await b.change(ref("k"), { description: `note ${i}` });
    const [mine, theirs] = [revOf(a, ref("k")), revOf(b, ref("k"))];
    await a.restore.apply((await a.restore.preview(await backupOf(b))).token, []);
    expect((await a.secrets()).get(ref("k"))?.deleted).toBe(true);
    expect(revOf(a, ref("k"))).toBe(theirs < mine ? mine : theirs + 1);
    // the other computer takes it, and says nothing about a rollback: here through a backup the other way round
    const back = await b.restore.apply((await b.restore.preview(await backupOf(a))).token, []);
    expect(back.problem).toBeNull();
    expect((await b.secrets()).get(ref("k"))?.deleted).toBe(true);
  });
});

describe("TC-048 the preview is used once and does not outlive a lock or ten minutes", () => {
  test("locked after the preview", async () => {
    await a.put(ref("k"), fakeValue());
    const seen = await a.restore.preview(await backupOf(a));
    expect(temps(a)).toHaveLength(1);
    a.core.lock();
    await a.core.enqueue(async () => {}, { vault: false });
    expect(temps(a)).toEqual([]);
    await expect(a.restore.apply(seen.token, [])).rejects.toMatchObject({ code: "locked" });
    await a.core.unlock(PASSWORD);
    await expect(a.restore.apply(seen.token, [])).rejects.toMatchObject({ code: "not_found" });
  });
  test("locked while the file is looked at: no preview comes out and nothing stays", async () => {
    const file = await backupOf(a);
    a.hook.current = async (args) => {
      if (args[0] === "init") a.core.lock();
      return null;
    };
    await expect(a.restore.preview(file)).rejects.toMatchObject({ code: "locked" });
    await a.core.enqueue(async () => {}, { vault: false });
    expect(temps(a)).toEqual([]);
  });
  test("a second use, another preview, eleven minutes", async () => {
    const file = await backupOf(a);
    const first = await a.restore.preview(file);
    const second = await a.restore.preview(file);
    expect(temps(a)).toHaveLength(1);
    await expect(a.restore.apply(first.token, [])).rejects.toMatchObject({ code: "not_found" });
    await a.restore.apply(second.token, []);
    await expect(a.restore.apply(second.token, [])).rejects.toMatchObject({ code: "not_found" });
    const third = await a.restore.preview(file);
    a.clock.advance(10 * 60_000 + 1);
    await expect(a.restore.apply(third.token, [])).rejects.toMatchObject({ code: "not_found" });
    expect(temps(a)).toEqual([]);
  });
  test("the file may go or change after the preview: what was checked is what is used", async () => {
    await a.put(ref("k"), fakeValue());
    const file = await backupOf(a);
    await a.change(ref("k"), { deleted: true });
    const seen = await a.restore.preview(file);
    writeFileSync(file, "something else");
    await a.restore.apply(seen.token, [ref("k")]);
    expect((await a.secrets()).get(ref("k"))?.deleted).toBe(false);
  });
});

test("TC-050 FETCH_HEAD of the sync is not touched, and a sync that runs at the same time ends well", async () => {
  await a.put(ref("k"), fakeValue());
  await a.sync.syncNow();
  const b = await world.computer("b", { from: a });
  await b.put(ref("new"), fakeValue());
  const file = await backupOf(b);
  const fetchHead = join(a.dir, ".git", "FETCH_HEAD");
  writeFileSync(fetchHead, "of the sync\n");
  const { token } = await a.restore.preview(file);
  const [done, state] = await Promise.all([a.restore.apply(token, []), a.sync.syncNow()]);
  expect(done.added).toBe(1);
  expect(state.problem).toBeNull();
  expect((await a.sync.syncNow()).problem).toBeNull();
  expect(readFileSync(fetchHead, "utf8")).toBe("of the sync\n");
  expect(await a.git("status", "--porcelain")).toBe("");
});
