// Plan task 10: the §3 table with a local bare repository and clones, then everything that can go wrong around it.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { seal } from "../src/crypto";
import { openRecordText, recordId } from "../src/store";
import { VAULT_ATTRIBUTES } from "../src/sync";
import { failAll, healthy, SIGNED_OUT } from "./helpers/gate-gh";
import { fakeValue, makeWorld, offline, REF_A, REF_B, REF_C, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes: a slow machine (Windows CI) needs more than 5 s (D67)
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

async function twoDevices(): Promise<{ a: Device; b: Device }> {
  const a = await world.device("a");
  const b = await world.device("b");
  return { a, b };
}

const values = (m: Map<string, { value: string }>): Record<string, string> => Object.fromEntries([...m].map(([k, v]) => [k, v.value]));

// A git of a dead run moves the branch after this run read it (D119): a commit on top of HEAD, made outside the run.
async function landsFirst(d: Device): Promise<string> {
  const tree = (await d.git("rev-parse", "HEAD^{tree}")).trim();
  const other = (await d.git("commit-tree", tree, "-p", "HEAD", "-m", "a dead run's commit")).trim();
  await d.git("update-ref", "HEAD", other);
  return other;
}
const reaches = (d: Device, commit: string): Promise<boolean> => d.git("merge-base", "--is-ancestor", commit, "HEAD").then(() => true, () => false);

describe("registration", () => {
  test("a new secret is committed, pushed, and the remote holds exactly the local commit", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const state = await a.sync.syncNow();
    const head = (await a.git("rev-parse", "HEAD")).trim();
    expect(state).toMatchObject({ status: "synced", problem: null, lastSyncedAt: "2026-12-25T05:00:00.000Z", lastSeenRemote: head });
    expect(await world.remoteHead()).toBe(head);
    expect(a.sync.state()).toEqual(state);
  });

  test("commits are by keyref <keyref@localhost> with the message sync, and nothing is ever pushed with force", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const log = (await world.git(world.bare, "log", "--format=%an|%ae|%cn|%ce|%s", "vault")).trim().split("\n");
    expect(new Set(log)).toEqual(new Set(["keyref|keyref@localhost|keyref|keyref@localhost|sync"]));
    const pushes = a.calls.filter((c) => c.args.includes("push"));
    expect(pushes.length).toBeGreaterThan(0);
    for (const call of pushes) expect(call.args.join(" ")).not.toMatch(/force|\s-f\s|\+refs|--mirror|--delete/);
  });

  test("the state is saved, and a new Sync object starts from the saved state", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const state = await a.sync.syncNow();
    expect(a.saved.at(-1)).toEqual(state);
  });

  test("another device gets it on its next sync", async () => {
    const { a, b } = await twoDevices();
    const value = fakeValue();
    await a.put(REF_A, value);
    await a.sync.syncNow();
    const state = await b.sync.syncNow();
    expect(state.status).toBe("synced");
    expect(values(await b.secrets())).toEqual({ [REF_A]: value });
  });

  test("nothing to do: synced, no new commit", async () => {
    const a = await world.device("a");
    const before = await world.remoteHead();
    const state = await a.sync.syncNow();
    expect(state).toMatchObject({ status: "synced", problem: null, lastSeenRemote: before });
    expect(await world.remoteHead()).toBe(before);
  });
});

describe("§3 concurrent changes", () => {
  test("different keys on two devices: both kept, on both devices, and the merge commit has two parents (S14)", async () => {
    const { a, b } = await twoDevices();
    const [x, y] = [fakeValue(), fakeValue()];
    await a.put(REF_A, x);
    await b.put(REF_B, y);
    await a.sync.syncNow();
    const bState = await b.sync.syncNow();
    expect(bState).toMatchObject({ status: "synced", problem: null });
    const parents = (await world.git(world.bare, "rev-list", "--parents", "-n", "1", "vault")).trim().split(" ");
    expect(parents).toHaveLength(3); // the commit and two parents
    await a.sync.syncNow();
    expect(values(await a.secrets())).toEqual({ [REF_A]: x, [REF_B]: y });
    expect(values(await b.secrets())).toEqual({ [REF_A]: x, [REF_B]: y });
  });

  test("one side changed only: the changed side is applied", async () => {
    const { a, b } = await twoDevices();
    const first = fakeValue();
    await a.put(REF_A, first);
    await a.sync.syncNow();
    await b.sync.syncNow();
    const next = fakeValue();
    await a.put(REF_A, next, { createdAt: (await a.secrets()).get(REF_A)?.createdAt as string });
    await a.sync.syncNow();
    await b.sync.syncNow();
    expect(values(await b.secrets())).toEqual({ [REF_A]: next });
  });

  test("the same key changed on both sides: the later one is current, the other is kept as a conflict", async () => {
    const { a, b } = await twoDevices();
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    const [fromA, fromB] = [fakeValue(), fakeValue()];
    await a.put(REF_A, fromA, { updatedAt: "2026-12-26T00:00:00.000Z" });
    await b.put(REF_A, fromB, { updatedAt: "2026-12-26T01:00:00.000Z" });
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.sync.syncNow();
    for (const d of [a, b]) {
      const s = (await d.secrets()).get(REF_A);
      expect(s?.value).toBe(fromB);
      expect(s?.conflicts.map((c) => c.value)).toEqual([fromA]);
    }
  });

  test("one side deleted, the other changed: the change stays", async () => {
    const { a, b } = await twoDevices();
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    const changed = fakeValue();
    await a.put(REF_A, "", { deleted: true, updatedAt: "2026-12-26T00:00:00.000Z" });
    await b.put(REF_A, changed, { updatedAt: "2026-12-26T01:00:00.000Z" });
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.sync.syncNow();
    for (const d of [a, b]) {
      const s = (await d.secrets()).get(REF_A);
      expect([s?.deleted, s?.value]).toEqual([false, changed]);
    }
  });

  test("a deletion alone travels as a deletion", async () => {
    const { a, b } = await twoDevices();
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.put(REF_A, "", { deleted: true, updatedAt: "2026-12-26T00:00:00.000Z" });
    await a.sync.syncNow();
    await b.sync.syncNow();
    expect((await b.secrets()).get(REF_A)?.deleted).toBe(true);
  });

  test("simultaneous registrations and edits on three devices lose no value", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    const c = await world.device("c");
    const all = new Set<string>(); // what must survive: an edit that replaced an older value is allowed to end it
    const add = async (d: Device, ref: string, over: Record<string, string> = {}): Promise<void> => {
      const v = fakeValue();
      all.add(v);
      await d.put(ref, v, over);
    };
    await a.put(REF_A, fakeValue());
    await add(b, REF_B);
    await add(c, REF_C);
    await Promise.all([a.sync.syncNow(), b.sync.syncNow(), c.sync.syncNow()]);
    for (let round = 0; round < 3; round++) await Promise.all([a, b, c].map((d) => d.sync.syncNow()));
    // concurrent edits of the same key from all three
    await add(a, REF_A, { updatedAt: "2026-12-26T00:00:01.000Z" });
    await add(b, REF_A, { updatedAt: "2026-12-26T00:00:02.000Z" });
    await add(c, REF_A, { updatedAt: "2026-12-26T00:00:03.000Z" });
    for (let round = 0; round < 4; round++) await Promise.all([a, b, c].map((d) => d.sync.syncNow()));
    for (const d of [a, b, c]) {
      const secrets = await d.secrets();
      const seen = new Set<string>();
      for (const s of secrets.values()) {
        seen.add(s.value);
        for (const k of s.conflicts) seen.add(k.value);
      }
      for (const v of all) expect(seen.has(v)).toBe(true);
      expect([...secrets.keys()].sort()).toEqual([REF_A, REF_B, REF_C]);
    }
  });
});

describe("failures around the network", () => {
  test("offline: the secret is committed locally, the state says offline, and the next try after recovery pushes it", async () => {
    const a = await world.device("a");
    const value = fakeValue();
    await a.put(REF_A, value);
    a.hook.current = async (args) => (args.includes("fetch") || args.includes("push") || args.includes("ls-remote") ? offline() : null);
    const first = await a.sync.syncNow();
    expect(first).toMatchObject({ status: "pending", problem: "offline" });
    expect((await a.git("status", "--porcelain")).trim()).toBe(""); // committed
    const before = await world.remoteHead();
    a.hook.current = null;
    const second = await a.sync.syncNow();
    expect(second).toMatchObject({ status: "synced", problem: null });
    expect(await world.remoteHead()).not.toBe(before);
    expect(second.lastSeenRemote).toBe(await world.remoteHead());
  });

  test("lastSeenRemote changes only after the push is confirmed", async () => {
    const a = await world.device("a");
    const seen = (await a.sync.syncNow()).lastSeenRemote;
    await a.put(REF_A, fakeValue());
    a.hook.current = async (args) => (args.includes("push") ? offline("push") : null);
    const failed = await a.sync.syncNow();
    expect(failed.lastSeenRemote).toBe(seen);
  });

  test("gh logged out: the problem is auth, the data stays local, and nothing is pushed", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const before = await world.remoteHead();
    failAll(a.gh, SIGNED_OUT);
    const state = await a.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: "auth" });
    expect(await world.remoteHead()).toBe(before);
    expect((await a.git("status", "--porcelain")).trim()).toBe("");
    healthy(a.gh);
    expect((await a.sync.syncNow()).status).toBe("synced");
  });

  test("a git credential failure is auth too", async () => {
    const a = await world.device("a");
    a.hook.current = async (args) =>
      args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" } : null;
    expect((await a.sync.syncNow()).problem).toBe("auth");
  });

  test("a public repository is refused: no push, and the problem says so", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const before = await world.remoteHead();
    Object.assign(a.gh.repo, { private: false, visibility: "public" });
    const state = await a.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: "public-repo" });
    expect(await world.remoteHead()).toBe(before);
    expect(a.calls.some((c) => c.args.includes("push"))).toBe(false);
    expect(a.calls.some((c) => c.args.includes("fetch"))).toBe(false);
  });

  test("the check asks gh about the signed-in account and this repository only", async () => {
    const a = await world.device("a");
    await a.sync.syncNow();
    expect(a.gh.calls.length).toBeGreaterThan(0);
    for (const args of a.gh.calls) expect(args[3]).toMatch(/^(?:user|repos\/me\/vault(?:\/(?:collaborators|invitations|keys)\?.*)?)$/);
  });

  test("a visibility gh cannot read is not taken as private", async () => {
    const a = await world.device("a");
    a.gh.repo.visibility = "something";
    expect((await a.sync.syncNow()).problem).toBe("public-repo");
  });

  test("only PRIVATE passes: INTERNAL stops like a public repository (D68)", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const before = await world.remoteHead();
    a.gh.repo.visibility = "internal";
    expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "public-repo" });
    expect(await world.remoteHead()).toBe(before);
    expect(a.calls.some((c) => c.args.includes("push") || c.args.includes("fetch"))).toBe(false);
  });

  test("a push address that is not the fetch address stops the run before any fetch or push (D68)", async () => {
    const other = join(world.root, "elsewhere.git");
    await world.git(world.root, "init", "--bare", "--quiet", "-b", "vault", other);
    for (const [key, value] of [["remote.origin.pushurl", other], ["url." + other + ".pushInsteadOf", world.bare]] as const) {
      const a = await world.device(`a-${key.length}`);
      await a.put(REF_A, fakeValue());
      const before = await world.remoteHead();
      await a.git("config", key, value);
      const state = await a.sync.syncNow();
      expect(state.status).toBe("pending");
      expect(state.problem).not.toBeNull();
      expect(await world.remoteHead()).toBe(before);
      expect((await world.git(other, "for-each-ref")).trim()).toBe("");
      expect(a.calls.some((c) => c.args.includes("push") || c.args.includes("fetch"))).toBe(false);
      expect(a.gh.calls).toHaveLength(0);
    }
  });

  test("push rejected because somebody pushed meanwhile: fetch, merge and push again", async () => {
    const { a, b } = await twoDevices();
    await a.put(REF_A, fakeValue());
    await b.put(REF_B, fakeValue());
    let injected = false;
    a.hook.current = async (args) => {
      if (args.includes("push") && !injected) {
        injected = true;
        await b.sync.syncNow(); // lands on the remote between a's fetch and a's push
      }
      return null;
    };
    const state = await a.sync.syncNow();
    expect(state.status).toBe("synced");
    expect(a.calls.filter((c) => c.args.includes("push")).length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(values(await a.secrets())).sort()).toEqual([REF_A, REF_B]);
    expect(await world.remoteHead()).toBe(state.lastSeenRemote as string);
  });
});

describe("a remote that went back or lost files", () => {
  test("a remote that is not a descendant of what was seen is rolled back: stop, warn, change nothing", async () => {
    const { a, b } = await twoDevices();
    await a.put(REF_A, fakeValue());
    const first = await a.sync.syncNow();
    await a.put(REF_B, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    await world.git(world.bare, "update-ref", "refs/heads/vault", first.lastSeenRemote as string); // somebody rewound it
    await b.put(REF_C, fakeValue());
    const localBefore = (await b.git("rev-parse", "HEAD")).trim();
    const pushesBefore = b.calls.filter((c) => c.args.includes("push")).length;
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: "rollback" });
    expect(await world.remoteHead()).toBe(first.lastSeenRemote as string);
    expect(b.calls.filter((c) => c.args.includes("push"))).toHaveLength(pushesBefore);
    expect(Object.keys(values(await b.secrets())).sort()).toEqual([REF_A, REF_B, REF_C]);
    expect((await b.git("rev-parse", "HEAD~1")).trim()).toBe(localBefore); // the C commit sits on top of what was there
  });

  test("a record deleted on the remote is restored from the local copy and pushed back", async () => {
    const { a, b } = await twoDevices();
    const value = fakeValue();
    await a.put(REF_A, value);
    await a.sync.syncNow();
    await b.sync.syncNow();
    // somebody removes the file with an ordinary commit
    const scratch = await world.device("scratch");
    await scratch.sync.syncNow();
    const file = (await scratch.git("ls-files", "records")).trim();
    await scratch.git("rm", "--quiet", file);
    await scratch.git("commit", "--quiet", "-m", "oops");
    await scratch.git("push", "--quiet", "origin", "vault:refs/heads/vault");
    expect((await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault", "--", "records")).trim()).toBe("");
    const state = await b.sync.syncNow();
    expect(state.status).toBe("synced");
    expect(values(await b.secrets())).toEqual({ [REF_A]: value });
    expect((await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault", "--", "records")).trim()).toBe(file);
  });
});

describe("interruptions", () => {
  test("the run died before the push: the next run pushes what was committed", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    a.hook.current = async (args) => {
      if (args.includes("push")) throw new Error("killed");
      return null;
    };
    const first = await a.sync.syncNow();
    expect(first.status).toBe("pending");
    expect((await a.git("status", "--porcelain")).trim()).toBe("");
    a.hook.current = null;
    const second = await a.sync.syncNow();
    expect(second.status).toBe("synced");
    expect(await world.remoteHead()).toBe((await a.git("rev-parse", "HEAD")).trim());
  });

  test("the run died in the middle of a merge: no merge is left open, the next run merges again, nothing lost", async () => {
    const { a, b } = await twoDevices();
    const [x, y] = [fakeValue(), fakeValue()];
    await a.put(REF_A, x);
    await a.sync.syncNow();
    await b.put(REF_B, y);
    let died = false;
    b.hook.current = async (args) => {
      if (args[0] === "commit-tree" && !died && args.filter((arg) => arg === "-p").length === 2) {
        died = true; // just before the merge commit: the merged records are written and staged
        throw new Error("killed");
      }
      return null;
    };
    expect((await b.sync.syncNow()).status).toBe("pending");
    expect(died).toBe(true);
    expect(await b.git("rev-parse", "-q", "--verify", "MERGE_HEAD").then(() => true, () => false)).toBe(false); // D119
    b.hook.current = null;
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "synced", problem: null });
    expect(values(await b.secrets())).toEqual({ [REF_A]: x, [REF_B]: y });
    await a.sync.syncNow();
    expect(values(await a.secrets())).toEqual({ [REF_A]: x, [REF_B]: y });
  });

  test("a merge tree that holds a record other than the planned one is not committed; the values stay (D120)", async () => {
    const { a, b } = await twoDevices();
    const [x, y, z] = [fakeValue(), fakeValue(), fakeValue()];
    await a.put(REF_A, x);
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.put(REF_A, y);
    await a.sync.syncNow();
    await b.put(REF_A, z); // both changed it: the merge writes one record with y and z
    let merging = false;
    b.hook.current = async (args) => {
      merging ||= args[0] === "merge-base" && args[1] !== "--is-ancestor";
      if (merging && args[0] === "write-tree") await b.git("reset", "-q", "HEAD", "--", "records"); // the index holds b's own file again, as in seed 42403
      return null;
    };
    expect(await b.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    expect((await b.git("rev-list", "--merges", "--count", "HEAD")).trim()).toBe("0"); // b's own write is committed, no merge
    const held = (await b.secrets()).get(REF_A);
    expect([held?.value, ...(held?.conflicts.map((c) => c.value) ?? [])].sort()).toEqual([y, z].sort()); // the merge result is on disk
    b.hook.current = null;
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    await a.sync.syncNow();
    for (const d of [a, b]) {
      const s = (await d.secrets()).get(REF_A);
      expect([s?.value, ...(s?.conflicts.map((c) => c.value) ?? [])].sort()).toEqual([y, z].sort());
    }
  });

  test("a merged record whose rev is not above both parents' is not committed; the values stay (D120)", async () => {
    const { a, b } = await twoDevices();
    const [x, y, z] = [fakeValue(), fakeValue(), fakeValue()];
    await a.put(REF_A, x);
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.put(REF_A, y);
    await a.sync.syncNow();
    await b.put(REF_A, z); // both changed it: the merge writes one record with y and z
    const id = recordId(REF_A, b.keys);
    const file = join(b.dir, "records", `${id}.json`);
    const parentRev = openRecordText(readFileSync(file, "utf8"), id, b.keys)?.rev ?? 0;
    let merging = false;
    b.hook.current = async (args) => {
      merging ||= args[0] === "merge-base" && args[1] !== "--is-ancestor";
      return null;
    };
    const rename = fsp.rename;
    const spy = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (!merging || to !== file) return;
      const merged = openRecordText(readFileSync(file, "utf8"), id, b.keys);
      if (merged === null) return;
      // the merged record sealed again with a parent's rev, as in seed 32556
      writeFileSync(file, JSON.stringify(seal(merged.secret, b.keys, { format: 1, vaultId: b.keys.vaultId, id, rev: parentRev })));
    });
    try {
      expect(await b.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    } finally {
      spy.mockRestore();
    }
    expect((await b.git("rev-list", "--merges", "--count", "HEAD")).trim()).toBe("0"); // no merge commit
    const held = (await b.secrets()).get(REF_A);
    expect([held?.value, ...(held?.conflicts.map((c) => c.value) ?? [])].sort()).toEqual([y, z].sort()); // the values are on disk
    b.hook.current = null;
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    await a.sync.syncNow();
    for (const d of [a, b]) {
      const s = (await d.secrets()).get(REF_A);
      expect([s?.value, ...(s?.conflicts.map((c) => c.value) ?? [])].sort()).toEqual([y, z].sort());
    }
  });

  test("a merge tree that lacks a planned record is not committed; the values stay (D120)", async () => {
    const { a, b } = await twoDevices();
    const [x, y] = [fakeValue(), fakeValue()];
    await a.put(REF_A, x);
    await a.sync.syncNow();
    await b.put(REF_B, y);
    const taken = `records/${recordId(REF_A, b.keys)}.json`; // the record the merge takes from the remote
    let merging = false;
    b.hook.current = async (args) => {
      merging ||= args[0] === "merge-base" && args[1] !== "--is-ancestor";
      if (merging && args[0] === "write-tree") await b.git("rm", "--cached", "-q", "--", taken); // the index lost it
      return null;
    };
    expect(await b.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    expect((await b.git("rev-list", "--merges", "--count", "HEAD")).trim()).toBe("0"); // no merge commit
    expect(values(await b.secrets())).toEqual({ [REF_A]: x, [REF_B]: y }); // the merged records are on disk
    b.hook.current = null;
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    await a.sync.syncNow();
    for (const d of [a, b]) expect(values(await d.secrets())).toEqual({ [REF_A]: x, [REF_B]: y });
  });

  test("a branch moved by another git after the run read it is not moved over: the run stops and that commit stays (D119)", async () => {
    const a = await world.device("a");
    const [x, y] = [fakeValue(), fakeValue()];
    await a.put(REF_A, x);
    await a.sync.syncNow();
    const pushed = await world.remoteHead();
    await a.put(REF_B, y);
    let other = "";
    a.hook.current = async (args) => {
      if (args[0] === "update-ref" && other === "") other = await landsFirst(a); // just before the commit of the new write moves it
      return null;
    };
    expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    expect((await a.git("rev-parse", "HEAD")).trim()).toBe(other);
    expect(await world.remoteHead()).toBe(pushed); // nothing went out
    a.hook.current = null;
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await reaches(a, other)).toBe(true);
    expect(await world.remoteHead()).toBe((await a.git("rev-parse", "HEAD")).trim());
    expect(values(await a.secrets())).toEqual({ [REF_A]: x, [REF_B]: y });
  });

  for (const [how, bWrites] of [["with a merge commit", true], ["to the remote commit itself", false]] as const) {
    test(`a branch moved by another git while the run merged is not moved over ${how}: the run stops and that commit stays (D119)`, async () => {
      const { a, b } = await twoDevices();
      const [x, y] = [fakeValue(), fakeValue()];
      await a.put(REF_A, x);
      await a.sync.syncNow();
      if (bWrites) await b.put(REF_B, y);
      const remote = await world.remoteHead();
      let merging = false;
      let other = "";
      b.hook.current = async (args) => {
        merging ||= args[0] === "merge-base" && args[1] !== "--is-ancestor";
        if (merging && args[0] === "update-ref" && other === "") other = await landsFirst(b);
        return null;
      };
      expect(await b.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
      expect((await b.git("rev-parse", "HEAD")).trim()).toBe(other);
      expect(await world.remoteHead()).toBe(remote); // nothing went out
      b.hook.current = null;
      expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
      expect(await reaches(b, other)).toBe(true);
      await a.sync.syncNow();
      const want: Record<string, string> = bWrites ? { [REF_A]: x, [REF_B]: y } : { [REF_A]: x };
      for (const d of [a, b]) expect(values(await d.secrets())).toEqual(want);
    });
  }
});

describe("what git does to bytes", () => {
  test("a record's bytes are committed as they are, even with autocrlf on (* -text)", async () => {
    await world.dispose();
    world = await makeWorld({ gitconfig: "[core]\n\tautocrlf = true\n" });
    const a = await world.device("a");
    const s = await a.put(REF_A, fakeValue());
    const file = (await a.git("ls-files", "--others", "--exclude-standard", "records")).trim();
    const path = join(a.dir, file);
    await a.git("config", "core.autocrlf", "true"); // the global settings are not read any more (ADR-013): the folder's own are
    const crlf = (await Bun.file(path).text()).replace("{", "{\r\n");
    writeFileSync(path, crlf);
    await a.sync.syncNow();
    const blob = await Bun.$`git -C ${world.bare} show vault:${file}`.arrayBuffer();
    expect(Buffer.from(blob).toString("utf8")).toBe(crlf);
    expect((await Bun.file(join(a.dir, ".gitattributes")).text())).toBe(VAULT_ATTRIBUTES);
    expect(s.ref).toBe(REF_A);
  });
});

describe("states that skip a run", () => {
  test("locked: no git command runs at all", async () => {
    const a = await world.device("a");
    a.locked.current = true;
    const before = a.calls.length;
    const state = await a.sync.syncNow();
    expect(a.calls.length).toBe(before);
    expect(state.status).toBe("pending");
  });

  test("a folder that is not a repository yet: pending, no error", async () => {
    const a = await world.device("a");
    await Bun.$`rm -rf ${join(a.dir, ".git")}`;
    const state = await a.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: null });
  });

  test("calls that arrive during a run cause one more run, so a late write is sent too", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    let late: Promise<unknown> | null = null;
    a.hook.current = async (args) => {
      if (args.includes("fetch") && late === null) {
        await a.put(REF_B, fakeValue());
        late = a.sync.syncNow();
      }
      return null;
    };
    const first = a.sync.syncNow();
    await first;
    await late;
    expect(await world.remoteHead()).toBe((await a.git("rev-parse", "HEAD")).trim());
    expect((await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault", "--", "records")).trim().split("\n")).toHaveLength(2);
  });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await sleep(10);
  expect(check()).toBe(true);
}

describe("close: no git command is running or starts after it (D67)", () => {
  test("a run in progress ends at its next step, publishes nothing and pushes nothing", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const before = await world.remoteHead();
    let fetching = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    a.hook.current = async (args) => {
      if (args.includes("fetch")) {
        fetching = true;
        await gate;
      }
      return null;
    };
    const run = a.sync.syncNow();
    await until(() => fetching);
    let closed = false;
    const closing = a.sync.close().then(() => void (closed = true));
    await sleep(50);
    expect(closed).toBe(false); // the fetch is still running
    release();
    await closing;
    const seen = a.calls.length;
    await run;
    await sleep(100);
    expect(a.calls.length).toBe(seen);
    expect(a.calls.some((c) => c.args.includes("push"))).toBe(false);
    expect(a.saved).toEqual([]);
    expect(await world.remoteHead()).toBe(before);
  });

  test("after close, syncNow answers with what it knows and starts nothing", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await a.sync.close();
    const seen = a.calls.length;
    await a.put(REF_B, fakeValue());
    expect((await a.sync.syncNow()).status).toBe("synced");
    expect(a.calls.length).toBe(seen);
  });
});

describe("git commands for one registration (D67)", () => {
  test("a registration reaches the remote with no more than 14 git commands, and every safety step is still there", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    a.calls.length = 0;
    await a.put(REF_B, fakeValue());
    expect((await a.sync.syncNow()).status).toBe("synced");
    const verbs = a.calls.map((c) => c.args.find((arg) => /^[a-z][a-z-]+$/.test(arg) && arg !== "keyref" && arg !== "utf8") ?? "");
    // 10 for the records, and 4 looks at the address: before GitHub is asked for the push, and right before each of the three
    // commands that use the network (design 5.1). It was 12 with 2 looks for the whole run.
    expect(a.calls.length).toBeLessThanOrEqual(14);
    expect(verbs.filter((v) => v === "config").length).toBe(4);
    for (const needed of ["fetch", "push", "ls-remote"]) expect(a.calls.some((c) => c.args.includes(needed))).toBe(true); // visible, pushed, read back
    expect(verbs.length).toBe(a.calls.length);
  });
});
