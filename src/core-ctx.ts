// Shared state and helpers for core.ts, core-ipc.ts and core-web.ts. Internal to the core.
import { existsSync } from "node:fs";
import type { ApprovalTable } from "./approvals";
import type { BackupPort } from "./backup";
import type { Keys } from "./crypto";
import { unwrapKey } from "./crypto";
import { readDeviceNames, type DeviceNames } from "./device-name";
import { KeyrefError } from "./errors";
import type { PlacePair } from "./keycheck";
import type { PasswordGate } from "./password-gate";
import { WEB_PORT, isAllowedEnvName, type AuditAction } from "./protocol";
import type { RepoGate } from "./repo-gate";
import type { RestorePort } from "./restore";
import { readAll, recordId, writeRecord } from "./store";
import { appendAudit, deviceExists, readDevice, restorePendingPath, writeProjects, type DeviceFile } from "./state-files";
import type { Project, Secret, SyncState } from "./types";

export const LOCK_AFTER_MS = 24 * 3600 * 1000;
export const BROWSER_OPEN_INTERVAL_MS = 10_000;
const BROWSER_OPEN_WAIT_MS = 3000; // a stuck opener (no screen to open on) must not hold a request back
const REF_NAME_RE = /^keyref:\/\/[a-z0-9-]+\/([a-z0-9-]+)\?mcp=keyref$/;

export type SyncPort = { state(): SyncState; syncNow(): Promise<SyncState>; startPolling(): () => void };
// places: the two kinds of place the person keeps the initial key in (D135 B); the screen always sends them.
// The repository the person gave in the first setup, and the account they said is theirs.
export type RemoteChoice = { address: string; ownerId: number };
// null: none was given. A refusal never undoes the setup: the vault is on this computer, and `reason` is a word for the screen.
export type SetupDone = { remote: { ok: true } | { ok: false; reason: string } | null };
export type PendingSetup = { initialKey: string; confirm(retyped: string, password: string, places?: PlacePair | null, remote?: RemoteChoice | null): Promise<SetupDone> };
export type SetupPort = {
  availability(): Promise<"new" | "done">;
  setupNew(): Promise<PendingSetup>;
  setupFromRemote(address: string, ownerId: number, initialKey: string, password: string): Promise<void>;
  // A computer without a vault, from the git bundle of a backup file that has passed every check (design 4.2). No network,
  // and no address of a repository is saved. wrong_initial_key, integrity.
  setupFromBundle(bundlePath: string, initialKey: string, password: string): Promise<void>;
  changePassword(oldPassword: string, newPassword: string): Promise<void>;
};

export type CoreOptions = {
  home: string;
  sync: SyncPort;
  setup?: SetupPort;
  // Made after the core, because they need its write queue: asked for at each use.
  remote?: () => RepoGate;
  restore?: () => RestorePort;
  backup?: () => BackupPort;
  now?: () => number;
  // A clock that never goes back (default performance.now); it ends a session the wall clock was set back on.
  monotonic?: () => number;
  openBrowser?: (url: string) => Promise<void>;
  // The web address while the web interface runs, null while it does not (port taken). Left out: always open (B3).
  webUrl?: () => string | null;
  // Checked before every queued write; throws when this daemon no longer owns daemon.lock (S8).
  assertLockOwner?: () => Promise<void>;
  onLockLost?: () => void;
  // The name of this computer, for a computer that has none yet (D164); tests give a fake one so no program runs.
  computerName?: () => Promise<string>;
  // Receives error codes only, never values. Defaults to stderr.
  log?: (line: string) => void;
};

export type CoreCtx = {
  readonly home: string;
  readonly vaultDir: string;
  readonly opts: CoreOptions;
  readonly now: () => number;
  readonly monotonic: () => number;
  readonly approvals: ApprovalTable;
  readonly gate: PasswordGate;
  readonly keyCheckGate: PasswordGate; // D135: wrong initial keys are counted apart from wrong passwords
  readonly lockListeners: Set<() => void>;
  device: DeviceFile | null;
  keys: Keys | null;
  unlockedAt: number;
  unlockedAtSteady: number;
  lastBrowserOpenAt: number | null;
  secrets: ReadonlyMap<string, Secret>;
  deviceNames: DeviceNames; // the sealed computer names of the vault folder, by device id (S08-2 A)
  projects: readonly Project[];
  tail: Promise<unknown>;
};

export const approvalUrl = (id: string): string => `http://127.0.0.1:${WEB_PORT}/#/approve/${id}`;
export const isoNow = (ctx: CoreCtx): string => new Date(ctx.now()).toISOString();
export const refName = (ref: string): string => REF_NAME_RE.exec(ref)?.[1] ?? "";

export function log(ctx: CoreCtx, line: string): void {
  (ctx.opts.log ?? ((l: string) => void process.stderr.write(`${l}\n`)))(line);
}

// The wall clock sees time pass during sleep (the steady clock may not); the steady clock sees it pass when the wall
// clock was set back. Either one running out ends the session.
export const sessionExpired = (ctx: CoreCtx): boolean =>
  ctx.now() - ctx.unlockedAt >= LOCK_AFTER_MS || ctx.monotonic() - ctx.unlockedAtSteady >= LOCK_AFTER_MS;

export function lockNow(ctx: CoreCtx): void {
  const old = ctx.keys;
  if (old === null) return;
  ctx.keys = null;
  ctx.secrets = new Map();
  ctx.deviceNames = new Map();
  // Zeroing waits for jobs that already hold the buffers (S6, best effort).
  void chain(ctx, async () => {
    old.record.fill(0);
    old.id.fill(0);
  });
  void chain(ctx, async () => ctx.opts.restore?.().forget()).catch((err) => log(ctx, `previews not removed: ${errCode(err)}`));
  void enqueue(ctx, () => audit(ctx, "lock", null, null), { vault: false }).catch((err) => log(ctx, `audit lock failed: ${errCode(err)}`));
  for (const listener of ctx.lockListeners) listener();
}

export function errCode(err: unknown): string {
  return err instanceof KeyrefError ? err.code : "internal";
}

// Throws setup_required / locked, applying the 24 h wall-clock lock on every call.
export function requireKeys(ctx: CoreCtx): Keys {
  if (!deviceExists(ctx.home)) throw new KeyrefError("setup_required", "keyref is not set up on this device");
  if (ctx.keys !== null && sessionExpired(ctx)) lockNow(ctx);
  if (ctx.keys === null) throw new KeyrefError("locked", "keyref is locked");
  return ctx.keys;
}

export async function requireDevice(ctx: CoreCtx): Promise<DeviceFile> {
  if (ctx.device !== null) return ctx.device;
  const device = await readDevice(ctx.home);
  if (device === null) throw new KeyrefError("setup_required", "keyref is not set up on this device");
  ctx.device = device;
  return device;
}

// Re-asks scrypt, so an AI driving the browser cannot approve on a stale session alone.
export async function verifyPassword(ctx: CoreCtx, password: string): Promise<void> {
  const device = await requireDevice(ctx);
  const k = await ctx.gate.run(() => unwrapKey(device.wrapped, password));
  k.fill(0);
}

export function chain<T>(ctx: CoreCtx, run: () => Promise<T>): Promise<T> {
  const next = ctx.tail.then(run, run);
  ctx.tail = next.catch(() => undefined);
  return next;
}

export async function refresh(ctx: CoreCtx): Promise<void> {
  const keys = ctx.keys;
  if (keys === null) return;
  const { secrets, errors } = await readAll(ctx.vaultDir, keys);
  if (ctx.keys !== keys) return; // locked while reading
  ctx.secrets = new Map(secrets.map((s) => [s.ref, s]));
  ctx.deviceNames = readDeviceNames(ctx.vaultDir, keys, ctx.now());
  if (errors.length > 0) log(ctx, `${errors.length} record(s) could not be read`);
}

async function checkOwner(ctx: CoreCtx): Promise<void> {
  if (!ctx.opts.assertLockOwner) return;
  try {
    await ctx.opts.assertLockOwner();
  } catch (err) {
    ctx.opts.onLockLost?.();
    throw err;
  }
}

// A restore that was cut in the middle is undone before anything else is written: a record written on top of it would be
// lost with it, or would make the half of it stay (design 5.9).
async function finishRestore(ctx: CoreCtx): Promise<void> {
  const marker = restorePendingPath(ctx.home);
  if (!existsSync(marker)) return;
  await ctx.opts.restore?.().recover().catch((err: unknown) => log(ctx, `restore not undone: ${errCode(err)}`));
  if (existsSync(marker)) throw new KeyrefError("unavailable", "a restore was cut in the middle and is not undone yet: nothing is saved until it is", { reason: "restore-pending" });
}

// vault: false only for a job that writes nothing in the vault folder. Left out, the job waits for an unfinished restore.
export type QueueOptions = { vault?: boolean };

// Every write goes through here: one at a time, lock ownership checked first, cache re-read after.
export function enqueue<T>(ctx: CoreCtx, job: () => Promise<T>, opts: QueueOptions = {}): Promise<T> {
  return chain(ctx, async () => {
    await checkOwner(ctx);
    if (opts.vault !== false) await finishRestore(ctx);
    let result: T;
    try {
      result = await job();
    } catch (err) {
      await refresh(ctx).catch((e) => log(ctx, `refresh failed: ${errCode(e)}`));
      throw err;
    }
    await refresh(ctx);
    return result;
  });
}

export async function audit(ctx: CoreCtx, action: AuditAction, ref: string | null, projectId: string | null): Promise<void> {
  const device = await requireDevice(ctx);
  await appendAudit(ctx.home, { at: isoNow(ctx), action, ref, projectId, deviceId: device.deviceId });
}

export async function saveProjects(ctx: CoreCtx, next: readonly Project[]): Promise<void> {
  await writeProjects(ctx.home, next);
  ctx.projects = next;
}

export function currentProject(ctx: CoreCtx, id: string): Project {
  const found = ctx.projects.find((p) => p.id === id);
  if (!found) throw new KeyrefError("unauthorized", "project token is no longer valid");
  return found;
}

export function replaceProject(ctx: CoreCtx, next: Project): readonly Project[] {
  return ctx.projects.map((p) => (p.id === next.id ? next : p));
}

export function liveSecret(ctx: CoreCtx, ref: string): Secret | null {
  const found = ctx.secrets.get(ref);
  return found && !found.deleted ? found : null;
}

export function findById(ctx: CoreCtx, keys: Keys, id: string): Secret {
  for (const s of ctx.secrets.values()) {
    if (!s.deleted && recordId(s.ref, keys) === id) return s;
  }
  throw new KeyrefError("not_found", "no such secret");
}

export async function putSecret(ctx: CoreCtx, keys: Keys, secret: Secret): Promise<void> {
  await writeRecord(ctx.vaultDir, secret, keys);
  ctx.secrets = new Map(ctx.secrets).set(secret.ref, secret);
}

export function newSecret(
  ctx: CoreCtx,
  fields: Pick<Secret, "ref" | "value" | "service" | "description" | "envName" | "exposed">,
): Secret {
  const at = isoNow(ctx);
  const deviceId = ctx.device?.deviceId ?? "";
  return { ...fields, deleted: false, createdAt: at, updatedAt: at, deviceId, conflicts: [] };
}

export async function trySync(ctx: CoreCtx): Promise<SyncState | null> {
  try {
    return await ctx.opts.sync.syncNow();
  } catch (err) {
    log(ctx, `sync failed: ${errCode(err)}`);
    return null;
  }
}

// D45: one browser open per 10 seconds for every kind of request; the rest wait in the approval list.
export async function announce(ctx: CoreCtx, id: string): Promise<void> {
  if (ctx.opts.webUrl?.() === null) return; // nothing of ours listens on the port: a browser would show another program (B3)
  const at = ctx.now();
  if (ctx.lastBrowserOpenAt !== null && at - ctx.lastBrowserOpenAt < BROWSER_OPEN_INTERVAL_MS) return;
  ctx.lastBrowserOpenAt = at;
  const open = ctx.opts.openBrowser ?? (await import("./platform")).openBrowser;
  try {
    if ((await withTimeout(open(approvalUrl(id)), BROWSER_OPEN_WAIT_MS)) === null) log(ctx, "browser is slow to open: not waiting for it");
  } catch (err) {
    log(ctx, `browser did not open: ${errCode(err)}`);
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function defaultEnvName(secret: Pick<Secret, "service" | "ref">): string {
  const base = `${secret.service}_${refName(secret.ref)}`.toUpperCase().replaceAll("-", "_");
  const candidate = /^[A-Z_]/.test(base) ? base : `_${base}`;
  return isAllowedEnvName(candidate) ? candidate : `SECRET_${candidate}`;
}
