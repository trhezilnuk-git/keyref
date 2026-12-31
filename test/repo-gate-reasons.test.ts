// The gate stops the sync for each of the 16 reasons (design 4.1, AC-003-1): nothing goes out, nothing comes in, and the
// key is kept on this computer.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REASON_CASES, type ReasonCase } from "./helpers/gate-gh";
import { CONNECTED, fakeValue, INHERITED, makeWorld, REF_A, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

async function stoppedDevice(c: ReasonCase): Promise<Device> {
  const dev = await world.device("a", { remote: c.setup === "ask-owner" ? { ...INHERITED, askOwner: true } : CONNECTED });
  c.gh(dev.gh);
  if (c.setup === "two-origins") await dev.git("config", "--add", "remote.origin.url", join(world.root, "elsewhere.git"));
  return dev;
}

describe("TC-001 each reason: push 0, fetch 0, one record on this computer", () => {
  test.each(REASON_CASES.map((c) => [c.reason, c] as const))("%s", async (reason, c) => {
    const dev = await stoppedDevice(c);
    const before = await world.remoteHead();
    await dev.put(REF_A, fakeValue());

    const state = await dev.sync.syncNow();

    expect(state.status).toBe("pending");
    expect(state.problem).not.toBeNull();
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason });
    expect(dev.network()).toEqual([]);
    expect(await world.remoteHead()).toBe(before);
    expect(readdirSync(join(dev.dir, "records")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
    expect((await dev.git("ls-tree", "-r", "--name-only", "HEAD", "--", "records")).trim().split("\n")).toHaveLength(1);
  });
});

describe("TC-003 what stays of the address", () => {
  test.each(REASON_CASES.map((c) => [c.reason, c] as const))("%s", async (reason, c) => {
    const dev = await stoppedDevice(c);
    const file = join(dev.home, "remote.json");
    const [bytes, origin] = [readFileSync(file, "utf8"), await dev.origin()];

    await dev.sync.syncNow();

    if (c.kind === "definite") {
      expect(await dev.origin()).toBeNull();
      expect(dev.remoteFile()).toEqual({ ...CONNECTED, stopped: reason as never });
    } else {
      expect(await dev.origin()).toBe(origin);
      expect(readFileSync(file, "utf8")).toBe(bytes);
    }
  });
});
