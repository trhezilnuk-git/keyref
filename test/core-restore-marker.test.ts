// TC-022: while a restore is not undone (restore-pending.json is there) nothing may write to the vault, and everything that
// only reads the keys goes on (design 5.9, "while the marker is there").
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDaemonRestore, type Recovered, type RestorePort } from "../src/restore";
import { noRestore } from "../src/core";
import { sealCheck } from "../src/crypto";
import { restorePendingPath } from "../src/state-files";
import { fakeValue, makeFixture, makeHome, openCore, PASSWORD, unlockedCore, type Fixture } from "./helpers/core-fixture";

let fx: Fixture & { dispose(): void };
let home: string;
let dispose: () => void;
beforeAll(async () => void (fx = await makeFixture()));
afterAll(() => fx.dispose());
beforeEach(() => void ({ home, dispose } = makeHome(fx)));
afterEach(() => dispose());

const mark = (): void => writeFileSync(restorePendingPath(home), "{}");
const records = (): number => (existsSync(join(home, "vault", "records")) ? readdirSync(join(home, "vault", "records")).length : 0);
// The unlock writes this computer's name in the background (own-name). Waited for, so that write cannot come after the marker.
async function unlockedAndNamed(...args: Parameters<typeof unlockedCore>): ReturnType<typeof unlockedCore> {
  const opened = await unlockedCore(...args);
  const devices = join(home, "vault", "devices");
  const end = Date.now() + 3000;
  while (!existsSync(devices) || !readdirSync(devices).some((f) => f.endsWith(".json"))) {
    if (Date.now() > end) throw new Error("the computer's name was not written");
    await Bun.sleep(5);
  }
  return opened;
}
const NEW = { service: "svc", name: "key-b", description: "", envName: null };

function fakeRestore(answer: () => Recovered): RestorePort & { recoveries: number; forgotten: number } {
  const port = {
    ...noRestore,
    recoveries: 0,
    forgotten: 0,
    recover: async () => {
      port.recoveries += 1;
      return answer();
    },
    forget: async () => void (port.forgotten += 1),
  };
  return port;
}

test("a write is refused with restore-pending while recover() cannot undo it, and nothing is written", async () => {
  const restore = fakeRestore(() => "pending");
  const { core } = await unlockedAndNamed(home, { restore: () => restore });
  const kept = await core.create({ ...NEW, name: "key-a", value: fakeValue() });
  const before = records();
  mark();

  await expect(core.create({ ...NEW, value: fakeValue() })).rejects.toMatchObject({ code: "unavailable", reason: "restore-pending" });
  await expect(core.remove(kept.id, PASSWORD)).rejects.toMatchObject({ reason: "restore-pending" });
  await expect(core.enqueue(async () => "a merge of the sync")).rejects.toMatchObject({ reason: "restore-pending" });

  expect(records()).toBe(before);
  expect(restore.recoveries).toBe(3); // tried again by every write
});

test("unlocking, showing a key and the initial key check go on", async () => {
  const restore = fakeRestore(() => "pending");
  const first = await unlockedAndNamed(home, { restore: () => restore });
  const value = fakeValue();
  const { id } = await first.core.create({ ...NEW, value });
  mark();

  writeFileSync(join(home, "vault", "vault.json"), JSON.stringify({ format: 1, vaultId: fx.vaultId, check: sealCheck(fx.keys) }));
  const { core } = await openCore(home, { restore: () => restore });
  await core.unlock(PASSWORD);
  expect(await core.reveal(id, PASSWORD)).toBe(value);
  expect((await core.checkInitialKey(fx.initialKey)).stage).toBe("ok");
  expect((await core.audit(10)).map((item) => item.action)).toContain("reveal");
});

test("the next write goes through once recover() has undone it", async () => {
  const restore = fakeRestore(() => {
    rmSync(restorePendingPath(home));
    return "undone";
  });
  const { core } = await unlockedAndNamed(home, { restore: () => restore });
  mark();
  await core.create({ ...NEW, value: fakeValue() });
  expect(core.list()).toHaveLength(1);
  expect(restore.recoveries).toBe(1);
});

test("without a marker recover() is not called", async () => {
  const restore = fakeRestore(() => "none");
  const { core } = await unlockedAndNamed(home, { restore: () => restore });
  await core.create({ ...NEW, value: fakeValue() });
  expect(restore.recoveries).toBe(0);
});

test("locking forgets the previews, after the writes that wait", async () => {
  const restore = fakeRestore(() => "none");
  const { core } = await unlockedAndNamed(home, { restore: () => restore });
  let atWrite = -1;
  const write = core.enqueue(async () => void (atWrite = restore.forgotten));
  core.lock();
  await write;
  await core.enqueue(async () => {}, { vault: false });
  expect([atWrite, restore.forgotten]).toEqual([0, 1]);
});

test("a marker that nothing can be put back for keeps the writes blocked", async () => {
  const { core } = await unlockedAndNamed(home);
  const frame = createDaemonRestore(core, home, () => null);
  expect(await frame.recover()).toBe("none");
  mark();
  expect(await frame.recover()).toBe("pending");
  await expect(core.create({ ...NEW, value: fakeValue() })).rejects.toMatchObject({ reason: "restore-pending" });
});
