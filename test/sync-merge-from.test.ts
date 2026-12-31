// What a restore does with the vault (design 4.2 and 5.9): planFrom shows it, mergeFrom does it, and neither sends anything.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { recordId, openRecordText } from "../src/store";
import type { Secret } from "../src/types";
import { fakeValue, makeWorld, REF_A, REF_B, REF_C, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
let world: World;
let a: Device; // restores
let b: Device; // made the backup
beforeEach(async () => {
  world = await makeWorld();
  a = await world.device("a");
  b = await world.device("b");
});
afterEach(() => world.dispose());

const NONE = { revive: [], keepLocalDeletes: true } as const;
const syncAll = async (): Promise<void> => {
  for (const dev of [a, b, a]) expect(await dev.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
};
// The commit a backup of b would hold, brought into the folder of a the way a restore does: from a file, not over a network.
async function backupOfB(): Promise<string> {
  await b.git("add", "--all");
  await b.git("commit", "--quiet", "--allow-empty", "-m", "sync");
  const file = join(world.root, "b.bundle");
  await b.git("bundle", "create", "--quiet", file, "HEAD", "refs/heads/vault");
  await a.git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, "refs/heads/vault:refs/keyref/restore/t");
  return (await a.git("rev-parse", "refs/keyref/restore/t")).trim();
}
const revOf = (dev: Device, ref: string): number => {
  const id = recordId(ref, dev.keys);
  return openRecordText(readFileSync(join(dev.dir, "records", `${id}.json`), "utf8"), id, dev.keys)?.rev ?? 0;
};
const change = async (dev: Device, ref: string, over: Partial<Secret>): Promise<void> => {
  const now = (await dev.secrets()).get(ref) as Secret;
  await dev.put(ref, over.value ?? now.value, { ...over, createdAt: now.createdAt });
};
const files = (dev: Device): Promise<string> => dev.git("ls-tree", "-r", "HEAD");

describe("TC-023 a key deleted here stays deleted, and the other computer accepts it", () => {
  // The backup's rev against the one here (n), and the rev that must come out.
  test.each([
    ["n-1", 1, 0],
    ["n", 2, 1],
    ["n+1", 3, 2],
  ] as const)("the backup has rev %s", async (_name, editsThere, above) => {
    await a.put(REF_A, fakeValue());
    await syncAll();
    await a.put(REF_A, fakeValue()); // two writes here: the deletion below is two above the common one
    await change(a, REF_A, { deleted: true });
    for (let i = 0; i < editsThere; i++) await change(b, REF_A, { description: `note ${i}` });
    const n = revOf(a, REF_A);
    expect(revOf(b, REF_A) - n).toBe(editsThere - 2);
    const deleted = (await a.secrets()).get(REF_A);
    const commit = await backupOfB();
    const sent = a.network().length;

    expect((await a.sync.mergeFrom(commit, NONE)).problem).toBeNull();

    expect(a.network().length).toBe(sent);
    expect(revOf(a, REF_A)).toBe(n + above);
    expect((await a.secrets()).get(REF_A)).toEqual(deleted as Secret); // the same deletion: no value, no conflict from the backup
    for (const dev of [a, b, a, b]) expect((await dev.sync.syncNow()).problem).toBeNull(); // no rollback
    for (const dev of [a, b]) expect((await dev.secrets()).get(REF_A)?.deleted).toBe(true);
  });

  test("a key that was chosen comes back with the backup's value, above both revs, on both computers", async () => {
    const value = fakeValue();
    await a.put(REF_A, value);
    await syncAll();
    await change(a, REF_A, { deleted: true });
    const n = revOf(a, REF_A);
    const commit = await backupOfB();
    expect((await a.sync.mergeFrom(commit, { ...NONE, revive: [REF_A] })).problem).toBeNull();
    expect((await a.secrets()).get(REF_A)).toMatchObject({ value, deleted: false });
    expect(revOf(a, REF_A)).toBe(n + 1);
    for (const dev of [a, b, a]) expect((await dev.sync.syncNow()).problem).toBeNull();
    expect((await b.secrets()).get(REF_A)).toMatchObject({ value, deleted: false });
  });

  test("chosen from a backup that is an ancestor: brought back, though there is nothing to merge", async () => {
    const value = fakeValue();
    await a.put(REF_A, value);
    await syncAll();
    const old = (await a.git("rev-parse", "HEAD")).trim();
    await change(a, REF_A, { deleted: true });
    await a.sync.syncNow();
    const before = (await a.git("rev-parse", "HEAD")).trim();
    expect(await a.sync.mergeFrom(old, NONE)).toEqual({ head: before, problem: null }); // nothing chosen: nothing happens
    const done = await a.sync.mergeFrom(old, { ...NONE, revive: [REF_A] });
    expect((await a.secrets()).get(REF_A)).toMatchObject({ value, deleted: false });
    expect((await a.git("rev-parse", `${done.head}^`)).trim()).toBe(before);
  });
});

test("TC-024 the six groups, and nothing is written", async () => {
  const ref = (name: string): string => `keyref://svc/${name}?mcp=keyref`;
  for (const name of ["changed", "conflict", "gone-here", "gone-there", "same"]) await a.put(ref(name), fakeValue());
  await syncAll();
  await b.put(ref("new"), fakeValue());
  await change(b, ref("changed"), { value: fakeValue() });
  for (const dev of [a, b]) await change(dev, ref("conflict"), { value: fakeValue() });
  await change(a, ref("gone-here"), { deleted: true });
  await change(b, ref("gone-there"), { deleted: true });
  await a.put(ref("only-here"), fakeValue());
  const commit = await backupOfB();
  await a.git("add", "--all");
  await a.git("commit", "--quiet", "-m", "sync");
  const before = [await files(a), await a.git("rev-parse", "HEAD"), await a.git("status", "--porcelain")];

  const plan = await a.sync.planFrom(commit);

  expect(plan).toEqual({
    add: [ref("new")],
    change: [ref("changed")],
    conflict: [ref("conflict")],
    deletedHere: [ref("gone-here")],
    remove: [ref("gone-there")],
    same: [ref("only-here"), ref("same")].sort(),
  });
  expect([await files(a), await a.git("rev-parse", "HEAD"), await a.git("status", "--porcelain")]).toEqual(before);
});

test("the merge sends nothing, reads no FETCH_HEAD and leaves the state of the sync alone", async () => {
  await a.put(REF_A, fakeValue());
  await syncAll();
  await a.put(REF_B, fakeValue());
  const theirs = await b.put(REF_C, fakeValue());
  const commit = await backupOfB();
  const fetchHead = join(a.dir, ".git", "FETCH_HEAD");
  const [state, asked, sent, head] = [a.sync.state().lastSeenRemote, a.gh.calls.length, a.network().length, readFileSync(fetchHead, "utf8")];

  const done = await a.sync.mergeFrom(commit, NONE);

  expect(done.head).toBe((await a.git("rev-parse", "HEAD")).trim());
  expect((await a.git("rev-list", "--parents", "-n", "1", done.head)).trim().split(" ")).toContain(commit);
  expect((await a.secrets()).get(REF_C)?.value).toBe(theirs.value);
  expect((await a.secrets()).has(REF_B)).toBe(true); // what was not committed yet went in first
  expect([a.sync.state().lastSeenRemote, a.gh.calls.length, a.network().length, readFileSync(fetchHead, "utf8")]).toEqual([state, asked, sent, head]);
  expect(await a.git("status", "--porcelain")).toBe("");
  for (const dev of [a, b, a]) expect((await dev.sync.syncNow()).problem).toBeNull(); // no rollback afterwards
});

describe("TC-106 what is refused, with the vault as it was", () => {
  const unchanged = async (work: () => Promise<unknown>): Promise<void> => {
    const before = [await files(a), await a.git("rev-parse", "HEAD")];
    await expect(work()).rejects.toMatchObject({ code: "integrity" });
    expect([await files(a), await a.git("rev-parse", "HEAD")]).toEqual(before);
  };
  test.each(["FETCH_HEAD", "HEAD", "refs/heads/vault", "", "--all", "abc123"])("a name instead of a commit number: %s", async (name) => {
    await a.put(REF_A, fakeValue());
    await syncAll();
    await unchanged(() => a.sync.mergeFrom(name, NONE));
    await unchanged(() => a.sync.planFrom(name));
  });

  test("another vault, a commit that is not here, a history with nothing in common", async () => {
    await a.put(REF_A, fakeValue());
    await syncAll();
    const other = await makeWorld();
    const same = await makeWorld({ keys: world.keys, vaultId: world.vaultId });
    try {
      for (const from of [other, same]) {
        const dev = await from.device("x");
        await a.git("fetch", "--quiet", "--no-write-fetch-head", dev.dir, "refs/heads/vault:refs/keyref/restore/x");
        const commit = (await a.git("rev-parse", "refs/keyref/restore/x")).trim();
        await unchanged(() => a.sync.mergeFrom(commit, NONE));
        await unchanged(() => a.sync.planFrom(commit));
        await a.git("update-ref", "-d", "refs/keyref/restore/x");
      }
      await unchanged(() => a.sync.mergeFrom("0123456789".repeat(4), NONE));
    } finally {
      await Promise.all([other.dispose(), same.dispose()]);
    }
  });

  test("locked: nothing is read or written", async () => {
    const head = (await a.git("rev-parse", "HEAD")).trim();
    a.locked.current = true;
    await expect(a.sync.mergeFrom(head, NONE)).rejects.toMatchObject({ code: "locked" });
    await expect(a.sync.planFrom(head)).rejects.toMatchObject({ code: "locked" });
    expect(existsSync(join(a.dir, "records"))).toBe(false);
  });
});
