// Giving, changing and switching off the address (design 5.5, 5.10).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ME, OTHER, REPO_ID } from "./helpers/gate-gh";
import { CONNECTED, fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const ADDRESS = "https://github.com/me/vault";
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

// A computer that only ever kept its keys here, with one key.
async function localOnly(name = "a"): Promise<Device> {
  const dev = await world.device(name, { remote: null });
  await dev.git("remote", "remove", "origin");
  await dev.put(REF_A, fakeValue());
  return dev;
}
const emptyRemote = (): Promise<string> => world.git(world.bare, "update-ref", "-d", "refs/heads/vault");
const setVault = async (text: string, commitOn: string | null = null): Promise<void> => {
  const work = join(world.root, `work-${Math.random().toString(16).slice(2)}`);
  mkdirSync(work);
  await world.git(work, "init", "--quiet", "-b", "vault");
  writeFileSync(join(work, "vault.json"), text);
  await world.git(work, "add", "vault.json");
  await world.git(work, "commit", "--quiet", "-m", commitOn ?? "other");
  await world.git(work, "push", "--quiet", "--force", world.bare, "vault:refs/heads/vault");
};

describe("this computer only", () => {
  test("a sync commits and asks nobody anything", async () => {
    const dev = await localOnly();
    const state = await dev.sync.syncNow();
    expect(state).toMatchObject({ status: "pending", problem: null });
    expect(dev.gate.status()).toEqual({ mode: "off" });
    expect([dev.gh.calls, dev.network()]).toEqual([[], []]);
    expect((await dev.git("ls-tree", "-r", "--name-only", "HEAD", "--", "records")).trim()).not.toBe("");
    const saved = dev.saved.length;
    await dev.sync.syncNow();
    expect(dev.saved.length).toBe(saved); // nothing changed: the state file is not written at every poll
  });
});

describe("TC-020 connect, then off", () => {
  test("connected: the next sync sends the vault. Off: nothing goes out any more and the keys stay", async () => {
    const dev = await localOnly();
    await dev.sync.syncNow();
    await emptyRemote();
    await dev.gate.connect(ADDRESS, ME);
    expect(dev.remoteFile()).toMatchObject({ repo: "me/vault", ownerId: ME, repoId: REPO_ID, inherited: false, askOwner: false, stopped: null });
    expect(dev.remoteFile()?.confirmedAt).not.toBeNull();
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(await world.remoteHead()).toBe((await dev.git("rev-parse", "HEAD")).trim());

    await dev.gate.off();
    expect([dev.remoteFile(), await dev.origin(), dev.gate.status()]).toEqual([null, null, { mode: "off" }]);
    const [since, asked] = [dev.calls.length, dev.gh.calls.length];
    await dev.put(REF_B, fakeValue());
    await dev.sync.syncNow();
    expect([dev.network(since), dev.gh.calls.length]).toEqual([[], asked]);
    expect((await dev.secrets()).size).toBe(2);
    expect(dev.saved.at(-1)?.lastSeenRemote).toBeNull();
  });

  test("off while it is stopped", async () => {
    const dev = await world.device("a");
    dev.gh.collaborators = [ME, OTHER];
    await dev.sync.syncNow();
    await dev.gate.off();
    expect([dev.remoteFile(), dev.gate.status()]).toEqual([null, { mode: "off" }]);
  });
});

describe("TC-019 what is already in the repository", () => {
  test("nothing: vault none, and it connects", async () => {
    const dev = await localOnly();
    await emptyRemote();
    expect(await dev.gate.probe(ADDRESS)).toMatchObject({ ok: true, vault: "none" });
    expect(dev.remoteFile()).toBeNull(); // a probe saves nothing
    expect(await dev.origin()).toBeNull();
  });

  test("the same vault with newer records: both sides' keys are there afterwards", async () => {
    const dev = await localOnly();
    const b = await world.device("b");
    const theirs = await b.put(REF_B, fakeValue());
    await b.sync.syncNow();
    const mine = (await dev.secrets()).get(REF_A)?.value;
    expect(await dev.gate.probe(ADDRESS)).toMatchObject({ ok: true, vault: "same" });
    await dev.gate.connect(ADDRESS, ME);
    expect(await dev.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    const all = await dev.secrets();
    expect([all.get(REF_A)?.value, all.get(REF_B)?.value]).toEqual([mine, theirs.value]);
  });

  test.each([
    ["another vault", JSON.stringify({ format: 1, vaultId: "f".repeat(32), check: "x" }), "other", "other-vault"],
    ["a vault.json that is no JSON", "{", "unknown", "vault-unreadable"],
    ["a vault.json that is too big", `"${"x".repeat(70_000)}"`, "unknown", "vault-unreadable"],
  ])("%s: refused, no address kept, nothing sent", async (_name, text, vault, reason) => {
    const dev = await localOnly();
    await setVault(text);
    const [head, before] = [await world.remoteHead(), (await dev.git("rev-parse", "HEAD")).trim()];
    expect(await dev.gate.probe(ADDRESS)).toMatchObject({ ok: true, vault });
    await expect(dev.gate.connect(ADDRESS, ME)).rejects.toMatchObject({ reason });
    expect([dev.remoteFile(), await dev.origin(), dev.gate.status()]).toEqual([null, null, { mode: "off" }]);
    expect(await world.remoteHead()).toBe(head);
    expect((await dev.git("rev-parse", "HEAD")).trim()).toBe(before);
    expect(dev.network()).not.toContain("push");
  });

  test("the same vault id without a commit in common: refused", async () => {
    const dev = await localOnly();
    await setVault(JSON.stringify({ format: 1, vaultId: world.vaultId, check: "x" }));
    await expect(dev.gate.connect(ADDRESS, ME)).rejects.toMatchObject({ reason: "vault-unrelated" });
    expect(dev.remoteFile()).toBeNull();
  });
});

describe("TC-104 addresses that are no repository on GitHub", () => {
  test.each(["", "-x", "https://git.example.com/me/vault", "https://user:FAKE-pw@github.com/me/vault", "https://github.com/me", "me/vault", "https://github.com/me/..", "https://github.com/-me/vault", "file:///tmp/x", "https://github.com/me/vault/tree/main"])(
    "%s: not-github, and GitHub is not asked",
    async (address) => {
      const dev = await localOnly();
      expect(await dev.gate.probe(address)).toEqual({ ok: false, reason: "not-github", repo: null, account: null });
      await expect(dev.gate.connect(address, ME)).rejects.toMatchObject({ code: "bad_request", reason: "not-github" });
      expect(dev.gh.calls).toEqual([]);
    },
  );

  test("the usual ways to write it all name the same repository", async () => {
    const dev = await localOnly();
    for (const address of [" https://github.com/me/vault.git ", "https://github.com/me/vault/", "git@github.com:me/vault.git", "ssh://git@github.com/me/vault"]) {
      expect(await dev.gate.probe(address)).toMatchObject({ ok: true, repo: "me/vault" });
    }
  });
});

describe("TC-105 connecting is refused", () => {
  test("another account signed in between the question and the answer", async () => {
    const dev = await localOnly();
    await expect(dev.gate.connect(ADDRESS, OTHER)).rejects.toMatchObject({ reason: "account-changed" });
    expect(dev.remoteFile()).toBeNull();
  });

  test("a new address that is refused leaves the one in use as it is", async () => {
    const dev = await world.device("a");
    await dev.put(REF_A, fakeValue());
    Object.assign(dev.gh.repo, { full_name: "me/other", fork: true });
    await expect(dev.gate.connect("https://github.com/me/other", ME)).rejects.toMatchObject({ reason: "fork" });
    expect(dev.remoteFile()).toEqual(CONNECTED);
    expect(await dev.origin()).toBe(world.url);
  });
});

test("TC-107 the address changes while a sync runs: the commit of the old repository is not remembered for the new one", async () => {
  const dev = await world.device("a");
  await dev.put(REF_A, fakeValue());
  const second = join(world.root, "me", "second.git");
  await world.git(world.root, "init", "--bare", "--quiet", "-b", "vault", second);
  let changed = false;
  dev.hook.current = async (args) => {
    if (args[0] !== "ls-remote" || changed || dev.calls.every((c) => c.args[0] !== "push")) return null;
    changed = true; // the push to the first repository is through; its read-back is about to run
    dev.gh.repo.full_name = "me/second";
    const listed = { code: 0, stdout: `${(await dev.git("rev-parse", "HEAD")).trim()}\trefs/heads/vault\n`, stderr: "" };
    await dev.gate.connect("https://github.com/me/second", ME);
    return listed;
  };
  await dev.sync.syncNow();
  expect(changed).toBe(true);
  expect(dev.saved.at(-1)).toMatchObject({ status: "pending", lastSeenRemote: null });
  dev.hook.current = null;
  expect((await dev.sync.syncNow()).problem).toBeNull();
  expect((await world.git(second, "rev-parse", "refs/heads/vault")).trim()).toBe((await dev.git("rev-parse", "HEAD")).trim());
});
