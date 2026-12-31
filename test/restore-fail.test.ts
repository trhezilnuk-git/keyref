// TC-046: a restore that cannot be done leaves the vault as it was, to the byte (design 5.9, 6).
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { recordId } from "../src/store";
import { makeBackupWorld, ref, type BackupWorld, type Computer } from "./helpers/backup-world";
import { fakeValue, makeFixture, type Fixture } from "./helpers/core-fixture";
import { fakeDisk, type FakeDisk } from "./helpers/fake-disk";

setDefaultTimeout(60_000);
let fx: Fixture & { dispose(): void };
let world: BackupWorld;
let a: Computer;
let disk: FakeDisk;
let file: string; // a backup of another computer that would change a lot here
let before: unknown;
beforeAll(async () => void (fx = await makeFixture()));
afterAll(() => fx.dispose());
beforeEach(async () => {
  world = await makeBackupWorld(fx);
  disk = fakeDisk(world.root);
  a = await world.computer("a");
  for (const name of ["both", "gone-here", "gone-there"]) await a.put(ref(name), fakeValue());
  await a.sync.syncNow();
  const b = await world.computer("b", { from: a });
  await b.put(ref("new"), fakeValue());
  await b.change(ref("gone-there"), { deleted: true });
  for (const c of [a, b]) await c.change(ref("both"), { value: fakeValue() });
  await a.change(ref("gone-here"), { deleted: true });
  await b.backup.setFolder(disk.path, false);
  file = join(disk.path, "keyref-backup", (await b.backup.now()).file);
  await a.sync.syncNow();
  before = await vault();
});
afterEach(() => world.dispose());

async function vault(): Promise<unknown> {
  const git = [await a.git("rev-parse", "HEAD"), await a.git("status", "--porcelain"), await a.git("for-each-ref"), await a.git("ls-files", "-s")];
  return { files: a.files(), git, temps: readdirSync(a.home).filter((n) => /^\.(?:restore|backup)-/.test(n)), marker: existsSync(join(a.home, "restore-pending.json")) };
}
const bytes = (): Buffer => readFileSync(file);
const git = (match: (args: readonly string[]) => boolean, stderr: string) => {
  a.hook.current = async (args) => (match(args) ? { code: 128, stdout: "", stderr } : null);
};
const FULL = "error: unable to write file: No space left on device";

const refusedAtOnce: Record<string, [() => Promise<void> | void, object]> = {
  "cut short": [() => writeFileSync(file, bytes().subarray(0, -7)), { reason: "damaged" }],
  "one bit": [() => writeFileSync(file, bytes().map((b, i) => (i === 900 ? b ^ 4 : b))), { reason: "damaged" }],
  "not a backup": [() => writeFileSync(file, "text"), { reason: "damaged" }],
  "the disk was pulled out": [() => disk.unplug(), { code: "not_found" }],
  "no space for the copy git makes": [() => git((args) => args.includes("fetch"), FULL), { code: "unavailable", reason: "no-space" }],
  "a commit that git does not accept": [() => git((args) => args.includes("fetch"), "fatal: fsck error in packed object"), { reason: "damaged" }],
  "another commit than the one that was signed": [
    () => void (a.hook.current = async (args) => (args[0] === "rev-parse" && args[2]?.startsWith("refs/keyref/restore/") ? { code: 0, stdout: `${"1".repeat(40)}\n`, stderr: "" } : null)),
    { reason: "damaged" },
  ],
};
test.each(Object.keys(refusedAtOnce))("the preview refuses, and nothing has changed: %s", async (name) => {
  const [damage, error] = refusedAtOnce[name] as (typeof refusedAtOnce)[string];
  await damage();
  await expect(a.restore.preview(file)).rejects.toMatchObject(error);
  a.hook.current = null;
  expect(await vault()).toEqual(before);
});

test("a backup of another vault", async () => {
  const other = await makeFixture();
  const elsewhere = await makeBackupWorld(other);
  try {
    const c = await elsewhere.computer("c");
    mkdirSync(join(elsewhere.root, "out"));
    await c.backup.setFolder(join(elsewhere.root, "out"), false);
    const { file: name } = await c.backup.now();
    await expect(a.restore.preview(join(elsewhere.root, "out", "keyref-backup", name))).rejects.toMatchObject({ code: "conflict", reason: "other-vault" });
    expect(await vault()).toEqual(before);
  } finally {
    await elsewhere.dispose();
    other.dispose();
  }
});

test("a network path is refused before the file system is asked", async () => {
  for (const path of ["\\\\server\\share\\x.krbak", "//server/share/x.krbak"]) {
    await expect(a.restore.preview(path)).rejects.toMatchObject({ code: "bad_request", reason: "network-path" });
    await expect(a.restore.previewEmpty(path, fx.initialKey)).rejects.toMatchObject({ code: "conflict" }); // this computer has a vault
  }
  expect(await vault()).toEqual(before);
});

// After the preview, on the way to the first change.
const refusedOnApply: Record<string, [() => Promise<void> | void, object]> = {
  "less than three times the size is free": [async () => void (a.free.bytes = (await fsp.stat(file)).size * 3 - 1), { code: "unavailable", reason: "no-space" }],
  "no space to keep the vault of now": [() => git((args) => args[0] === "bundle", FULL), { code: "unavailable", reason: "no-space" }],
  "the vault of now cannot be kept": [() => git((args) => args[0] === "bundle", "fatal"), { code: "unavailable", reason: "not-kept" }],
  "the backup does not come into the vault": [() => git((args) => args.includes("fetch"), FULL), { code: "unavailable", reason: "no-space" }],
  "no space for the first record": [() => git((args) => args[0] === "write-tree", FULL), { code: "unavailable", reason: "restore-undone" }],
  "the commit cannot be made": [() => git((args) => args[0] === "commit-tree", FULL), { code: "unavailable", reason: "restore-undone" }],
  "the branch cannot be moved": [() => git((args) => args[0] === "update-ref" && args.includes("HEAD"), "fatal: lock"), { code: "unavailable", reason: "restore-undone" }],
};
test.each(Object.keys(refusedOnApply))("applying fails, and nothing has changed: %s", async (name) => {
  const { token } = await a.restore.preview(file);
  const [damage, error] = refusedOnApply[name] as (typeof refusedOnApply)[string];
  await damage();
  await expect(a.restore.apply(token, [ref("gone-here")])).rejects.toMatchObject(error);
  a.hook.current = null;
  a.free.bytes = Number.MAX_SAFE_INTEGER;
  if (name.startsWith("less")) await a.restore.forget(); // that preview may be used again: it is still there
  expect(await vault()).toEqual(before);
  await a.restore.apply((await a.restore.preview(file)).token, []); // and it works once the cause is gone
  expect((await a.secrets()).has(ref("new"))).toBe(true);
});

test("a record that the disk does not take in the middle: undone at once", async () => {
  const { token } = await a.restore.preview(file);
  mkdirSync(join(a.dir, "records", `${recordId(ref("new"), fx.keys)}.json`)); // no file can take the place of a folder
  await expect(a.restore.apply(token, [])).rejects.toMatchObject({ code: "unavailable", reason: "restore-undone" });
  expect(await vault()).toEqual(before);
});
