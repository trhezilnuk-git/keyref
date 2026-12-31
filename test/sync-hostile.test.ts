// Plan task 10, the unfriendly half: a remote that lies (S2, S3, S6), leaks, polling, the app push, the state file.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeyrefError } from "../src/errors";
import { OUTPUT_TOO_LARGE_CODE } from "../src/git-tools";
import { POLL_MS, RETRY_FIRST_MS, RETRY_MAX_MS, repoArg, stateFile, type Timers } from "../src/sync";
import { MAX_RECORD_BYTES } from "../src/sync-tree";
import { fakeValue, makeWorld, offline, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes: a slow machine (Windows CI) needs more than 5 s (D67)
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

const recordFiles = async (cwd: string, rev: string): Promise<string[]> =>
  (await world.git(cwd, "ls-tree", "-r", "--name-only", rev, "--", "records")).trim().split("\n").filter(Boolean);

// A second clone with no sync of its own: raw git commits that a hostile or careless writer could make.
async function attacker(): Promise<{ dir: string; commit(message: string, opts?: { stageAll?: boolean }): Promise<void> }> {
  const evil = await world.device("evil");
  await world.git(evil.dir, "pull", "--quiet", "origin", "vault");
  return {
    dir: evil.dir,
    commit: async (message, opts = {}) => {
      if (opts.stageAll !== false) await world.git(evil.dir, "add", "--all", "--force");
      await world.git(evil.dir, "commit", "--quiet", "-m", message);
      await world.git(evil.dir, "push", "--quiet", "origin", "vault:refs/heads/vault");
    },
  };
}

describe("S2: entries of the remote branch that are not records", () => {
  test("a link, a big file, odd names and a nested folder are not taken; good records still merge; nothing local is touched", async () => {
    const { a, b, goodId } = await (async () => {
      const a = await world.device("a");
      const b = await world.device("b");
      const goodValue = fakeValue();
      await a.put(REF_A, goodValue);
      await a.sync.syncNow();
      await b.sync.syncNow();
      return { a, b, goodId: (await recordFiles(b.dir, "HEAD"))[0] as string };
    })();
    const mine = fakeValue();
    await b.put(REF_B, mine);
    const evil = await attacker();
    const id = (n: string): string => `records/${n.repeat(64).slice(0, 64)}.json`;
    mkdirSync(join(evil.dir, "records", "sub"), { recursive: true });
    writeFileSync(join(evil.dir, id("1")), Buffer.alloc(MAX_RECORD_BYTES + 1, 0x20)); // too big
    writeFileSync(join(evil.dir, "records", "notes.txt"), "hello"); // not a record name
    writeFileSync(join(evil.dir, "records", "sub", "x.json"), "{}"); // nested
    await world.git(evil.dir, "add", "--force", "records");
    writeFileSync(join(evil.dir, "linktarget"), "/etc/passwd");
    const link = (await world.git(evil.dir, "hash-object", "-w", join(evil.dir, "linktarget"))).trim();
    await world.git(evil.dir, "update-index", "--add", "--cacheinfo", `120000,${link},${id("2")}`); // a symbolic link
    await evil.commit("junk", { stageAll: false }); // staged by hand: the link exists only in the index
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "synced", problem: "corrupt" });
    expect(Object.fromEntries([...(await b.secrets())].map(([k, v]) => [k, v.value]))[REF_B]).toBe(mine);
    expect([...(await b.secrets()).keys()].sort()).toEqual([REF_A, REF_B]);
    expect(readdirSync(join(b.dir, "records"))).not.toContain("notes.txt");
    expect(await recordFiles(world.bare, "vault")).toHaveLength(2); // the junk (link included) is gone from the new head
    expect((await world.git(world.bare, "ls-tree", "-r", "vault")).includes("120000")).toBe(false);
    expect(await recordFiles(world.bare, "vault")).toContain(goodId);
    void a;
  });

  test("only a symbolic link named like a record: not followed, not taken, reported", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const b = await world.device("b");
    await b.sync.syncNow();
    const evil = await attacker();
    writeFileSync(join(evil.dir, "t"), "/etc/passwd");
    const link = (await world.git(evil.dir, "hash-object", "-w", join(evil.dir, "t"))).trim();
    await world.git(evil.dir, "update-index", "--add", "--cacheinfo", `120000,${link},records/${"a".repeat(64)}.json`);
    await evil.commit("link", { stageAll: false });
    expect((await world.git(world.bare, "ls-tree", "-r", "vault")).includes("120000")).toBe(true);
    const state = await b.sync.syncNow();
    expect(state.problem).toBe("corrupt");
    expect(readdirSync(join(b.dir, "records"))).toHaveLength(1);
    expect((await world.git(world.bare, "ls-tree", "-r", "vault")).includes("120000")).toBe(false);
  });

  test("a record whose tag was flipped is not taken, the local one stays, the problem is corrupt", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    const mine = fakeValue();
    await a.put(REF_A, mine);
    await a.sync.syncNow();
    await b.sync.syncNow();
    const evil = await attacker();
    const file = (await recordFiles(evil.dir, "HEAD"))[0] as string;
    const text = JSON.parse(readFileSync(join(evil.dir, file), "utf8")) as { tag: string };
    text.tag = (text.tag.startsWith("A") ? "B" : "A") + text.tag.slice(1);
    writeFileSync(join(evil.dir, file), JSON.stringify(text));
    await evil.commit("flip");
    const state = await b.sync.syncNow();
    expect(state.problem).toBe("corrupt");
    expect((await b.secrets()).get(REF_A)?.value).toBe(mine);
  });

  test("a records folder that is itself a link is rejected", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const b = await world.device("b");
    await b.sync.syncNow();
    const evil = await attacker();
    await world.git(evil.dir, "rm", "-r", "--quiet", "records");
    writeFileSync(join(evil.dir, "t"), "/tmp");
    const link = (await world.git(evil.dir, "hash-object", "-w", join(evil.dir, "t"))).trim();
    await world.git(evil.dir, "update-index", "--add", "--cacheinfo", `120000,${link},records`);
    await evil.commit("records is a link", { stageAll: false });
    const state = await b.sync.syncNow();
    expect(state.problem).toBe("corrupt");
    expect((await b.secrets()).has(REF_A)).toBe(true);
  });
});

describe("S3: a replayed old record", () => {
  test("an older valid ciphertext on a new commit does not replace the newer local value, and the remote is repaired", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const oldHead = (await a.git("rev-parse", "HEAD")).trim();
    const file = (await recordFiles(a.dir, "HEAD"))[0] as string;
    const newer = fakeValue();
    await a.put(REF_A, newer);
    await a.sync.syncNow();
    await b.sync.syncNow();
    const evil = await attacker();
    writeFileSync(join(evil.dir, file), await world.git(evil.dir, "show", `${oldHead}:${file}`));
    await evil.commit("replay");
    const state = await b.sync.syncNow();
    expect(state.problem).toBe("rollback");
    expect((await b.secrets()).get(REF_A)?.value).toBe(newer);
    const onRemote = await world.git(world.bare, "show", `vault:${file}`);
    expect(onRemote).toBe(readFileSync(join(b.dir, file), "utf8"));
  });
});

describe("S6: another vault", () => {
  test("a vault.json with another vaultId stops the sync and writes nothing", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    const evil = await attacker();
    writeFileSync(join(evil.dir, "vault.json"), JSON.stringify({ format: 1, vaultId: "0".repeat(32), check: "x" }));
    await evil.commit("other vault");
    const before = await world.remoteHead();
    await b.put(REF_B, fakeValue());
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: "corrupt" });
    expect(await world.remoteHead()).toBe(before);
  });

  test("a vault.json over 64 KiB stops the sync as corrupt without being read (F2)", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    const evil = await attacker();
    writeFileSync(join(evil.dir, "vault.json"), JSON.stringify({ format: 1, vaultId: world.vaultId, check: "x".repeat(70 * 1024) }));
    await evil.commit("big vault.json");
    const before = await world.remoteHead();
    await b.put(REF_B, fakeValue());
    b.calls.length = 0;
    expect(await b.sync.syncNow()).toMatchObject({ status: "pending", problem: "corrupt" });
    expect(await world.remoteHead()).toBe(before);
    expect(b.calls.some((c) => c.args.includes("show") && c.args.some((arg) => arg.endsWith(":vault.json")))).toBe(false);
  });

  test("a listing of the remote tree that is too big to read stops the sync as corrupt (F2)", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.put(REF_B, fakeValue());
    await a.sync.syncNow();
    await b.put("env:OTHER", fakeValue());
    const before = await world.remoteHead();
    b.hook.current = async (args) => (args.includes("ls-tree") ? { code: OUTPUT_TOO_LARGE_CODE, stdout: "", stderr: "output too large" } : null);
    expect(await b.sync.syncNow()).toMatchObject({ status: "pending", problem: "corrupt" });
    expect(await world.remoteHead()).toBe(before);
  });

  test("a remote with no history in common is not merged", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    const scratch = join(world.root, "unrelated");
    mkdirSync(scratch);
    await world.git(scratch, "init", "--quiet", "-b", "vault");
    writeFileSync(join(scratch, "vault.json"), JSON.stringify({ format: 1, vaultId: world.vaultId, check: "x" }));
    await world.git(scratch, "add", "--all");
    await world.git(scratch, "commit", "--quiet", "-m", "other");
    await world.git(scratch, "push", "--quiet", "--force", world.bare, "vault:refs/heads/vault");
    const state = await a.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: "corrupt" });
  });
});

describe("first push and verification", () => {
  test("a remote without the vault branch gets it from the first push", async () => {
    const a = await world.device("a");
    await world.git(world.bare, "update-ref", "-d", "refs/heads/vault");
    await a.put(REF_A, fakeValue());
    const state = await a.sync.syncNow();
    expect(state.status).toBe("synced");
    expect(await world.remoteHead()).toBe((await a.git("rev-parse", "HEAD")).trim());
  });

  test("a push that cannot be read back is not taken as done: fetched again before it counts as seen", async () => {
    const a = await world.device("a");
    await a.sync.syncNow();
    await a.put(REF_A, fakeValue());
    let lied = 0;
    a.hook.current = async (args) => {
      if (!args.includes("ls-remote") || lied > 0) return null;
      lied += 1;
      return { code: 0, stdout: `${"d".repeat(40)}\trefs/heads/vault\n`, stderr: "" };
    };
    const fetchesBefore = a.calls.filter((c) => c.args.includes("fetch")).length;
    const state = await a.sync.syncNow();
    expect(lied).toBe(1);
    expect(a.calls.filter((c) => c.args.includes("fetch")).length - fetchesBefore).toBe(2);
    expect(state).toMatchObject({ status: "synced", lastSeenRemote: await world.remoteHead() });
  });

  test("a remote that never shows the pushed commit leaves the state pending after a few tries", async () => {
    const a = await world.device("a");
    const seen = (await a.sync.syncNow()).lastSeenRemote;
    await a.put(REF_A, fakeValue());
    a.hook.current = async (args) => {
      if (args.includes("ls-remote")) return { code: 0, stdout: `${"d".repeat(40)}\trefs/heads/vault\n`, stderr: "" };
      if (args.includes("fetch")) return { code: 128, stdout: "", stderr: "fatal: couldn't find remote ref refs/heads/vault" }; // it shows nothing at all
      return null;
    };
    const state = await a.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: null, lastSeenRemote: seen });
  });
});

describe("no value in anything git or the errors say", () => {
  test("the vault branch holds no plain or Base64 value, and no git output carries one", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    const sentinels = [fakeValue(), fakeValue()];
    await a.put(REF_A, sentinels[0] as string);
    await b.put(REF_B, sentinels[1] as string);
    await a.sync.syncNow();
    await b.sync.syncNow();
    await a.sync.syncNow();
    const forms = sentinels.flatMap((v) => [v, Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url"), Buffer.from(v).toString("hex")]);
    const objects = (await world.git(world.bare, "rev-list", "--objects", "--all")).trim().split("\n").map((l) => l.split(" ")[0] as string);
    for (const o of objects) {
      const body = await Bun.$`git -C ${world.bare} cat-file -p ${o}`.text();
      for (const f of forms) expect(body.includes(f)).toBe(false);
    }
    for (const d of [a, b]) {
      for (const c of d.calls) for (const f of forms) expect(c.result.stdout.includes(f) || c.result.stderr.includes(f) || c.args.join(" ").includes(f)).toBe(false);
      for (const f of forms) expect(JSON.stringify(d.saved).includes(f)).toBe(false);
    }
  });

  test("failures say what happened and never what the remote or the records contained", async () => {
    const a = await world.device("a");
    const value = fakeValue();
    await a.put(REF_A, value);
    a.hook.current = async (args) => (args.includes("push") ? { code: 1, stdout: "", stderr: `remote: ${value} leaked via the remote's message` } : null);
    const state = await a.sync.syncNow();
    expect(JSON.stringify(state)).not.toContain(value);
  });
});

describe("no force", () => {
  test("no push in the code carries a force, delete or mirror option or a + refspec", () => {
    for (const file of ["sync.ts", "git-tools.ts", "sync-tree.ts", "sync-records.ts"]) {
      const text = readFileSync(join(import.meta.dir, "..", "src", file), "utf8");
      for (const line of text.split("\n")) {
        if (!/"push"/.test(line)) continue;
        expect(line).not.toMatch(/force|--delete|--mirror|--prune|\+refs|\+\$\{/i);
      }
    }
  });
});

describe("calls and state", () => {
  test("five calls at once make at most two runs", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await Promise.all([1, 2, 3, 4, 5].map(() => a.sync.syncNow()));
    expect(a.calls.filter((c) => c.args.includes("fetch")).length).toBeLessThanOrEqual(2);
    expect(await world.remoteHead()).toBe((await a.git("rev-parse", "HEAD")).trim());
  });

  test("the state file: missing is pending, what was written is read back, garbage is pending again", async () => {
    const home = join(world.root, "home-state");
    mkdirSync(home);
    const file = stateFile(home);
    expect(await file.readState()).toMatchObject({ status: "pending", lastSeenRemote: null });
    const state = { status: "synced", lastSyncedAt: "2026-12-25T05:00:00.000Z", lastSeenRemote: "a".repeat(40), problem: null } as const;
    await file.writeState(state);
    expect(await file.readState()).toEqual(state);
    writeFileSync(join(home, "state.json"), "{not json");
    expect(await file.readState()).toMatchObject({ status: "pending" });
    writeFileSync(join(home, "state.json"), JSON.stringify({ status: "synced", extra: 1 }));
    expect(await file.readState()).toMatchObject({ status: "pending" });
  });

  test.each([
    ["https://github.com/octo/keyref.git", "octo/keyref"],
    ["https://github.com/octo/keyref", "octo/keyref"],
    ["https://user:token@github.com/octo/keyref.git", null], // K1: a credentialed address is not named at all
    ["git@github.com:octo/keyref.git", "octo/keyref"],
    ["ssh://git@github.com/octo/keyref.git", "octo/keyref"],
    ["https://ghe.example.com/octo/keyref.git", "ghe.example.com/octo/keyref"],
    ["/tmp/a/remote.git", "/tmp/a/remote.git"],
    ["C:\\repos\\remote.git", "C:\\repos\\remote.git"],
    ["https://user:token@example.com:8443", null],
    ["weird://host", null],
  ])("repoArg(%p) is %p, never with credentials", (url, expected) => {
    expect(repoArg(url)).toBe(expected);
  });
});

function fakeTimers(): { timers: Timers; delays: number[]; fire(): Promise<void>; cleared: number } {
  const pending: { id: number; fn: () => void }[] = [];
  const delays: number[] = [];
  const out = { delays, cleared: 0 } as { timers: Timers; delays: number[]; fire(): Promise<void>; cleared: number };
  let next = 0;
  out.timers = {
    setTimeout: (fn, ms) => {
      delays.push(ms);
      pending.push({ id: ++next, fn });
      return next;
    },
    clearTimeout: (h) => {
      out.cleared += 1;
      const i = pending.findIndex((p) => p.id === h);
      if (i >= 0) pending.splice(i, 1);
    },
  };
  out.fire = async () => {
    const t = pending.shift();
    if (!t) throw new Error("no timer waiting");
    const before = delays.length;
    t.fn();
    for (let i = 0; i < 400 && delays.length === before; i++) await new Promise((r) => setTimeout(r, 5));
  };
  return out;
}

describe("polling", () => {
  test("every 60 s; after a failure 5 s, doubling up to 5 min; a success starts over; stop ends it", async () => {
    const ft = fakeTimers();
    const a = await world.device("a", { timers: ft.timers });
    const stop = a.sync.startPolling();
    expect(ft.delays).toEqual([POLL_MS]);
    await ft.fire();
    expect(ft.delays.at(-1)).toBe(POLL_MS);
    a.hook.current = async (args) => (args.includes("fetch") ? offline() : null);
    const seen: number[] = [];
    for (let i = 0; i < 8; i++) {
      await ft.fire();
      seen.push(ft.delays.at(-1) as number);
    }
    expect(seen).toEqual([RETRY_FIRST_MS, 10_000, 20_000, 40_000, 80_000, 160_000, RETRY_MAX_MS, RETRY_MAX_MS]);
    a.hook.current = null;
    await ft.fire();
    expect(ft.delays.at(-1)).toBe(POLL_MS);
    const cleared = ft.cleared;
    stop();
    expect(ft.cleared).toBe(cleared + 1);
  });

  test("while locked the poll does not count as a failure", async () => {
    const ft = fakeTimers();
    const a = await world.device("a", { timers: ft.timers });
    a.locked.current = true;
    a.sync.startPolling();
    await ft.fire();
    await ft.fire();
    expect(ft.delays).toEqual([POLL_MS, POLL_MS, POLL_MS]);
  });
});

describe("a run that ended in the middle of a merge", () => {
  test("the next run undoes the open merge and still loses no value", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    const fromA = fakeValue();
    const fromB = fakeValue();
    await a.put(REF_B, fromA);
    await a.sync.syncNow();
    await b.put("env:OTHER", fromB);
    await world.git(b.dir, "add", "--all", "--force");
    await world.git(b.dir, "commit", "--quiet", "-m", "sync");
    await world.git(b.dir, "fetch", "--quiet", "origin", "vault");
    await world.git(b.dir, "merge", "--strategy=ours", "--no-ff", "--no-commit", "FETCH_HEAD"); // left open on purpose
    const state = await b.sync.syncNow();
    expect(state).toMatchObject({ status: "synced", problem: null });
    expect(readdirSync(join(b.dir, ".git"))).not.toContain("MERGE_HEAD");
    const values = Object.fromEntries([...(await b.secrets())].map(([k, v]) => [k, v.value]));
    expect(values[REF_B]).toBe(fromA);
    expect(values["env:OTHER"]).toBe(fromB);
  });
});
