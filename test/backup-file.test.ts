// The backup file itself (design 3): what is written comes back, and a file that is damaged, forged, too big, newer or of another
// vault is refused with its own reason before anything of it is used.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { BackupFailure, dropSealed, MAX_BACKUP_BYTES, openBackupFile, openNew, putOnDisk, sealBackup, writeBackupFile, type Sealed } from "../src/backup-file";
import { deriveBackupKey, deriveKeys, generateInitialKey, type Keys } from "../src/crypto";
import { createLocalGit, type GitRunner } from "../src/git-tools";
import { fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
let world: World;
let dev: Device;
let file: string;
let head: string;
const git = createLocalGit();
const AT = new Date("2026-12-30T06:15:09.000Z");

beforeEach(async () => {
  world = await makeWorld();
  dev = await world.device("a");
  await dev.put(REF_A, fakeValue());
  await dev.sync.syncNow();
  head = (await dev.git("rev-parse", "HEAD")).trim();
  file = join(world.root, "one.krbak");
});
afterEach(() => world.dispose());

const write = (over: { git?: GitRunner; target?: string } = {}): Promise<void> =>
  writeBackupFile({ git: over.git ?? git, home: dev.home, vaultDir: dev.dir, keys: dev.keys, head, at: AT, target: over.target ?? file });
const read = (keys: Keys = dev.keys, copyTo: string | null = null): ReturnType<typeof openBackupFile> => openBackupFile(file, { vaultId: keys.vaultId, keysFor: () => keys }, copyTo);
const temps = async (): Promise<string[]> => (await fsp.readdir(dev.home)).filter((n) => n.startsWith(".backup-"));

test("what was written is read back: the header, and the bundle to the byte", async () => {
  await dev.put(REF_B, randomBytes(1_250_000).toString("hex")); // cannot be packed below one read of the copy loop (1 MiB)
  await dev.sync.syncNow();
  head = (await dev.git("rev-parse", "HEAD")).trim();
  await write();
  const copy = join(world.root, "copy.bundle");
  const { header, bytes } = await read(dev.keys, copy);
  expect(header).toMatchObject({ format: 1, vaultId: world.vaultId, createdAt: AT.toISOString(), head });
  const bundle = await fsp.readFile(copy);
  expect(bundle.length).toBe(header.bundleBytes);
  expect(bundle.length).toBeGreaterThan(1024 * 1024);
  expect(createHash("sha256").update(bundle).digest("hex")).toBe(header.bundleSha256);
  expect((await fsp.stat(file)).size).toBe(bytes);
  expect((await git(["bundle", "list-heads", copy], { cwd: dev.dir })).stdout).toBe(`${head} refs/heads/vault\n`);
  if (process.platform !== "win32") for (const path of [file, copy]) expect((await fsp.stat(path)).mode & 0o777).toBe(0o600);
  expect(await temps()).toEqual([]);
});

test("the key that signs a backup is its own: neither of the two of the vault, and another one for another vault", () => {
  const k = generateInitialKey();
  const [one, two] = [deriveKeys(k, "a".repeat(32)), deriveKeys(k, "b".repeat(32))];
  const signing = deriveBackupKey(one);
  expect(signing.length).toBe(32);
  expect(deriveBackupKey(one).equals(signing)).toBe(true);
  for (const other of [one.record, one.id, deriveBackupKey(two)]) expect(signing.equals(other)).toBe(false);
});

describe("TC-046 a file that is not whole or not ours", () => {
  type Lines = { one: string; two: string; three: string; rest: Buffer };
  const lines = async (): Promise<Lines> => {
    const all = await fsp.readFile(file);
    const a = all.indexOf(10);
    const b = all.indexOf(10, a + 1);
    const c = all.indexOf(10, b + 1);
    return { one: all.subarray(0, a).toString(), two: all.subarray(a + 1, b).toString(), three: all.subarray(b + 1, c).toString(), rest: all.subarray(c + 1) };
  };
  const put = async (over: Partial<Lines>): Promise<void> => {
    const l = { ...(await lines()), ...over };
    await fsp.writeFile(file, Buffer.concat([Buffer.from(`${l.one}\n${l.two}\n${l.three}\n`), l.rest]));
  };
  const flip = (bytes: Buffer, at: number): Buffer => Buffer.from(bytes.map((b, i) => (i === at ? b ^ 1 : b)));
  const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

  const DAMAGED: Record<string, () => Promise<void>> = {
    "cut in the bundle": async () => fsp.truncate(file, (await fsp.stat(file)).size - 1),
    "cut in the header": () => fsp.truncate(file, 40),
    empty: () => fsp.truncate(file, 0),
    "one more byte": () => fsp.appendFile(file, "x"),
    "one bit of the bundle": async () => put({ rest: flip((await lines()).rest, 300) }),
    "one bit of the last byte": async () => put({ rest: flip((await lines()).rest, (await lines()).rest.length - 1) }),
    "another commit in the header": async () => put({ two: (await lines()).two.replace(head, "0".repeat(40)) }),
    "another date in the header": async () => put({ two: (await lines()).two.replace("2026-12-30", "2027-12-30") }),
    "a field nobody knows": async () => put({ two: (await lines()).two.replace("{", '{"more":1,') }),
    "a header line that is too long": async () => put({ two: (await lines()).two.replace("}", `${" ".repeat(4096)}}`) }),
    "no signature": () => put({ three: "" }),
    "another signature": () => put({ three: randomBytes(32).toString("hex") }),
    "a changed bundle with a header made to match it, not signed": async () => {
      const l = await lines();
      const rest = flip(l.rest, 300);
      await put({ two: l.two.replace(sha(l.rest), sha(rest)), rest });
    },
    "another kind of file": () => fsp.writeFile(file, "PK\u0003\u0004 not a backup\n\n\n"),
  };
  test.each(Object.keys(DAMAGED))("%s: damaged, and no copy stays", async (name) => {
    await write();
    await DAMAGED[name]?.();
    const copy = join(world.root, "copy.bundle");
    await expect(read(dev.keys, copy)).rejects.toMatchObject({ code: "integrity", reason: "damaged" });
    expect(await Bun.file(copy).exists()).toBe(false);
  });

  test("a newer version of the format says so", async () => {
    await write();
    await put({ one: "keyref-backup 2" });
    await expect(read()).rejects.toMatchObject({ code: "bad_request", reason: "newer-version" });
  });
  test("another vault says so", async () => {
    await write();
    const other = deriveKeys(generateInitialKey(), "c".repeat(32));
    await expect(read(other)).rejects.toMatchObject({ code: "conflict", reason: "other-vault" });
  });
  test("a wrong initial key says so", async () => {
    await write();
    const wrong = deriveKeys(generateInitialKey(), world.vaultId);
    await expect(openBackupFile(file, { vaultId: null, keysFor: () => wrong }, null)).rejects.toMatchObject({ code: "wrong_initial_key" });
  });
  test("a link, a folder, nothing there, more than 256 MiB", async () => {
    await write();
    const real = join(world.root, "real.krbak");
    await fsp.rename(file, real);
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    await fsp.symlink(real, file);
    await expect(read()).rejects.toMatchObject({ reason: "damaged" });
    await fsp.unlink(file);
    await fsp.mkdir(file);
    await expect(read()).rejects.toMatchObject({ reason: "damaged" });
    await fsp.rmdir(file);
    await fsp.rename(real, file);
    await fsp.truncate(file, MAX_BACKUP_BYTES + 1); // a file with a hole: it takes no space
    await expect(read()).rejects.toMatchObject({ code: "payload_too_large", reason: "too-big" });
  });
});

describe("TC-108 a write that cannot be done leaves nothing behind", () => {
  const instead = (bundle: (path: string) => Promise<{ code: number; stdout: string; stderr: string }>): GitRunner => (args, opts) =>
    args[0] === "bundle" && args[1] === "create" ? bundle(String(args[3])) : git(args, opts);
  const reasonOf = async (work: Promise<void>): Promise<string> => work.then(() => "written", (err: unknown) => (err instanceof BackupFailure ? err.why : String(err)));

  test("a bundle over 256 MiB: too-big, and no file", async () => {
    const huge = instead(async (path) => {
      await fsp.writeFile(path, "");
      await fsp.truncate(path, MAX_BACKUP_BYTES + 1);
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(await reasonOf(write({ git: huge }))).toBe("too-big");
    expect(await fsp.readdir(world.root)).not.toContain("one.krbak");
    expect(await temps()).toEqual([]);
  });
  test("no space for the bundle, git that fails, a folder that is gone", async () => {
    expect(await reasonOf(write({ git: instead(async () => ({ code: 128, stdout: "", stderr: "fatal: write error: No space left on device" })) }))).toBe("no-space");
    expect(await reasonOf(write({ git: instead(async () => ({ code: 128, stdout: "", stderr: "fatal: other" })) }))).toBe("write-failed");
    expect(await reasonOf(write({ target: join(world.root, "gone", "one.krbak") }))).toBe("write-failed");
    expect(await Bun.file(join(world.root, "gone")).exists()).toBe(false);
    expect(await temps()).toEqual([]);
  });
  test("a file that does not read back is taken away", async () => {
    let reads = 0; // the check and the signature are made with the real key, and the reading back meets another one
    const keys = { id: dev.keys.id, vaultId: dev.keys.vaultId, get record() { return ++reads > 2 ? randomBytes(32) : dev.keys.record; } };
    expect(await reasonOf(writeBackupFile({ git, home: dev.home, vaultDir: dev.dir, keys, head, at: AT, target: file }))).toBe("verify-failed");
    expect(await Bun.file(file).exists()).toBe(false);
  });
  const sealed = (): Promise<Sealed> => sealBackup({ git, home: dev.home, vaultDir: dev.dir, keys: dev.keys, head, at: AT });
  test("what arrives on the disk is not what was sealed: no file, and no half of one", async () => {
    const one = await sealed();
    const bytes = await fsp.readFile(one.bundle);
    bytes[bytes.length - 1]! ^= 1;
    await fsp.writeFile(one.bundle, bytes);
    expect(await reasonOf(putOnDisk(one, file))).toBe("verify-failed");
    await dropSealed(one);
    expect((await fsp.readdir(world.root)).filter((n) => n.startsWith("one.krbak"))).toEqual([]);
    expect(await temps()).toEqual([]);
  });
  test("given up before it was whole: nothing on the disk, however late it goes on", async () => {
    const one = await sealed();
    const stop = new AbortController();
    stop.abort();
    expect(await reasonOf(putOnDisk(one, file, stop.signal))).toBe("write-failed");
    await dropSealed(one);
    expect((await fsp.readdir(world.root)).filter((n) => n.startsWith("one.krbak"))).toEqual([]);
  });
  test("what is sealed needs no key any more, and another backup of this app leaves it alone", async () => {
    const keys = { ...dev.keys, record: Buffer.from(dev.keys.record), id: Buffer.from(dev.keys.id) };
    const one = await sealBackup({ git, home: dev.home, vaultDir: dev.dir, keys, head, at: AT });
    for (const key of [keys.record, keys.id]) key.fill(0); // the computer was locked
    await write({ target: join(world.root, "two.krbak") });
    await putOnDisk(one, file);
    await dropSealed(one);
    expect((await read()).header.head).toBe(head);
    expect(await temps()).toEqual([]);
  });
  test("a link or a file where the temporary file goes is not followed and not overwritten", async () => {
    const [victim, link] = [join(world.root, "victim"), join(world.root, "x.part")];
    await fsp.writeFile(victim, "mine");
    await fsp.symlink(victim, link);
    await expect(openNew(link)).rejects.toThrow();
    await expect(openNew(victim)).rejects.toThrow();
    await fsp.unlink(link);
    await fsp.symlink(join(world.root, "nowhere"), link);
    await expect(openNew(link)).rejects.toThrow();
    expect(await fsp.readFile(victim, "utf8")).toBe("mine");
    expect(await Bun.file(join(world.root, "nowhere")).exists()).toBe(false);
  });
});
