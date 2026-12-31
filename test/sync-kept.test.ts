// D105: records kept aside while an open merge is undone (D76) come back by content against the HEAD they were kept
// from, never by rev alone. A write nobody committed is never lost without a trace: when two differ, one wins and the
// other stays as a conflict entry. Found by the verification's kill tool (seeds 11230 and 11507).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordId } from "../src/store";
import type { Secret } from "../src/types";
import { makeWorld, REF_A, REF_B, type Device, type GitHook, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes (D67)
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

const keptRoot = (d: Device): string => join(d.dir, "..", "sync-kept");
const fileOf = (d: Device, ref: string): string => `${recordId(ref, d.keys)}.json`;
// Every value a record still holds: its own and those kept as conflict entries.
const held = (s: Secret | undefined): string[] => (s === undefined ? [] : [s.value, ...s.conflicts.map((c) => c.value)]);

// What undoOpenMerge leaves when the run died after the reset: the kept copy, and the HEAD it was kept from.
async function keepAside(d: Device, ref: string): Promise<string> {
  const folder = join(keptRoot(d), "1-1");
  mkdirSync(folder, { recursive: true });
  cpSync(join(d.dir, "records", fileOf(d, ref)), join(folder, fileOf(d, ref)));
  writeFileSync(join(folder, "base"), `${(await d.git("rev-parse", "HEAD")).trim()}\n`);
  return folder;
}

// This version opens no merge (D119). What an older one left when it died before its merge commit is the folder this
// one leaves at the same point (merged records written and staged, HEAD the local commit) plus a MERGE_HEAD.
const mergeCommit = (args: readonly string[]): boolean => args[0] === "commit-tree" && args.filter((a) => a === "-p").length === 2;
async function leaveMergeOpen(d: Device): Promise<void> {
  writeFileSync(join(d.dir, ".git", "MERGE_HEAD"), `${(await d.git("rev-parse", "FETCH_HEAD")).trim()}\n`);
}

describe("kept records come back by content, against the HEAD they were kept from (D105)", () => {
  test("11230: a kept write and a later write with the same rev both survive (one wins, the other is a conflict)", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-v1");
    await a.sync.syncNow(); // HEAD holds rev 1
    await a.put(REF_A, "FAKE-kept"); // rev 2, written while the merge was open
    const folder = await keepAside(a, REF_A);
    await a.git("checkout", "--", "records"); // the reset: rev 1 again
    await a.put(REF_A, "FAKE-later"); // rev 2 too, other content
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    const secret = (await a.secrets()).get(REF_A);
    expect(secret?.value).toBe("FAKE-later"); // written last
    expect(held(secret)).toContain("FAKE-kept");
    expect(existsSync(folder)).toBe(false);
  });

  test("11507: an old kept write with a higher rev does not beat a write made after it; it stays as a conflict", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-other");
    await a.sync.syncNow(); // REF_B is not in HEAD
    for (const v of ["FAKE-b1", "FAKE-b2", "FAKE-b3", "FAKE-kept"]) await a.put(REF_B, v); // rev 4
    await keepAside(a, REF_B);
    rmSync(join(a.dir, "records", fileOf(a, REF_B))); // the reset took the file the merge had added
    await a.put(REF_B, "FAKE-later"); // rev 1, written after
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    const secret = (await a.secrets()).get(REF_B);
    expect(secret?.value).toBe("FAKE-later");
    expect(held(secret)).toContain("FAKE-kept");
  });

  test("a kept copy with the content of HEAD adds nothing: the disk keeps what was written after it", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-v1");
    await a.sync.syncNow();
    await keepAside(a, REF_A); // same bytes as HEAD
    await a.put(REF_A, "FAKE-later");
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect((await a.secrets()).get(REF_A)).toMatchObject({ value: "FAKE-later", conflicts: [] });
  });

  test("an old kept folder without a base file is read against the HEAD of now", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-v1");
    await a.sync.syncNow();
    await a.put(REF_A, "FAKE-kept");
    const folder = await keepAside(a, REF_A);
    rmSync(join(folder, "base"));
    await a.git("checkout", "--", "records");
    await a.put(REF_A, "FAKE-later");
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(held((await a.secrets()).get(REF_A)).sort()).toEqual(["FAKE-kept", "FAKE-later"]);
  });
});

// A real open merge that git cannot abort, a write made into it, then a run that dies at one step of the recovery,
// another write, and runs until all is synced. No value of any of those writes may be gone.
describe("a run that dies between the steps of the recovery loses nothing (D105)", () => {
  const FAIL = { code: 128, stdout: "", stderr: "fatal: killed here (test)" };
  const kept = (d: Device): string[] => (existsSync(keptRoot(d)) ? readdirSync(keptRoot(d)) : []);

  async function openMergeWithWrite(): Promise<{ a: Device; b: Device }> {
    const a = await world.device("d0");
    const b = await world.device("d1");
    await a.put(REF_A, "FAKE-a1");
    await a.sync.syncNow();
    await b.sync.syncNow();
    await b.put(REF_A, "FAKE-b1");
    await b.sync.syncNow(); // the remote moves on
    await a.put(REF_B, "FAKE-a-other"); // a local change too: a merge commit, not a fast-forward
    const mergeOpen = (): boolean => existsSync(join(a.dir, ".git", "MERGE_HEAD"));
    a.hook.current = async (args) => (mergeCommit(args) ? FAIL : null); // dies before the merge commit
    expect(await a.sync.syncNow()).toMatchObject({ problem: "stuck" });
    await leaveMergeOpen(a);
    expect(mergeOpen()).toBe(true);
    await a.put(REF_A, "FAKE-u1"); // written into the open merge
    return { a, b };
  }

  // The third item: u1 is already back on disk when u2 is written over it. That is the user's own edit of what they see
  // (the verification counts it as dropped), and since D110 a kept copy is applied once, so u1 does not come back as a conflict.
  const steps: [string, (args: readonly string[], dir: string) => boolean, boolean][] = [
    ["after keeping, before the reset", (args) => args[0] === "reset" && args.includes("--hard"), false],
    ["after the reset, before the records are back", (args) => args[0] === "cat-file" && args[1] === "blob", false],
    ["after the records are back, before the commit", (args, dir) => args[0] === "commit-tree" && !existsSync(join(dir, ".git", "MERGE_HEAD")), true],
  ];
  for (const [step, dies, u1Back] of steps) {
    test(`dies ${step}`, async () => {
      const { a, b } = await openMergeWithWrite();
      let died = false;
      const hook: GitHook = async (args) => {
        if (args[0] === "merge" && args[1] === "--abort") return FAIL; // git will not undo it: the keep path
        if (!died && dies(args, a.dir)) {
          died = true;
          return FAIL;
        }
        return null;
      };
      a.hook.current = hook;
      expect(await a.sync.syncNow()).toMatchObject({ problem: "stuck" });
      expect(died).toBe(true);
      const cur = (await a.secrets()).get(REF_A);
      if (u1Back) expect(cur?.value).toBe("FAKE-u1");
      await a.put(REF_A, "FAKE-u2", { conflicts: cur?.conflicts ?? [] }); // written after the run died, as the app does: over what it sees
      for (let i = 0; i < 3; i++) await a.sync.syncNow();
      expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
      await b.sync.syncNow();
      const mustHold = u1Back ? ["FAKE-b1", "FAKE-u2"] : ["FAKE-b1", "FAKE-u1", "FAKE-u2"];
      for (const d of [a, b]) expect(held((await d.secrets()).get(REF_A))).toEqual(expect.arrayContaining(mustHold));
      expect((await a.secrets()).get(REF_A)?.value).toBe("FAKE-u2"); // the last write wins
      expect(kept(a)).toEqual([]);
    });
  }

  test("dies after the commit, before the kept folder goes: the next run brings it back again without a change", async () => {
    const { a, b } = await openMergeWithWrite();
    let copy: string | null = null;
    a.hook.current = async (args) => {
      if (args[0] === "merge" && args[1] === "--abort") return FAIL;
      if (copy === null && args[0] === "cat-file" && args[1] === "blob" && kept(a).length > 0) {
        copy = join(world.root, "kept-copy");
        cpSync(keptRoot(a), copy, { recursive: true }); // what is there when the run would die after its commit
      }
      return null;
    };
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(copy).not.toBeNull();
    cpSync(copy as unknown as string, keptRoot(a), { recursive: true });
    const before = (await a.secrets()).get(REF_A);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect((await a.secrets()).get(REF_A)).toEqual(before);
    expect(kept(a)).toEqual([]);
    await b.sync.syncNow();
    expect(held((await b.secrets()).get(REF_A))).toEqual(expect.arrayContaining(["FAKE-b1", "FAKE-u1"]));
  });

  test("what the merge itself wrote (the remote's file) is not kept: no conflict comes from it", async () => {
    const a = await world.device("d0");
    const b = await world.device("d1");
    await a.put(REF_A, "FAKE-a1");
    await a.sync.syncNow();
    await b.sync.syncNow();
    await b.put(REF_A, "FAKE-b1");
    await b.sync.syncNow();
    await a.put(REF_B, "FAKE-a-other");
    const mergeOpen = (): boolean => existsSync(join(a.dir, ".git", "MERGE_HEAD"));
    a.hook.current = async (args) => (mergeCommit(args) ? FAIL : null);
    expect(await a.sync.syncNow()).toMatchObject({ problem: "stuck" }); // the merge wrote b1, then the run died
    await leaveMergeOpen(a);
    expect(mergeOpen()).toBe(true);
    a.hook.current = async (args) => (args[0] === "merge" && args[1] === "--abort" ? FAIL : null);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect((await a.secrets()).get(REF_A)).toMatchObject({ value: "FAKE-b1", conflicts: [] });
    expect(kept(a)).toEqual([]);
  });
});

// D110 (security review P1): a kept copy that is back goes once, file by file, and is never applied again; one that cannot be
// read (or whose record on disk cannot be read) is set aside with its base, never applied, and shown as corrupt.
describe("a kept copy is applied once; one that cannot be read is set aside and shown (D110)", () => {
  const entries = (folder: string): string[] => (existsSync(folder) ? readdirSync(folder).sort() : []);

  test("security review probe: a record deleted or edited after its kept copy came back stays so, beside a corrupt copy", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-v1");
    await a.sync.syncNow();
    await a.put(REF_A, "FAKE-kept");
    const folder = await keepAside(a, REF_A);
    writeFileSync(join(folder, fileOf(a, REF_B)), "{not a record");
    await a.git("checkout", "--", "records");

    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: "corrupt" });
    expect((await a.secrets()).get(REF_A)?.value).toBe("FAKE-kept");
    expect(entries(folder).some((n) => n.startsWith(fileOf(a, REF_A)))).toBe(false); // back: gone file by file
    expect(entries(folder)).toContain("base"); // stays with the copy nobody could read
    expect(entries(folder).some((n) => n.startsWith(fileOf(a, REF_B)))).toBe(true);

    await a.put(REF_A, "FAKE-kept", { deleted: true });
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: "corrupt" }); // still shown
    expect((await a.secrets()).get(REF_A)?.deleted).toBe(true);

    await a.put(REF_A, "FAKE-new");
    await a.sync.syncNow();
    await a.sync.syncNow();
    expect((await a.secrets()).get(REF_A)).toMatchObject({ value: "FAKE-new", conflicts: [] });
    expect(existsSync(join(a.dir, "records", fileOf(a, REF_B)))).toBe(false); // the corrupt copy was never applied
  });

  test("dies after the commit, before the files go: a delete made then is not undone by the next run", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-v1");
    await a.sync.syncNow();
    await a.put(REF_A, "FAKE-kept");
    await keepAside(a, REF_A);
    await a.git("checkout", "--", "records");
    const copy = join(world.root, "kept-at-commit");
    a.hook.current = async (args) => {
      if (args[0] === "commit-tree" && !existsSync(copy)) cpSync(keptRoot(a), copy, { recursive: true }); // what a run dying after its commit leaves
      return null;
    };
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect((await a.secrets()).get(REF_A)?.value).toBe("FAKE-kept");
    a.hook.current = async () => null;
    cpSync(copy, keptRoot(a), { recursive: true });
    await a.put(REF_A, "FAKE-kept", { deleted: true }); // the user deletes it before the next run
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect((await a.secrets()).get(REF_A)?.deleted).toBe(true);
    expect(readdirSync(keptRoot(a))).toEqual([]);
  });

  test("a record on disk that cannot be read: its kept copy is set aside with its base, never applied, and shown", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, "FAKE-v1");
    await a.sync.syncNow();
    await a.put(REF_A, "FAKE-kept");
    const folder = await keepAside(a, REF_A);
    const onDisk = join(a.dir, "records", fileOf(a, REF_A));
    writeFileSync(onDisk, "{broken on disk");
    for (let i = 0; i < 2; i++) {
      expect(await a.sync.syncNow()).toMatchObject({ problem: "corrupt" });
      expect(entries(folder)).toContain("base");
      expect(entries(folder).some((n) => n.startsWith(fileOf(a, REF_A)))).toBe(true); // not removed
    }
    expect(entries(folder)).not.toContain(fileOf(a, REF_A)); // set aside: not a name restoreKept applies again
  });
});
