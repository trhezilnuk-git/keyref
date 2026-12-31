// Pending approvals live in daemon memory only and disappear after 10 minutes (design §3).
import { randomUUID } from "node:crypto";
import { KeyrefError } from "./errors";
import { markOdd, normalizeRoot, oddCodePoints, sameFolder, skeleton } from "./folder";
import type { Approval, ProjectRef } from "./protocol";
import type { Project } from "./types";

export const APPROVAL_TTL_MS = 10 * 60 * 1000;
// D45, D49: a flood of requests must not bury the real one or open browser tabs without end. init needs no token, so
// it has its own small queue; a full init queue never blocks requests that carry a project token.
export const MAX_PENDING_INIT = 5;
export const MAX_PENDING_TOKENED = 20; // use and input together
export const MAX_PENDING_PER_PROJECT = 5; // use and input together

export type ApprovalEntry = {
  id: string;
  kind: "init" | "use" | "input";
  createdAt: number;
  status: "pending" | "approved" | "denied";
  // init: the project being requested (projectId null). use/input: the requesting project.
  projectId: string | null;
  projectName: string;
  projectRoot: string | null;
  global: boolean;
  ref: string | null;
  purpose: string | null;
  description: string | null;
  envName: string | null;
  service: string | null;
  name: string | null;
  result: { token: string; projectId: string } | null; // init only, handed out once
};

export type NewApproval = Omit<ApprovalEntry, "id" | "createdAt" | "status" | "result">;

export type ApprovalTable = {
  create(input: NewApproval): ApprovalEntry;
  get(id: string): ApprovalEntry | null;
  find(match: (entry: ApprovalEntry) => boolean): ApprovalEntry | null;
  update(id: string, patch: Partial<ApprovalEntry>): ApprovalEntry | null;
  remove(id: string): void;
  pending(): readonly ApprovalEntry[];
};

function assertRoom(kept: ReadonlyMap<string, ApprovalEntry>, input: NewApproval): void {
  const waiting = [...kept.values()].filter((e) => e.status === "pending");
  const full = (limit: number, list: readonly ApprovalEntry[]): boolean => list.length >= limit;
  const refused =
    input.kind === "init"
      ? full(MAX_PENDING_INIT, waiting.filter((e) => e.kind === "init"))
      : full(MAX_PENDING_TOKENED, waiting.filter((e) => e.kind !== "init")) ||
        full(MAX_PENDING_PER_PROJECT, waiting.filter((e) => e.kind !== "init" && e.projectId === input.projectId));
  if (refused) throw new KeyrefError("rate_limited", "too many approvals are waiting: decide the open ones or wait 10 minutes");
}

export function createApprovalTable(now: () => number): ApprovalTable {
  let entries: ReadonlyMap<string, ApprovalEntry> = new Map();
  const live = (): ReadonlyMap<string, ApprovalEntry> => {
    const cutoff = now() - APPROVAL_TTL_MS;
    const kept = new Map([...entries].filter(([, e]) => e.createdAt > cutoff));
    entries = kept;
    return kept;
  };
  return {
    create(input) {
      const kept = live();
      assertRoom(kept, input);
      const entry: ApprovalEntry = { ...input, id: randomUUID(), createdAt: now(), status: "pending", result: null };
      entries = new Map([...kept, [entry.id, entry]]);
      return entry;
    },
    get: (id) => live().get(id) ?? null,
    find: (match) => [...live().values()].find(match) ?? null,
    update(id, patch) {
      const current = live().get(id);
      if (!current) return null;
      const next = { ...current, ...patch };
      entries = new Map([...entries, [id, next]]);
      return next;
    },
    remove(id) {
      entries = new Map([...live()].filter(([key]) => key !== id));
    },
    pending: () => [...live().values()].filter((e) => e.status === "pending"),
  };
}

const refOf = (p: Project): ProjectRef => ({
  id: p.id,
  name: p.name,
  nameMarks: markOdd(p.name),
  root: p.root,
  rootMarks: p.root === null ? null : markOdd(p.root),
});

export function toApprovalView(e: ApprovalEntry, projects: readonly Project[]): Approval {
  const existing = sameFolderProjects(e, projects);
  const similar = lookalikeProjects(e, projects, existing);
  return {
    id: e.id,
    kind: e.kind,
    createdAt: new Date(e.createdAt).toISOString(),
    project: { id: e.projectId, name: e.projectName, root: e.projectRoot },
    marks: { name: markOdd(e.projectName), root: e.projectRoot === null ? null : markOdd(e.projectRoot) },
    oddChars: oddCodePoints(e.projectName, e.projectRoot, ...existing.map((p) => p.name), ...similar.flatMap((p) => [p.name, p.root])),
    ref: e.ref,
    purpose: e.purpose,
    description: e.description,
    global: e.global,
    replacesProject: existing.length > 0,
    existingProjects: existing.map(refOf),
    similarProjects: similar.map(refOf),
  };
}

// D56, D58: an init for a folder that already has a project is flagged whatever the new name is. Folders are compared
// by their cleaned spelling (folder.ts). Without a folder only the same name among folderless projects counts.
function sameFolderProjects(e: ApprovalEntry, projects: readonly Project[]): readonly Project[] {
  if (e.kind !== "init") return [];
  if (e.projectRoot === null) return projects.filter((p) => p.root === null && p.name === e.projectName);
  return projects.filter((p) => sameFolder(p.root, e.projectRoot));
}

// D58: a name or folder that reads like one that exists (look-alike letters, other dashes, case, spacing) but is not
// the same. Only the projects not already named as the same folder.
function lookalikeProjects(e: ApprovalEntry, projects: readonly Project[], same: readonly Project[]): readonly Project[] {
  if (e.kind !== "init") return [];
  const name = skeleton(e.projectName);
  const root = e.projectRoot === null ? null : skeleton(normalizeRoot(e.projectRoot));
  return projects.filter((p) => {
    if (same.includes(p)) return false;
    const sameName = skeleton(p.name) === name && p.name !== e.projectName;
    const sameLook = root !== null && p.root !== null && skeleton(normalizeRoot(p.root)) === root;
    return sameName || sameLook;
  });
}
