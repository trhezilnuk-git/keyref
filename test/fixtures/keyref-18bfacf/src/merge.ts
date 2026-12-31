import { KeyrefError } from "./errors";
import type { Secret } from "./types";

type Conflict = Secret["conflicts"][number];

function cmpStr(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareConflicts(a: Conflict, b: Conflict): number {
  return cmpStr(a.updatedAt, b.updatedAt) || cmpStr(a.deviceId, b.deviceId) || cmpStr(a.value, b.value);
}

function normalizeConflicts(entries: readonly Conflict[], winnerValue?: string): readonly Conflict[] {
  const sorted = [...entries].sort(compareConflicts);
  const out: Conflict[] = [];
  const seen = new Set<string>();
  for (const entry of sorted) {
    if (winnerValue !== undefined && entry.value === winnerValue) continue;
    const key = `${entry.updatedAt}\0${entry.deviceId}\0${entry.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(Object.freeze({ value: entry.value, updatedAt: entry.updatedAt, deviceId: entry.deviceId }));
  }
  return Object.freeze(out);
}

function freezeSecret(secret: Secret, conflicts: readonly Conflict[] = secret.conflicts): Secret {
  return Object.freeze({
    ref: secret.ref,
    value: secret.value,
    envName: secret.envName,
    service: secret.service,
    description: secret.description,
    exposed: secret.exposed,
    deleted: secret.deleted,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt,
    deviceId: secret.deviceId,
    conflicts: normalizeConflicts(conflicts, secret.value),
  });
}

function secretKey(s: Secret): string {
  return JSON.stringify({
    ref: s.ref,
    value: s.value,
    envName: s.envName,
    service: s.service,
    description: s.description,
    exposed: s.exposed,
    deleted: s.deleted,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    deviceId: s.deviceId,
    conflicts: normalizeConflicts(s.conflicts),
  });
}

function sameSecret(a: Secret, b: Secret): boolean {
  return secretKey(a) === secretKey(b);
}

// The later side is the larger (updatedAt, deviceId); remaining ties are broken by content so
// the choice never depends on argument order.
function pickLater(a: Secret, b: Secret): Secret {
  const order =
    cmpStr(a.updatedAt, b.updatedAt) ||
    cmpStr(a.deviceId, b.deviceId) ||
    cmpStr(a.value, b.value) ||
    cmpStr(secretKey(a), secretKey(b));
  return order >= 0 ? a : b;
}

function conflictKey(c: Conflict): string {
  return `${c.updatedAt}\0${c.deviceId}\0${c.value}`;
}

function changedFrom<T>(base: Secret | null, side: Secret, get: (s: Secret) => T): boolean {
  return base === null || get(side) !== get(base);
}

// Only one side changed: take it. Both changed (or none, then equal): take the preferred side.
function pickField<T>(base: Secret | null, local: Secret, remote: Secret, prefer: Secret, get: (s: Secret) => T): T {
  const localChanged = changedFrom(base, local, get);
  const remoteChanged = changedFrom(base, remote, get);
  if (localChanged !== remoteChanged) return get(localChanged ? local : remote);
  return get(prefer);
}

function mergeValue(
  base: Secret | null,
  local: Secret,
  remote: Secret,
  prefer: Secret,
): { source: Secret; extra: Conflict | null } {
  const localChanged = changedFrom(base, local, (s) => s.value);
  const remoteChanged = changedFrom(base, remote, (s) => s.value);
  if (localChanged !== remoteChanged) return { source: localChanged ? local : remote, extra: null };
  const other = prefer === local ? remote : local;
  const extra =
    other.value === prefer.value
      ? null
      : { value: other.value, updatedAt: other.updatedAt, deviceId: other.deviceId };
  return { source: prefer, extra };
}

function mergeExposed(base: Secret | null, local: Secret, remote: Secret, valueSource: Secret): boolean {
  if (local.value !== remote.value) return valueSource.exposed;
  const localChanged = changedFrom(base, local, (s) => s.exposed);
  const remoteChanged = changedFrom(base, remote, (s) => s.exposed);
  if (localChanged !== remoteChanged) return localChanged ? local.exposed : remote.exposed;
  return local.exposed === remote.exposed ? local.exposed : true;
}

function contentChanged(base: Secret | null, s: Secret): boolean {
  if (base === null) return true;
  return (
    s.value !== base.value ||
    s.envName !== base.envName ||
    s.service !== base.service ||
    s.description !== base.description ||
    s.exposed !== base.exposed ||
    s.deleted !== base.deleted ||
    JSON.stringify(normalizeConflicts(s.conflicts)) !== JSON.stringify(normalizeConflicts(base.conflicts))
  );
}

// One side deleted and the other changed anything: keep the record and let the changer's fields win.
function resolveDeletion(
  base: Secret | null,
  local: Secret,
  remote: Secret,
  later: Secret,
): { deleted: boolean; prefer: Secret } {
  if (local.deleted === remote.deleted) return { deleted: local.deleted, prefer: later };
  const alive = local.deleted ? remote : local;
  return contentChanged(base, alive) ? { deleted: false, prefer: alive } : { deleted: true, prefer: later };
}

// A base conflict survives only while both sides still hold it (a removal is a resolution).
function mergeConflicts(base: Secret | null, local: Secret, remote: Secret, extra: Conflict | null): Conflict[] {
  const inBase = new Set((base?.conflicts ?? []).map(conflictKey));
  const inLocal = new Set(local.conflicts.map(conflictKey));
  const inRemote = new Set(remote.conflicts.map(conflictKey));
  const kept = [...local.conflicts, ...remote.conflicts].filter((c) => {
    const key = conflictKey(c);
    return !inBase.has(key) || (inLocal.has(key) && inRemote.has(key));
  });
  return extra ? [...kept, extra] : kept;
}

export function mergeSecret(base: Secret | null, local: Secret | null, remote: Secret | null): Secret {
  if (local === null && remote === null) {
    throw new KeyrefError("bad_request", "cannot merge when both local and remote are null");
  }
  if (local === null) return freezeSecret(remote as Secret);
  if (remote === null) return freezeSecret(local);
  if (base !== null) {
    const localSame = sameSecret(local, base);
    const remoteSame = sameSecret(remote, base);
    if (localSame && remoteSame) return freezeSecret(local);
    if (localSame) return freezeSecret(remote);
    if (remoteSame) return freezeSecret(local);
  }
  const later = pickLater(local, remote);
  const { deleted, prefer } = resolveDeletion(base, local, remote, later);
  const { source, extra } = mergeValue(base, local, remote, prefer);
  const field = <T,>(get: (s: Secret) => T): T => pickField(base, local, remote, prefer, get);
  const merged: Secret = {
    ref: later.ref,
    value: source.value,
    envName: field((s) => s.envName),
    service: field((s) => s.service),
    description: field((s) => s.description),
    exposed: mergeExposed(base, local, remote, source),
    deleted,
    createdAt: cmpStr(local.createdAt, remote.createdAt) <= 0 ? local.createdAt : remote.createdAt,
    updatedAt: later.updatedAt,
    deviceId: later.deviceId,
    conflicts: [],
  };
  return freezeSecret(merged, mergeConflicts(base, local, remote, extra));
}
