import { createHash, createHmac } from "node:crypto";
import { constants } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { open, seal, type Keys } from "./crypto";
import { KeyrefError } from "./errors";
import { atomicWrite, restrictAccess } from "./platform";
import type { RecordFile, Secret } from "./types";

export type ReadError = { id: string; code: "integrity" | "parse" | "mismatch" };

const RECORD_NAME_RE = /^[0-9a-f]{64}\.json$/;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function isRecordFile(value: unknown): value is RecordFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.header === "string" &&
    typeof r.nonce === "string" &&
    typeof r.ciphertext === "string" &&
    typeof r.tag === "string"
  );
}

export function recordId(ref: string, keys: Keys): string {
  return createHmac("sha256", keys.id).update(ref, "utf8").digest("hex");
}

function parseRecordFile(raw: string): RecordFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isRecordFile(parsed) ? parsed : null;
}

// shortcut: O_NOFOLLOW does not exist on Windows (flag 0 there), so a swap after lstat is only closed on POSIX.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

// Records come from a remote branch: read only small regular files, never follow links. The lstat
// is a cheap first check; the open handle is then re-checked so a swap in between cannot redirect the read.
async function readPlainRecordFile(filePath: string): Promise<string | null> {
  const st = await fsp.lstat(filePath);
  if (!st.isFile() || st.size > MAX_RECORD_BYTES) return null;
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (errnoCode(err) === "ELOOP") return null;
    throw err;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > MAX_RECORD_BYTES) return null;
    const buf = Buffer.alloc(opened.size);
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await handle.read(buf, filled, buf.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buf.subarray(0, filled).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function readSingleRecord(
  filePath: string,
  id: string,
  keys: Keys,
): Promise<{ secret: Secret } | { error: ReadError }> {
  const raw = await readPlainRecordFile(filePath);
  if (raw === null) return { error: { id, code: "parse" } };
  const envelope = parseRecordFile(raw);
  if (!envelope) return { error: { id, code: "parse" } };
  try {
    const opened = open(envelope, keys);
    if (opened.header.id !== id || recordId(opened.secret.ref, keys) !== id) {
      return { error: { id, code: "mismatch" } };
    }
    return { secret: opened.secret };
  } catch {
    return { error: { id, code: "integrity" } };
  }
}

// A record's text from outside (a git blob): the secret and its rev, or null when it is not a record of this vault for
// this file name (S2, S3). Never throws, and nothing of the text ends up in an error.
export function openRecordText(raw: string, id: string, keys: Keys): { secret: Secret; rev: number } | null {
  const envelope = parseRecordFile(raw);
  if (!envelope) return null;
  try {
    const opened = open(envelope, keys);
    if (opened.header.id !== id || recordId(opened.secret.ref, keys) !== id) return null;
    return { secret: opened.secret, rev: opened.header.rev };
  } catch {
    return null;
  }
}

// The records folder comes from a remote branch too: a link here would redirect reads and writes.
async function recordsDirState(recordsDir: string): Promise<"ok" | "missing"> {
  let st;
  try {
    st = await fsp.lstat(recordsDir);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return "missing";
    throw new KeyrefError("io", "failed to inspect records directory", { cause: err });
  }
  if (!st.isDirectory()) throw new KeyrefError("integrity", "records is not a plain directory");
  return "ok";
}

export async function readAll(
  dir: string,
  keys: Keys,
): Promise<{ secrets: readonly Secret[]; errors: readonly ReadError[] }> {
  const recordsDir = join(dir, "records");
  if ((await recordsDirState(recordsDir)) === "missing") return { secrets: [], errors: [] };
  let entries: string[];
  try {
    entries = await fsp.readdir(recordsDir);
  } catch (err) {
    throw new KeyrefError("io", "failed to list records directory", { cause: err });
  }
  const secrets: Secret[] = [];
  const errors: ReadError[] = [];
  for (const name of entries.sort()) {
    if (!RECORD_NAME_RE.test(name)) {
      // The name is chosen by whoever can push to the vault, so only a digest leaves this function.
      errors.push({ id: createHash("sha256").update(name).digest("hex").slice(0, 16), code: "parse" });
      continue;
    }
    const id = name.slice(0, -".json".length);
    const result = await readSingleRecord(join(recordsDir, name), id, keys).catch(
      (): { error: ReadError } => ({ error: { id, code: "parse" } }),
    );
    if ("secret" in result) secrets.push(result.secret);
    else errors.push(result.error);
  }
  return { secrets, errors };
}

async function readExistingRev(filePath: string, id: string, keys: Keys): Promise<number> {
  let raw: string | null;
  try {
    raw = await readPlainRecordFile(filePath);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return 0;
    throw new KeyrefError("io", "failed to read existing record", { cause: err });
  }
  if (raw === null) {
    throw new KeyrefError("integrity", "existing record is not a plain file within the size limit");
  }
  const envelope = parseRecordFile(raw);
  if (!envelope) {
    throw new KeyrefError("integrity", "existing record cannot be parsed");
  }
  let opened;
  try {
    opened = open(envelope, keys);
  } catch (err) {
    throw new KeyrefError("integrity", "existing record failed integrity check", { cause: err });
  }
  if (opened.header.id !== id || recordId(opened.secret.ref, keys) !== id) {
    throw new KeyrefError("integrity", "existing record id mismatch");
  }
  return opened.header.rev;
}

// A record file that was authenticated elsewhere (openRecordText) is put in place byte for byte.
export async function writeRecordText(dir: string, id: string, text: string): Promise<void> {
  const recordsDir = join(dir, "records");
  if ((await recordsDirState(recordsDir)) === "missing") {
    try {
      await fsp.mkdir(recordsDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new KeyrefError("io", "failed to create records directory", { cause: err });
    }
  }
  await restrictAccess(recordsDir);
  await atomicWrite(join(recordsDir, `${id}.json`), text);
}

export async function writeRecord(
  dir: string,
  secret: Secret,
  keys: Keys,
  opts?: { minRev?: number },
): Promise<{ id: string; rev: number }> {
  const minRev = opts?.minRev ?? 0;
  if (!Number.isSafeInteger(minRev) || minRev < 0) {
    throw new KeyrefError("bad_request", "minRev must be a non-negative safe integer");
  }
  const id = recordId(secret.ref, keys);
  const recordsDir = join(dir, "records");
  if ((await recordsDirState(recordsDir)) === "missing") {
    try {
      await fsp.mkdir(recordsDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new KeyrefError("io", "failed to create records directory", { cause: err });
    }
    if ((await recordsDirState(recordsDir)) !== "ok") {
      throw new KeyrefError("integrity", "records directory vanished after creation");
    }
  }
  await restrictAccess(recordsDir);
  const filePath = join(recordsDir, `${id}.json`);
  const prevRev = await readExistingRev(filePath, id, keys);
  const rev = Math.max(prevRev, minRev) + 1;
  const sealed = seal(secret, keys, { format: 1, vaultId: keys.vaultId, id, rev });
  await atomicWrite(filePath, JSON.stringify(sealed));
  return { id, rev };
}
