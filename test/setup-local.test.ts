// A first setup that ends without GitHub (design 4.2, REQ-001, REQ-002): the vault is made on this computer, and only then is an
// address tried, when the person gave one and said it is theirs. Real git, the real gate, a fake gh, temporary folders.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveKeys, unwrapKey } from "../src/crypto";
import { createSetup } from "../src/setup";
import { readDevice, readRemote } from "../src/state-files";
import { readAll, writeRecord } from "../src/store";
import { createSync, stateFile, type Sync } from "../src/sync";
import { NO_GH, OTHER, QUESTIONS, REASON_CASES, REPO_ID } from "./helpers/gate-gh";
import { ADDRESS, MINE, setupGate, writeQueue, type SetupGate } from "./helpers/setup-gate";
import { CONNECTED, fakeValue, makeWorld, REF_A, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const PASSWORD = "correct horse battery staple";
let world: World;
const syncs: Sync[] = [];
beforeEach(async () => void (world = await makeWorld()));
afterEach(async () => {
  for (const s of syncs.splice(0)) await s.close();
  await world.dispose();
});

type Computer = SetupGate & { home: string; vault: string; setup: ReturnType<typeof createSetup>; firstSync(): Promise<string> };
function computer(name = "one", before?: (home: string) => void): Computer {
  const home = join(world.root, `${name}-home`);
  mkdirSync(home);
  before?.(home);
  const queue = writeQueue();
  const g = setupGate(world, home, queue);
  const setup = createSetup({ home, git: g.git, core: { ...queue, remote: g.gate }, computerName: async () => "Test Computer" });
  const vault = join(home, "vault");
  const firstSync = async (): Promise<string> => {
    const device = (await readDevice(home))!;
    const keys = deriveKeys(await unwrapKey(device.wrapped, PASSWORD), device.vaultId);
    const sync = createSync({ vaultDir: vault, git: g.git, gate: g.gate, core: queue, keys: () => keys, ...stateFile(home), now: () => Date.now() });
    syncs.push(sync);
    return (await sync.syncNow()).status;
  };
  return { ...g, home, vault, setup, firstSync };
}
const refs = (): Promise<string> => world.git(world.bare, "for-each-ref", "--format=%(refname)");
async function finish(c: Computer, remote?: typeof MINE | null): Promise<unknown> {
  const pending = await c.setup.setupNew();
  return pending.confirm(pending.initialKey, PASSWORD, null, remote);
}
// The computer is set up, its vault opens with the password, and a key can be kept in it.
async function expectWorkingVault(c: Computer): Promise<void> {
  const device = (await readDevice(c.home))!;
  const keys = deriveKeys(await unwrapKey(device.wrapped, PASSWORD), device.vaultId);
  const value = fakeValue();
  const at = "2026-12-30T00:00:00.000Z";
  await writeRecord(c.vault, { ref: REF_A, value, envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: at, updatedAt: at, deviceId: device.deviceId, conflicts: [] }, keys);
  const { secrets, errors } = await readAll(c.vault, keys);
  expect(errors).toEqual([]);
  expect(secrets.map((s) => s.value)).toEqual([value]);
  expect((await world.git(c.vault, "ls-tree", "-r", "--name-only", "HEAD")).split("\n")).toEqual(expect.arrayContaining(["vault.json", `devices/${device.deviceId}.json`]));
}

describe("TC-030 no address", () => {
  test("without gh the setup ends: gh is not asked, no network command runs, no address is kept", async () => {
    const c = computer();
    for (const q of QUESTIONS) c.gh.replaced[q] = NO_GH;

    expect(await c.setup.availability()).toBe("new");
    expect(await finish(c)).toEqual({ remote: null });

    expect([c.gh.calls, c.network()]).toEqual([[], []]);
    expect(c.gate.status()).toEqual({ mode: "off" });
    expect(readRemote(c.home)).toBeNull();
    expect((await world.git(c.vault, "remote")).trim()).toBe("");
    await expectWorkingVault(c);
    expect(await c.setup.availability()).toBe("done");
  });

  test("the first sync after it commits here and sends nothing", async () => {
    const c = computer();
    await finish(c, null);
    expect(await c.firstSync()).toBe("pending");
    expect([c.gh.calls, c.network(), await refs()]).toEqual([[], [], ""]);
  });

  test("an address left by a data folder that was emptied is not used for the new vault", async () => {
    const c = computer("left", (home) => {
      writeFileSync(join(home, "remote.json"), JSON.stringify(CONNECTED));
      writeFileSync(join(home, "state.json"), JSON.stringify({ status: "synced", lastSyncedAt: null, lastSeenRemote: "a".repeat(40), problem: null }));
    });
    expect(c.gate.status().mode).toBe("on");
    await finish(c);
    expect([readRemote(c.home), c.gate.status()]).toEqual([null, { mode: "off" }]);
    await c.firstSync();
    expect([c.network(), await refs()]).toEqual([[], ""]);
  });
});

describe("an address the person said yes to", () => {
  test("the vault is made here first, then connected; nothing is sent before the first sync, which sends all of it", async () => {
    const c = computer();
    let devicesWhenAsked: boolean | null = null;
    c.gh.before = () => void (devicesWhenAsked ??= existsSync(join(c.home, "device.json")));

    expect(await finish(c, MINE)).toEqual({ remote: { ok: true } });

    expect(devicesWhenAsked as boolean | null).toBe(true);
    expect(c.network()).toEqual(["ls-remote"]);
    expect(readRemote(c.home)).toMatchObject({ repo: "me/vault", ownerId: MINE.ownerId, repoId: REPO_ID, inherited: false, askOwner: false, stopped: null });
    expect(await refs()).toBe("");
    expect(await c.firstSync()).toBe("synced");
    expect(await world.remoteHead()).toBe((await world.git(c.vault, "rev-parse", "HEAD")).trim());
  });

  test.each(REASON_CASES.filter((r) => r.setup === undefined).map((r) => [r.reason, r] as const))("TC-033 %s: the setup ends, nothing is sent or kept of the address, keys are kept here", async (reason, r) => {
    const c = computer();
    r.gh(c.gh);
    const answer = (await finish(c, MINE)) as { remote: { ok: boolean; reason?: string } };
    expect(answer.remote.ok).toBe(false);
    expect(answer.remote.reason).toBe(reason);
    expect([c.network(), await refs(), readRemote(c.home), c.gate.status()]).toEqual([[], "", null, { mode: "off" }]);
    await expectWorkingVault(c);
  });

  test("another account than the one the person said yes to", async () => {
    const c = computer();
    expect(await finish(c, { address: ADDRESS, ownerId: OTHER })).toMatchObject({ remote: { ok: false } });
    expect([c.network(), readRemote(c.home)]).toEqual([[], null]);
  });

  test("not an address on GitHub", async () => {
    const c = computer();
    expect(await finish(c, { ...MINE, address: "https://example.invalid/me/vault" })).toEqual({ remote: { ok: false, reason: "not-github" } });
    expect([c.gh.calls, c.network()]).toEqual([[], []]);
    await expectWorkingVault(c);
  });

  test("a repository that holds another vault: this computer keeps its own, and that one is not touched", async () => {
    await world.device("someone");
    const before = await world.remoteHead();
    const c = computer();
    expect(await finish(c, MINE)).toEqual({ remote: { ok: false, reason: "other-vault" } });
    expect([await world.remoteHead(), readRemote(c.home), c.network().includes("push")]).toEqual([before, null, false]);
    await expectWorkingVault(c);
  });

  // Security review, finding 1: the setup used to take the address of the app's folder and push there past the gate.
  test.each([["without an address", null], ["with its address", MINE]] as const)("the app's folder names somebody else's private repository, which I may write to (%s): nothing is sent there", async (_name, remote) => {
    const app = join(world.root, "app");
    mkdirSync(app);
    await world.git(app, "init", "--quiet", "-b", "main");
    await world.git(app, "remote", "add", "origin", world.bare);
    const c = computer("one", (home) => {
      mkdirSync(join(home, "app"));
      writeFileSync(join(home, "app", "checkout"), app);
    });
    c.gh.repo.owner.id = OTHER;
    expect(c.gh.repo.private).toBe(true);
    const done = await finish(c, remote);
    if (remote === null) expect([done, c.gh.calls]).toEqual([{ remote: null }, []]);
    else expect(done).toMatchObject({ remote: { ok: false } });
    await expectWorkingVault(c);
    await c.gate.inherit(); // the next start of the daemon, and its first sync
    expect(await c.firstSync()).not.toBe("synced");
    expect([await refs(), c.network().filter((command) => command === "push")]).toEqual(["", []]);
  });

  test("a wrong key or password asks GitHub nothing and changes nothing", async () => {
    const c = computer();
    const pending = await c.setup.setupNew();
    await expect(pending.confirm("not-a-key", PASSWORD, null, MINE)).rejects.toMatchObject({ code: "wrong_initial_key" });
    await expect(pending.confirm(pending.initialKey, "short", null, MINE)).rejects.toMatchObject({ code: "bad_request" });
    expect([c.gh.calls, c.network(), readdirSync(c.home)]).toEqual([[], [], []]);
  });
});

test("the initial key is in no file, no git command and no gh command, also with an address", async () => {
  const c = computer();
  const pending = await c.setup.setupNew();
  await pending.confirm(pending.initialKey, PASSWORD, null, MINE);
  const plain = pending.initialKey;
  expect(JSON.stringify([c.calls, c.gh.calls])).not.toContain(plain);
  for (const name of ["device.json", "remote.json"]) expect(readFileSync(join(c.home, name), "utf8")).not.toContain(plain);
});
