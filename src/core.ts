// The daemon's brain: unlock state, write queue, approvals and every business operation.
// It knows nothing about sockets or HTTP. Split into core-ctx / core-ipc / core-web by responsibility.
import { findProject as findByToken } from "./access";
import { createApprovalTable } from "./approvals";
import type { BackupPort } from "./backup";
import * as ipc from "./core-ipc";
import * as keyCheck from "./core-keycheck";
import * as web from "./core-web";
import {
  sessionExpired,
  audit,
  chain,
  enqueue,
  errCode,
  lockNow,
  log,
  refresh,
  requireDevice,
  trySync,
  verifyPassword,
  type CoreCtx,
  type CoreOptions,
  type PendingSetup,
  type QueueOptions,
  type SetupPort,
  type SyncPort,
} from "./core-ctx";
import { ensureOwnName } from "./core-own-name";
import { deriveKeys, unwrapKey, type Keys } from "./crypto";
import { KeyrefError } from "./errors";
import { createPasswordGate } from "./password-gate";
import type {
  Approval,
  AuditItem,
  CoreState,
  InitRequest,
  InitResponse,
  ProjectView,
  RequestInputRequest,
  RequestInputResponse,
  ResolveRequest,
  ResolveResponse,
  SearchRequest,
  SearchResponse,
  SecretSummary,
  StoreRequest,
  StoreResponse,
  UseRequest,
  UseResponse,
} from "./protocol";
import type { RepoGate } from "./repo-gate";
import type { RestorePort } from "./restore";
import { deviceExists, readProjects } from "./state-files";
import type { KeyCheckView } from "./keycheck";
import type { Project, SyncState } from "./types";
import { join } from "node:path";

export type { CoreOptions, PendingSetup, SetupPort, SyncPort };

const PENDING_SYNC: SyncState = Object.freeze({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null });
export const noSync: SyncPort = {
  state: () => PENDING_SYNC,
  syncNow: async () => PENDING_SYNC,
  startPolling: () => () => {},
};

const setupRequired = (): never => {
  throw new KeyrefError("setup_required", "setup is not available yet");
};
export const noSetup: SetupPort = {
  availability: async () => setupRequired(),
  setupNew: async () => setupRequired(),
  setupFromRemote: async () => setupRequired(),
  setupFromBundle: async () => setupRequired(),
  changePassword: async () => setupRequired(),
};

const notHere = (): never => {
  throw new KeyrefError("unavailable", "this part of keyref is not running");
};
// This computer only: what a core without a daemon has.
export const noRemote: RepoGate = {
  status: () => ({ mode: "off" }),
  probe: async () => notHere(),
  connect: async () => notHere(),
  adopt: async () => notHere(),
  off: async () => notHere(),
  recheck: async () => ({ mode: "off" }),
  pass: async () => notHere(),
  run: async () => notHere(),
  inherit: async () => {},
};
export const noRestore: RestorePort = {
  recover: async () => notHere(),
  recovered: () => null,
  applying: () => false,
  forget: async () => {},
  files: async () => notHere(),
  preview: async () => notHere(),
  apply: async () => notHere(),
  previewEmpty: async () => notHere(),
  applyEmpty: async () => notHere(),
};
export const noBackup: BackupPort = {
  start: () => () => {},
  setFolder: async () => notHere(),
  off: async () => notHere(),
  now: async () => notHere(),
  status: async () => notHere(),
};

// changePassword asks for the old password, so it goes through the same gate as every other password check (S4), and the
// core drops its copy of device.json so the next unlock reads the new one.
const guarded = (ctx: CoreCtx, port: SetupPort): SetupPort => ({
  ...port,
  async changePassword(oldPassword, newPassword) {
    await ctx.gate.run(() => port.changePassword(oldPassword, newPassword));
    ctx.device = null;
  },
});

export type Core = {
  state(): CoreState;
  keys(): Keys | null;
  onLock(listener: () => void): () => void;
  enqueue<T>(job: () => Promise<T>, opts?: QueueOptions): Promise<T>;
  unlock(password: string): Promise<void>;
  lock(): void;
  verifyPassword(password: string): Promise<void>; // the web login while already unlocked: same gate, no new keys
  findProject(token: string): Project | null;
  init(req: InitRequest): Promise<InitResponse>;
  search(project: Project, req: SearchRequest): Promise<SearchResponse>;
  store(project: Project, req: StoreRequest): Promise<StoreResponse>;
  requestInput(project: Project, req: RequestInputRequest): Promise<RequestInputResponse>;
  use(project: Project, req: UseRequest): Promise<UseResponse>;
  resolve(project: Project, req: ResolveRequest): Promise<ResolveResponse>;
  list(): readonly SecretSummary[];
  create(req: Omit<StoreRequest, "source">): Promise<SecretSummary>;
  reveal(id: string, password: string, conflict?: number): Promise<string>;
  update(id: string, patch: web.SecretPatch, password: string): Promise<SecretSummary>;
  remove(id: string, password: string): Promise<void>;
  resolveConflict(id: string, keep: "current" | number, password: string): Promise<SecretSummary>;
  approvals(): readonly Approval[];
  decide(id: string, decision: "approve" | "deny", password: string, value?: string): Promise<void>;
  denyMany(ids: readonly string[], password: string): Promise<void>; // the requests the person saw, nothing else (R2)
  projects(): readonly ProjectView[];
  revokeProject(id: string, password: string): Promise<void>;
  audit(limit: number): Promise<readonly AuditItem[]>;
  syncState(): SyncState;
  syncNow(): Promise<SyncState>;
  setDeviceName(name: string): Promise<void>;
  deviceName(): string | null; // the name of this computer, null before it has one
  deviceMark(): string | null; // the first 8 characters of its id when the name needs them (N1), else null
  setup: SetupPort;
  readonly remote: RepoGate; // the repository of the data
  readonly restore: RestorePort;
  readonly backup: BackupPort;
  keyCheck(): Promise<KeyCheckView | null>; // null before the setup; no session needed (keyref status shows it)
  checkInitialKey(initialKey: string): Promise<KeyCheckView>;
  snoozeKeyCheck(): Promise<KeyCheckView>;
};

async function unlockWith(ctx: CoreCtx, password: string): Promise<void> {
  const device = await requireDevice(ctx);
  const k = await ctx.gate.run(() => unwrapKey(device.wrapped, password));
  const keys = deriveKeys(k, device.vaultId);
  k.fill(0);
  const previous = ctx.keys;
  ctx.keys = keys;
  ctx.unlockedAt = ctx.now();
  ctx.unlockedAtSteady = ctx.monotonic();
  if (previous !== null) void chain(ctx, async () => void (previous.record.fill(0), previous.id.fill(0)));
  await enqueue(ctx, () => audit(ctx, "unlock", null, null), { vault: false });
  // After the answer (R1): the own name (D164), then the sync, which sends it and pulls what other devices wrote while locked.
  void ensureOwnName(ctx, keys).then(() => trySync(ctx)); // pull what other devices wrote while locked
}

function stateOf(ctx: CoreCtx): CoreState {
  if (!deviceExists(ctx.home)) return "setup-required";
  if (ctx.keys !== null && sessionExpired(ctx)) lockNow(ctx);
  return ctx.keys === null ? "locked" : "unlocked";
}

export async function createCore(opts: CoreOptions): Promise<Core> {
  const now = opts.now ?? (() => Date.now());
  const ctx: CoreCtx = {
    home: opts.home,
    vaultDir: join(opts.home, "vault"),
    opts,
    now,
    monotonic: opts.monotonic ?? (() => performance.now()),
    approvals: createApprovalTable(now),
    gate: createPasswordGate(now),
    keyCheckGate: createPasswordGate(now, "wrong_initial_key"),
    lockListeners: new Set(),
    device: null,
    keys: null,
    unlockedAt: 0,
    unlockedAtSteady: 0,
    lastBrowserOpenAt: null,
    secrets: new Map(),
    deviceNames: new Map(),
    projects: await readProjects(opts.home),
    tail: Promise.resolve(),
  };
  const syncNow = async (): Promise<SyncState> => {
    try {
      return await opts.sync.syncNow();
    } catch (err) {
      log(ctx, `sync failed: ${errCode(err)}`);
      return opts.sync.state();
    }
  };
  return {
    state: () => stateOf(ctx),
    keys: () => ctx.keys,
    onLock(listener) {
      ctx.lockListeners.add(listener);
      return () => void ctx.lockListeners.delete(listener);
    },
    enqueue: (job, queueOpts) => enqueue(ctx, job, queueOpts),
    async unlock(password) {
      await unlockWith(ctx, password);
      await enqueue(ctx, () => refresh(ctx), { vault: false });
    },
    lock: () => lockNow(ctx),
    verifyPassword: (password) => verifyPassword(ctx, password),
    findProject: (token) => findByToken(ctx.projects, token),
    init: (req) => ipc.init(ctx, req),
    search: (project, req) => ipc.search(ctx, project, req),
    store: (project, req) => ipc.store(ctx, project, req),
    requestInput: (project, req) => ipc.requestInput(ctx, project, req),
    use: (project, req) => ipc.use(ctx, project, req),
    resolve: (project, req) => ipc.resolve(ctx, project, req),
    list: () => web.list(ctx),
    create: (req) => web.create(ctx, req),
    reveal: (id, password, conflict) => web.reveal(ctx, id, password, conflict),
    update: (id, patch, password) => web.update(ctx, id, patch, password),
    remove: (id, password) => web.remove(ctx, id, password),
    resolveConflict: (id, keep, password) => web.resolveConflict(ctx, id, keep, password),
    approvals: () => web.approvals(ctx),
    decide: (id, decision, password, value) => web.decide(ctx, id, decision, password, value),
    denyMany: (ids, password) => web.denyMany(ctx, ids, password),
    projects: () => web.projects(ctx),
    revokeProject: (id, password) => web.revokeProject(ctx, id, password),
    audit: (limit) => web.auditLog(ctx, limit),
    syncState: () => opts.sync.state(),
    syncNow,
    setDeviceName: (name) => web.setDeviceName(ctx, name),
    deviceName: () => web.thisDeviceName(ctx),
    deviceMark: () => web.thisDeviceMark(ctx),
    setup: guarded(ctx, opts.setup ?? noSetup),
    get remote() {
      return opts.remote?.() ?? noRemote;
    },
    get restore() {
      return opts.restore?.() ?? noRestore;
    },
    get backup() {
      return opts.backup?.() ?? noBackup;
    },
    keyCheck: () => keyCheck.view(ctx),
    checkInitialKey: (initialKey) => keyCheck.check(ctx, initialKey),
    snoozeKeyCheck: () => keyCheck.snooze(ctx),
  };
}
