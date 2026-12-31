// Final-fix 13: a computer set up by a version without computer names has no name file. On unlock it gets a first name the
// same way the first setup makes one (the computer's own name, sealed), so the screen does not show "unknown computer".
// A computer that already has a name keeps it. The computer's own name is injected, so no program runs. Fake values only.
import { afterEach, beforeAll, afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deviceNameOnDisk, deviceNamePath, sealDeviceName } from "../src/device-name";
import { atomicWrite } from "../src/platform";
import { makeFixture, makeHome, unlockedCore, type Fixture } from "./helpers/core-fixture";

let fx: Fixture & { dispose(): void };
const homes: { dispose(): void }[] = [];
beforeAll(async () => { fx = await makeFixture(); });
afterAll(() => fx.dispose());
afterEach(() => { for (const h of homes.splice(0)) h.dispose(); });
const ID = "dddddddd-1111-4222-8333-444444444444"; // a name file is only read for an id of this shape
// A home whose device.json has the id above and no name file, as a version without names left it.
function oldHome(): { home: string; dispose(): void } {
  const h = makeHome(fx);
  homes.push(h);
  const file = join(h.home, "device.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), deviceId: ID }));
  return h;
}
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(10); };

test("an unnamed computer gets its own name on unlock", async () => {
  const h = oldHome();
  const { core } = await unlockedCore(h.home, { computerName: async () => "Fake-Studio" });
  await until(() => existsSync(deviceNameOnDisk(join(h.home, "vault"), ID)));
  expect(core.deviceName()).toBe("Fake-Studio");
});

test("a computer with a name keeps it", async () => {
  const h = oldHome();
  mkdirSync(join(h.home, "vault", "devices"), { recursive: true });
  await atomicWrite(deviceNameOnDisk(join(h.home, "vault"), ID),
    sealDeviceName({ format: 1, deviceId: ID, name: "Chosen Name", updatedAt: "2026-12-25T00:00:00.000Z" }, fx.keys, deviceNamePath(ID)));
  const { core } = await unlockedCore(h.home, { computerName: async () => "Fake-Studio" });
  await Bun.sleep(100);
  expect(core.deviceName()).toBe("Chosen Name");
});
