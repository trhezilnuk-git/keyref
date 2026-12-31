// A restore that was cut (design 5.9). The data folder is copied before every git command of a restore: each copy is what a power
// cut or a kill at that moment leaves. Started again from any of them, the vault is the one of before or the finished one.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createLocalGit, type GitRunner } from "../src/git-tools";
import { createRestore, type Recovered, type RestorePort } from "../src/restore";
import { undoRestore } from "../src/restore-undo";
import { noSetup, noSync } from "../src/core";
import { makeBackupWorld, ref, type BackupWorld, type Computer } from "./helpers/backup-world";
import { fakeValue, makeFixture, PASSWORD, type Fixture } from "./helpers/core-fixture";

setDefaultTimeout(120_000);
let fx: Fixture & { dispose(): void };
let world: BackupWorld;
let a: Computer;
let file: string;
let usb: string;
let otherName: string; // the name file of b, which only the backup has
let newRecord: string; // a record that only the backup has
beforeAll(async () => void (fx = await makeFixture()));
afterAll(() => fx.dispose());
beforeEach(async () => {
  world = await makeBackupWorld(fx);
  usb = join(world.root, "USB");
  mkdirSync(usb);
  a = await world.computer("a");
  for (const name of ["both", "gone-here", "gone-there"]) await a.put(ref(name), fakeValue());
  await a.sync.syncNow();
  const b = await world.computer("b", { from: a });
  for (const name of ["new-1", "new-2"]) await b.put(ref(name), fakeValue());
  await b.change(ref("gone-there"), { deleted: true });
  for (const c of [a, b]) await c.change(ref("both"), { value: fakeValue() });
  await a.change(ref("gone-here"), { deleted: true });
  await b.backup.setFolder(usb, false);
  otherName = `devices/${b.deviceId}.json`;
  newRecord = Object.keys(b.files()).find((path) => path.startsWith("records/") && !(path in a.files())) as string;
  file = join(usb, "keyref-backup", (await b.backup.now()).file);
  await a.sync.syncNow();
});
afterEach(() => world.dispose());

const plain = createLocalGit();
const marker = (home: string): boolean => existsSync(join(home, "restore-pending.json"));
const startAgain = (home: string, git: GitRunner = plain): RestorePort =>
  createRestore({
    home, vaultDir: join(home, "vault"), git, core: { enqueue: (job) => job(), keys: () => null, syncNow: noSync.syncNow, setup: noSetup },
    sync: () => null, now: Date.now, freeBytes: async () => null, places: async () => [], log: () => {},
  });
async function vaultOf(home: string): Promise<{ head: string; files: Record<string, string> }> {
  const out: Record<string, string> = {};
  for (const dir of ["records", "devices"]) {
    for (const name of readdirSync(join(home, "vault", dir))) {
      const path = join(home, "vault", dir, name);
      const s = lstatSync(path);
      out[`${dir}/${name}`] = s.isSymbolicLink() ? `link to ${readlinkSync(path)}` : s.isDirectory() ? `folder with ${readdirSync(path)}` : readFileSync(path, "utf8");
    }
  }
  return { head: (await plain(["rev-parse", "HEAD"], { cwd: join(home, "vault") })).stdout.trim(), files: out };
}
// Nothing of the restore is left, and git agrees with the folder but for the files that were not committed before.
async function clean(home: string, others = ""): Promise<void> {
  const vault = join(home, "vault");
  expect((await plain(["status", "--porcelain"], { cwd: vault })).stdout).toBe(others);
  expect((await plain(["for-each-ref", "refs/keyref"], { cwd: vault })).stdout).toBe("");
  expect([marker(home), readdirSync(home).filter((n) => n.startsWith(".restore-"))]).toEqual([false, []]);
}
// Not cpSync: on Windows it opens what a link leads to, and the links here lead nowhere.
function copyFolder(from: string, to: string): void {
  mkdirSync(to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
    else if (entry.isDirectory()) copyFolder(source, target);
    else copyFileSync(source, target);
  }
}
const copier = (home: string, into: string): { copies: string[]; take(): void } => {
  const copies: string[] = [];
  return {
    copies,
    take() {
      const copy = join(world.root, `${into}-${copies.length}`);
      copyFolder(home, copy);
      copies.push(copy);
    },
  };
};
async function four<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all([0, 1, 2, 3].map(async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
  }));
}

// Files the app leaves out of its commits, so neither the last commit nor the kept vault has them: what a person put there, a
// link where the restore writes a record, and one in the place of a record that is committed.
function leaveOthers(): void {
  const hex = "ab".repeat(32);
  for (const path of ["records/note.txt", "devices/old-copy.json", `records/${hex}.json.bak`]) writeFileSync(join(a.dir, path), "mine");
  const committed = Object.keys(a.files()).find((path) => /^records\/[0-9a-f]{64}\.json$/.test(path)) as string;
  rmSync(join(a.dir, committed));
  for (const path of [`records/${hex}.json`, newRecord, committed]) symlinkSync("/nowhere/at/all.json", join(a.dir, path));
}
const statusOf = async (home: string): Promise<string> => (await plain(["status", "--porcelain"], { cwd: join(home, "vault") })).stdout;

test.each(["alone", "beside files that were never committed"])("TC-047 cut anywhere, and cut again while it is undone: the vault of before, or the finished restore (%s)", async (way) => {
  const { token } = await a.restore.preview(file);
  const others = way !== "alone";
  if (others) leaveOthers();
  let before = await vaultOf(a.home);
  let statusBefore = await statusOf(a.home);
  const cuts = copier(a.home, "cut");
  let ready = !others;
  a.hook.current = async (args) => {
    if (!ready && args[0] === "bundle") {
      // Another computer's name that the sync holds back from its commits; the backup has a newer one.
      writeFileSync(join(a.dir, otherName), "a name that is held back");
      [before, statusBefore, ready] = [await vaultOf(a.home), await statusOf(a.home), true];
    }
    if (ready) cuts.take();
    return null;
  };
  await a.restore.apply(token, [ref("gone-here")]);
  a.hook.current = null;
  const [after, statusAfter] = [await vaultOf(a.home), await statusOf(a.home)];
  expect(after).not.toEqual(before);
  if (others) for (const path of [newRecord, otherName]) expect([path, after.files[path] === before.files[path]]).toEqual([path, false]); // the restore writes over these two

  const results: Record<Recovered, number> = { none: 0, undone: 0, finished: 0, pending: 0 };
  let halfWritten = 0;
  const again: string[] = [];
  await four(cuts.copies, async (home) => {
    const cut = await vaultOf(home);
    const half = marker(home) && cut.head === before.head && JSON.stringify(cut.files) !== JSON.stringify(before.files);
    if (half) halfWritten += 1;
    // every second one of these is cut a second time, before each git command of the way back
    const second = half && halfWritten % 2 === 0 ? copier(home, `again-${halfWritten}`) : null;
    const result = await startAgain(home, async (args, opts) => (second?.take(), plain(args, opts))).recover();
    again.push(...(second?.copies ?? []));
    results[result] += 1;
    const through = result === "finished" || cut.head === after.head;
    await clean(home, through ? statusAfter : statusBefore);
    expect(await vaultOf(home)).toEqual(through ? after : before);
  });
  await four(again, async (home) => {
    expect(await startAgain(home).recover()).not.toBe("pending");
    await clean(home, statusBefore);
    expect(await vaultOf(home)).toEqual(before);
  });
  expect(halfWritten).toBeGreaterThan(3); // the cuts are where they have to be
  expect(again.length).toBeGreaterThan(5);
  expect(results.undone).toBeGreaterThan(5);
  expect(results.finished + results.none).toBeGreaterThan(1);
  expect(results.pending).toBe(0);
});

test("a restore that fails leaves the files that were never committed as they were", async () => {
  const { token } = await a.restore.preview(file);
  leaveOthers();
  const [before, status] = [await vaultOf(a.home), await statusOf(a.home)];
  a.hook.current = async (args) => (args[0] === "commit-tree" ? { code: 128, stdout: "", stderr: "fatal" } : null);
  await expect(a.restore.apply(token, [])).rejects.toMatchObject({ code: "unavailable", reason: "restore-undone" });
  a.hook.current = null;
  await clean(a.home, status);
  expect(await vaultOf(a.home)).toEqual(before);
});

test("a folder in the place of a committed record: nothing is restored, and what is in it stays", async () => {
  const { token } = await a.restore.preview(file);
  const committed = Object.keys(a.files()).find((path) => /^records\/[0-9a-f]{64}\.json$/.test(path)) as string;
  rmSync(join(a.dir, committed));
  mkdirSync(join(a.dir, committed));
  writeFileSync(join(a.dir, committed, "mine.txt"), "mine");
  const before = await vaultOf(a.home);
  await expect(a.restore.apply(token, [])).rejects.toMatchObject({ code: "unavailable", reason: "not-kept" });
  expect([marker(a.home), await vaultOf(a.home)]).toEqual([false, before]);
});

// The data folder as it is after a cut in the middle of the records.
async function halfDone(): Promise<{ home: string; before: Awaited<ReturnType<typeof vaultOf>> }> {
  const before = await vaultOf(a.home);
  const { token } = await a.restore.preview(file);
  const home = join(world.root, "half");
  a.hook.current = async (args) => {
    if (args[0] === "write-tree" && marker(a.home) && !existsSync(home)) copyFolder(a.home, home);
    return null;
  };
  await a.restore.apply(token, []);
  a.hook.current = null;
  expect(await vaultOf(home)).not.toEqual(before);
  return { home, before };
}

test("a lock file of a git that died: waited for while it is young, removed when it is old; the marker stays until then", async () => {
  const { home, before } = await halfDone();
  const lock = join(home, "vault", ".git", "index.lock");
  writeFileSync(lock, "");
  expect(await startAgain(home).recover()).toBe("pending");
  expect([marker(home), existsSync(lock)]).toEqual([true, true]);
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const restore = startAgain(home);
  expect(restore.recovered()).toBeNull();
  expect(await restore.recover()).toBe("undone");
  expect(restore.recovered()).toBe("undone");
  await clean(home);
  expect(await vaultOf(home)).toEqual(before);
});

test.each(["reset", "status"])("git %s that fails keeps the marker, and the next try does it", async (command) => {
  const { home, before } = await halfDone();
  const failing: GitRunner = async (args, opts) => (args[0] === command ? { code: 128, stdout: "", stderr: "fatal" } : plain(args, opts));
  expect(await startAgain(home, failing).recover()).toBe("pending");
  expect(marker(home)).toBe(true);
  expect(await startAgain(home).recover()).toBe("undone");
  expect(await vaultOf(home)).toEqual(before);
});

test("a marker that cannot be read: what is not committed is undone; one of another commit: nothing is", async () => {
  const { home, before } = await halfDone();
  const path = join(home, "restore-pending.json");
  const other = join(world.root, "other");
  copyFolder(home, other);
  writeFileSync(path, "{");
  expect(await startAgain(home).recover()).toBe("undone");
  expect(await vaultOf(home)).toEqual(before);
  const at = await vaultOf(other);
  writeFileSync(join(other, "restore-pending.json"), JSON.stringify({ format: 1, headBefore: "1".repeat(40), backupHead: "2".repeat(40), startedAt: "" }));
  expect(await startAgain(other).recover()).toBe("none");
  expect([marker(other), await vaultOf(other)]).toEqual([false, at]);
  expect(readdirSync(join(other, "restore-kept"))).toHaveLength(1);
});

// The marker is a file: whatever it says, the way back touches only the files a restore writes, in the vault's own two folders.
async function smallVault(): Promise<{ home: string; vault: string; outside: string; undo(others: unknown): Promise<Recovered> }> {
  const home = join(world.root, "small");
  const vault = join(home, "vault");
  const outside = join(world.root, "outside");
  for (const dir of [join(vault, "records"), outside]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(vault, "records", `${"0".repeat(64)}.json`), "{}");
  for (const name of ["theirs", "linked"]) writeFileSync(join(outside, name), "theirs");
  const who = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
  for (const args of [["init", "-q"], ["add", "records"], [...who, "commit", "-q", "-m", "first"]]) expect((await plain(args, { cwd: vault })).code).toBe(0);
  const head = (await plain(["rev-parse", "HEAD"], { cwd: vault })).stdout.trim();
  return {
    home, vault, outside,
    undo(others) {
      writeFileSync(join(home, "restore-pending.json"), JSON.stringify({ format: 1, headBefore: head, backupHead: "2".repeat(40), startedAt: "", others }));
      return undoRestore({ home, vaultDir: vault, git: plain, log: () => {} });
    },
  };
}
const bytes = Buffer.from("written").toString("base64");

test("a marker that names files a restore does not write: they are left alone, and the others are put back", async () => {
  const { home, vault, outside, undo } = await smallVault();
  const good = `records/${"cd".repeat(32)}.json`;
  const wrong = ["../../outside/theirs", "../../outside/new", join(outside, "theirs"), ".git/hooks/post-commit", "records/../../../outside/theirs", "records/note.txt", "records/.keyref-\\..\\..\\x.tmp"];
  expect(await undo([...wrong.map((path) => ({ path, bytes })), { path: "../../outside/linked", link: "/nowhere" }, { path: good, bytes }])).toBe("undone");
  expect(readdirSync(outside).sort()).toEqual(["linked", "theirs"]);
  for (const name of ["linked", "theirs"]) expect([lstatSync(join(outside, name)).isFile(), readFileSync(join(outside, name), "utf8")]).toEqual([true, "theirs"]);
  expect(existsSync(join(vault, ".git", "hooks", "post-commit"))).toBe(false);
  expect(readdirSync(join(vault, "records")).sort()).toEqual([`${"0".repeat(64)}.json`, `${"cd".repeat(32)}.json`]);
  expect(readFileSync(join(vault, good), "utf8")).toBe("written");
  expect(marker(home)).toBe(false);
});

test("a link in the place of devices/: nothing is written through it, and the marker with the file in it stays", async () => {
  const { home, vault, outside, undo } = await smallVault();
  symlinkSync(outside, join(vault, "devices"), "junction"); // "junction" counts on Windows only, where a plain link needs a right
  const name = "11111111-1111-1111-1111-111111111111.json";
  for (const what of [{ bytes }, { link: "/nowhere" }]) expect(await undo([{ path: `devices/${name}`, ...what }])).toBe("pending");
  expect(readdirSync(outside).sort()).toEqual(["linked", "theirs"]);
  expect(marker(home)).toBe(true);
  renameSync(join(vault, "devices"), join(home, "link-moved-away")); // Bun cannot remove a junction with rmSync
  mkdirSync(join(vault, "devices"));
  expect(await undo([{ path: `devices/${name}`, bytes }])).toBe("undone");
  expect(readFileSync(join(vault, "devices", name), "utf8")).toBe("written");
});

test("TC-049 it fails and cannot be undone while the app runs: no write gets through, reading goes on, and the next write undoes it", async () => {
  const before = await vaultOf(a.home);
  await a.backup.setFolder(usb, false);
  const spare = (await a.restore.preview(file)).token;
  const FAILING = ["write-tree", "reset"];
  a.hook.current = async (args) => (FAILING.includes(String(args[0])) && marker(a.home) ? { code: 128, stdout: "", stderr: "No space left on device" } : null);
  await expect(a.restore.apply(spare, [])).rejects.toMatchObject({ code: "unavailable", reason: "restore-pending" });
  const stuck = await vaultOf(a.home);
  expect(stuck).not.toEqual(before);

  const id = a.core.list().find((s) => s.name === "both")?.id as string;
  const pending = { code: "unavailable", reason: "restore-pending" };
  await expect(a.core.create({ service: "svc", name: "later", description: "", envName: null, value: fakeValue() })).rejects.toMatchObject(pending);
  await expect(a.core.remove(id, PASSWORD)).rejects.toMatchObject(pending);
  await expect(a.backup.now()).rejects.toMatchObject(pending);
  await expect(a.restore.preview(file)).rejects.toMatchObject(pending);
  expect((await a.sync.syncNow()).problem).toBe("stuck");
  expect(await vaultOf(a.home)).toEqual(stuck);
  expect(readdirSync(join(usb, "keyref-backup")).filter((n) => n.includes(a.deviceId.slice(0, 8)))).toEqual([]);
  expect(typeof (await a.core.reveal(id, PASSWORD))).toBe("string");
  expect((await a.backup.status()).restorePending).toBe(true);

  a.hook.current = null;
  const value = fakeValue();
  await a.core.create({ service: "svc", name: "later", description: "", envName: null, value });
  await a.sync.syncNow();
  const { files } = await vaultOf(a.home);
  for (const [path, text] of Object.entries(before.files)) expect(files[path]).toBe(text);
  expect(Object.keys(files)).toHaveLength(Object.keys(before.files).length + 1);
  expect((await a.secrets()).get(ref("later"))?.value).toBe(value);
  expect(a.restore.recovered()).toBe("undone");
  await clean(a.home);
  await a.restore.apply((await a.restore.preview(file)).token, []);
  expect((await a.secrets()).has(ref("new-1"))).toBe(true);
});

test("recover() without a restore: what a run before left is cleared, a preview that is open stays", async () => {
  mkdirSync(join(a.home, ".restore-0123456789abcdef"));
  await a.git("update-ref", "refs/keyref/restore/old", "HEAD");
  const { token } = await a.restore.preview(file);
  expect(await a.restore.recover()).toBe("none");
  expect(readdirSync(a.home).filter((n) => n.startsWith(".restore-"))).toHaveLength(1);
  expect((await a.git("for-each-ref", "refs/keyref"))).toBe("");
  await a.restore.apply(token, []);
});
