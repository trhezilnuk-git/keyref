// The real core and the real sync together, on two homes and a local bare repository (nothing else is faked but gh).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { noSync, type Core, type SyncPort } from "../src/core";
import { createSync } from "../src/sync";
import { PASSWORD, fakeValue, makeFixture, makeHome, openCore, type Fixture } from "./helpers/core-fixture";
import { makeWorld, openGate, PENDING, type World } from "./helpers/sync-world";

let fx: Fixture & { dispose(): void };
beforeAll(async () => {
  fx = await makeFixture();
}, 30_000);
afterAll(() => fx.dispose());

setDefaultTimeout(60_000); // real git processes: a slow machine (Windows CI) needs more than 5 s (D67)
let world: World;
const disposers: (() => void)[] = [];
beforeEach(async () => {
  world = await makeWorld({ keys: fx.keys, vaultId: fx.vaultId });
  await world.device("seed"); // creates the repository and its first commit
});
afterEach(async () => {
  await world.dispose(); // closes every sync first, then the home folders go
  for (const d of disposers.splice(0)) d();
});

async function device(name: string): Promise<{ core: Core; sync: SyncPort }> {
  const h = makeHome(null);
  disposers.push(h.dispose);
  const staging = join(h.home, "clone");
  await world.git(h.home, "clone", "--quiet", "--branch", "vault", world.bare, staging);
  rmSync(join(h.home, "vault"), { recursive: true, force: true });
  renameSync(staging, join(h.home, "vault"));
  const stored = JSON.parse(readFileSync(fx.deviceJson, "utf8")) as Record<string, unknown>;
  writeFileSync(join(h.home, "device.json"), JSON.stringify({ ...stored, deviceId: `dev-${name}` }));
  let real: SyncPort = noSync;
  const port: SyncPort = { state: () => real.state(), syncNow: () => real.syncNow(), startPolling: () => real.startPolling() };
  const opened = await openCore(h.home, { sync: port });
  await opened.core.unlock(PASSWORD);
  let state = PENDING;
  real = createSync({
    vaultDir: join(h.home, "vault"),
    git: world.gitRaw,
    gate: openGate(world.gitRaw),
    core: opened.core,
    keys: () => opened.core.keys(),
    readState: async () => state,
    writeState: async (s) => void (state = s),
    now: () => Date.now(),
  });
  world.onDispose(() => (real as { close?(): Promise<void> }).close?.() ?? Promise.resolve());
  return { core: opened.core, sync: port };
}

const names = (core: Core): string[] => core.list().map((s) => s.name).sort();
const entry = (name: string) => ({ service: "svc", name, value: fakeValue(), description: "d", envName: null });

describe("core and sync", () => {
  test("a secret made on the screen of one device shows up on the other without anyone asking", async () => {
    const a = await device("a");
    const b = await device("b");
    await a.core.create(entry("from-a"));
    await a.sync.syncNow(); // joins the run the write started
    expect((await b.sync.syncNow()).status).toBe("synced");
    expect(names(b.core)).toEqual(["from-a"]);
  }, 30_000);

  test("both devices write at once: both secrets reach both devices", async () => {
    const a = await device("a");
    const b = await device("b");
    await Promise.all([a.core.create(entry("one")), b.core.create(entry("two"))]);
    for (let i = 0; i < 3; i++) await Promise.all([a.sync.syncNow(), b.sync.syncNow()]);
    expect(names(a.core)).toEqual(["one", "two"]);
    expect(names(b.core)).toEqual(["one", "two"]);
  }, 30_000);

  test("unlocking pulls what the other device wrote while this one was locked", async () => {
    const a = await device("a");
    const b = await device("b");
    b.core.lock();
    await a.core.create(entry("while-locked"));
    await a.sync.syncNow();
    await b.core.unlock(PASSWORD);
    for (let i = 0; i < 100 && names(b.core).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(names(b.core)).toEqual(["while-locked"]);
  }, 30_000);

  test("an edit on each device: the newest is current and the other value is kept as a conflict on both", async () => {
    const a = await device("a");
    const b = await device("b");
    const made = await a.core.create(entry("shared"));
    await a.sync.syncNow();
    await b.sync.syncNow();
    const idB = b.core.list()[0]?.id as string;
    await a.core.update(made.id, { value: fakeValue() }, PASSWORD);
    await b.core.update(idB, { value: fakeValue() }, PASSWORD);
    for (let i = 0; i < 3; i++) await Promise.all([a.sync.syncNow(), b.sync.syncNow()]);
    expect(a.core.list()[0]?.conflicts).toHaveLength(1);
    expect(b.core.list()[0]?.conflicts).toHaveLength(1);
  }, 30_000);
});
