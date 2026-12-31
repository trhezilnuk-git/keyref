import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveKeys, generateInitialKey, seal } from "../src/crypto";
import { KeyrefError } from "../src/errors";
import { readAll, recordId, writeRecord } from "../src/store";
import type { Secret } from "../src/types";

const VAULT_1 = "0123456789abcdef0123456789abcdef";
const VAULT_2 = "fedcba9876543210fedcba9876543210";

const BAD_PARSE_ID = "a".repeat(64);
const WRONG_NAME_ID = "b".repeat(64);
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

const nameDigest = (name: string): string => createHash("sha256").update(name).digest("hex").slice(0, 16);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "keyref-store-"));
  tempDirs.push(dir);
  return dir;
}

function makeSecret(overrides: Partial<Secret> = {}): Secret {
  const now = new Date().toISOString();
  return {
    ref: "keyref://acme-service/prod-key?mcp=keyref",
    value: `fake_${randomBytes(16).toString("hex")}`,
    envName: "ACME_KEY",
    service: "acme-service",
    description: "테스트 비밀",
    exposed: false,
    deleted: false,
    createdAt: now,
    updatedAt: now,
    deviceId: "dev-1",
    conflicts: [],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("recordId", () => {
  test("produces deterministic HMAC hex without leaking service or ref", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const ref = "keyref://secretservice/main?mcp=keyref";
    const id1 = recordId(ref, keys);
    const id2 = recordId(ref, keys);
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{64}$/);
    expect(id1).not.toContain("secretservice");
    expect(id1).not.toContain("main");

    const otherKeys = deriveKeys(generateInitialKey(), VAULT_1);
    expect(recordId(ref, otherKeys)).not.toBe(id1);
  });
});

describe("writeRecord and readAll", () => {
  test("returns empty results when records directory does not exist", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    expect(await readAll(dir, keys)).toEqual({ secrets: [], errors: [] });
  });

  test("writes encrypted record with no service name or value on disk and increments rev", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const s1 = makeSecret();

    const first = await writeRecord(dir, s1, keys);
    expect(first.rev).toBe(1);
    expect(first.id).toBe(recordId(s1.ref, keys));

    const recordsDir = join(dir, "records");
    const files = readdirSync(recordsDir);
    expect(files).toEqual([`${first.id}.json`]);
    expect(files[0]).not.toContain("acme-service");
    const raw = readFileSync(join(recordsDir, `${first.id}.json`), "utf8");
    expect(raw).not.toContain("acme-service");
    expect(raw).not.toContain(s1.value);

    const s2 = { ...s1, value: `fake_${randomBytes(16).toString("hex")}`, updatedAt: new Date().toISOString() };
    const second = await writeRecord(dir, s2, keys);
    expect(second.id).toBe(first.id);
    expect(second.rev).toBe(2);

    const read = await readAll(dir, keys);
    expect(read.errors).toEqual([]);
    expect(read.secrets).toEqual([s2]);
  });

  test("keeps tombstone record file when writing deleted secret", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const s = makeSecret();
    const { id } = await writeRecord(dir, s, keys);
    const deleted = { ...s, deleted: true, updatedAt: new Date().toISOString() };
    const res = await writeRecord(dir, deleted, keys);
    expect(res.rev).toBe(2);
    expect(existsSync(join(dir, "records", `${id}.json`))).toBe(true);

    const read = await readAll(dir, keys);
    expect(read.errors).toEqual([]);
    expect(read.secrets).toEqual([deleted]);
  });

  test("isolates parse, integrity, and mismatch errors without blocking valid records", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const good = makeSecret({ ref: "keyref://good/one?mcp=keyref", service: "good" });
    await writeRecord(dir, good, keys);

    const recordsDir = join(dir, "records");
    // parse error
    writeFileSync(join(recordsDir, `${BAD_PARSE_ID}.json`), "{not-json");
    // integrity error (tampered ciphertext)
    const tamperedSecret = makeSecret({ ref: "keyref://bad/integrity?mcp=keyref", service: "bad" });
    const tamperedId = recordId(tamperedSecret.ref, keys);
    const sealedBad = seal(tamperedSecret, keys, { format: 1, vaultId: VAULT_1, id: tamperedId, rev: 1 });
    const ctBuf = Buffer.from(sealedBad.ciphertext, "base64");
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
    writeFileSync(
      join(recordsDir, `${tamperedId}.json`),
      JSON.stringify({ ...sealedBad, ciphertext: ctBuf.toString("base64") }),
    );
    // mismatch error: filename id != header.id
    const swappedSecret = makeSecret({ ref: "keyref://swap/one?mcp=keyref", service: "swap" });
    const swapRealId = recordId(swappedSecret.ref, keys);
    const sealedSwap = seal(swappedSecret, keys, { format: 1, vaultId: VAULT_1, id: swapRealId, rev: 1 });
    writeFileSync(join(recordsDir, `${WRONG_NAME_ID}.json`), JSON.stringify(sealedSwap));
    // mismatch error: filename == header.id, but recordId(secret.ref) != id
    const forgedId = "f".repeat(64);
    const sealedForged = seal(
      makeSecret({ ref: "keyref://forged/one?mcp=keyref", service: "forged" }),
      keys,
      { format: 1, vaultId: VAULT_1, id: forgedId, rev: 1 },
    );
    writeFileSync(join(recordsDir, `${forgedId}.json`), JSON.stringify(sealedForged));

    const res = await readAll(dir, keys);
    expect(res.secrets).toEqual([good]);
    expect(res.errors).toEqual(
      expect.arrayContaining([
        { id: BAD_PARSE_ID, code: "parse" },
        { id: tamperedId, code: "integrity" },
        { id: WRONG_NAME_ID, code: "mismatch" },
        { id: forgedId, code: "mismatch" },
      ]),
    );
    expect(res.errors.length).toBe(4);
  });

  test("D29: refuses to overwrite corrupt or unparseable existing record and preserves exact bytes", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const secret = makeSecret();
    const id = recordId(secret.ref, keys);
    const recordsDir = join(dir, "records");
    mkdirSync(recordsDir, { recursive: true });
    const filePath = join(recordsDir, `${id}.json`);

    // Case 1: unparseable JSON bytes
    const corruptRaw = Buffer.from("{corrupt-bytes\n", "utf8");
    writeFileSync(filePath, corruptRaw);
    let caught1: unknown;
    try {
      await writeRecord(dir, secret, keys);
    } catch (err) {
      caught1 = err;
    }
    expect(caught1).toBeInstanceOf(KeyrefError);
    expect((caught1 as KeyrefError).code).toBe("integrity");
    expect(readFileSync(filePath).equals(corruptRaw)).toBe(true);

    // Case 2: valid JSON envelope with tampered tag
    const sealed = seal(secret, keys, { format: 1, vaultId: VAULT_1, id, rev: 3 });
    const tagBuf = Buffer.from(sealed.tag, "base64");
    tagBuf[0] = (tagBuf[0] ?? 0) ^ 0x01;
    const tamperedBytes = Buffer.from(
      JSON.stringify({ ...sealed, tag: tagBuf.toString("base64") }),
      "utf8",
    );
    writeFileSync(filePath, tamperedBytes);
    let caught2: unknown;
    try {
      await writeRecord(dir, secret, keys);
    } catch (err) {
      caught2 = err;
    }
    expect(caught2).toBeInstanceOf(KeyrefError);
    expect((caught2 as KeyrefError).code).toBe("integrity");
    expect(readFileSync(filePath).equals(tamperedBytes)).toBe(true);

    // Case 3: valid record for wrong ref stored at this id
    const otherSecret = makeSecret({ ref: "keyref://other/ref?mcp=keyref" });
    const wrongRefBytes = Buffer.from(
      JSON.stringify(seal(otherSecret, keys, { format: 1, vaultId: VAULT_1, id, rev: 1 })),
      "utf8",
    );
    writeFileSync(filePath, wrongRefBytes);
    let caught3: unknown;
    try {
      await writeRecord(dir, secret, keys);
    } catch (err) {
      caught3 = err;
    }
    expect(caught3).toBeInstanceOf(KeyrefError);
    expect((caught3 as KeyrefError).code).toBe("integrity");
    expect(readFileSync(filePath).equals(wrongRefBytes)).toBe(true);
  });
});

describe("record file hardening (S2, S3-1, S5)", () => {
  const SENTINEL = "FAKEsentinel123";

  async function seedGood(dir: string, keys: ReturnType<typeof deriveKeys>) {
    const good = makeSecret({ ref: "keyref://good/one?mcp=keyref", service: "good" });
    await writeRecord(dir, good, keys);
    return good;
  }

  test("readAll reports links, oversized files, and badly named entries as parse errors without reading them", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const good = await seedGood(dir, keys);
    const recordsDir = join(dir, "records");
    const goodPath = join(recordsDir, `${recordId(good.ref, keys)}.json`);

    const dirLinkId = "c".repeat(64);
    const target = makeTempDir();
    symlinkSync(target, join(recordsDir, `${dirLinkId}.json`), "junction");
    const errorsExpected: Array<{ id: string; code: "parse" }> = [{ id: dirLinkId, code: "parse" }];
    if (process.platform !== "win32") {
      const fileLinkId = "e".repeat(64);
      symlinkSync(goodPath, join(recordsDir, `${fileLinkId}.json`));
      errorsExpected.push({ id: fileLinkId, code: "parse" });
    }
    const bigId = "d".repeat(64);
    writeFileSync(join(recordsDir, `${bigId}.json`), Buffer.alloc(MAX_RECORD_BYTES + 1, 0x20));
    errorsExpected.push({ id: bigId, code: "parse" });
    const badNames = ["notes.txt", `${"A".repeat(64)}.json`, `${"1".repeat(63)}.json`, `${"2".repeat(64)}.json.bak`, ".gitkeep"];
    for (const name of badNames) {
      writeFileSync(join(recordsDir, name), "{}");
      errorsExpected.push({ id: nameDigest(name), code: "parse" });
    }

    const openedPaths: string[] = [];
    const realOpen = fsp.open;
    const spy = spyOn(fsp, "open").mockImplementation(((path: string, ...rest: unknown[]) => {
      openedPaths.push(String(path));
      return (realOpen as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof fsp.open);
    let res;
    try {
      res = await readAll(dir, keys);
    } finally {
      spy.mockRestore();
    }
    expect(res.secrets).toEqual([good]);
    expect([...res.errors].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      errorsExpected.sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(openedPaths).toEqual([goodPath]);
  });

  test("writeRecord refuses to replace a link or an oversized file at the record path", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const secret = makeSecret();
    const id = recordId(secret.ref, keys);
    const recordsDir = join(dir, "records");
    mkdirSync(recordsDir, { recursive: true });
    const filePath = join(recordsDir, `${id}.json`);

    symlinkSync(makeTempDir(), filePath, "junction");
    await expect(writeRecord(dir, secret, keys)).rejects.toMatchObject({ code: "integrity" });
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true);
    rmSync(filePath, { recursive: true, force: true });

    writeFileSync(filePath, Buffer.alloc(MAX_RECORD_BYTES + 1, 0x20));
    await expect(writeRecord(dir, secret, keys)).rejects.toMatchObject({ code: "integrity" });
    expect(statSync(filePath).size).toBe(MAX_RECORD_BYTES + 1);
  });

  test("writeRecord uses max(existing rev, minRev) + 1", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const s = makeSecret();
    expect((await writeRecord(dir, s, keys, { minRev: 3 })).rev).toBe(4);
    expect((await writeRecord(dir, s, keys, { minRev: 1 })).rev).toBe(5);
    expect((await writeRecord(dir, s, keys, { minRev: 9 })).rev).toBe(10);
    expect((await writeRecord(dir, s, keys)).rev).toBe(11);
    expect((await writeRecord(dir, s, keys, {})).rev).toBe(12);
  });

  test("writeRecord rejects an invalid minRev without touching the record", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const s = makeSecret();
    for (const minRev of [-1, 1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY]) {
      await expect(writeRecord(dir, s, keys, { minRev })).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(existsSync(join(dir, "records", `${recordId(s.ref, keys)}.json`))).toBe(false);
  });

  test("broken JSON in a record file never reaches errors or results", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const secret = makeSecret();
    const id = recordId(secret.ref, keys);
    const recordsDir = join(dir, "records");
    mkdirSync(recordsDir, { recursive: true });
    writeFileSync(join(recordsDir, `${id}.json`), `{"header":${SENTINEL}`);

    const res = await readAll(dir, keys);
    expect(res.errors).toEqual([{ id, code: "parse" }]);
    expect(JSON.stringify(res)).not.toContain(SENTINEL);

    let caught: unknown;
    try {
      await writeRecord(dir, secret, keys);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(KeyrefError);
    expect((caught as KeyrefError).code).toBe("integrity");
    expect((caught as KeyrefError).message).not.toContain(SENTINEL);
    expect((caught as KeyrefError).cause).toBeUndefined();
  });
});

describe("readAll isolation of unreadable entries", () => {
  test("a folder or an unreadable file named like a record only adds an error and never throws a raw Error", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const good = makeSecret({ ref: "keyref://good/one?mcp=keyref", service: "good" });
    await writeRecord(dir, good, keys);
    const recordsDir = join(dir, "records");
    const folderId = "1".repeat(64);
    mkdirSync(join(recordsDir, `${folderId}.json`));
    const deniedId = "2".repeat(64);
    writeFileSync(join(recordsDir, `${deniedId}.json`), "{}");

    const realReadFile = fsp.readFile;
    const spy = spyOn(fsp, "readFile").mockImplementation(((path: string, ...rest: unknown[]) => {
      if (String(path).endsWith(`${deniedId}.json`)) {
        return Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof fsp.readFile);
    let res;
    try {
      res = await readAll(dir, keys);
    } finally {
      spy.mockRestore();
    }
    expect(res.secrets).toEqual([good]);
    expect([...res.errors].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: folderId, code: "parse" },
      { id: deniedId, code: "parse" },
    ]);
  });

  test("a missing records directory is an empty listing", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    expect(await readAll(dir, keys)).toEqual({ secrets: [], errors: [] });
  });
});

describe("records folder that is not a plain directory (A1)", () => {
  test("writeRecord and readAll reject a link to another folder and leave the target alone", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const victim = makeTempDir();
    if (process.platform !== "win32") chmodSync(victim, 0o755);
    const before = statSync(victim).mode;
    symlinkSync(victim, join(dir, "records"), "junction");

    await expect(writeRecord(dir, makeSecret(), keys)).rejects.toMatchObject({ code: "integrity" });
    await expect(readAll(dir, keys)).rejects.toMatchObject({ code: "integrity" });
    expect(readdirSync(victim)).toEqual([]);
    expect(statSync(victim).mode).toBe(before);
  });

  test("a regular file named records is rejected on read and write", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    writeFileSync(join(dir, "records"), "not a directory");
    await expect(writeRecord(dir, makeSecret(), keys)).rejects.toMatchObject({ code: "integrity" });
    await expect(readAll(dir, keys)).rejects.toMatchObject({ code: "integrity" });
    expect(readFileSync(join(dir, "records"), "utf8")).toBe("not a directory");
  });
});

// D116: the records folder is checked again right after it is made: a link put there in between is never written through.
test("a records folder that turns into a link right after it is made is refused, and the target stays empty (A1)", async () => {
  const dir = makeTempDir();
  const keys = deriveKeys(generateInitialKey(), VAULT_1);
  const victim = makeTempDir();
  const realMkdir = fsp.mkdir;
  const spy = spyOn(fsp, "mkdir").mockImplementation((async (path: string, ...rest: unknown[]) => {
    if (String(path) !== join(dir, "records")) return (realMkdir as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    symlinkSync(victim, path, "junction"); // what a swap in between leaves
    return undefined;
  }) as unknown as typeof fsp.mkdir);
  try {
    await expect(writeRecord(dir, makeSecret(), keys)).rejects.toMatchObject({ code: "integrity" });
  } finally {
    spy.mockRestore();
  }
  expect(readdirSync(victim)).toEqual([]);
});

describe("ReadError ids for badly named files (A4)", () => {
  async function idsFor(name: string) {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const recordsDir = join(dir, "records");
    mkdirSync(recordsDir, { recursive: true });
    writeFileSync(join(recordsDir, name), "{}");
    return readAll(dir, keys);
  }

  test("a remote-chosen file name never becomes the error id", async () => {
    const hostile = "img src=x onerror=1.json";
    const res = await idsFor(hostile);
    expect(res.errors).toEqual([{ id: nameDigest(hostile), code: "parse" }]);
    expect(res.errors[0]?.id).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(res)).not.toContain("onerror");
  });

  // "<" and ">" cannot be used in Windows file names.
  test.skipIf(process.platform === "win32")("a markup file name never becomes the error id", async () => {
    const hostile = "<img src=x onerror=1>.json";
    const res = await idsFor(hostile);
    expect(res.errors).toEqual([{ id: nameDigest(hostile), code: "parse" }]);
    expect(JSON.stringify(res)).not.toContain("<img");
  });
});

describe("opening record files (A6)", () => {
  const regularStat = (size: number) => ({ isFile: () => true, size });

  // D116: on the write path the open handle decides too. A link or a folder swapped in after the lstat is "integrity"
  // (sync marks that one record corrupt and goes on), not a raw io failure, and nothing is written through it.
  test.skipIf(process.platform === "win32")("writeRecord: a link or a folder swapped in after the lstat check is integrity, and nothing is followed", async () => {
    for (const kind of ["link", "folder"] as const) {
      const dir = makeTempDir();
      const keys = deriveKeys(generateInitialKey(), VAULT_1);
      const secret = makeSecret();
      const { id } = await writeRecord(dir, secret, keys);
      const path = join(dir, "records", `${id}.json`);
      const target = join(makeTempDir(), "target.json");
      writeFileSync(target, "target bytes");
      rmSync(path);
      if (kind === "link") symlinkSync(target, path);
      else mkdirSync(path);
      const realLstat = fsp.lstat;
      const spy = spyOn(fsp, "lstat").mockImplementation((async (p: string) =>
        String(p) === path ? regularStat(10) : realLstat(p)) as unknown as typeof fsp.lstat);
      try {
        await expect(writeRecord(dir, secret, keys), kind).rejects.toMatchObject({ code: "integrity" });
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(target, "utf8")).toBe("target bytes");
    }
  });

  test.skipIf(process.platform === "win32")("a link swapped in after the lstat check is not followed (O_NOFOLLOW)", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const good = makeSecret({ ref: "keyref://good/one?mcp=keyref", service: "good" });
    const { id: goodId } = await writeRecord(dir, good, keys);
    const recordsDir = join(dir, "records");
    const linkId = "9".repeat(64);
    symlinkSync(join(recordsDir, `${goodId}.json`), join(recordsDir, `${linkId}.json`));

    const realLstat = fsp.lstat;
    const spy = spyOn(fsp, "lstat").mockImplementation((async (path: string) =>
      realLstat(String(path).endsWith(`${linkId}.json`) ? join(recordsDir, `${goodId}.json`) : path)) as typeof fsp.lstat);
    let res;
    try {
      res = await readAll(dir, keys);
    } finally {
      spy.mockRestore();
    }
    expect(res.secrets).toEqual([good]);
    expect(res.errors).toEqual([{ id: linkId, code: "parse" }]);
  });

  test("a file that grew past the limit after the lstat check is rejected from the open handle without being read", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const recordsDir = join(dir, "records");
    mkdirSync(recordsDir, { recursive: true });
    const bigId = "8".repeat(64);
    writeFileSync(join(recordsDir, `${bigId}.json`), Buffer.alloc(MAX_RECORD_BYTES + 1, 0x20));

    const realLstat = fsp.lstat;
    const lstatSpy = spyOn(fsp, "lstat").mockImplementation((async (path: string) =>
      String(path).endsWith(`${bigId}.json`) ? regularStat(10) : realLstat(path)) as unknown as typeof fsp.lstat);
    let bytesRead = 0;
    let opens = 0;
    const realOpen = fsp.open;
    const openSpy = spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      opens += 1;
      const handle = await realOpen(...args);
      const realRead = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      (handle as unknown as { read: unknown }).read = async (...a: unknown[]) => {
        const r = await realRead(...a);
        bytesRead += r.bytesRead;
        return r;
      };
      return handle;
    }) as typeof fsp.open);
    let res;
    try {
      res = await readAll(dir, keys);
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }
    expect(res.errors).toEqual([{ id: bigId, code: "parse" }]);
    expect(opens).toBe(1);
    expect(bytesRead).toBe(0);
  });

  test("a record is read in full through the open handle", async () => {
    const dir = makeTempDir();
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const secret = makeSecret({ description: "x".repeat(200_000) });
    await writeRecord(dir, secret, keys);
    expect((await readAll(dir, keys)).secrets).toEqual([secret]);
  });
});
