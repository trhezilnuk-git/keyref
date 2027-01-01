// Files only the daemon writes: device.json, local.json, audit.jsonl, global-token (design §4.1), and remote.json, backup.json.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { KeyrefError } from "./errors";
import { atomicWrite, restrictAccess } from "./platform";
import type { AuditEntry } from "./protocol";
import type { Project, SyncState } from "./types";
import type { WrappedKey } from "./crypto";

const MAX_STATE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_AUDIT_READ_BYTES = 8 * 1024 * 1024;
const VAULT_ID_RE = /^[0-9a-f]{32}$/;

const wrappedSchema = z.strictObject({
  kdf: z.literal("scrypt"),
  N: z.number().int(),
  r: z.number().int(),
  p: z.number().int(),
  salt: z.string(),
  nonce: z.string(),
  ciphertext: z.string(),
  tag: z.string(),
});
const deviceSchema = z.strictObject({
  format: z.literal(1),
  deviceId: z.string().min(1).max(64),
  vaultId: z.string().regex(VAULT_ID_RE),
  wrapped: wrappedSchema,
});
const projectSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  root: z.string().nullable(),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  grants: z.array(z.string()),
});
const localSchema = z.strictObject({ format: z.literal(1), projects: z.array(projectSchema) });
const auditSchema = z.strictObject({
  at: z.string(),
  action: z.enum(["store", "use", "resolve", "update", "delete", "grant", "revoke", "init", "unlock", "lock", "reveal", "keycheck"]),
  ref: z.string().nullable(),
  projectId: z.string().nullable(),
  deviceId: z.string(),
});

export type DeviceFile = { format: 1; deviceId: string; vaultId: string; wrapped: WrappedKey };

export const devicePath = (home: string): string => join(home, "device.json");
const localPath = (home: string): string => join(home, "local.json");
const auditPath = (home: string): string => join(home, "audit.jsonl");
export const globalTokenPath = (home: string): string => join(home, "global-token");

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

async function readJsonFile(path: string, label: string): Promise<unknown | null> {
  let raw: string;
  try {
    const st = await fsp.lstat(path);
    if (!st.isFile() || st.size > MAX_STATE_FILE_BYTES) {
      throw new KeyrefError("integrity", `${label} is not a plain file within the size limit`);
    }
    raw = await fsp.readFile(path, "utf8");
  } catch (err) {
    if (err instanceof KeyrefError) throw err;
    if (errnoCode(err) === "ENOENT") return null;
    throw new KeyrefError("io", `cannot read ${label}`, { cause: err });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new KeyrefError("integrity", `${label} is not valid JSON`);
  }
}

export function deviceExists(home: string): boolean {
  return existsSync(devicePath(home));
}

export async function writeDevice(home: string, device: DeviceFile): Promise<void> {
  await atomicWrite(devicePath(home), JSON.stringify(device));
}

export async function readDevice(home: string): Promise<DeviceFile | null> {
  const json = await readJsonFile(devicePath(home), "device.json");
  if (json === null) return null;
  const parsed = deviceSchema.safeParse(json);
  if (!parsed.success) throw new KeyrefError("integrity", "device.json has an unexpected shape");
  return parsed.data;
}

// A damaged local.json must stop the daemon: silently starting with no projects would hide revoked
// tokens' state and let init overwrite the evidence.
export async function readProjects(home: string): Promise<readonly Project[]> {
  const json = await readJsonFile(localPath(home), "local.json");
  if (json === null) return [];
  const parsed = localSchema.safeParse(json);
  if (!parsed.success) throw new KeyrefError("integrity", "local.json has an unexpected shape");
  return parsed.data.projects;
}

export async function writeProjects(home: string, projects: readonly Project[]): Promise<void> {
  await atomicWrite(localPath(home), JSON.stringify({ format: 1, projects }));
}

export async function appendAudit(home: string, entry: AuditEntry): Promise<void> {
  try {
    await fsp.appendFile(auditPath(home), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (err) {
    throw new KeyrefError("io", "cannot append to audit log", { cause: err });
  }
}

export async function readAudit(home: string, limit: number): Promise<readonly AuditEntry[]> {
  let raw: string;
  try {
    const handle = await fsp.open(auditPath(home), "r");
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - MAX_AUDIT_READ_BYTES);
      const buf = Buffer.alloc(size - start);
      await handle.read(buf, 0, buf.length, start);
      raw = buf.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return [];
    throw new KeyrefError("io", "cannot read audit log", { cause: err });
  }
  const entries: AuditEntry[] = [];
  for (const line of raw.split("\n").reverse()) {
    if (entries.length >= limit) break;
    if (line === "") continue;
    try {
      const parsed = auditSchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // A torn first line from the size cut or a crash mid-append is skipped.
    }
  }
  return entries;
}

export async function writeGlobalToken(home: string, token: string): Promise<void> {
  const path = globalTokenPath(home);
  await atomicWrite(path, token);
  await restrictAccess(path);
}

export async function removeGlobalToken(home: string): Promise<void> {
  await fsp.rm(globalTokenPath(home), { force: true });
}

// ---- remote.json: the repository of the data (design 3, 5.5) ----

// GitHub said "no" for certain: the address is taken out of the vault folder until the cause is gone.
export const DEFINITE_REASONS = ["not-owner", "org", "public", "fork", "shared", "invited", "deploy-key", "moved", "account-changed"] as const;
export type Definite = (typeof DEFINITE_REASONS)[number];

// OWNER/NAME as GitHub allows them. The name goes into an address and into gh's arguments: nothing else ever gets there.
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const githubId = z.number().int().positive();
const remoteSchema = z.strictObject({
  format: z.literal(1),
  repo: z.string().regex(REPO_RE),
  ownerId: githubId.nullable(),
  repoId: githubId.nullable(),
  confirmedAt: z.string().nullable(),
  inherited: z.boolean(),
  askOwner: z.boolean(),
  stopped: z.enum(DEFINITE_REASONS).nullable(),
});
export type RemoteFile = z.infer<typeof remoteSchema>;

export const remotePath = (home: string): string => join(home, "remote.json");

// Null: no file, this computer only. "damaged": a file that cannot be read or trusted, which must stop the sending.
export function readRemote(home: string): RemoteFile | "damaged" | null {
  try {
    const st = lstatSync(remotePath(home));
    if (!st.isFile() || st.size > MAX_STATE_FILE_BYTES) return "damaged";
    const parsed = remoteSchema.safeParse(JSON.parse(readFileSync(remotePath(home), "utf8")));
    return parsed.success ? parsed.data : "damaged";
  } catch (err) {
    return errnoCode(err) === "ENOENT" ? null : "damaged";
  }
}

// What a computer without a repository says instead of "pending": nothing waits to be sent. A problem is said as it is.
export const HERE_ONLY = "only on this computer";
export const isHereOnly = (home: string, sync: SyncState): boolean => sync.status === "pending" && sync.problem === null && readRemote(home) === null;

export async function writeRemote(home: string, remote: RemoteFile): Promise<void> {
  await atomicWrite(remotePath(home), JSON.stringify(remote));
  await restrictAccess(remotePath(home));
}

export const removeRemote = (home: string): Promise<void> => fsp.rm(remotePath(home), { force: true });

// ---- backup.json: the folder of the file backup (design 3, 5.8) ----

const backupSchema = z.strictObject({
  format: z.literal(1),
  dir: z.string().min(1),
  folderId: z.string().regex(/^[0-9a-f]{32}$/),
  cloud: z.boolean(),
  sameDisk: z.boolean(),
  diskChecked: z.boolean().optional(), // not in a file of 0.1: sameDisk is then only about the volume
  lastOkAt: z.string().nullable(),
  lastHead: z.string().nullable(),
  lastFile: z.string().nullable(),
  lastBytes: z.number().int().positive().optional(), // not in a file of 0.1: then any size but 0 will do
  lastTriedAt: z.string().nullable(),
  lastError: z.enum(["folder-missing", "no-space", "write-failed", "verify-failed", "too-big", "no-answer"]).nullable(),
  pendingSince: z.string().nullable(),
});
export type BackupFile = z.infer<typeof backupSchema>;

const backupPath = (home: string): string => join(home, "backup.json");

export async function readBackup(home: string): Promise<BackupFile | null> {
  const json = await readJsonFile(backupPath(home), "backup.json");
  if (json === null) return null;
  const parsed = backupSchema.safeParse(json);
  if (!parsed.success) throw new KeyrefError("integrity", "backup.json has an unexpected shape");
  return parsed.data;
}

export async function writeBackup(home: string, backup: BackupFile): Promise<void> {
  await atomicWrite(backupPath(home), JSON.stringify(backup));
  await restrictAccess(backupPath(home));
}

export const removeBackup = (home: string): Promise<void> => fsp.rm(backupPath(home), { force: true });

// While this file is there, a restore is not finished or not undone yet, and nothing may write to the vault (design 5.9).
export const restorePendingPath = (home: string): string => join(home, "restore-pending.json");
