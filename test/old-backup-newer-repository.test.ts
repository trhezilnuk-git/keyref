// A new computer that starts from an old backup file and is then connected to the repository, which has gone on since: keys were
// changed, made and deleted there. Everything is real but GitHub: two cores, two gates, the sync, the setup and the restore.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createBackup } from "../src/backup";
import { createCore, noSync, type Core } from "../src/core";
import { createRestore, type RestorePort } from "../src/restore";
import { createSetup, forwardingSetup } from "../src/setup";
import { createSync, type Sync } from "../src/sync";
import type { SyncState } from "../src/types";
import { fakeValue, PASSWORD } from "./helpers/core-fixture";
import { ADDRESS, MINE, setupGate } from "./helpers/setup-gate";
import { makeWorld, PENDING, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);

type Computer = {
  core: Core;
  restore: RestorePort;
  backup: ReturnType<typeof createBackup>;
  add(name: string): Promise<string>;
  set(name: string, value: string): Promise<void>;
  drop(name: string): Promise<void>;
  values(): Promise<Record<string, string>>;
  sync(): Promise<SyncState>;
};
let world: World;
const closers: (() => Promise<void>)[] = [];
beforeEach(async () => void (world = await makeWorld()));
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await world.dispose();
});

async function computer(name: string): Promise<Computer> {
  const home = join(world.root, name);
  const vaultDir = join(home, "vault");
  mkdirSync(home, { mode: 0o700 });
  let sync: Sync | null = null;
  let state = PENDING;
  const setup = forwardingSetup();
  const core: Core = await createCore({
    home,
    sync: { state: () => sync?.state() ?? PENDING, syncNow: () => sync?.syncNow() ?? noSync.syncNow(), startPolling: () => () => {} },
    setup: setup.port,
    remote: () => gate,
    restore: () => restore,
    computerName: async () => `Computer ${name}`,
    openBrowser: async () => {},
    log: () => {},
  });
  const { gate, git } = setupGate(world, home, core, { forgetSeen: async () => sync?.forgetSeen() });
  setup.use(createSetup({ home, git, core, computerName: async () => `Computer ${name}` }));
  const own = (sync = createSync({ vaultDir, git, gate, core, keys: () => core.keys(), readState: async () => state, writeState: async (s) => void (state = s), now: Date.now }));
  const shared = { home, vaultDir, git, core, sync: () => own, now: Date.now, places: async () => [], log: () => {} };
  const restore = createRestore({ ...shared, freeBytes: async () => null });
  const backup = createBackup({ ...shared, userHome: join(world.root, "home") });
  closers.push(async () => {
    core.lock();
    await own.close();
    await core.enqueue(async () => {}, { vault: false }).catch(() => {});
  });
  const idOf = (key: string): string => core.list().find((s) => s.name === key)?.id as string;
  return {
    core,
    restore,
    backup,
    add: async (key) => {
      const value = fakeValue();
      await core.create({ service: "svc", name: key, description: "a key", envName: null, value });
      return value;
    },
    set: async (key, value) => void (await core.update(idOf(key), { value }, PASSWORD)),
    drop: async (key) => void (await core.remove(idOf(key), PASSWORD)),
    values: async () => {
      const out: Record<string, string> = {};
      for (const s of core.list()) out[s.name] = await core.reveal(s.id, PASSWORD); // one at a time: the password gate takes one
      return out;
    },
    sync: () => core.syncNow(),
  };
}

// The first computer: a backup of four keys, then one key changed, one deleted and one made, all of it in the repository.
async function oldBackupAndNewerRepository(): Promise<{ a: Computer; b: Computer; old: Record<string, string>; now: Record<string, string> }> {
  const a = await computer("a");
  const made = await a.core.setup.setupNew();
  await made.confirm(made.initialKey, PASSWORD, null, MINE);
  await a.core.unlock(PASSWORD);
  for (const name of ["same", "changed", "deleted", "both"]) await a.add(name);
  expect((await a.sync()).status).toBe("synced");
  const disk = join(world.root, "disk");
  mkdirSync(disk);
  await a.backup.setFolder(disk, false);
  const { file } = await a.backup.now();
  const old = await a.values();
  await a.set("changed", fakeValue());
  await a.drop("deleted");
  await a.add("made-later");
  expect((await a.sync()).status).toBe("synced");

  const b = await computer("b");
  const { token } = await b.restore.previewEmpty(join(disk, "keyref-backup", file), made.initialKey);
  await b.restore.applyEmpty(token, made.initialKey, PASSWORD);
  await b.core.unlock(PASSWORD);
  expect(await b.values()).toEqual(old);
  return { a, b, old, now: await a.values() };
}

test("what is newer in the repository wins, and nothing of the old backup goes over it", async () => {
  const { a, b, old, now } = await oldBackupAndNewerRepository();
  expect(Object.keys(now).sort()).toEqual(["both", "changed", "made-later", "same"]);
  expect(now.changed).not.toBe(old.changed);

  await b.core.remote.connect(ADDRESS, MINE.ownerId);
  expect(await b.sync()).toMatchObject({ status: "synced", problem: null });
  expect(await b.values()).toEqual(now);

  expect(await a.sync()).toMatchObject({ status: "synced", problem: null });
  expect(await a.values()).toEqual(now); // what the new computer sent changes nothing here
  for (const c of [a, b]) expect(c.core.list().flatMap((s) => s.conflicts)).toEqual([]);
});

test("changed on the new computer before it is connected: two values become a conflict on both, and no value is lost", async () => {
  const { a, b, now } = await oldBackupAndNewerRepository();
  const [here, there] = [fakeValue(), fakeValue()];
  await b.set("both", here);
  const mine = await b.add("made-here");
  await a.set("both", there);
  await a.sync();

  await b.core.remote.connect(ADDRESS, MINE.ownerId);
  expect(await b.sync()).toMatchObject({ status: "synced", problem: null });
  expect(await a.sync()).toMatchObject({ status: "synced", problem: null });
  for (const c of [a, b]) {
    const both = c.core.list().find((s) => s.name === "both");
    expect(both?.conflicts).toHaveLength(1);
    const values = [await c.core.reveal(both?.id as string, PASSWORD), await c.core.reveal(both?.id as string, PASSWORD, 0)];
    expect(values.sort()).toEqual([here, there].sort());
    expect(await c.values()).toEqual({ ...now, both: expect.any(String), "made-here": mine });
  }
});
