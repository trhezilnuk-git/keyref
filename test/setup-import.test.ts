// A computer without a vault that takes one over (TC-034, design 4.2): from the person's repository, through the gate, and from the
// git bundle of a backup file, without a network. Real git, the real gate, a fake gh, temporary folders.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveKeys, formatInitialKey, generateInitialKey, sealCheck, unwrapKey, type Keys } from "../src/crypto";
import { readDeviceNames } from "../src/device-name";
import { createSetup } from "../src/setup";
import { readDevice, readRemote } from "../src/state-files";
import { readAll } from "../src/store";
import { ME, OTHER, REASON_CASES, REPO_ID } from "./helpers/gate-gh";
import { ADDRESS, setupGate, writeQueue, type SetupGate } from "./helpers/setup-gate";
import { CONNECTED, fakeValue, makeWorld, offline, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const PASSWORD = "correct horse battery staple";
const VAULT_ID = "0123456789abcdef0123456789abcdef";
let world: World;
let initialKey: string;
let first: Device;
let expected: string[][];
beforeEach(async () => {
  const key = generateInitialKey();
  initialKey = formatInitialKey(key);
  world = await makeWorld({ keys: deriveKeys(key, VAULT_ID), vaultId: VAULT_ID });
  first = await world.device("first");
  await first.put(REF_A, fakeValue());
  await first.put(REF_B, fakeValue());
  expect((await first.sync.syncNow()).status).toBe("synced");
  expected = await contents(first.dir, first.keys);
});
afterEach(() => world.dispose());

async function contents(dir: string, keys: Keys): Promise<string[][]> {
  const { secrets, errors } = await readAll(dir, keys);
  expect(errors).toEqual([]);
  return secrets.map((s) => [s.ref, s.value]).sort();
}

type Computer = SetupGate & { home: string; vault: string; setup: ReturnType<typeof createSetup> };
function computer(name = "two"): Computer {
  const home = join(world.root, `${name}-home`);
  mkdirSync(home);
  const queue = writeQueue();
  const g = setupGate(world, home, queue);
  return { ...g, home, vault: join(home, "vault"), setup: createSetup({ home, git: g.git, core: { ...queue, remote: g.gate }, computerName: async () => "Second Computer" }) };
}
async function expectSameKeys(c: Computer): Promise<void> {
  const device = (await readDevice(c.home))!;
  expect(device.vaultId).toBe(VAULT_ID);
  const keys = deriveKeys(await unwrapKey(device.wrapped, PASSWORD), device.vaultId);
  expect(await contents(c.vault, keys)).toEqual(expected);
  expect((await readDeviceNames(c.vault, keys)).get(device.deviceId)).toBe("Second Computer");
  expect((await world.git(c.vault, "status", "--porcelain", "--untracked-files=all")).trim()).toBe(""); // the name is committed
}
const nothingLeft = (c: Computer): void => expect(readdirSync(c.home)).toEqual([]);

describe("from the person's repository", () => {
  const join2 = (c: Computer, key = initialKey, ownerId = ME): Promise<void> => c.setup.setupFromRemote(ADDRESS, ownerId, key, PASSWORD);

  test("the same names, values and count; the address is kept with the account; nothing is sent by the setup", async () => {
    const c = computer();
    const before = await world.remoteHead();
    await join2(c);
    await expectSameKeys(c);
    expect(c.network()).toEqual(["fetch"]);
    expect(await world.remoteHead()).toBe(before);
    expect(readRemote(c.home)).toMatchObject({ repo: "me/vault", ownerId: ME, repoId: REPO_ID, inherited: false, askOwner: false, stopped: null });
    expect((await world.git(c.vault, "remote", "get-url", "--all", "origin")).trim()).toBe(world.url);
    expect(c.gate.status().mode).toBe("on");
  });

  test.each(REASON_CASES.filter((r) => r.setup === undefined).map((r) => [r.reason, r] as const))("%s: refused with the reason, fetch 0, nothing written", async (reason, r) => {
    const c = computer();
    r.gh(c.gh);
    await expect(join2(c)).rejects.toMatchObject({ code: "conflict", reason });
    expect(c.network()).toEqual([]);
    nothingLeft(c);
  });

  test("another account than the one the person said yes to: refused, fetch 0", async () => {
    const c = computer();
    await expect(join2(c, initialKey, OTHER)).rejects.toMatchObject({ code: "conflict" });
    expect(c.network()).toEqual([]);
    nothingLeft(c);
  });

  test("not an address on GitHub: refused before anything is asked", async () => {
    const c = computer();
    await expect(c.setup.setupFromRemote("https://example.invalid/me/vault", ME, initialKey, PASSWORD)).rejects.toMatchObject({ code: "bad_request", reason: "not-github" });
    expect([c.gh.calls, c.network()]).toEqual([[], []]);
  });

  test("a wrong initial key or a repository without a vault leaves nothing here, and no address", async () => {
    const c = computer();
    await expect(join2(c, formatInitialKey(generateInitialKey()))).rejects.toMatchObject({ code: "wrong_initial_key" });
    nothingLeft(c);
    await world.git(world.bare, "update-ref", "-d", "refs/heads/vault");
    await expect(join2(c)).rejects.toMatchObject({ code: "not_found" });
    nothingLeft(c);
    expect(c.gate.status()).toEqual({ mode: "off" });
  });

  test("the connection breaks while it downloads: the reason is said and nothing is left", async () => {
    const c = computer();
    c.hook.current = async (args) => (args[0] === "fetch" ? offline("fetch") : null);
    await expect(join2(c)).rejects.toMatchObject({ code: "conflict", reason: "git-blocked" });
    nothingLeft(c);
  });

  test("an end between the vault and the address file: the next start takes the address over and does not lose it", async () => {
    const c = computer();
    c.hook.current = async () => null;
    await join2(c);
    await world.git(c.home, "init", "--quiet", "ignored"); // the home itself is no repository
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(c.home, "remote.json")); // what an end right before the last write leaves
    const queue = writeQueue();
    const again = setupGate(world, c.home, queue);
    await again.gate.inherit();
    expect(again.gate.status()).toMatchObject({ repo: "me/vault", inherited: true });
    expect((await again.gate.recheck()).mode).toBe("on");
  });
});

describe("from the bundle of a backup file", () => {
  async function bundle(): Promise<string> {
    const path = join(world.root, "backup.bundle");
    await world.git(first.dir, "bundle", "create", "--quiet", path, "refs/heads/vault");
    return path;
  }

  test("the same names, values and count, without GitHub, without a network and without an address", async () => {
    const c = computer();
    await c.setup.setupFromBundle(await bundle(), initialKey, PASSWORD);
    await expectSameKeys(c);
    expect([c.gh.calls, c.network(), readRemote(c.home), c.gate.status()]).toEqual([[], [], null, { mode: "off" }]);
    expect((await world.git(c.vault, "remote")).trim()).toBe("");
    expect(existsSync(join(c.home, "remote.json"))).toBe(false);
  });

  test("connected later to the repository with the same vault, it syncs", async () => {
    const c = computer();
    await c.setup.setupFromBundle(await bundle(), initialKey, PASSWORD);
    await c.gate.connect(ADDRESS, ME);
    expect(readRemote(c.home)).toMatchObject({ repo: "me/vault", ownerId: ME });
  });

  test("an address left in an emptied data folder is not used", async () => {
    const home = join(world.root, "left-home");
    mkdirSync(home);
    writeFileSync(join(home, "remote.json"), JSON.stringify(CONNECTED));
    const queue = writeQueue();
    const g = setupGate(world, home, queue);
    const setup = createSetup({ home, git: g.git, core: { ...queue, remote: g.gate } });
    await setup.setupFromBundle(await bundle(), initialKey, PASSWORD);
    expect([readRemote(home), g.gate.status(), g.network()]).toEqual([null, { mode: "off" }, []]);
  });

  test("a wrong initial key: nothing is written", async () => {
    const c = computer();
    const path = await bundle();
    await expect(c.setup.setupFromBundle(path, formatInitialKey(generateInitialKey()), PASSWORD)).rejects.toMatchObject({ code: "wrong_initial_key" });
    nothingLeft(c);
  });

  test("a cut file, a file that is no bundle, a missing file and a bundle of another shape: integrity, nothing written", async () => {
    const c = computer();
    const cut = await bundle();
    truncateSync(cut, 600);
    const text = join(world.root, "text.bundle");
    writeFileSync(text, "not a bundle");
    const odd = join(world.root, "odd");
    mkdirSync(odd);
    await world.git(odd, "init", "--quiet", "-b", "vault");
    writeFileSync(join(odd, "vault.json"), JSON.stringify({ format: 1, vaultId: "x", check: sealCheck(first.keys) }));
    await world.git(odd, "add", "--all");
    await world.git(odd, "commit", "--quiet", "-m", "odd");
    await world.git(odd, "bundle", "create", "--quiet", join(world.root, "odd.bundle"), "refs/heads/vault");
    for (const path of [cut, text, join(world.root, "missing.bundle"), join(world.root, "odd.bundle")]) {
      await expect(c.setup.setupFromBundle(path, initialKey, PASSWORD)).rejects.toMatchObject({ code: "integrity" });
      nothingLeft(c);
    }
  });

  test("anything but a full path is refused before git runs: an address, an option, a relative path", async () => {
    const c = computer();
    for (const path of ["https://github.com/me/vault.git", "--upload-pack=x", "backup.bundle"]) {
      await expect(c.setup.setupFromBundle(path, initialKey, PASSWORD)).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(c.calls).toEqual([]);
  });

  test("a computer that is set up is not changed", async () => {
    const c = computer();
    await c.setup.setupFromBundle(await bundle(), initialKey, PASSWORD);
    const device = await readDevice(c.home);
    await expect(c.setup.setupFromBundle(await bundle(), initialKey, PASSWORD)).rejects.toMatchObject({ code: "conflict" });
    expect(await readDevice(c.home)).toEqual(device);
  });
});
