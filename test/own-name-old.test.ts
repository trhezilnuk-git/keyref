// D164 end to end on data made by the older version (18bfacf, kept in test/fixtures and run as it is): a computer that was set up and used
// before names existed is started with this code, unlocked, and then (a) shows its own name and "this computer" on the records
// and on the log lines it wrote before, (b) is equal to the remote after one commit and one push, (c) does not start a second
// push when the other computer, still on the older version, drops the name again, and loses no value. Real git, real core and
// sync, fake keys and values, temporary folders; the computer's own name is injected.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore } from "../src/core";
import { deriveKeys, generateInitialKey, wrapKey } from "../src/crypto";
import { PASSWORD } from "./helpers/core-fixture";
import { createSync, type Sync } from "../src/sync";
import { fakeValue, makeWorld, openGate, PENDING, REF_A, REF_B, type World } from "./helpers/sync-world";
import { OLD_CODE } from "./helpers/old-code";
import { removeDir } from "./helpers/remove-dir";
setDefaultTimeout(120_000);
const ID_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ID_B = "bbbbbbbb-1111-4222-8333-444444444444";
// The child runs the OLD src: the old store, the old sync and the old audit log, as the real Mac app wrote them.
const CHILD = `
import { createRunGit } from "${OLD_CODE}/git-tools";
import { readAll, writeRecord } from "${OLD_CODE}/store";
import { createSync } from "${OLD_CODE}/sync";
import { appendAudit } from "${OLD_CODE}/state-files";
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
    await writeRecord(job.dir, { ref: op.put.ref, value: op.put.value, envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: at, updatedAt: at, deviceId: job.deviceId, conflicts: [] }, keys);
  }
  if (op.sync) await sync.syncNow();
  if (op.audit) await appendAudit(job.appHome, { at: "2026-12-26T01:00:00.000Z", action: "unlock", ref: null, projectId: null, deviceId: job.deviceId });
}
const { secrets } = await readAll(job.dir, keys);
await sync.close();
console.log("RESULT " + JSON.stringify(secrets.map((s) => ({ ref: s.ref, value: s.value, conflicts: s.conflicts.map((c) => c.value) }))));
`;
type Op = { put: { ref: string; value: string; n: number } } | { sync: true } | { audit: true };
let world: World;
let scratch = "";
const closers: (() => Promise<void>)[] = [];
const initial = generateInitialKey();
const vaultId = "0123456789abcdef0123456789abcdef";
const keys = deriveKeys(initial, vaultId);
beforeEach(async () => {
  world = await makeWorld({ keys, vaultId });
  scratch = mkdtempSync(join(tmpdir(), "kr-own-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
  await world.dispose();
  await removeDir(scratch);
});
async function runOld(who: { dir: string; appHome: string; deviceId: string }, ops: Op[]): Promise<void> {
  const home = join(scratch, "git-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), "");
  const job = { ...who, ops, home, record: keys.record.toString("base64"), id: keys.id.toString("base64"), vaultId };
  const child = Bun.spawn(["bun", join(scratch, "child.ts")], { cwd: scratch, stdout: "pipe", stderr: "pipe", env: { ...process.env, OLD_JOB: JSON.stringify(job), HOME: home } });
  const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`the older code stopped (${code}): ${err.slice(0, 400)}`);
}
const remoteNames = async (): Promise<string> => (await world.git(world.bare, "ls-tree", "-r", "--name-only", "refs/heads/vault")).split("\n").filter((l) => l.startsWith("devices/")).join(",");
describe("a computer that was set up before names existed", () => {
  test("gets its name at the first unlock of the new version, shows it on its old records and log lines, and no value is lost", async () => {
    writeFileSync(join(scratch, "child.ts"), CHILD);
    await world.device("seed"); // makes the first commit of the remote
    const homeA = join(scratch, "a");
    const oldB = join(scratch, "b", "vault");
    const a = { dir: join(homeA, "vault"), appHome: homeA, deviceId: ID_A };
    mkdirSync(homeA, { recursive: true });
    await world.git(homeA, "clone", "--quiet", "--branch", "vault", world.bare, a.dir);
    await world.git(scratch, "clone", "--quiet", "--branch", "vault", world.bare, oldB);
    const valueA = fakeValue();
    const valueB = fakeValue();
    await runOld(a, [{ put: { ref: REF_A, value: valueA, n: 1 } }, { audit: true }, { sync: true }]); // the Mac as it was before the update
    await runOld({ dir: oldB, appHome: join(scratch, "b"), deviceId: ID_B }, [{ sync: true }, { put: { ref: REF_B, value: valueB, n: 2 } }, { sync: true }]); // the other computer, never updated
    expect(await remoteNames()).toBe("");
    writeFileSync(join(homeA, "device.json"), JSON.stringify({ format: 1, deviceId: ID_A, vaultId, wrapped: await wrapKey(initial, PASSWORD) }));
    // the new code starts on that folder
    const gitRun = world.gitRaw;
    const pushes: string[] = [];
    let sync: Sync | null = null;
    const core = await createCore({
      home: homeA,
      sync: { state: () => sync?.state() ?? PENDING, syncNow: async () => (sync ? sync.syncNow() : PENDING), startPolling: () => () => {} },
      computerName: async () => "Studio-Mac",
      log: () => {},
    });
    const counting: typeof gitRun = async (args, opts) => (args[0] === "push" ? (pushes.push(args.join(" ")), gitRun(args, opts)) : gitRun(args, opts));
    sync = createSync({
      vaultDir: a.dir,
      git: counting,
      gate: openGate(counting),
      core,
      keys: () => core.keys(),
      readState: async () => PENDING,
      writeState: async () => {},
      now: () => Date.parse("2026-12-26T05:00:00.000Z"),
    });
    closers.push(() => sync!.close());
    await core.unlock(PASSWORD);
    await until(() => existsSync(join(a.dir, "devices", `${ID_A}.json`)), 3000); // made right after the unlock answered (R1)
    await core.syncNow(); // joins the run the unlock started
    const head = (await world.git(a.dir, "rev-parse", "HEAD")).trim();
    expect(head).toBe(await world.remoteHead());
    expect(await remoteNames()).toBe(`devices/${ID_A}.json`);
    expect((await world.git(a.dir, "status", "--porcelain", "--untracked-files=all")).trim()).toBe("");
    expect(core.deviceName()).toBe("Studio-Mac");
    const listed = core.list();
    expect(listed.map((s) => s.ref).sort()).toEqual([REF_A, REF_B]);
    const mine = listed.find((s) => s.ref === REF_A)!;
    expect([mine.deviceName, mine.thisDevice]).toEqual(["Studio-Mac", true]); // the record the older version wrote
    const lines = await core.audit(10);
    const old = lines.find((l) => l.at === "2026-12-26T01:00:00.000Z")!; // the log line written before the update
    expect([old.deviceName, old.thisDevice]).toEqual(["Studio-Mac", true]);
    expect(listed.find((s) => s.ref === REF_B)?.deviceName).toBeNull(); // the other computer has no name yet: unknown
    const pushedBefore = pushes.length;
    // the other computer, still the older version, syncs and drops the name from the remote again
    await runOld({ dir: oldB, appHome: join(scratch, "b"), deviceId: ID_B }, [{ sync: true }]);
    await core.syncNow();
    await core.syncNow();
    expect(await remoteNames()).toBe(""); // the once-a-day rule: no push only to put the name back
    expect(pushes.length).toBe(pushedBefore);
    expect(core.deviceName()).toBe("Studio-Mac"); // the disk copy stays
    core.lock();
    await core.unlock(PASSWORD); // a later unlock does not make a second name
    await Bun.sleep(200);
    await core.syncNow();
    expect(pushes.length).toBe(pushedBefore);
    const values: string[] = [];
    for (const s of core.list()) values.push(await core.reveal(s.id, PASSWORD)); // one at a time: the password gate takes one check at once
    values.sort();
    expect(values).toEqual([valueA, valueB].sort());
  });
});
async function until(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(25);
}
