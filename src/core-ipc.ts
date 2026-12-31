// IPC-side operations of the core (design §3). Every function takes the shared CoreCtx.
import { canUse, grant, issueToken } from "./access";
import {
  announce,
  approvalUrl,
  audit,
  currentProject,
  defaultEnvName,
  enqueue,
  liveSecret,
  newSecret,
  putSecret,
  replaceProject,
  requireKeys,
  saveProjects,
  trySync,
  withTimeout,
  type CoreCtx,
} from "./core-ctx";
import { KeyrefError } from "./errors";
import { sameFolder } from "./folder";
import {
  MAX_LINE_BYTES,
  makeRef,
  type InitRequest,
  type InitResponse,
  type RequestInputRequest,
  type RequestInputResponse,
  type ResolveRequest,
  type ResolveResponse,
  type SearchRequest,
  type SearchResponse,
  type StoreRequest,
  type StoreResponse,
  type UseRequest,
  type UseResponse,
} from "./protocol";
import { writeGlobalToken } from "./state-files";
import type { Project, Secret } from "./types";

const SYNC_WAIT_MS = 10_000;
const RESPONSE_HEADROOM_BYTES = 4096;
const EXISTS_MESSAGE = "this ref already exists: use a different name or edit it in the browser";

async function pollInit(ctx: CoreCtx, approvalId: string): Promise<InitResponse> {
  const entry = ctx.approvals.get(approvalId);
  if (!entry || entry.kind !== "init") throw new KeyrefError("not_found", "no such approval");
  if (entry.status === "pending") return { status: "pending", approvalId, url: approvalUrl(approvalId) };
  ctx.approvals.remove(approvalId);
  if (entry.status === "denied" || entry.result === null) return { status: "denied" };
  return { status: "approved", token: entry.result.token, projectId: entry.result.projectId };
}

export async function init(ctx: CoreCtx, req: InitRequest): Promise<InitResponse> {
  requireKeys(ctx);
  if ("approvalId" in req) return pollInit(ctx, req.approvalId);
  // A repeated init gets its own approval: init has no token, so handing out the first id would let a stranger collect its token.
  const entry = ctx.approvals.create({
    kind: "init",
    projectId: null,
    projectName: req.name,
    projectRoot: req.root,
    global: req.global,
    ref: null,
    purpose: null,
    description: null,
    envName: null,
    service: null,
    name: null,
  });
  await announce(ctx, entry.id);
  return { status: "pending", approvalId: entry.id, url: approvalUrl(entry.id) };
}

// Runs inside the write queue when the user approved an init request.
export async function createProject(ctx: CoreCtx, approvalId: string): Promise<void> {
  const entry = ctx.approvals.get(approvalId);
  if (!entry || entry.kind !== "init") throw new KeyrefError("not_found", "no such approval");
  const { token, tokenHash } = issueToken();
  const project: Project = { id: crypto.randomUUID(), name: entry.projectName, root: entry.projectRoot, tokenHash, grants: [] };
  // The same name and folder again (D58: however the folder is spelled) is a fresh project: no inherited grants, the old token stops working.
  const kept = ctx.projects.filter((p) => !(p.name === project.name && sameFolder(p.root, project.root)));
  await saveProjects(ctx, [...kept, project]);
  if (entry.global) await writeGlobalToken(ctx.home, token);
  await audit(ctx, "init", null, project.id);
  ctx.approvals.update(approvalId, { status: "approved", result: { token, projectId: project.id } });
}

// D131: the words of the query, split by blanks. A record matches when every word is in one of its fields (not always the same one).
// An empty query has no word and matches all; blanks only: no word either, so the query itself is the one thing looked for.
function wordsOf(needle: string): string[] {
  const words = needle.split(/\s+/).filter((w) => w !== "");
  return words.length > 0 ? words : [needle];
}

function matches(secret: Secret, words: readonly string[]): boolean {
  const fields = [secret.ref, secret.service, secret.description].map((field) => field.toLowerCase());
  return words.every((word) => fields.some((field) => field.includes(word)));
}

function searchItems(ctx: CoreCtx, project: Project, needle: string): SearchResponse["items"] {
  const words = wordsOf(needle);
  return [...ctx.secrets.values()]
    .filter((s) => !s.deleted && matches(s, words))
    .map((s) => ({
      ref: s.ref,
      service: s.service,
      description: s.description,
      envName: s.envName,
      granted: canUse(project, s.ref),
    }));
}

export async function search(ctx: CoreCtx, project: Project, req: SearchRequest): Promise<SearchResponse> {
  requireKeys(ctx);
  const needle = req.query.toLowerCase();
  const first = searchItems(ctx, project, needle);
  if (first.length > 0 || needle === "") return { items: first };
  await trySync(ctx);
  return { items: searchItems(ctx, project, needle) };
}

async function awaitSync(ctx: CoreCtx): Promise<"synced" | "pending"> {
  const state = await withTimeout(trySync(ctx), SYNC_WAIT_MS);
  return state?.status === "synced" ? "synced" : "pending";
}

async function storeInQueue(ctx: CoreCtx, project: Project, req: StoreRequest, ref: string): Promise<boolean> {
  const keys = requireKeys(ctx);
  const current = currentProject(ctx, project.id);
  const existing = liveSecret(ctx, ref);
  if (existing) {
    // No grant: no comparison at all, so a foreign project cannot probe values (S10).
    if (!canUse(current, ref) || existing.value !== req.value) throw new KeyrefError("conflict", EXISTS_MESSAGE);
    return false;
  }
  const secret = newSecret(ctx, {
    ref,
    value: req.value,
    service: req.service,
    description: req.description,
    envName: req.envName,
    exposed: req.source === "chat",
  });
  await putSecret(ctx, keys, secret);
  await saveProjects(ctx, replaceProject(ctx, grant(current, ref)));
  await audit(ctx, "store", ref, current.id);
  return true;
}

export async function store(ctx: CoreCtx, project: Project, req: StoreRequest): Promise<StoreResponse> {
  requireKeys(ctx);
  const ref = makeRef(req.service, req.name);
  const created = await enqueue(ctx, () => storeInQueue(ctx, project, req, ref));
  return { ref, created, sync: await awaitSync(ctx) };
}

export async function requestInput(ctx: CoreCtx, project: Project, req: RequestInputRequest): Promise<RequestInputResponse> {
  requireKeys(ctx);
  const ref = makeRef(req.service, req.name);
  if (liveSecret(ctx, ref)) throw new KeyrefError("conflict", EXISTS_MESSAGE);
  const open = ctx.approvals.find((e) => e.kind === "input" && e.status === "pending" && e.projectId === project.id && e.ref === ref);
  const entry =
    open ??
    ctx.approvals.create({
      kind: "input",
      projectId: project.id,
      projectName: project.name,
      projectRoot: project.root,
      global: false,
      ref,
      purpose: null,
      description: req.description,
      envName: req.envName,
      service: req.service,
      name: req.name,
    });
  if (!open) await announce(ctx, entry.id);
  return { approvalId: entry.id, ref, url: approvalUrl(entry.id) };
}

async function findOrSync(ctx: CoreCtx, ref: string): Promise<Secret> {
  const first = liveSecret(ctx, ref);
  if (first) return first;
  await trySync(ctx);
  const second = liveSecret(ctx, ref);
  if (!second) throw new KeyrefError("not_found", "no secret with that ref");
  return second;
}

const runCommand = (envName: string, ref: string): string => `keyref run --ref "${envName}=${ref}" -- <명령>`;

async function requestUse(ctx: CoreCtx, project: Project, ref: string, purpose: string): Promise<UseResponse> {
  const found = ctx.approvals.find((e) => e.kind === "use" && e.projectId === project.id && e.ref === ref);
  if (found?.status === "denied") {
    ctx.approvals.remove(found.id);
    return { status: "denied" };
  }
  if (found?.status === "pending") return { status: "pending", approvalId: found.id, url: approvalUrl(found.id) };
  if (found) ctx.approvals.remove(found.id);
  const entry = ctx.approvals.create({
    kind: "use",
    projectId: project.id,
    projectName: project.name,
    projectRoot: project.root,
    global: false,
    ref,
    purpose,
    description: null,
    envName: null,
    service: null,
    name: null,
  });
  await announce(ctx, entry.id);
  return { status: "pending", approvalId: entry.id, url: approvalUrl(entry.id) };
}

export async function use(ctx: CoreCtx, project: Project, req: UseRequest): Promise<UseResponse> {
  requireKeys(ctx);
  const secret = await findOrSync(ctx, req.ref);
  const current = currentProject(ctx, project.id);
  if (!canUse(current, req.ref)) return requestUse(ctx, current, req.ref, req.purpose);
  const envName = req.envName ?? secret.envName ?? defaultEnvName(secret);
  await enqueue(ctx, () => audit(ctx, "use", req.ref, current.id), { vault: false });
  const envRefsLine = req.addToProject && current.root !== null ? `${envName}="${req.ref}"` : null;
  return { status: "granted", envName, command: runCommand(envName, req.ref), envRefsLine };
}

export async function resolve(ctx: CoreCtx, project: Project, req: ResolveRequest): Promise<ResolveResponse> {
  requireKeys(ctx);
  const current = currentProject(ctx, project.id);
  const values: { envName: string; value: string }[] = [];
  for (const { envName, ref } of req.refs) {
    const secret = await findOrSync(ctx, ref);
    if (!canUse(current, ref)) throw new KeyrefError("forbidden", "this project has no grant for that ref");
    values.push({ envName, value: secret.value });
  }
  const size = Buffer.byteLength(JSON.stringify({ values }), "utf8");
  if (size > MAX_LINE_BYTES - RESPONSE_HEADROOM_BYTES) {
    throw new KeyrefError("payload_too_large", "resolve response too large: ask for fewer refs at a time");
  }
  await enqueue(ctx, async () => {
    for (const { ref } of req.refs) await audit(ctx, "resolve", ref, current.id);
  });
  return { values };
}
