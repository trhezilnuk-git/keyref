// Setup seen through the real core: the state changes, the unlock afterwards, the cached device file after a password
// change, and the password gate that also guards changePassword. Neighbours: test/setup.test.ts (the port on its own),
// test/core.test.ts (unlock), test/sync-core.test.ts (the same pattern of a real core over the real git world).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createCore, noSync, type Core } from "../src/core";
import { KeyrefError } from "../src/errors";
import { createSetup, forwardingSetup } from "../src/setup";
import { openCore } from "./helpers/core-fixture";
import { makeWorld, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a brand new long password";

let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

async function coreWithSetup(): Promise<{ core: Core; home: string }> {
  const home = join(world.root, "core-home");
  mkdirSync(home);
  const forwarding = forwardingSetup();
  const { core } = await openCore(home, { setup: forwarding.port });
  forwarding.use(createSetup({ home, git: world.gitRaw, core }));
  return { core, home };
}

const codeOf = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: unknown) => (e instanceof KeyrefError ? e.code : `other:${String(e)}`));

test("a new device is setup-required, then locked, and the password given at setup unlocks it", async () => {
  const { core } = await coreWithSetup();
  expect(core.state()).toBe("setup-required");
  expect(await core.setup.availability()).toBe("new");
  const pending = await core.setup.setupNew();
  expect(core.state()).toBe("setup-required"); // confirm has not happened
  await pending.confirm(pending.initialKey, PASSWORD);
  expect(core.state()).toBe("locked");
  expect(await codeOf(core.unlock("wrong password here"))).toBe("wrong_password");
  await core.unlock(PASSWORD);
  expect(core.state()).toBe("unlocked");
  expect(core.list()).toEqual([]);
});

test("after a password change the new password unlocks and the old one does not, with no restart", async () => {
  const { core } = await coreWithSetup();
  const pending = await core.setup.setupNew();
  await pending.confirm(pending.initialKey, PASSWORD);
  await core.unlock(PASSWORD); // reads device.json into the core's cache
  core.lock();
  await core.setup.changePassword(PASSWORD, NEW_PASSWORD);
  expect(await codeOf(core.unlock(PASSWORD))).toBe("wrong_password");
  await core.unlock(NEW_PASSWORD);
  expect(core.state()).toBe("unlocked");
});

test("changePassword goes through the same password gate: five wrong old passwords, then it stops asking", async () => {
  const { core } = await coreWithSetup();
  const pending = await core.setup.setupNew();
  await pending.confirm(pending.initialKey, PASSWORD);
  const codes: string[] = [];
  for (let i = 0; i < 6; i++) codes.push(await codeOf(core.setup.changePassword("not the password", NEW_PASSWORD)));
  expect(codes).toEqual(["wrong_password", "wrong_password", "wrong_password", "wrong_password", "wrong_password", "rate_limited"]);
  expect(await codeOf(core.setup.changePassword(PASSWORD, NEW_PASSWORD))).toBe("rate_limited"); // even the right one waits
});

test("a core without a setup answers setup_required", async () => {
  const home = join(world.root, "bare-home");
  mkdirSync(home);
  const core = await createCore({ home, sync: noSync, log: () => {} });
  expect(await codeOf(core.setup.setupNew())).toBe("setup_required");
});
