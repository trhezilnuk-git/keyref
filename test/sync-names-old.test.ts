// S08-2 A4: the older version (18bfacf, kept in test/fixtures and run as it is) and this one on the same vault. The older one does not know
// devices/<id>.json: it drops the files from its tree at a merge. No value may be lost in any mix, and the new one does not
// start a push only to put a name back. Real git, fake keys and values, temporary folders only.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceNamePath, sealDeviceName } from "../src/device-name";
import { fakeValue, makeWorld, REF_A, REF_B, REF_C, type Device, type World } from "./helpers/sync-world";
import { OLD_CODE, OLD_CODE_HASH, oldCodeHash } from "./helpers/old-code";
import { removeDir } from "./helpers/remove-dir";
setDefaultTimeout(120_000);
const ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const T0 = Date.parse("2026-12-25T05:00:00.000Z");
// The child runs the OLD src: it opens the vault folder with the old store and syncs it with the old sync.
const CHILD = `
import { createRunGit } from "${OLD_CODE}/git-tools";
import { readAll, writeRecord } from "${OLD_CODE}/store";
import { createSync } from "${OLD_CODE}/sync";
const job = JSON.parse(process.env.OLD_JOB ?? "{}");
const keys = { record: Buffer.from(job.record, "base64"), id: Buffer.from(job.id, "base64"), vaultId: job.vaultId };
const git = createRunGit({ env: { HOME: job.home, PATH: process.env.PATH } });
let state = { status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null };
let tail = Promise.resolve();
const core = { enqueue: (run) => { const next = tail.then(run, run); tail = next.catch(() => undefined); return next; } };
const sync = createSync({
  vaultDir: job.dir, git, core, keys: () => keys,
  gh: async () => ({ code: 0, stdout: JSON.stringify({ visibility: "PRIVATE" }), stderr: "" }),
  readState: async () => state, writeState: async (s) => { state = s; }, now: () => Date.parse("2026-12-25T05:00:00.000Z"),
});
for (const op of job.ops) {
  if (op.put) {
    const at = new Date(Date.parse("2026-12-26T00:00:00.000Z") + op.put.n * 1000).toISOString();
    await writeRecord(job.dir, { ref: op.put.ref, value: op.put.value, envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: at, updatedAt: at, deviceId: "dev-old", conflicts: [] }, keys);
  }
  if (op.sync) await sync.syncNow();
}
const { secrets } = await readAll(job.dir, keys);
await sync.close();
console.log("RESULT " + JSON.stringify(secrets.map((s) => ({ ref: s.ref, value: s.value, conflicts: s.conflicts.map((c) => c.value) }))));
`;
let world: World;
let scratch = "";
beforeEach(async () => {
  world = await makeWorld();
  scratch = mkdtempSync(join(tmpdir(), "kr-old-"));
});
afterEach(async () => {
  await world.dispose();
  await removeDir(scratch);
});
type Seen = { ref: string; value: string; conflicts: string[] }[];
type Op = { put: { ref: string; value: string; n: number } } | { sync: true };
async function runOld(dir: string, keys: Device["keys"], ops: Op[]): Promise<Seen> {
  const job = { dir, ops, home: join(scratch, "home"), record: keys.record.toString("base64"), id: keys.id.toString("base64"), vaultId: keys.vaultId };
  mkdirSync(job.home, { recursive: true });
  writeFileSync(join(job.home, ".gitconfig"), "");
  const child = Bun.spawn(["bun", join(scratch, "child.ts")], { cwd: scratch, stdout: "pipe", stderr: "pipe", env: { ...process.env, OLD_JOB: JSON.stringify(job), HOME: job.home } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`the older code stopped (${code}): ${err.slice(0, 400)}`);
  return JSON.parse(/^RESULT (.*)$/m.exec(out)?.[1] ?? "[]") as Seen;
}
const everyValue = (seen: Seen): string[] => seen.flatMap((s) => [s.value, ...s.conflicts]).sort();
const newValues = async (d: Device): Promise<string[]> => [...(await d.secrets()).values()].flatMap((s) => [s.value, ...s.conflicts.map((c) => c.value)]).sort();
const remoteNames = async (): Promise<string> => (await world.git(world.bare, "ls-tree", "-r", "--name-only", "refs/heads/vault")).split("\n").filter((l) => l.startsWith("devices/")).join(",");
const remoteRecords = async (): Promise<number> => (await world.git(world.bare, "ls-tree", "-r", "--name-only", "refs/heads/vault")).split("\n").filter((l) => l.startsWith("records/")).length;
describe("the older version and this one on the same vault", () => {
  test("the kept code is the older version's, unchanged", () => {
    expect(oldCodeHash()).toBe(OLD_CODE_HASH);
  });

  test("no value is lost either way, the older one drops the names, this one does not push them back by itself", async () => {
    writeFileSync(join(scratch, "child.ts"), CHILD);
    const n = await world.device("n");
    const oldDir = join(world.root, "o", "vault");
    await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, oldDir);
    mkdirSync(join(n.dir, "devices"), { recursive: true });
    writeFileSync(join(n.dir, "devices", `${ID}.json`), sealDeviceName({ format: 1, deviceId: ID, name: "Office", updatedAt: new Date(T0).toISOString() }, n.keys, deviceNamePath(ID)));
    const v1 = fakeValue();
    await n.put(REF_A, v1);
    await n.sync.syncNow();
    expect(await remoteNames()).toBe(`devices/${ID}.json`);
    // the older computer reads what this one wrote; then both change the same key, and the older one syncs second
    const seenFirst = await runOld(oldDir, n.keys, [{ sync: true }]);
    expect(everyValue(seenFirst)).toEqual([v1]); // it opened this version's record as it is
    const vNewA = fakeValue();
    await n.put(REF_A, vNewA);
    await n.sync.syncNow();
    const vOld = fakeValue();
    const vOldA = fakeValue();
    const seen = await runOld(oldDir, n.keys, [{ put: { ref: REF_B, value: vOld, n: 1 } }, { put: { ref: REF_A, value: vOldA, n: 2 } }, { sync: true }]);
    expect(everyValue(seen)).toEqual([vNewA, vOld, vOldA].sort());
    expect(await remoteNames()).toBe(""); // the premise: the older version dropped the name file
    expect(await remoteRecords()).toBe(2);
    // this computer: no value lost, and it starts no push for the name
    const pushed = n.calls.filter((c) => c.args[0] === "push").length;
    const vNew = fakeValue();
    await n.sync.syncNow();
    expect(n.calls.filter((c) => c.args[0] === "push").length).toBe(pushed);
    expect(await newValues(n)).toEqual([vNewA, vOld, vOldA].sort());
    // its own next change goes out and the name goes along
    await n.put(REF_C, vNew);
    await n.sync.syncNow();
    expect(await remoteNames()).toBe(`devices/${ID}.json`);
    const back = await runOld(oldDir, n.keys, [{ sync: true }]);
    expect(everyValue(back)).toEqual([vNewA, vOld, vOldA, vNew].sort());
    await n.sync.syncNow();
    expect(await newValues(n)).toEqual([vNewA, vOld, vOldA, vNew].sort());
  });
});
