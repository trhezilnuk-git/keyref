// The computer of a person who used keyref before the code and the data had their own repositories (D170, J-003): the app's folder
// and the vault folder both name <account>/keyref-data. Later the app's folder alone is pointed at the public code repository
// <account>/keyref. The data must go on to keyref-data without a question, and never to the public one. Real git, the real gate.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRemote } from "../src/state-files";
import { createSync, stateFile } from "../src/sync";
import { gateGh, ME, REPO_ID, type GateGh } from "./helpers/gate-gh";
import { setupGate, writeQueue, type SetupGate } from "./helpers/setup-gate";
import { fakeValue, makeWorld, REF_A, REF_B, REF_C, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
let world: World;
let dev: Device;
let app: string;
let data: string;
let code: string;
beforeEach(async () => {
  world = await makeWorld();
  [data, code] = ["keyref-data", "keyref"].map((name) => `${world.target.base}me/${name}.git`) as [string, string]; // as the gate spells an address
  await world.git(world.root, "clone", "--quiet", "--bare", world.bare, data).catch(() => undefined); // empty yet: the device below fills it
  await world.git(world.root, "init", "--bare", "--quiet", "-b", "main", code);
  dev = await world.device("mac", { remote: null });
  await dev.git("remote", "set-url", "origin", data);
  await dev.git("push", "--quiet", "origin", "vault:refs/heads/vault");
  // the app's folder, as the installer of the version before noted it
  app = join(world.root, "app-clone");
  mkdirSync(app);
  await world.git(app, "init", "--quiet", "-b", "main");
  writeFileSync(join(app, "code.txt"), "the app's code");
  await world.git(app, "add", "code.txt");
  await world.git(app, "commit", "--quiet", "-m", "local work");
  await world.git(app, "remote", "add", "origin", data);
  mkdirSync(join(dev.home, "app"));
  writeFileSync(join(dev.home, "app", "checkout"), app);
});
afterEach(() => world.dispose());

const head = async (bare: string): Promise<string> => (await world.git(bare, "rev-parse", "refs/heads/vault")).trim();
const appState = async (): Promise<string[]> => [await world.git(app, "config", "--list", "--local"), await world.git(app, "for-each-ref"), await world.git(app, "status", "--porcelain")];

// The daemon of this version starts: a gate of its own, the address taken over, then the sync.
async function start(gh: GateGh): Promise<SetupGate & { syncNow(): Promise<string>; close(): Promise<void> }> {
  const queue = writeQueue();
  const g = setupGate(world, dev.home, queue, { gh, forgetSeen: () => sync.forgetSeen() });
  const sync = createSync({ vaultDir: dev.dir, git: g.git, gate: g.gate, core: queue, keys: () => dev.keys, ...stateFile(dev.home), now: () => Date.now() });
  await g.gate.inherit();
  return { ...g, syncNow: async () => (await sync.syncNow()).status, close: () => sync.close() };
}

test("both folders name keyref-data, then the app's folder names the public keyref: the data goes on to keyref-data only", async () => {
  const gh = gateGh("me/keyref-data");
  const before = await start(gh);
  await dev.put(REF_A, fakeValue());
  expect(await before.syncNow()).toBe("synced"); // no question was asked and none answered
  expect(await head(data)).toBe((await dev.git("rev-parse", "HEAD")).trim());
  expect(readRemote(dev.home)).toMatchObject({ repo: "me/keyref-data", ownerId: ME, repoId: REPO_ID, inherited: true, askOwner: false, stopped: null });

  await world.git(app, "remote", "set-url", "origin", code);
  const folder = await appState();
  await dev.put(REF_B, fakeValue());
  expect(await before.syncNow()).toBe("synced");
  await before.close();

  const after = await start(gh); // and after the next start of the daemon
  await dev.put(REF_C, fakeValue());
  expect(await after.syncNow()).toBe("synced");
  await after.close();

  expect(await head(data)).toBe((await dev.git("rev-parse", "HEAD")).trim());
  expect((await world.git(data, "ls-tree", "-r", "--name-only", "refs/heads/vault", "records/")).trim().split("\n")).toHaveLength(3);
  expect(await world.git(code, "for-each-ref")).toBe("");
  expect((await dev.git("remote", "get-url", "--all", "origin")).trim()).toBe(data);
  expect(await appState()).toEqual(folder); // nothing ran in the app's folder
  expect([...before.calls, ...after.calls].filter((c) => c.cwd === app || c.args.join(" ").includes("me/keyref.git"))).toEqual([]);
  const asked = gh.calls.flat().filter((a) => a.startsWith("repos/"));
  expect(asked.length).toBeGreaterThan(0);
  for (const path of asked) expect(path).toMatch(/^repos\/me\/keyref-data(?:\/|$)/);
});

test("the app's folder already names the public keyref when this version starts for the first time: the same", async () => {
  await world.git(app, "remote", "set-url", "origin", code);
  const d = await start(gateGh("me/keyref-data"));
  await dev.put(REF_A, fakeValue());
  expect(await d.syncNow()).toBe("synced");
  await d.close();
  expect(readRemote(dev.home)).toMatchObject({ repo: "me/keyref-data", inherited: true });
  expect([await head(data), await world.git(code, "for-each-ref")]).toEqual([(await dev.git("rev-parse", "HEAD")).trim(), ""]);
});
