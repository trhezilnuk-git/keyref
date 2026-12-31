// The decision for one record when the remote branch is merged into the local one (design §6.4). Pure: the caller
// reads the records and carries the decision out.
import { mergeSecret } from "./merge";
import type { Secret } from "./types";

export type Side = { secret: Secret; rev: number; hash: string; text: string };
export type Problem = "rollback" | "corrupt";
export type Plan =
  | { kind: "keep"; problem: Problem | null }
  | { kind: "adopt"; text: string } // the remote file, byte for byte
  | { kind: "write"; secret: Secret; minRev: number }; // sealed again, one rev above everything seen
export type PlanInput = { base: Side | null; local: Side | "bad" | null; remote: Side | "bad" | null };

const keep = (problem: Problem | null = null): Plan => ({ kind: "keep", problem });

// mergeSecret already puts its result in one fixed form, so two results can be compared field by field.
function canon(s: Secret): string {
  const { ref, value, envName, service, description, exposed, deleted, createdAt, updatedAt, deviceId } = s;
  const conflicts = s.conflicts.map((c) => [c.value, c.updatedAt, c.deviceId]);
  return JSON.stringify([ref, value, envName, service, description, exposed, deleted, createdAt, updatedAt, deviceId, conflicts]);
}

// S3: a replayed old ciphertext is a valid record, so only its revision tells. Content that differs from base must have
// a higher rev than base; every honest write is written one above the highest rev it saw.
function isReplay(base: Side | null, remote: Side): boolean {
  return base !== null && remote.hash !== base.hash && remote.rev <= base.rev;
}

// A merge must leave every record either byte-identical to a parent's file or above both parents' revs. Then revs rise
// along every path of history and isReplay never takes an honest later write for an old one.
export function planRecord({ base, local, remote }: PlanInput): Plan {
  if (remote === null) return keep(); // gone from the remote branch: the local copy stays and the next push restores it
  if (remote === "bad" || local === "bad") return keep("corrupt");
  if (local !== null && local.hash === remote.hash) return keep();
  if (isReplay(base, remote)) return keep("rollback");
  const merged = canon(mergeSecret(base?.secret ?? null, local?.secret ?? null, remote.secret));
  const isRemote = merged === canon(mergeSecret(null, remote.secret, null));
  const isLocal = local !== null && merged === canon(mergeSecret(null, local.secret, null));
  if (isRemote && (local === null || remote.rev > local.rev)) return { kind: "adopt", text: remote.text };
  if (isLocal && local.rev > remote.rev) return keep();
  return { kind: "write", secret: mergeSecret(base?.secret ?? null, local?.secret ?? null, remote.secret), minRev: remote.rev };
}

// D105: a record kept aside while an open merge was undone (D76), against what is on disk now. base: the record in the
// commit that was HEAD when it was kept. Both sides are this device's own files, so there is no replay check and rev
// alone decides nothing: only equal content is dropped, and when both changed, mergeSecret keeps the losing value as a
// conflict entry.
export function planKept({ base, now, kept }: { base: Side | null; now: Side | "bad" | null; kept: Side | "bad" }): Plan {
  if (kept === "bad" || now === "bad") return keep("corrupt");
  if (now !== null && now.text === kept.text) return keep();
  if (base !== null && base.text === kept.text) return keep(); // nothing was written there after HEAD
  if (now === null || (base !== null && now.text === base.text)) return { kind: "adopt", text: kept.text }; // only the kept copy changed
  const merged = mergeSecret(base?.secret ?? null, now.secret, kept.secret);
  if (canon(merged) === canon(mergeSecret(null, now.secret, null))) return keep(); // the disk already holds the kept write
  return { kind: "write", secret: merged, minRev: Math.max(now.rev, kept.rev) };
}
