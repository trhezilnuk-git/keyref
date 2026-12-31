// The format of a backup file, version 1 (design 3): one line that names it, one line of JSON, one line with the signature over both,
// then the git bundle of the vault branch. The JSON holds the bundle's SHA-256, so the one signature covers the whole file.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { deriveBackupKey, openCheck, sealCheck, type Keys } from "./crypto";
import { KeyrefError } from "./errors";
import type { GitRunner } from "./git-tools";
import { assertAbsent } from "./platform";
import { retryBusy } from "./retry";
import { VAULT_BRANCH } from "./sync-tree";

export const MAX_BACKUP_BYTES = 256 * 1024 * 1024;
export const VAULT_REF = `refs/heads/${VAULT_BRANCH}`;
const FIRST_LINE = "keyref-backup 1";
const FIRST_LINE_RE = /^keyref-backup (\d{1,9})$/;
const HEAD_BYTES = 8 * 1024; // the first three lines are within this
const MAX_HEADER_LINE = 4096;
const CHUNK_BYTES = 1024 * 1024;
const TEMP_PREFIX = ".backup-";
export const NO_SPACE_RE = /no space left on device|disk quota exceeded/i;

const headerSchema = z.strictObject({
  format: z.literal(1),
  vaultId: z.string().regex(/^[0-9a-f]{32}$/),
  check: z.string(),
  createdAt: z.iso.datetime(),
  head: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
  bundleBytes: z.number().int().positive(),
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BackupHeader = z.infer<typeof headerSchema>;

export type BackupError = "folder-missing" | "no-space" | "write-failed" | "verify-failed" | "too-big";
export class BackupFailure extends Error {
  constructor(readonly why: BackupError, options?: { cause?: unknown }) {
    super(`backup not made: ${why}`, options);
  }
}

export const isNoSpace = (err: unknown): boolean => {
  const code = err !== null && typeof err === "object" && "code" in err ? err.code : undefined;
  return code === "ENOSPC" || code === "EDQUOT" || (err instanceof Error && isNoSpace(err.cause));
};
export const noSpace = (): KeyrefError => new KeyrefError("unavailable", "there is not enough free space on the disk", { reason: "no-space" });
const damaged = (): KeyrefError => new KeyrefError("integrity", "this backup file is damaged or was changed", { reason: "damaged" });
const sign = (lines: string, keys: Keys): Buffer => {
  const key = deriveBackupKey(keys);
  try {
    return createHmac("sha256", key).update(lines).digest();
  } finally {
    key.fill(0);
  }
};

// A file that was not there before: a link or a file in its place is never followed and never written over.
export async function openNew(path: string): Promise<fsp.FileHandle> {
  const flags = process.platform === "win32" ? "wx" : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  await assertAbsent(path); // Windows has no O_NOFOLLOW: "wx" on a link that leads nowhere makes the file it leads to
  const handle = await fsp.open(path, flags, 0o600);
  if ((await fsp.lstat(path)).isFile()) return handle;
  await handle.close();
  throw new Error("not a plain file"); // a link put there since
}

async function eachChunk(from: fsp.FileHandle, start: number, take: (chunk: Buffer) => Promise<void> | void): Promise<void> {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  for (let at = start; ; ) {
    const { bytesRead } = await from.read(buffer, 0, CHUNK_BYTES, at);
    if (bytesRead === 0) return;
    await take(buffer.subarray(0, bytesRead));
    at += bytesRead;
  }
}
// FileHandle.write may write less than it was given; writeFile on an open handle goes on until all of it is there.
const append = (to: fsp.FileHandle, bytes: Uint8Array | string): Promise<void> => to.writeFile(bytes);

export async function removeTemps(home: string, prefix: string, except: ReadonlySet<string> = new Set()): Promise<void> {
  const names = await fsp.readdir(home).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => n.startsWith(prefix) && !except.has(join(home, n))).map((n) => fsp.rm(join(home, n), { recursive: true, force: true })));
}
export const tempPath = (home: string, prefix: string): string => join(home, `${prefix}${randomBytes(8).toString("hex")}`);

export type WriteJob = { git: GitRunner; home: string; vaultDir: string; keys: Keys; head: string; at: Date; target: string };

async function makeBundle(job: WriteJob, path: string): Promise<void> {
  const failed = (stderr: string): BackupFailure => new BackupFailure(NO_SPACE_RE.test(stderr) ? "no-space" : "write-failed");
  const made = await job.git(["bundle", "create", "--quiet", path, VAULT_REF], { cwd: job.vaultDir });
  if (made.code !== 0) throw failed(made.stderr);
  if ((await fsp.stat(path)).size > MAX_BACKUP_BYTES - HEAD_BYTES) throw new BackupFailure("too-big"); // the reader's limit is for the whole file
  const heads = await job.git(["bundle", "list-heads", path], { cwd: job.vaultDir });
  if (heads.code !== 0 || heads.stdout.trim() !== `${job.head} ${VAULT_REF}`) throw failed(heads.stderr);
}

async function writeWhole(job: WriteJob, bundle: string): Promise<void> {
  const part = `${job.target}.${randomBytes(8).toString("hex")}.part`;
  const from = await fsp.open(bundle, "r");
  let to: fsp.FileHandle | null = null;
  try {
    const hash = createHash("sha256");
    await eachChunk(from, 0, (chunk) => void hash.update(chunk));
    const header: BackupHeader = {
      format: 1,
      vaultId: job.keys.vaultId,
      check: sealCheck(job.keys),
      createdAt: job.at.toISOString(),
      head: job.head,
      bundleBytes: (await from.stat()).size,
      bundleSha256: hash.digest("hex"),
    };
    const lines = `${FIRST_LINE}\n${JSON.stringify(header)}\n`;
    to = await openNew(part);
    const out = to;
    await append(out, `${lines}${sign(lines, job.keys).toString("hex")}\n`);
    await eachChunk(from, 0, (chunk) => append(out, chunk));
    await out.sync();
    await out.close();
    to = null;
    await retryBusy(() => fsp.rename(part, job.target));
  } catch (err) {
    if (to !== null) {
      await to.close().catch(() => {});
      await fsp.rm(part, { force: true }).catch(() => {}); // only a file this call made: when openNew failed, what is there is not ours
    }
    throw err;
  } finally {
    await from.close().catch(() => {});
  }
}

/** Writes the backup and reads it back. Throws BackupFailure; the target exists afterwards only when it passed every check. */
export async function writeBackupFile(job: WriteJob): Promise<void> {
  await removeTemps(job.home, TEMP_PREFIX); // the write queue runs one of these at a time: what is there was left by a run that died
  const temp = tempPath(job.home, TEMP_PREFIX);
  try {
    await fsp.mkdir(temp, { mode: 0o700 });
    const bundle = join(temp, "vault.bundle");
    await makeBundle(job, bundle);
    await writeWhole(job, bundle);
  } catch (err) {
    throw err instanceof BackupFailure ? err : new BackupFailure(isNoSpace(err) ? "no-space" : "write-failed", { cause: err });
  } finally {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
  try {
    await openBackupFile(job.target, { vaultId: job.keys.vaultId, keysFor: () => job.keys }, null);
  } catch (err) {
    await fsp.rm(job.target, { force: true }).catch(() => {}); // it would pass for the newest backup
    throw new BackupFailure("verify-failed", { cause: err });
  }
}

// vaultId: the vault of this computer; null on a computer without one, where the initial key that was typed says whose file it is.
export type Reader = { vaultId: string | null; keysFor(vaultId: string): Keys };

function readHeader(start: Buffer, fileBytes: number, reader: Reader): { header: BackupHeader; dataAt: number } {
  const lines: string[] = [];
  let at = 0;
  for (let i = 0; i < 3; i++) {
    const end = start.indexOf(10, at);
    if (end === -1) throw damaged();
    lines.push(start.subarray(at, end).toString("utf8"));
    at = end + 1;
  }
  const [first = "", second = "", third = ""] = lines;
  const version = Number(FIRST_LINE_RE.exec(first)?.[1] ?? 0);
  if (version > 1) throw new KeyrefError("bad_request", "this backup was made by a newer keyref: update the app first", { reason: "newer-version" });
  if (first !== FIRST_LINE || Buffer.byteLength(second) > MAX_HEADER_LINE) throw damaged();
  let json: unknown;
  try {
    json = JSON.parse(second);
  } catch {
    throw damaged();
  }
  const parsed = headerSchema.safeParse(json);
  if (!parsed.success || parsed.data.bundleBytes !== fileBytes - at) throw damaged();
  const header = parsed.data;
  if (reader.vaultId !== null && header.vaultId !== reader.vaultId) throw new KeyrefError("conflict", "this backup is of another vault", { reason: "other-vault" });
  const keys = reader.keysFor(header.vaultId);
  try {
    openCheck(header.check, keys);
  } catch (err) {
    throw reader.vaultId === null ? err : damaged(); // nobody typed a key here: it is the file that is wrong
  }
  if (!/^[0-9a-f]{64}$/.test(third) || !timingSafeEqual(Buffer.from(third, "hex"), sign(`${first}\n${second}\n`, keys))) throw damaged();
  return { header, dataAt: at };
}

/** Checks 1 to 7 of the design, in their order. copyTo: where the bundle goes, a new file; it is gone again when a check fails. */
export async function openBackupFile(path: string, reader: Reader, copyTo: string | null): Promise<{ header: BackupHeader; bytes: number }> {
  let from: fsp.FileHandle | null = null;
  let to: fsp.FileHandle | null = null;
  let whole = false;
  try {
    if (!(await fsp.lstat(path)).isFile()) throw damaged(); // looked at first: opening a pipe would wait for ever
    from = await fsp.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await from.stat();
    if (!stat.isFile()) throw damaged();
    if (stat.size > MAX_BACKUP_BYTES) throw new KeyrefError("payload_too_large", "this file is larger than a backup can be", { reason: "too-big" });
    const start = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await from.read(start, 0, HEAD_BYTES, 0);
    const { header, dataAt } = readHeader(start.subarray(0, bytesRead), stat.size, reader);
    if (copyTo !== null) to = await openNew(copyTo);
    const out = to;
    const hash = createHash("sha256");
    let seen = 0;
    await eachChunk(from, dataAt, async (chunk) => {
      seen += chunk.length;
      if (seen > header.bundleBytes) throw damaged(); // it grew while it was read
      hash.update(chunk);
      if (out !== null) await append(out, chunk);
    });
    if (seen !== header.bundleBytes || hash.digest("hex") !== header.bundleSha256) throw damaged();
    whole = true;
    return { header, bytes: stat.size };
  } catch (err) {
    if (err instanceof KeyrefError) throw err;
    if (isNoSpace(err)) throw noSpace();
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new KeyrefError("not_found", "there is no such file", { reason: "no-file" });
    throw new KeyrefError("io", "the backup file cannot be read", { cause: err, reason: "unreadable" });
  } finally {
    await from?.close().catch(() => {});
    await to?.close().catch(() => {});
    if (!whole && to !== null && copyTo !== null) await fsp.rm(copyTo, { force: true }).catch(() => {});
  }
}
