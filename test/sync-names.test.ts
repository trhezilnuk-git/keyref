// Sealed computer names through the sync (S08-2 A): nothing readable in git, the newer file wins, a file that does not open
// is not taken, and a name an older version dropped from the remote is put back at most once a day unless something else
// is going out. Real git on temporary folders, fake keys. The older code itself runs in test/sync-names-old.test.ts.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveKeys, generateInitialKey } from "../src/crypto";
import { deviceNamePath, readDeviceNames, sealDeviceName } from "../src/device-name";
import { fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";
setDefaultTimeout(60_000); // real git processes (D67)
const ID_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ID_B = "bbbbbbbb-1111-4222-8333-444444444444";
const T0 = Date.parse("2026-12-25T05:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());
function nameIt(d: Device, id: string, name: string, at = T0): string {
  mkdirSync(join(d.dir, "devices"), { recursive: true });
  const text = sealDeviceName({ format: 1, deviceId: id, name, updatedAt: iso(at) }, d.keys, deviceNamePath(id));
  writeFileSync(join(d.dir, "devices", `${id}.json`), text);
  return text;
}
const namesOf = (d: Device): Record<string, string> => Object.fromEntries(readDeviceNames(d.dir, d.keys, T0));
const pushes = (d: Device): number => d.calls.filter((c) => c.args[0] === "push").length;
const remoteNames = async (): Promise<string> => (await world.git(world.bare, "ls-tree", "-r", "--name-only", "refs/heads/vault")).split("\n").filter((l) => l.startsWith("devices/")).join(",");
// What an older version does at its next merge: the name files leave the tree (made here with plain git on a clone).
async function dropsNames(d: Device): Promise<void> {
  await d.git("pull", "--quiet", "--no-rebase", "--no-edit", "origin", "vault");
  if ((await d.git("ls-files", "devices")).trim() === "") return; // nothing of the sort on the remote: the older version has nothing to drop
  await d.git("rm", "--quiet", "-r", "devices");
  await d.git("commit", "--quiet", "-m", "sync");
  await d.git("push", "--quiet", "origin", "vault:refs/heads/vault");
}
describe("a name travels sealed", () => {
  test("the other computer gets it, and git holds no readable name anywhere", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    const secretName = `Desk-${randomBytes(6).toString("hex")}`;
    nameIt(a, ID_A, secretName);
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
    await b.sync.syncNow();
    expect(namesOf(b)).toEqual({ [ID_A]: secretName });
    const history = await world.git(world.bare, "log", "--all", "-p", "-a", "--format=%H");
    expect(history).not.toContain(secretName);
    expect(await world.git(world.bare, "show", `refs/heads/vault:devices/${ID_A}.json`)).not.toContain(secretName);
  });
  test("the later name wins on both sides, and the record bytes do not change", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    nameIt(a, ID_A, "First");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    nameIt(b, ID_A, "Second", T0 + 1000); // a newer file of the same computer, written on the other one
    await b.sync.syncNow();
    const before = await a.git("hash-object", `records/${(await readRecordFiles(a))[0]}`);
    await a.sync.syncNow();
    expect(namesOf(a)).toEqual({ [ID_A]: "Second" });
    expect(await a.git("hash-object", `records/${(await readRecordFiles(a))[0]}`)).toBe(before);
  });
  test("a file that does not open with this vault's key is not taken, and a good name stays", async () => {
    const a = await world.device("a");
    const b = await world.device("b");
    nameIt(a, ID_A, "Good");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    mkdirSync(join(b.dir, "devices"), { recursive: true });
    const stranger = deriveKeys(generateInitialKey(), randomBytes(16).toString("hex"));
    writeFileSync(join(b.dir, "devices", `${ID_B}.json`), sealDeviceName({ format: 1, deviceId: ID_B, name: "Planted", updatedAt: iso(T0) }, stranger, deviceNamePath(ID_B)));
    writeFileSync(join(b.dir, "devices", `${ID_A}.json`), "garbage over a good name");
    await b.sync.syncNow(); // b's own folder is what b sends: the planted file goes out
    await a.sync.syncNow();
    expect(namesOf(a)).toEqual({ [ID_A]: "Good" });
    expect(existsSync(join(a.dir, "devices", `${ID_B}.json`))).toBe(false);
    expect(readFileSync(join(a.dir, "devices", `${ID_A}.json`), "utf8")).not.toBe("garbage over a good name");
  });
});
async function readRecordFiles(d: Device): Promise<string[]> {
  return (await d.git("ls-files", "records")).split("\n").filter((l) => l !== "").map((l) => l.replace(/^records\//, ""));
}
describe("an older version drops the file from the remote", () => {
  test("the name is not pushed back at once, goes along with the next change, and no value is lost", async () => {
    const clock = { now: T0 };
    const a = await world.device("a", { now: () => clock.now });
    const c = await world.device("c");
    nameIt(a, ID_A, "Office");
    const first = await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await dropsNames(c); // the older computer has synced
    expect(await remoteNames()).toBe("");
    const pushedBefore = pushes(a);
    const state = await a.sync.syncNow();
    expect(state.status).toBe("synced");
    expect(pushes(a)).toBe(pushedBefore); // nothing started a push
    expect(await remoteNames()).toBe("");
    expect(namesOf(a)).toEqual({ [ID_A]: "Office" }); // the disk copy stays
    await a.sync.syncNow();
    expect(pushes(a)).toBe(pushedBefore); // idle polls stay idle
    const second = await a.put(REF_B, fakeValue()); // another change is going out: the name goes along
    await a.sync.syncNow();
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
    await c.sync.syncNow();
    expect([...(await c.secrets()).values()].map((s) => s.value).sort()).toEqual([first.value, second.value].sort());
  });
  test("a day later it is put back by itself, and not before", async () => {
    const clock = { now: T0 };
    const a = await world.device("a", { now: () => clock.now });
    const c = await world.device("c");
    nameIt(a, ID_A, "Office");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await dropsNames(c);
    await a.sync.syncNow(); // held
    clock.now = T0 + DAY - 1000;
    await a.sync.syncNow();
    expect(await remoteNames()).toBe("");
    clock.now = T0 + DAY + 1000;
    await a.sync.syncNow();
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
  });
  test("a name that was edited is a change, not a restore: it goes out at once", async () => {
    const a = await world.device("a");
    const c = await world.device("c");
    nameIt(a, ID_A, "Office");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await dropsNames(c);
    await a.sync.syncNow(); // held
    nameIt(a, ID_A, "Renamed", T0 + 5000);
    await a.sync.syncNow();
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
    const sent = await world.git(world.bare, "show", `refs/heads/vault:devices/${ID_A}.json`);
    expect(sent).not.toContain("Renamed");
    await c.sync.syncNow();
    expect(namesOf(c)).toEqual({ [ID_A]: "Renamed" });
  });
});
describe("another computer's name file on the disk", () => {
  test("is no reason to put a held name back (the clock is stopped)", async () => {
    const clock = { now: T0 };
    const a = await world.device("a", { now: () => clock.now });
    const o = await world.device("o");
    nameIt(a, ID_A, "Office");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await o.sync.syncNow();
    await dropsNames(o); // a's name is gone from the remote
    await a.sync.syncNow(); // held
    const b = await world.device("b", { now: () => clock.now }); // a computer that never saw a's name
    await b.sync.syncNow();
    nameIt(b, ID_B, "Laptop"); // b names itself and sends it along with a change of its own
    await b.put(REF_B, fakeValue());
    await b.sync.syncNow();
    const before = pushes(a);
    await a.sync.syncNow(); // b's name arrives: it is on a's disk now, and the same as in HEAD
    await a.sync.syncNow();
    expect(namesOf(a)).toEqual({ [ID_A]: "Office", [ID_B]: "Laptop" });
    expect(pushes(a) - before).toBe(0);
    expect(await remoteNames()).toBe(`devices/${ID_B}.json`); // a's own name is still held back
  });
});
describe("two new computers and an older one that keeps writing (clock stopped)", () => {
  // Security review H1: another computer's name file on the disk (the same as in HEAD, not held) must not release the held names.
  test("the new computers push nothing for a name, round after round, and every value is kept", async () => {
    const clock = { now: T0 };
    const a = await world.device("a", { now: () => clock.now });
    const b = await world.device("b", { now: () => clock.now });
    const o = await world.device("o"); // the older version: it drops the name files at each of its syncs
    nameIt(a, ID_A, "Office");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    await b.sync.syncNow();
    nameIt(b, ID_B, "Laptop");
    await b.put(REF_B, fakeValue());
    await b.sync.syncNow();
    await a.sync.syncNow();
    expect(namesOf(a)).toEqual({ [ID_A]: "Office", [ID_B]: "Laptop" });
    await o.sync.syncNow();
    let last = "";
    const pushedBefore = { a: 0, b: 0 };
    for (let round = 0; round < 4; round++) {
      last = fakeValue();
      await o.put(REF_A, last); // the older computer changes a value and syncs: names leave the remote again
      await o.sync.syncNow();
      await dropsNames(o);
      if (round === 0) {
        pushedBefore.a = pushes(a);
        pushedBefore.b = pushes(b);
      }
      for (let i = 0; i < 3; i++) {
        await a.sync.syncNow();
        await b.sync.syncNow();
      }
    }
    // the first round may restore once (the held names were never put back before); after that, nothing within the day
    expect(pushes(a) - pushedBefore.a).toBe(0);
    expect(pushes(b) - pushedBefore.b).toBe(0);
    expect(await remoteNames()).toBe("");
    expect([...(await a.secrets()).values()].find((s) => s.ref === REF_A)?.value).toBe(last);
    expect([...(await b.secrets()).values()].find((s) => s.ref === REF_A)?.value).toBe(last);
    expect([...(await a.secrets()).keys()].sort()).toEqual([REF_A, REF_B]);
    expect(namesOf(a)).toEqual({ [ID_A]: "Office", [ID_B]: "Laptop" });
  });
});
describe("the first name and the first sync", () => {
  const sameAsRemote = async (d: Device): Promise<void> => expect((await d.git("rev-parse", "HEAD")).trim()).toBe(await world.remoteHead());
  test("a vault that has no names yet (made by the version before) is equal to the remote; its own name, made when the key opens, goes out in one commit and one push, and the run after adds none (D164)", async () => {
    const a = await world.device("a");
    const value = fakeValue();
    await a.put(REF_A, value);
    await a.sync.syncNow();
    await sameAsRemote(a);
    expect(await remoteNames()).toBe("");
    nameIt(a, ID_A, "Desk"); // what the core makes at the first unlock of the new version
    const commits = Number((await a.git("rev-list", "--count", "HEAD")).trim());
    const sent = pushes(a);
    await a.sync.syncNow();
    await sameAsRemote(a);
    expect(Number((await a.git("rev-list", "--count", "HEAD")).trim())).toBe(commits + 1);
    expect(pushes(a)).toBe(sent + 1);
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
    const head = (await a.git("rev-parse", "HEAD")).trim();
    await a.sync.syncNow();
    expect((await a.git("rev-parse", "HEAD")).trim()).toBe(head);
    expect(pushes(a)).toBe(sent + 1);
    expect((await a.secrets()).get(REF_A)?.value).toBe(value);
  });
  test("a computer whose first name is committed but did not reach the remote sends it at its next sync, and no value changes", async () => {
    const a = await world.device("a");
    const value = fakeValue();
    await a.put(REF_A, value);
    await a.sync.syncNow();
    nameIt(a, ID_A, "Desk"); // what setup leaves when it was offline: the name committed, not pushed
    await a.git("add", "devices");
    await a.git("commit", "--quiet", "-m", "sync");
    expect((await a.git("rev-parse", "HEAD")).trim()).not.toBe(await world.remoteHead());
    await a.sync.syncNow();
    await sameAsRemote(a);
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
    expect((await a.secrets()).get(REF_A)?.value).toBe(value);
  });
  test("a name made here (rename) goes out in the same sync run, once, and a second run adds nothing", async () => {
    const a = await world.device("a");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    nameIt(a, ID_A, "Desk");
    await a.sync.syncNow();
    await sameAsRemote(a);
    const sent = pushes(a);
    await a.sync.syncNow();
    expect(pushes(a)).toBe(sent);
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
  });
});
