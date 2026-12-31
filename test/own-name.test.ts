// D164: a computer that was set up before names existed gets its own name when the vault key opens, once, and the normal
// sync sends it. A name that is there (also one the person chose) is never touched; a name that cannot be read or made
// never fails the unlock. Real core, fixture vault, a counting sync; the computer's own name is injected, so no program runs.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NAME_READ_LIMIT_MS, deviceNamePath, openDeviceName, sealDeviceName } from "../src/device-name";
import { countingSync, makeFixture, makeHome, openCore, PASSWORD, type Fixture } from "./helpers/core-fixture";
setDefaultTimeout(30_000);
const DEVICE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; // a real device id is a UUID; names are refused for any other
let fx: Fixture & { dispose(): void };
const cleanups: (() => void)[] = [];
beforeEach(async () => {
  fx = await makeFixture();
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  fx.dispose();
});
function homeWithVault(): string {
  const h = makeHome(fx);
  cleanups.push(h.dispose);
  const device = JSON.parse(readFileSync(join(h.home, "device.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(h.home, "device.json"), JSON.stringify({ ...device, deviceId: DEVICE_ID }));
  return h.home;
}
const nameFile = (home: string): string => join(home, "vault", "devices", `${DEVICE_ID}.json`);
// A computer name that comes when the test says so: how long an unlock takes on a slow computer changes nothing.
function heldName(): { computerName: () => Promise<string>; give: () => void } {
  const { promise, resolve } = Promise.withResolvers<string>();
  return { computerName: () => promise, give: () => resolve("Studio-Mac") };
}
const nameIn = (home: string): string | null => openDeviceName(readFileSync(nameFile(home), "utf8"), fx.keys, deviceNamePath(DEVICE_ID), DEVICE_ID)?.name ?? null;
describe("the own name when the key opens", () => {
  test("a computer without a name file gets one with the same value a setup would give, and the sync that follows sends it", async () => {
    const home = homeWithVault();
    const sync = countingSync();
    const h = await openCore(home, { sync, computerName: async () => "Studio-Mac" });
    expect(existsSync(nameFile(home))).toBe(false);
    await h.core.unlock(PASSWORD);
    await until(() => existsSync(nameFile(home)), 3000); // made right after the unlock answered (R1)
    expect(nameIn(home)).toBe("Studio-Mac");
    await h.core.enqueue(async () => {}); // the write line is empty again: the cache was read after the name
    expect(h.core.deviceName()).toBe("Studio-Mac");
    await Bun.sleep(50); // the sync after an unlock is not waited for
    expect(sync.calls).toBeGreaterThanOrEqual(1);
    expect(readFileSync(nameFile(home), "utf8")).not.toContain("Studio-Mac"); // sealed
  });
  test("a name that is there is not touched, also one the person chose, and a second unlock leaves the file as it is", async () => {
    const home = homeWithVault();
    mkdirSync(join(home, "vault", "devices"), { recursive: true });
    const chosen = sealDeviceName({ format: 1, deviceId: DEVICE_ID, name: "Kitchen", updatedAt: "2026-12-20T00:00:00.000Z" }, fx.keys, deviceNamePath(DEVICE_ID));
    writeFileSync(nameFile(home), chosen);
    const h = await openCore(home, { computerName: async () => "Studio-Mac" });
    await h.core.unlock(PASSWORD);
    expect(readFileSync(nameFile(home), "utf8")).toBe(chosen);
    h.core.lock();
    await h.core.unlock(PASSWORD);
    expect(readFileSync(nameFile(home), "utf8")).toBe(chosen);
  });
  test("made once: a second unlock after the first one made the name does not make another", async () => {
    const home = homeWithVault();
    let asked = 0;
    const h = await openCore(home, { computerName: async () => (asked += 1, "Studio-Mac") });
    await h.core.unlock(PASSWORD);
    await until(() => existsSync(nameFile(home)), 3000);
    const first = readFileSync(nameFile(home), "utf8");
    h.core.lock();
    await h.core.unlock(PASSWORD);
    await Bun.sleep(150);
    expect(readFileSync(nameFile(home), "utf8")).toBe(first);
    expect(asked).toBe(1);
  });
  test("a name that cannot be read does not fail the unlock; the next unlock tries again", async () => {
    const home = homeWithVault();
    let works = false;
    const h = await openCore(home, {
      computerName: async () => {
        if (!works) throw new Error("no name today");
        return "Studio-Mac";
      },
    });
    await h.core.unlock(PASSWORD);
    expect(h.core.state()).toBe("unlocked");
    await Bun.sleep(150);
    expect(existsSync(nameFile(home))).toBe(false);
    works = true;
    h.core.lock();
    await h.core.unlock(PASSWORD);
    await until(() => existsSync(nameFile(home)), 3000);
    expect(nameIn(home)).toBe("Studio-Mac");
  });
  test("a vault folder that cannot take the file does not fail the unlock", async () => {
    const home = homeWithVault();
    writeFileSync(join(home, "vault", "devices"), "not a folder"); // the folder for names cannot be made
    const h = await openCore(home, { computerName: async () => "Studio-Mac" });
    await h.core.unlock(PASSWORD);
    await Bun.sleep(150);
    expect(h.core.state()).toBe("unlocked");
    expect(h.core.deviceName()).toBeNull();
  });
  test("the unlock does not wait for the name: a read that never ends does not hold it, and nothing is written", async () => {
    const home = homeWithVault();
    let asked = 0;
    const h = await openCore(home, { computerName: () => (asked += 1, new Promise<string>(() => {})) });
    const started = Date.now();
    await h.core.unlock(PASSWORD);
    expect(Date.now() - started).toBeLessThan(NAME_READ_LIMIT_MS); // an unlock that waits for the name takes at least this long
    expect(h.core.state()).toBe("unlocked");
    await Bun.sleep(NAME_READ_LIMIT_MS + 400); // the limit passes
    expect(existsSync(nameFile(home))).toBe(false);
    expect(h.core.state()).toBe("unlocked");
    h.core.lock();
    await h.core.unlock(PASSWORD);
    expect(asked).toBe(2); // the next unlock tries again
  });
  test("a slow name that ends inside the limit is still made, after the unlock", async () => {
    const home = homeWithVault();
    const slow = heldName();
    const h = await openCore(home, { computerName: slow.computerName });
    await h.core.unlock(PASSWORD); // an unlock that waited would end at the limit, with no name to write any more
    expect(existsSync(nameFile(home))).toBe(false);
    slow.give();
    await until(() => existsSync(nameFile(home)), 3000);
    expect(nameIn(home)).toBe("Studio-Mac");
  });
  test("locked again before the name came: nothing is written and nothing fails", async () => {
    const home = homeWithVault();
    const slow = heldName();
    const h = await openCore(home, { computerName: slow.computerName });
    await h.core.unlock(PASSWORD);
    h.core.lock();
    slow.give();
    await Bun.sleep(400);
    expect(existsSync(nameFile(home))).toBe(false);
    await h.core.unlock(PASSWORD); // the next unlock makes it
    await until(() => existsSync(nameFile(home)), 3000);
    expect(nameIn(home)).toBe("Studio-Mac");
  });
  test("the name is written in the same line as the other writes: it waits for a write that is running", async () => {
    const home = homeWithVault();
    const slow = heldName();
    const h = await openCore(home, { computerName: slow.computerName });
    await h.core.unlock(PASSWORD);
    let release = (): void => {};
    const running = h.core.enqueue(() => new Promise<void>((resolve) => (release = resolve))); // a write that has not finished
    slow.give();
    await Bun.sleep(400);
    expect(existsSync(nameFile(home))).toBe(false);
    release();
    await running;
    await until(() => existsSync(nameFile(home)), 3000);
    expect(nameIn(home)).toBe("Studio-Mac");
  });
});
async function until(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(25);
}
