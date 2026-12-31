// Browser-side operations of the core (design §4). Anything that exposes or changes data
// asks for the password again.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { grant, revoke } from "./access";
import { toApprovalView } from "./approvals";
import {
  audit,
  currentProject,
  enqueue,
  findById,
  isoNow,
  liveSecret,
  newSecret,
  putSecret,
  refName,
  replaceProject,
  requireDevice,
  requireKeys,
  saveProjects,
  trySync,
  verifyPassword,
  type CoreCtx,
} from "./core-ctx";
import { createProject } from "./core-ipc";
import { deviceNameOnDisk, deviceNamePath, normalizeDeviceName, sealDeviceName, labelDevice, type DeviceLabel } from "./device-name";
import { atomicWrite } from "./platform";
import { KeyrefError } from "./errors";
import { MAX_VALUE_BYTES, isAllowedEnvName, isPlainText, makeRef, type Approval, type AuditItem, type ProjectView, type SecretSummary, type StoreRequest } from "./protocol";
import { globalTokenPath, readAudit, removeGlobalToken } from "./state-files";
import { recordId } from "./store";
import type { Secret } from "./types";

// A change to a secret is sent to the other devices at once (design §3); the screen does not wait for the network.
async function writeAndSync<T>(ctx: CoreCtx, job: () => Promise<T>): Promise<T> {
  const done = await enqueue(ctx, job);
  void trySync(ctx);
  return done;
}

export type SecretPatch = { value?: string; description?: string; envName?: string | null };

// What a record or a conflict says about the computer that wrote it: its name (null when none is stored), whether it is this
// computer (a flag from the id, never part of the name), and the first 8 characters of the id when two names read the same.
function labelOf(ctx: CoreCtx, deviceId: string): DeviceLabel {
  return labelDevice(deviceId, ctx.deviceNames, ctx.device?.deviceId ?? null);
}
function summaryOf(ctx: CoreCtx, secret: Secret): SecretSummary {
  const keys = requireKeys(ctx);
  const own = labelOf(ctx, secret.deviceId);
  return {
    id: recordId(secret.ref, keys),
    ref: secret.ref,
    service: secret.service,
    name: refName(secret.ref),
    description: secret.description,
    envName: secret.envName,
    exposed: secret.exposed,
    updatedAt: secret.updatedAt,
    deviceId: secret.deviceId,
    deviceName: own.name,
    thisDevice: own.thisDevice,
    deviceMark: own.mark,
    conflicts: secret.conflicts.map((c) => {
      const label = labelOf(ctx, c.deviceId);
      return { updatedAt: c.updatedAt, deviceId: c.deviceId, deviceName: label.name, thisDevice: label.thisDevice, deviceMark: label.mark };
    }),
  };
}

export function list(ctx: CoreCtx): readonly SecretSummary[] {
  requireKeys(ctx);
  return [...ctx.secrets.values()].filter((s) => !s.deleted).map((s) => summaryOf(ctx, s));
}

export function approvals(ctx: CoreCtx): readonly Approval[] {
  requireKeys(ctx);
  return ctx.approvals.pending().map((e) => toApprovalView(e, ctx.projects));
}

export function projects(ctx: CoreCtx): readonly ProjectView[] {
  requireKeys(ctx);
  return ctx.projects.map((p) => ({ id: p.id, name: p.name, root: p.root, grants: p.grants }));
}

export async function auditLog(ctx: CoreCtx, limit: number): Promise<readonly AuditItem[]> {
  requireKeys(ctx);
  return (await readAudit(ctx.home, limit)).map((entry) => {
    const label = labelOf(ctx, entry.deviceId);
    return { ...entry, deviceName: label.name, thisDevice: label.thisDevice, deviceMark: label.mark };
  });
}

// A key typed on the screen (D54): the same checks as /v1/store, but no project, so no grant, and it never went through
// an AI, so it is not exposed.
export async function create(ctx: CoreCtx, req: Omit<StoreRequest, "source">): Promise<SecretSummary> {
  const keys = requireKeys(ctx);
  const ref = makeRef(req.service, req.name);
  return writeAndSync(ctx, async () => {
    // T3: a taken name is a conflict whatever the value is, and the value is never compared: with only a session
    // (no password) this call must not tell whether a guessed value is the stored one.
    if (liveSecret(ctx, ref)) throw new KeyrefError("conflict", "a key with this name already exists: use a different name or edit the existing key");
    const secret = newSecret(ctx, { ref, value: req.value, service: req.service, description: req.description, envName: req.envName, exposed: false });
    await putSecret(ctx, keys, secret);
    await audit(ctx, "store", ref, null);
    return summaryOf(ctx, secret);
  });
}

function badValue(value: string): boolean {
  return value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES;
}

function validatePatch(patch: SecretPatch): void {
  if (patch.value !== undefined && badValue(patch.value)) throw new KeyrefError("bad_request", "value must be 1 to 32767 bytes");
  const d = patch.description;
  if (d !== undefined && (d.length < 1 || d.length > 500)) throw new KeyrefError("bad_request", "description must be 1 to 500 characters");
  if (d !== undefined && !isPlainText(d, true)) throw new KeyrefError("bad_request", "description has characters that cannot be shown as written");
  if (patch.envName != null && !isAllowedEnvName(patch.envName)) throw new KeyrefError("bad_request", "env name is not allowed");
}

export function thisDeviceName(ctx: CoreCtx): string | null {
  requireKeys(ctx);
  return ctx.device === null ? null : (ctx.deviceNames.get(ctx.device.deviceId) ?? null);
}

/** The first 8 characters of this computer's id when its name needs them (another reads the same, or it says "this computer"). */
export function thisDeviceMark(ctx: CoreCtx): string | null {
  requireKeys(ctx);
  return ctx.device === null ? null : labelOf(ctx, ctx.device.deviceId).mark;
}

export async function setDeviceName(ctx: CoreCtx, name: string): Promise<void> {
  const keys = requireKeys(ctx);
  const cleaned = normalizeDeviceName(name);
  if (cleaned === null) throw new KeyrefError("bad_request", "the computer name cannot be stored as written");
  const device = await requireDevice(ctx);
  await writeAndSync(ctx, async () => {
    await fsp.mkdir(join(ctx.vaultDir, "devices"), { recursive: true, mode: 0o700 });
    await atomicWrite(
      deviceNameOnDisk(ctx.vaultDir, device.deviceId),
      sealDeviceName({ format: 1, deviceId: device.deviceId, name: cleaned, updatedAt: isoNow(ctx) }, keys, deviceNamePath(device.deviceId)),
    );
  });
}

export async function reveal(ctx: CoreCtx, id: string, password: string, conflict?: number): Promise<string> {
  const keys = requireKeys(ctx);
  await verifyPassword(ctx, password);
  const secret = findById(ctx, keys, id);
  let value = secret.value;
  if (conflict !== undefined) {
    const chosen = secret.conflicts[conflict];
    if (chosen === undefined) throw new KeyrefError("bad_request", "no such conflict");
    value = chosen.value;
  }
  await enqueue(ctx, () => audit(ctx, "reveal", secret.ref, null), { vault: false });
  return value;
}

export async function update(ctx: CoreCtx, id: string, patch: SecretPatch, password: string): Promise<SecretSummary> {
  const keys = requireKeys(ctx);
  validatePatch(patch);
  await verifyPassword(ctx, password);
  return writeAndSync(ctx, async () => {
    const current = findById(ctx, keys, id);
    const device = await requireDevice(ctx);
    const next: Secret = {
      ...current,
      ...(patch.value !== undefined ? { value: patch.value, exposed: false } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.envName !== undefined ? { envName: patch.envName } : {}),
      updatedAt: isoNow(ctx),
      deviceId: device.deviceId,
    };
    await putSecret(ctx, keys, next);
    await audit(ctx, "update", next.ref, null);
    return summaryOf(ctx, next);
  });
}

export async function remove(ctx: CoreCtx, id: string, password: string): Promise<void> {
  const keys = requireKeys(ctx);
  await verifyPassword(ctx, password);
  await writeAndSync(ctx, async () => {
    const current = findById(ctx, keys, id);
    const device = await requireDevice(ctx);
    await putSecret(ctx, keys, { ...current, deleted: true, updatedAt: isoNow(ctx), deviceId: device.deviceId });
    const stripped = ctx.projects.map((p) => ({ ...p, grants: p.grants.filter((g) => g !== current.ref) }));
    await saveProjects(ctx, stripped);
    await audit(ctx, "delete", current.ref, null);
  });
}

export async function resolveConflict(
  ctx: CoreCtx,
  id: string,
  keep: "current" | number,
  password: string,
): Promise<SecretSummary> {
  const keys = requireKeys(ctx);
  await verifyPassword(ctx, password);
  return writeAndSync(ctx, async () => {
    const current = findById(ctx, keys, id);
    const device = await requireDevice(ctx);
    const base = { ...current, conflicts: [], updatedAt: isoNow(ctx), deviceId: device.deviceId };
    let next: Secret = base;
    if (keep !== "current") {
      const chosen = current.conflicts[keep];
      if (!Number.isInteger(keep) || chosen === undefined) throw new KeyrefError("bad_request", "no such conflict");
      // The older value may have been shown in a chat before; treat it as exposed again (D39).
      next = { ...base, value: chosen.value, exposed: true };
    }
    await putSecret(ctx, keys, next);
    await audit(ctx, "update", next.ref, null);
    return summaryOf(ctx, next);
  });
}

async function approveInput(ctx: CoreCtx, id: string, value: string | undefined): Promise<void> {
  const entry = ctx.approvals.get(id);
  if (!entry?.ref || !entry.service || !entry.projectId) throw new KeyrefError("not_found", "no such approval");
  if (value === undefined || badValue(value)) throw new KeyrefError("bad_request", "a value of 1 to 32767 bytes is required");
  const { ref, projectId } = entry;
  const description = entry.description ?? "";
  const keys = requireKeys(ctx);
  await writeAndSync(ctx, async () => {
    const project = currentProject(ctx, projectId);
    if (liveSecret(ctx, ref)) throw new KeyrefError("conflict", "this ref already exists");
    const secret = newSecret(ctx, { ref, value, service: entry.service ?? "", description, envName: entry.envName, exposed: false });
    await putSecret(ctx, keys, secret);
    await saveProjects(ctx, replaceProject(ctx, grant(project, ref)));
    await audit(ctx, "store", ref, project.id);
  });
  ctx.approvals.remove(id);
}

async function approveUse(ctx: CoreCtx, id: string): Promise<void> {
  const entry = ctx.approvals.get(id);
  if (!entry?.ref || !entry.projectId) throw new KeyrefError("not_found", "no such approval");
  const { ref, projectId } = entry;
  await enqueue(ctx, async () => {
    const project = currentProject(ctx, projectId);
    if (!liveSecret(ctx, ref)) throw new KeyrefError("not_found", "no secret with that ref");
    await saveProjects(ctx, replaceProject(ctx, grant(project, ref)));
    await audit(ctx, "grant", ref, project.id);
  });
  ctx.approvals.remove(id);
}

function denyEntry(ctx: CoreCtx, id: string, kind: "init" | "use" | "input"): void {
  if (kind === "input") ctx.approvals.remove(id);
  else ctx.approvals.update(id, { status: "denied" });
}
// R2: "deny all" is a list of the ids the person saw. One that is no longer pending (settled, expired, unknown) is skipped.
export async function denyMany(ctx: CoreCtx, ids: readonly string[], password: string): Promise<void> {
  requireKeys(ctx);
  await verifyPassword(ctx, password);
  for (const id of new Set(ids)) {
    const entry = ctx.approvals.get(id);
    if (entry && entry.status === "pending") denyEntry(ctx, id, entry.kind);
  }
}
export async function decide(
  ctx: CoreCtx,
  id: string,
  decision: "approve" | "deny",
  password: string,
  value?: string,
): Promise<void> {
  requireKeys(ctx);
  await verifyPassword(ctx, password);
  const entry = ctx.approvals.get(id);
  if (!entry || entry.status !== "pending") throw new KeyrefError("not_found", "no such approval");
  if (decision === "deny") {
    denyEntry(ctx, id, entry.kind);
    return;
  }
  if (entry.kind === "init") await enqueue(ctx, () => createProject(ctx, id));
  else if (entry.kind === "use") await approveUse(ctx, id);
  else await approveInput(ctx, id, value);
}

function globalTokenHash(ctx: CoreCtx): string | null {
  try {
    return createHash("sha256").update(readFileSync(globalTokenPath(ctx.home), "utf8"), "utf8").digest("hex");
  } catch {
    return null; // no global-token file: nothing to clean up
  }
}

export async function revokeProject(ctx: CoreCtx, id: string, password: string): Promise<void> {
  requireKeys(ctx);
  await verifyPassword(ctx, password);
  await enqueue(ctx, async () => {
    const project = ctx.projects.find((p) => p.id === id);
    if (!project) throw new KeyrefError("not_found", "no such project");
    await saveProjects(ctx, revoke(ctx.projects, id));
    if (globalTokenHash(ctx) === project.tokenHash) await removeGlobalToken(ctx.home);
    await audit(ctx, "revoke", null, id);
  });
}
