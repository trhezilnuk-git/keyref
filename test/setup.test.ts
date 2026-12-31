// First setup on a new vault, setup from the repository with the initial key, and the password change (src/setup.ts). Real git, a
// local bare repository behind the real gate, a fake gh, a temporary home for every device. What happens without an address, with a
// refused one and from a backup file: test/setup-local.test.ts and test/setup-import.test.ts. Nothing here touches the network, the
// person's data folder or their git configuration.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { deriveKeys, formatInitialKey, generateInitialKey, openCheck, parseInitialKey, unwrapKey } from "../src/crypto";
import { readDeviceNames } from "../src/device-name";
import { KeyrefError } from "../src/errors";
import { OUTPUT_TOO_LARGE_CODE, type GitRunner } from "../src/git-tools";
import { createSetup, PENDING_TTL_MS, type SetupDeps } from "../src/setup";
import { readDevice } from "../src/state-files";
import { readAll, writeRecord } from "../src/store";
import { createSync, stateFile, VAULT_ATTRIBUTES } from "../src/sync";
import type { Secret } from "../src/types";
import { ADDRESS, MINE, setupGate, writeQueue, type GitCall, type Hook } from "./helpers/setup-gate";
import { ME, type GateGh } from "./helpers/gate-gh";
import { fakeValue, makeWorld, openGate, REF_A, REF_B, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);

const PASSWORD = "correct horse battery staple";
const OTHER_PASSWORD = "another quite long password";

let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

type Machine = {
  home: string;
  gh: GateGh;
  calls: GitCall[];
  hook: { current: Hook | null };
  clock: { now: number };
  setup: ReturnType<typeof createSetup>;
  git: GitRunner;
};

// A computer with its own data folder.
async function machine(name: string, over: Partial<SetupDeps> = {}): Promise<Machine> {
  const home = join(world.root, `${name}-home`);
  mkdirSync(home);
  const clock = { now: Date.parse("2026-12-25T05:00:00.000Z") };
  const queue = writeQueue();
  const { gate, gh, calls, hook, git } = setupGate(world, home, queue);
  const setup = createSetup({ home, git, core: { ...queue, remote: gate }, now: () => clock.now, ...over });
  return { home, gh, calls, hook, clock, setup, git };
}
const takeOver = (m: Machine, initialKey: string, password: string): Promise<void> => m.setup.setupFromRemote(ADDRESS, ME, initialKey, password);

// Every file of a folder with a hash of its bytes: two equal snapshots mean nothing was written, changed or removed.
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const info = lstatSync(path);
      if (info.isDirectory()) {
        out[`${relative(dir, path)}/`] = "dir";
        walk(path);
      } else out[relative(dir, path)] = info.isSymbolicLink() ? "link" : createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

// A well-formed initial key that belongs to no vault.
const wrongKeyOfRightShape = (): string => formatInitialKey(generateInitialKey());

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err instanceof KeyrefError ? err.code : `other:${String(err)}`;
  }
}

// The first device through the whole flow; returns what a test needs to go on from there.
async function firstDevice(name = "one"): Promise<{ m: Machine; initialKey: string }> {
  const m = await machine(name);
  const pending = await m.setup.setupNew();
  expect(await pending.confirm(pending.initialKey, PASSWORD, null, MINE)).toEqual({ remote: { ok: true } });
  await world.git(join(m.home, "vault"), "push", "--quiet", "origin", "HEAD:refs/heads/vault"); // the first sync
  return { m, initialKey: pending.initialKey };
}

describe("availability", () => {
  test("a device without its device.json is new, whatever a repository holds, and nothing is asked", async () => {
    await firstDevice();
    const m = await machine("fresh");
    expect(await m.setup.availability()).toBe("new");
    expect([m.calls, m.gh.calls]).toEqual([[], []]);
  });

  test("a device that has its device.json is done", async () => {
    const { m } = await firstDevice();
    expect(await m.setup.availability()).toBe("done");
  });

});

describe("setupNew: nothing is written before the person confirms", () => {
  test("it shows a well-formed initial key and writes nothing at all, here or on the remote", async () => {
    const m = await machine("new");
    const before = snapshot(m.home);
    const remoteBefore = (await world.git(world.bare, "for-each-ref")).trim();
    const pending = await m.setup.setupNew();
    expect(parseInitialKey(pending.initialKey)).toHaveLength(32);
    expect(snapshot(m.home)).toEqual(before);
    expect((await world.git(world.bare, "for-each-ref")).trim()).toBe(remoteBefore);
    expect(m.calls.some((c) => c.args.includes("push"))).toBe(false);
  });

  test("a wrong retyped key changes nothing, here or there, and the right one then works", async () => {
    const m = await machine("new");
    const pending = await m.setup.setupNew();
    const before = snapshot(m.home);
    const remoteBefore = (await world.git(world.bare, "for-each-ref")).trim();
    for (const wrong of ["", "not a key", wrongKeyOfRightShape(), pending.initialKey.slice(0, -1)]) {
      expect(await codeOf(pending.confirm(wrong, PASSWORD))).toBe("wrong_initial_key");
    }
    expect(snapshot(m.home)).toEqual(before);
    expect((await world.git(world.bare, "for-each-ref")).trim()).toBe(remoteBefore);
    await pending.confirm(pending.initialKey.toLowerCase().replaceAll("-", " "), PASSWORD); // spaces and case do not matter
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("a password that is too short changes nothing and the pending setup stays usable", async () => {
    const m = await machine("new");
    const pending = await m.setup.setupNew();
    const before = snapshot(m.home);
    expect(await codeOf(pending.confirm(pending.initialKey, "short"))).toBe("bad_request");
    expect(snapshot(m.home)).toEqual(before);
    await pending.confirm(pending.initialKey, PASSWORD);
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("confirm writes the whole vault in one commit, with the address the person gave", async () => {
    const { m, initialKey } = await firstDevice();
    const device = await readDevice(m.home);
    expect(device).not.toBeNull();
    const key = parseInitialKey(initialKey);
    const unwrapped = await unwrapKey(device!.wrapped, PASSWORD);
    expect(unwrapped.equals(key)).toBe(true);
    const vault = join(m.home, "vault");
    const file = JSON.parse(readFileSync(join(vault, "vault.json"), "utf8")) as { format: number; vaultId: string; check: string };
    expect(file.format).toBe(1);
    expect(file.vaultId).toBe(device!.vaultId);
    openCheck(file.check, deriveKeys(key, file.vaultId));
    expect(readFileSync(join(vault, ".gitattributes"), "utf8")).toBe(VAULT_ATTRIBUTES);
    const head = (await world.git(vault, "rev-parse", "HEAD")).trim();
    expect((await world.git(world.bare, "rev-parse", "refs/heads/vault")).trim()).toBe(head);
    expect((await world.git(vault, "remote", "get-url", "origin")).trim()).toBe(world.url);
    // this computer's sealed first name is in the first commit: nothing is left to commit
    expect((await world.git(vault, "status", "--porcelain", "--untracked-files=all")).trim()).toBe("");
    expect((await world.git(world.bare, "ls-tree", "-r", "--name-only", "refs/heads/vault")).split("\n")).toContain(`devices/${device!.deviceId}.json`);
    expect((await world.git(vault, "rev-list", "--count", "HEAD")).trim()).toBe("1");
    expect(statSync(join(m.home, "device.json")).isFile()).toBe(true);
    expect(readdirSync(m.home).filter((name) => name.startsWith("."))).toEqual([]); // no temporary folder is left
  });

  test("the initial key is in no file, no git command and no gh command", async () => {
    const { m, initialKey } = await firstDevice();
    const plain = initialKey.replaceAll("-", "");
    for (const call of m.calls) for (const arg of call.args) expect(arg.replaceAll("-", "")).not.toContain(plain);
    for (const arg of m.gh.calls.flat()) expect(arg).not.toContain(plain);
    const seen = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? seen(join(dir, e.name)) : [join(dir, e.name)]));
    for (const path of seen(m.home)) {
      const text = readFileSync(path, "latin1");
      expect(text.includes(plain)).toBe(false);
      expect(text.includes(initialKey)).toBe(false);
      expect(text.includes(PASSWORD)).toBe(false);
    }
  });

  test("device.json holds the key only wrapped by the password", async () => {
    const { m, initialKey } = await firstDevice();
    const device = await readDevice(m.home);
    expect(await codeOf(unwrapKey(device!.wrapped, OTHER_PASSWORD))).toBe("wrong_password");
    expect((await unwrapKey(device!.wrapped, PASSWORD)).equals(parseInitialKey(initialKey))).toBe(true);
  });
});

describe("D135: the initial key check starts with the setup", () => {
  const DAY = 86_400_000;
  const state = (home: string) => JSON.parse(readFileSync(join(home, "keycheck.json"), "utf8"));

  test("a new vault: due seven days after the setup, with the two kinds of place chosen on the key screen", async () => {
    const m = await machine("one");
    const pending = await m.setup.setupNew();
    await pending.confirm(pending.initialKey, PASSWORD, ["paper", "password-manager"]);
    const s = state(m.home);
    expect(s.dueAt).toBe(new Date(m.clock.now + 7 * DAY).toISOString());
    expect(s.places).toEqual(["paper", "password-manager"]);
    expect(s.lastCheckAt).toBeNull();
  });

  test("a device that joined with the initial key: due in ninety days, no kinds of place", async () => {
    const { initialKey } = await firstDevice();
    const two = await machine("two");
    await takeOver(two, initialKey, OTHER_PASSWORD);
    const s = state(two.home);
    expect(s.dueAt).toBe(new Date(two.clock.now + 90 * DAY).toISOString());
    expect(s.places).toBeNull();
  });

  test("a state file that cannot be written does not undo or fail the setup", async () => {
    const m = await machine("one");
    mkdirSync(join(m.home, "keycheck.json"));
    const pending = await m.setup.setupNew();
    await pending.confirm(pending.initialKey, PASSWORD, ["paper", "safe"]);
    expect(await readDevice(m.home)).not.toBeNull();
  });

  test("kinds of place that are not two different known ones are refused before anything is written", async () => {
    const m = await machine("one");
    const pending = await m.setup.setupNew();
    const before = snapshot(m.home);
    expect(await codeOf(pending.confirm(pending.initialKey, PASSWORD, ["paper", "paper"] as never))).toBe("bad_request");
    expect(snapshot(m.home)).toEqual(before);
    await pending.confirm(pending.initialKey, PASSWORD, ["paper", "other"]);
  });
});

describe("S12: one pending setup at a time, ten minutes, no sharing", () => {
  test("D81: a new setup takes the place of an open one (the screen was closed): the old key is dead, the new one works", async () => {
    const m = await machine("new");
    const first = await m.setup.setupNew();
    const second = await m.setup.setupNew();
    expect(second.initialKey).not.toBe(first.initialKey);
    const before = snapshot(m.home);
    expect(await codeOf(first.confirm(first.initialKey, PASSWORD))).toBe("not_found");
    expect(snapshot(m.home)).toEqual(before);
    await second.confirm(second.initialKey, PASSWORD);
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("D81: while a confirmation is being processed nothing can take its place (409), and it still finishes", async () => {
    const m = await machine("new");
    const first = await m.setup.setupNew();
    let reached: () => void = () => {};
    const inWork = new Promise<void>((resolve) => (reached = resolve));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    m.hook.current = async (args) => {
      if (args[0] !== "commit") return null;
      reached();
      await gate; // the confirmation waits here, while the vault is made
      return null;
    };
    const confirming = first.confirm(first.initialKey, PASSWORD);
    await inWork;
    expect(await codeOf(m.setup.setupNew())).toBe("conflict");
    release();
    await confirming;
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("D81: after a refused confirmation the setup can be replaced again", async () => {
    const m = await machine("new");
    const first = await m.setup.setupNew();
    expect(await codeOf(first.confirm(wrongKeyOfRightShape(), PASSWORD))).toBe("wrong_initial_key");
    const second = await m.setup.setupNew();
    await second.confirm(second.initialKey, PASSWORD);
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("after ten minutes it is gone: confirm finds nothing and writes nothing, and a new one can be made", async () => {
    const m = await machine("new");
    const stale = await m.setup.setupNew();
    const before = snapshot(m.home);
    m.clock.now += PENDING_TTL_MS + 1;
    expect(await codeOf(stale.confirm(stale.initialKey, PASSWORD))).toBe("not_found");
    expect(snapshot(m.home)).toEqual(before);
    const next = await m.setup.setupNew();
    expect(next.initialKey).not.toBe(stale.initialKey);
    expect(await codeOf(stale.confirm(stale.initialKey, PASSWORD))).toBe("not_found"); // the old one stays dead
    await next.confirm(next.initialKey, PASSWORD);
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("the ten minutes are ten minutes, not a constant that moves with the code", async () => {
    expect(PENDING_TTL_MS).toBe(600_000);
    const m = await machine("new");
    const pending = await m.setup.setupNew();
    m.clock.now += 600_001;
    expect(await codeOf(pending.confirm(pending.initialKey, PASSWORD))).toBe("not_found");
  });

  test("just inside the ten minutes it still works", async () => {
    const m = await machine("new");
    const pending = await m.setup.setupNew();
    m.clock.now += PENDING_TTL_MS - 1;
    await pending.confirm(pending.initialKey, PASSWORD);
    expect(existsSync(join(m.home, "device.json"))).toBe(true);
  });

  test("a confirmed setup cannot be confirmed again", async () => {
    const m = await machine("new");
    const pending = await m.setup.setupNew();
    await pending.confirm(pending.initialKey, PASSWORD);
    expect(await codeOf(pending.confirm(pending.initialKey, OTHER_PASSWORD))).toBe("not_found");
    expect(await codeOf(m.setup.setupNew())).toBe("conflict"); // this device is set up
  });

  test("a restart in the middle loses the pending key and nothing else: nothing was written, a new setup works", async () => {
    const m = await machine("new");
    const lost = await m.setup.setupNew();
    const before = snapshot(m.home);
    const restarted = await machine("new-again");
    expect(snapshot(m.home)).toEqual(before);
    expect(await restarted.setup.availability()).toBe("new");
    expect(lost.initialKey).toBeTruthy();
    const fresh = await restarted.setup.setupNew();
    expect(fresh.initialKey).not.toBe(lost.initialKey);
    await fresh.confirm(fresh.initialKey, PASSWORD);
    expect(existsSync(join(restarted.home, "device.json"))).toBe(true);
  });
});

describe("setupNew: what an interrupted setup left", () => {
  test("leftovers of an interrupted setup are put aside or removed, and the setup goes through", async () => {
    const m = await machine("leftover");
    mkdirSync(join(m.home, "vault"), { recursive: true });
    writeFileSync(join(m.home, "vault", "stale.txt"), "half made");
    mkdirSync(join(m.home, ".vault-setup-0123456789abcdef"));
    const pending = await m.setup.setupNew();
    await pending.confirm(pending.initialKey, PASSWORD);
    expect(existsSync(join(m.home, "vault", "vault.json"))).toBe(true);
    expect(existsSync(join(m.home, "vault", "stale.txt"))).toBe(false);
    expect(existsSync(join(m.home, ".vault-setup-0123456789abcdef"))).toBe(false);
  });
});

// A second computer joins the vault of the first with only the initial key.
describe("setupFromRemote", () => {
  async function withSecret(): Promise<{ one: Machine; initialKey: string; value: string }> {
    const { m: one, initialKey } = await firstDevice();
    const device = (await readDevice(one.home))!;
    const keys = deriveKeys(parseInitialKey(initialKey), device.vaultId);
    const value = fakeValue();
    const at = "2026-12-25T00:00:00.000Z";
    const secret: Secret = { ref: REF_A, value, envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: at, updatedAt: at, deviceId: device.deviceId, conflicts: [] };
    await writeRecord(join(one.home, "vault"), secret, keys);
    const sync = createSync({
      vaultDir: join(one.home, "vault"),
      git: one.git,
      gate: openGate(one.git),
      core: { enqueue: (job) => job() },
      keys: () => keys,
      ...stateFile(one.home),
      now: () => Date.now(),
    });
    expect((await sync.syncNow()).status).toBe("synced");
    await sync.close();
    return { one, initialKey, value };
  }

  test("the initial key alone brings the values back on a new computer, under a new password and a new device id", async () => {
    const { one, initialKey, value } = await withSecret();
    const two = await machine("two");
    await takeOver(two, initialKey, OTHER_PASSWORD);
    const a = (await readDevice(one.home))!;
    const b = (await readDevice(two.home))!;
    expect(b.vaultId).toBe(a.vaultId);
    expect(b.deviceId).not.toBe(a.deviceId);
    const keys = deriveKeys(await unwrapKey(b.wrapped, OTHER_PASSWORD), b.vaultId);
    const { secrets, errors } = await readAll(join(two.home, "vault"), keys);
    expect(errors).toEqual([]);
    expect(secrets.map((s) => [s.ref, s.value])).toEqual([[REF_A, value]]);
    expect((await world.git(join(two.home, "vault"), "status", "--porcelain", "--untracked-files=all")).trim()).toBe(""); // the new computer's sealed first name is committed by the setup itself
  });

  test("the second computer's first name is committed by the setup and waits for the first sync", async () => {
    const { initialKey, value } = await withSecret();
    const two = await machine("two");
    const before = (await world.git(world.bare, "rev-parse", "refs/heads/vault")).trim();
    await takeOver(two, initialKey, OTHER_PASSWORD);
    const b = (await readDevice(two.home))!;
    const vault = join(two.home, "vault");
    expect((await world.git(world.bare, "rev-parse", "refs/heads/vault")).trim()).toBe(before); // nothing reached the remote
    expect((await world.git(vault, "status", "--porcelain", "--untracked-files=all")).trim()).toBe(""); // but it is committed, not lost
    expect((await world.git(vault, "ls-tree", "-r", "--name-only", "HEAD")).split("\n")).toContain(`devices/${b.deviceId}.json`);
    const keys = deriveKeys(await unwrapKey(b.wrapped, OTHER_PASSWORD), b.vaultId);
    const { secrets } = await readAll(vault, keys);
    expect(secrets.map((s) => s.value)).toEqual([value]);
  });

  test("a computer name that cannot be read in 2 seconds does not hold the setup: the first name is the generic one", async () => {
    const m = await machine("slowname", { computerName: () => new Promise<string>(() => {}) });
    const started = Date.now();
    const pending = await m.setup.setupNew();
    await pending.confirm(pending.initialKey, PASSWORD);
    expect(Date.now() - started).toBeLessThan(6000);
    const device = (await readDevice(m.home))!;
    const keys = deriveKeys(await unwrapKey(device.wrapped, PASSWORD), device.vaultId);
    expect([...readDeviceNames(join(m.home, "vault"), keys).values()]).toEqual([`Computer ${device.deviceId.slice(0, 4)}`]);
  });

  test("a wrong initial key changes no file, here or on the remote, and leaves no folder behind (also for a badly written one)", async () => {
    const { initialKey } = await withSecret();
    const two = await machine("two");
    const before = snapshot(two.home);
    const remote = (await world.git(world.bare, "for-each-ref")).trim();
    for (const wrong of [wrongKeyOfRightShape(), "garbage", "", initialKey.slice(0, 20)]) {
      expect(await codeOf(takeOver(two, wrong, PASSWORD))).toBe("wrong_initial_key");
    }
    expect(snapshot(two.home)).toEqual(before);
    expect((await world.git(world.bare, "for-each-ref")).trim()).toBe(remote);
    expect(readdirSync(two.home)).toEqual([]);
    await takeOver(two, initialKey, PASSWORD); // and the right one still works afterwards
    expect(existsSync(join(two.home, "device.json"))).toBe(true);
  });

  test("a password that is too short changes nothing", async () => {
    const { initialKey } = await withSecret();
    const two = await machine("two");
    expect(await codeOf(takeOver(two, initialKey, "short"))).toBe("bad_request");
    expect(readdirSync(two.home)).toEqual([]);
  });

  test("no vault on the remote: not found, nothing written", async () => {
    const two = await machine("two");
    expect(await codeOf(takeOver(two, wrongKeyOfRightShape(), PASSWORD))).toBe("not_found");
    expect(readdirSync(two.home)).toEqual([]);
  });

  test("a remote vault.json that is damaged, too big or from another shape stops with nothing written", async () => {
    await withSecret();
    const evil = join(world.root, "evil");
    await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, evil);
    for (const text of ["not json", JSON.stringify({ format: 1 }), JSON.stringify({ format: 1, vaultId: "0".repeat(32), check: "x".repeat(70_000) })]) {
      writeFileSync(join(evil, "vault.json"), text);
      await world.git(evil, "commit", "--quiet", "-am", "evil");
      await world.git(evil, "push", "--quiet", "origin", "vault:refs/heads/vault");
      const two = await machine(`two-${text.length}`);
      expect(await codeOf(takeOver(two, wrongKeyOfRightShape(), PASSWORD))).toBe("integrity");
      expect(readdirSync(two.home)).toEqual([]);
    }
  });

  test("links and strange files on the remote do not become links or files outside the vault folder", async () => {
    const { initialKey } = await withSecret();
    const evil = join(world.root, "evil");
    await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, evil);
    writeFileSync(join(evil, "target"), "/etc/passwd");
    const blob = (await world.git(evil, "hash-object", "-w", join(evil, "target"))).trim();
    await world.git(evil, "update-index", "--add", "--cacheinfo", `120000,${blob},records/${"b".repeat(64)}.json`);
    await world.git(evil, "commit", "--quiet", "-m", "link");
    await world.git(evil, "push", "--quiet", "origin", "vault:refs/heads/vault");
    const two = await machine("two");
    await takeOver(two, initialKey, PASSWORD);
    const link = join(two.home, "vault", "records", `${"b".repeat(64)}.json`);
    if (existsSync(link)) expect(lstatSync(link).isSymbolicLink()).toBe(false);
    expect(readdirSync(two.home).sort()).toEqual(["device.json", "keycheck.json", "remote.json", "vault"]); // keycheck.json: our own state (D135)
  });

  test("the remote's own .gitattributes cannot change the bytes of a file when it is unpacked", async () => {
    const { initialKey } = await withSecret();
    const evil = join(world.root, "evil");
    await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, evil);
    const name = `records/${"c".repeat(64)}.json`;
    writeFileSync(join(evil, ".gitattributes"), "* text eol=crlf\n");
    mkdirSync(join(evil, "records"), { recursive: true });
    writeFileSync(join(evil, name), "a\nb\n");
    await world.git(evil, "add", "--all", "--force");
    await world.git(evil, "commit", "--quiet", "-m", "crlf");
    await world.git(evil, "push", "--quiet", "origin", "vault:refs/heads/vault");
    const two = await machine("two");
    await takeOver(two, initialKey, PASSWORD);
    expect(readFileSync(join(two.home, "vault", name), "utf8")).toBe("a\nb\n");
  });

  test("a second setup on a device that is set up is refused and changes nothing", async () => {
    const { initialKey } = await withSecret();
    const two = await machine("two");
    await takeOver(two, initialKey, PASSWORD);
    const before = snapshot(two.home);
    expect(await codeOf(takeOver(two, initialKey, OTHER_PASSWORD))).toBe("conflict");
    expect(snapshot(two.home)).toEqual(before);
  });

});

describe("changePassword: this device only", () => {
  test("the new password opens this device's file, the old one no longer does, the other device and the remote are untouched", async () => {
    const { m: one, initialKey } = await firstDevice();
    const two = await machine("two");
    await takeOver(two, initialKey, OTHER_PASSWORD);
    const remote = (await world.git(world.bare, "for-each-ref")).trim();
    const twoBefore = snapshot(two.home);
    const oneBefore = (await readDevice(one.home))!;
    const callsBefore = one.calls.length;

    await one.setup.changePassword(PASSWORD, "a brand new password");
    const oneAfter = (await readDevice(one.home))!;
    expect(oneAfter.deviceId).toBe(oneBefore.deviceId);
    expect(oneAfter.vaultId).toBe(oneBefore.vaultId);
    expect((await unwrapKey(oneAfter.wrapped, "a brand new password")).equals(parseInitialKey(initialKey))).toBe(true);
    expect(await codeOf(unwrapKey(oneAfter.wrapped, PASSWORD))).toBe("wrong_password");

    expect(snapshot(two.home)).toEqual(twoBefore);
    expect((await unwrapKey((await readDevice(two.home))!.wrapped, OTHER_PASSWORD)).equals(parseInitialKey(initialKey))).toBe(true);
    expect((await world.git(world.bare, "for-each-ref")).trim()).toBe(remote);
    expect(one.calls.length).toBe(callsBefore); // no git command at all
  });

  test("a wrong old password changes nothing; a short new one changes nothing; neither runs git", async () => {
    const { m } = await firstDevice();
    const before = snapshot(m.home);
    const callsBefore = m.calls.length;
    expect(await codeOf(m.setup.changePassword(OTHER_PASSWORD, "a brand new password"))).toBe("wrong_password");
    expect(await codeOf(m.setup.changePassword(PASSWORD, "short"))).toBe("bad_request");
    expect(snapshot(m.home)).toEqual(before);
    expect(m.calls.length).toBe(callsBefore);
  });

  test("on a device that is not set up it says so", async () => {
    const m = await machine("empty");
    expect(await codeOf(m.setup.changePassword(PASSWORD, OTHER_PASSWORD))).toBe("setup_required");
  });
});

// K1, K2, K3 (security review): the app folder's remote is read in full before anything runs against the network.
describe("the attributes of the vault", () => {
  test("K2: the vault made from the remote has the attributes in .git/info, whatever the remote's own file says", async () => {
    const { initialKey } = await firstDevice();
    const two = await machine("two");
    await takeOver(two, initialKey, PASSWORD);
    expect(readFileSync(join(two.home, "vault", ".git", "info", "attributes"), "utf8")).toBe(VAULT_ATTRIBUTES);
    const out = await world.git(join(two.home, "vault"), "check-attr", "text", "ident", "filter", "eol", "working-tree-encoding", "--", "records/x.json");
    for (const attr of ["text", "ident", "filter", "eol", "working-tree-encoding"]) expect(out).toContain(`${attr}: unset`);
  });
});

// Mutation gaps found by the verification (D81): what an unfinished setup leaves, the order of the last two writes, the remote's limits.
describe("an unfinished setup, and the remote's limits", () => {
  test("a vault folder left by an unfinished setup is put aside with its contents, never deleted", async () => {
    const m = await machine("left");
    mkdirSync(join(m.home, "vault"));
    writeFileSync(join(m.home, "vault", "marker.txt"), "left behind");
    const pending = await m.setup.setupNew();
    await pending.confirm(pending.initialKey, PASSWORD);
    const aside = readdirSync(m.home).filter((n) => n.startsWith("vault.old-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(m.home, aside[0] as string, "marker.txt"), "utf8")).toBe("left behind");
    expect(existsSync(join(m.home, "vault", ".git"))).toBe(true);
  });

  test("device.json is written last: when that fails the vault is already in place, and the next setup puts it aside and succeeds", async () => {
    const m = await machine("last");
    const pending = await m.setup.setupNew();
    // Right after the vault was made, something takes the name device.json (a folder: it cannot be written over).
    m.hook.current = async (args, cwd) => {
      if (args[0] !== "commit" || !cwd.includes(".vault-setup-")) return null;
      const real = await world.gitRaw(args, { cwd });
      mkdirSync(join(m.home, "device.json"));
      return real;
    };
    await expect(pending.confirm(pending.initialKey, PASSWORD)).rejects.toBeDefined();
    expect(existsSync(join(m.home, "vault", ".git"))).toBe(true); // renamed in before device.json was tried
    expect(lstatSync(join(m.home, "device.json")).isDirectory()).toBe(true);
    m.hook.current = null;
    rmSync(join(m.home, "device.json"), { recursive: true });
    await pending.confirm(pending.initialKey, PASSWORD); // the same screen, once more
    expect(lstatSync(join(m.home, "device.json")).isFile()).toBe(true);
    expect(readdirSync(m.home).some((n) => n.startsWith("vault.old-"))).toBe(true);
  });

  test("a vault.json over 64 KiB on the remote is refused even when it is otherwise valid", async () => {
    const { initialKey } = await firstDevice();
    const evil = join(world.root, "evil-big");
    await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, evil);
    const text = readFileSync(join(evil, "vault.json"), "utf8");
    writeFileSync(join(evil, "vault.json"), `${text.trimEnd()}${" ".repeat(70 * 1024)}\n`); // still valid JSON of the same vault
    await world.git(evil, "add", "--all", "--force");
    await world.git(evil, "commit", "--quiet", "-m", "big");
    await world.git(evil, "push", "--quiet", "origin", "vault:refs/heads/vault");
    const two = await machine("two");
    expect(await codeOf(takeOver(two, initialKey, PASSWORD))).toBe("integrity");
    expect(existsSync(join(two.home, "device.json"))).toBe(false);
    expect(readdirSync(two.home)).toEqual([]);
  });

  test("an absurd tree listing stops the join: the listing is read with a limit and the limit is honoured", async () => {
    const { initialKey } = await firstDevice();
    const two = await machine("two");
    let listed = 0;
    two.hook.current = async (args) => {
      if (args[0] !== "ls-tree") return null;
      listed += 1;
      return { code: OUTPUT_TOO_LARGE_CODE, stdout: "", stderr: "" };
    };
    expect(await codeOf(takeOver(two, initialKey, PASSWORD))).toBe("integrity");
    expect(listed).toBe(1);
    expect(existsSync(join(two.home, "device.json"))).toBe(false);
    expect(readdirSync(two.home)).toEqual([]);
  });
});
