// Git synchronisation of the vault branch (design §6.4, S2, S3, S14). Everything the remote branch holds is untrusted
// input: it is only read through `git cat-file`, checked, authenticated and merged record by record.
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { Core, SyncPort } from "./core";
import type { Keys } from "./crypto";
import { KeyrefError } from "./errors";
import { classifyFailure, runGh, runGit, type GhRunner, type GitRunner, type ToolResult } from "./git-tools";
import { atomicWrite } from "./platform";
import { SyncStateSchema } from "./protocol";
import { openRecordText, writeRecord, writeRecordText } from "./store";
import { planKept, planRecord, type Plan, type Problem, type Side } from "./sync-records";
import { clearStaleLocks, removeStaleTemps } from "./sync-recover";
import { readTree, TreeReadError, type RecordEntry, type Repo, type Tree } from "./sync-tree";
import type { SyncState } from "./types";

export type { GitRunner };
export const VAULT_BRANCH = "vault";
export const REMOTE_NAME = "origin";
export const VAULT_ATTRIBUTES = "* -text -ident -filter -eol -working-tree-encoding\n"; // bytes of a record are never converted or expanded (K2)
export const POLL_MS = 60_000;
export const RETRY_FIRST_MS = 5_000;
export const RETRY_MAX_MS = 300_000;
export const MAX_VAULT_JSON_BYTES = 64 * 1024;
const MAX_ATTEMPTS = 4; // fetch, merge and push again when somebody else pushed in between
// Runs in a row whose every push was refused before it is shown: one may be a race with other devices, more mean the
// remote keeps refusing (a lock left on its side, D92).
const REFUSED_RUNS_SHOWN = 2;
const RECORD_FILE_RE = /^([0-9a-f]{64})\.json$/;
const KEPT_DIR = "sync-kept"; // in the data folder, beside the vault: records kept aside while a merge is undone
const KEPT_BASE = "base"; // in a kept folder: the commit that was HEAD when its records were kept (D105)
// A kept copy that is back on disk is renamed before the commit, so it is never applied again, and removed after it (D110).
const KEPT_DONE = ".applied";
// A kept copy that cannot be read, or whose record on disk cannot be: set aside for a person, never applied, shown (D110).
const KEPT_HELD = ".held";
const COMMIT_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// The id git gives these bytes as a blob, in both object formats.
const blobIds = (bytes: Buffer): string[] =>
  (["sha1", "sha256"] as const).map((algo) => createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));

export type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
export type SyncDeps = {
  vaultDir: string;
  git: GitRunner;
  gh?: GhRunner;
  core: Pick<Core, "enqueue">;
  keys(): Keys | null;
  readState(): Promise<SyncState>;
  writeState(state: SyncState): Promise<void>;
  now(): number;
  appCheckout?: () => Promise<string | null>; // where the app's own clone is: its unpushed main commits go along (§3)
  timers?: Timers;
  log?: (line: string) => void; // codes only, never values
};
export type Sync = SyncPort & { pushApp(checkout: string): Promise<void>; close(): Promise<void> };

const PENDING: SyncState = Object.freeze({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null });

// Ends one run of syncNow with the problem to show. Never leaves the module.
class Stop extends Error {
  // note: a fixed sentence for the log that says how to fix the cause; it never holds an address or git's own words.
  constructor(readonly problem: SyncState["problem"], readonly note: string | null = null) {
    super("sync stopped");
  }
}

// Thrown between the steps of a run once close() was called, so no new git command starts. Never leaves the module.
class Closed extends Error {}

export function stateFile(home: string): Pick<SyncDeps, "readState" | "writeState"> {
  const path = join(home, "state.json");
  return {
    async readState() {
      try {
        const parsed = SyncStateSchema.safeParse(JSON.parse(await fsp.readFile(path, "utf8")));
        return parsed.success ? parsed.data : PENDING; // a damaged state file only costs a re-check
      } catch {
        return PENDING;
      }
    },
    writeState: (state) => atomicWrite(path, JSON.stringify(state)),
  };
}

// K1: a password or token inside the address would show in the process list of the git commands that use it. Only the
// plain `ssh://git@host/...` user is allowed; scp-like `git@host:path` and local paths have no `://` and are not checked.
export function hasCredentials(url: string): boolean {
  const found = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i.exec(url.trim());
  return found !== null && !(found[1]?.toLowerCase() === "ssh" && found[2] === "git");
}

export const CREDENTIALS_NOTE =
  "the remote address has a password or token in it: remove it with git remote set-url origin <address without it> in the folder, and sign in with gh auth login";
export const AMBIGUOUS_NOTE = "the remote must be one address, the same for fetch and push: check remote.origin.url and remote.origin.pushurl in the folder";

export type RemoteAddress = { ok: true; url: string } | { ok: false; why: "unreadable" | "credentials" | "ambiguous" };

// K3: `get-url` without --all names only the first address, while a push goes to every one. Both lists are read in full;
// the address is trusted only when each holds one entry and the two are the same. No network command runs before this.
export async function readRemoteAddress(run: Repo["run"]): Promise<RemoteAddress> {
  const [fetched, pushed] = await Promise.all([run(["remote", "get-url", "--all", REMOTE_NAME]), run(["remote", "get-url", "--push", "--all", REMOTE_NAME])]);
  if (fetched.code !== 0 || pushed.code !== 0) return { ok: false, why: "unreadable" };
  const lines = (out: string): string[] => out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const [fetchList, pushList] = [lines(fetched.stdout), lines(pushed.stdout)];
  const url = fetchList[0];
  if (url === undefined || fetchList.length !== 1 || pushList.length !== 1 || pushList[0] !== url) return { ok: false, why: "ambiguous" };
  return hasCredentials(url) ? { ok: false, why: "credentials" } : { ok: true, url };
}

// What `gh repo view` takes for a remote URL: OWNER/REPO for github.com, HOST/OWNER/REPO otherwise. A URL with
// credentials in it is never passed on (it would show in the process list).
export function repoArg(url: string): string | null {
  if (hasCredentials(url)) return null;
  const match = /^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/git@|git@)([^/:\s]+)[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url);
  if (match) return match[1]?.toLowerCase() === "github.com" ? `${match[2]}/${match[3]}` : `${match[1]}/${match[2]}/${match[3]}`;
  return /@|:\/\//.test(url) ? null : url; // a plain path: only a test or a mirror
}

// D66: the same repository however it is spelled (https, ssh, with or without .git). Never true for a URL we cannot name.
export function sameRepo(a: string, b: string): boolean {
  const left = /@.*:.*@|:[^/@]*@/.test(a) ? null : repoArg(a.trim());
  const right = /@.*:.*@|:[^/@]*@/.test(b) ? null : repoArg(b.trim());
  return !!left && !!right && left.toLowerCase() === right.toLowerCase();
}

export const CHECKOUT_FILE = "checkout";
const MAX_CHECKOUT_FILE_BYTES = 4096;

// D66: <data folder>/app/checkout holds one absolute path, written by the installer. Anything else means "no app folder".
export function appCheckoutFrom(home: string): () => Promise<string | null> {
  return async () => {
    try {
      const file = join(home, "app", CHECKOUT_FILE);
      if ((await fsp.stat(file)).size > MAX_CHECKOUT_FILE_BYTES) return null;
      const text = (await fsp.readFile(file, "utf8")).replace(/\r?\n$/, "");
      if (text === "" || /[\r\n\0]/.test(text) || !isAbsolute(text)) return null;
      return (await fsp.stat(text)).isDirectory() ? text : null;
    } catch {
      return null;
    }
  };
}

async function must(repo: Repo, args: readonly string[]): Promise<string> {
  const r = await repo.run(args);
  if (r.code !== 0) throw new Stop(classifyFailure(r.stderr));
  return r.stdout;
}

// "ok" for a private or internal repository. Anything else says what to show; a URL with credentials is never passed on.
export async function remoteVisibility(url: string, gh: GhRunner): Promise<"ok" | "public-repo" | "auth" | "offline"> {
  const arg = repoArg(url.trim());
  if (arg === null) return "auth";
  const r: ToolResult = await gh(["repo", "view", arg, "--json", "visibility"]);
  if (r.code !== 0) return classifyFailure(r.stderr);
  let visibility: unknown;
  try {
    visibility = (JSON.parse(r.stdout) as { visibility?: unknown }).visibility;
  } catch {
    return "offline";
  }
  return visibility === "PRIVATE" ? "ok" : "public-repo"; // INTERNAL and anything unknown stop too (D68)
}

async function assertPrivate(url: string, gh: GhRunner): Promise<void> {
  const seen = await remoteVisibility(url, gh);
  if (seen !== "ok") throw new Stop(seen);
}

// The address to fetch from, after checking (K1, K3) that it is clean and that pushes go to the same one: `pushurl`,
// `pushInsteadOf` or a second `url` could send the ciphertext somewhere the visibility check did not look (D68).
// Stops as "auth" like any address that cannot be verified, with a note for the log.
async function remoteUrlOf(repo: Repo): Promise<string> {
  const found = await readRemoteAddress(repo.run);
  if (found.ok) return found.url;
  throw new Stop("auth", found.why === "credentials" ? CREDENTIALS_NOTE : found.why === "ambiguous" ? AMBIGUOUS_NOTE : null);
}

// A git command that only touches the folder: its failure is no network problem, so it is not shown as offline (D76).
async function runLocal(repo: Repo, args: readonly string[]): Promise<string> {
  const r = await repo.run(args);
  if (r.code !== 0) throw new Stop("stuck");
  return r.stdout;
}

const MISSING_COMMIT_RE = /not a valid (?:commit|object) name|bad object|unknown revision|not a commit/i;

async function isAncestor(repo: Repo, ancestor: string, of: string): Promise<boolean> {
  const r = await repo.run(["merge-base", "--is-ancestor", ancestor, of]);
  if (r.code === 0) return true;
  if (r.code === 1 || MISSING_COMMIT_RE.test(r.stderr)) return false; // a commit we cannot find is not a commit we saw
  throw new Stop("stuck"); // git itself failed (time limit, disk): that says nothing about the history
}

async function headOf(repo: Repo): Promise<string> {
  return (await runLocal(repo, ["rev-parse", "--verify", "HEAD"])).trim();
}

// D80: the only files a commit holds. Anything else in the folder (a plain .env left there, a README an old clone
// brought, a half-written .keyref-*.tmp) stays on disk and out of every tree, so all devices' trees can be the same.
const RECORD_FILES = `:(glob)records/${"[0-9a-f]".repeat(64)}.json`;
const KNOWN_FILES = [":(literal)vault.json", ":(literal).gitattributes", RECORD_FILES];
const UNKNOWN_FILES = [".", ...KNOWN_FILES.map((p) => p.replace(":(", ":(exclude,"))];

// What the folder holds under the known names. `odd`: known names that are not plain files (a link would go out as the
// path it points to, a folder as its contents); they stay out of every commit, so the index and the remote keep the
// record as HEAD has it (M4). `records`: a plain record file is there; without one the record pathspec matches nothing
// and `git add` would refuse the whole command (M5).
type Known = { odd: string[]; records: boolean };

async function knownOnDisk(dir: string): Promise<Known> {
  const odd: string[] = [];
  for (const name of ["vault.json", ".gitattributes"]) {
    const s = await fsp.lstat(join(dir, name)).catch(() => null);
    if (s !== null && !s.isFile()) odd.push(name);
  }
  let records = false;
  for (const entry of await fsp.readdir(join(dir, "records"), { withFileTypes: true }).catch(() => [])) {
    if (!RECORD_FILE_RE.test(entry.name)) continue;
    if (entry.isFile()) records = true;
    else odd.push(`records/${entry.name}`);
  }
  return { odd, records };
}

const leftOut = (known: Known): string[] => known.odd.map((p) => `:(exclude,literal)${p}`);

// `changed`: the known files on disk that are not in HEAD as they are, one porcelain line each. Ignore rules do not count
// (--ignored): a global excludesFile, the folder's info/exclude or a .gitignore that came with the branch must not hide
// a record (D76). `head`: the commit HEAD names, null before the first one (from the same command: one git less, D67).
async function changes(repo: Repo, known: Known): Promise<{ head: string | null; changed: string }> {
  const out = await runLocal(repo, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignored", "--", ...KNOWN_FILES, ...leftOut(known)]);
  const lines = out.split("\n").filter((line) => line !== "");
  const head = /^# branch\.oid ([0-9a-f]{40,64})$/m.exec(out)?.[1] ?? null;
  return { head, changed: lines.filter((line) => !line.startsWith("# ")).join("\n") };
}

// `records`: also stage records/ (a plain record is on disk, or a deleted one is in the index).
const stageAll = (repo: Repo, known: Known, records: boolean): Promise<string> =>
  runLocal(repo, ["add", "--all", "--force", "--", ":(literal)vault.json", ":(literal).gitattributes", ...(records ? [RECORD_FILES] : []), ...leftOut(known)]);
// Drops tracked unknown files from the index only; the files on disk stay.
const untrackUnknown = (repo: Repo): Promise<string> => runLocal(repo, ["rm", "--cached", "-r", "-f", "-q", "--ignore-unmatch", "--", ...UNKNOWN_FILES]);

// Commits are made from a tree with parents named here, never by `git commit` or `git merge`: a git of a run that was
// killed keeps going in its own process group, and a MERGE_HEAD it wrote after the next run looked would turn that
// run's commit into a merge that says the remote is in while its records are not (seeds 42403, 32556, D119).
const writeTree = async (repo: Repo): Promise<string> => (await runLocal(repo, ["write-tree"])).trim();
const commitTree = async (repo: Repo, tree: string, parents: readonly string[]): Promise<string> =>
  (await runLocal(repo, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", "sync"])).trim();
// The branch moves only from where this run read it; a git of a dead run that moved it since makes the run stop.
const moveHead = (repo: Repo, to: string, from: string | null): Promise<string> => runLocal(repo, ["update-ref", "-m", "sync", "HEAD", to, from ?? ""]);

// HEAD afterwards, and the commit it was made on when this call made one (`parent`; undefined when it made none).
// `untrack`: also drop unknown files that the index still tracks.
async function commitWorktree(repo: Repo, known: Known, untrack: boolean): Promise<{ head: string | null; parent?: string | null }> {
  const { head: parent, changed } = await changes(repo, known);
  if (changed === "") return { head: parent };
  await stageAll(repo, known, known.records || changed.includes("records/"));
  if (untrack) await untrackUnknown(repo);
  const head = await commitTree(repo, await writeTree(repo), parent === null ? [] : [parent]);
  await moveHead(repo, head, parent);
  return { head, parent };
}

// Two copies: the tracked file keeps the branch consistent, and .git/info/attributes (which outranks every .gitattributes
// that comes in from the remote) is what makes sure the remote's own file cannot switch a conversion on (K2).
async function ensureAttributes(dir: string): Promise<void> {
  const path = join(dir, ".gitattributes");
  const current = await fsp.readFile(path, "utf8").catch(() => null);
  if (current !== VAULT_ATTRIBUTES) await atomicWrite(path, VAULT_ATTRIBUTES);
  const info = join(dir, ".git", "info", "attributes");
  if ((await fsp.readFile(info, "utf8").catch(() => null)) !== VAULT_ATTRIBUTES) {
    await fsp.mkdir(dirname(info), { recursive: true });
    await atomicWrite(info, VAULT_ATTRIBUTES);
  }
}

const worse = (a: Problem | null, b: Problem | null): Problem | null => (a === "rollback" || b === "rollback" ? "rollback" : (a ?? b));

export function createSync(deps: SyncDeps): Sync {
  const gh = deps.gh ?? runGh;
  const timers: Timers = deps.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const log = deps.log ?? (() => {});
  const repo: Repo = { run: (args, opts) => deps.git(args, { cwd: deps.vaultDir, ...opts }) };
  const recordsDir = join(deps.vaultDir, "records");
  const keptDir = join(dirname(deps.vaultDir), KEPT_DIR);
  let current: SyncState = PENDING;
  const loaded: Promise<void> = deps.readState().then(
    (s) => void (current = s),
    () => {},
  );
  let running: Promise<SyncState> | null = null;
  let again = false;
  // When the last confirmed push was taken from the folder. A record written after it (every write renames a file into
  // records/, which moves the folder's mtime) is not on the remote yet: state() says pending from that moment on.
  let sentUpTo = 0;
  let refusedRuns = 0; // runs in a row that ended with every push refused
  const shown = (): SyncState => {
    if (current.status !== "synced") return current;
    const changed = (() => {
      try {
        return statSync(recordsDir).mtimeMs > sentUpTo;
      } catch {
        return false; // no records folder: nothing written
      }
    })();
    return changed ? Object.freeze({ ...current, status: "pending" }) : current;
  };
  // Unknown files can be tracked only from before this object's first commit (a clone, an older version): the first
  // commit drops them, every later one stages known files only (D80).
  let untracked = false;
  let known: Known = { odd: [], records: false }; // as the last commit saw the folder
  let made: { head: string; parent: string } | null = null; // the last commit made here and the one it was made on
  const commitLocal = async (): Promise<{ head: string | null; parent?: string | null }> => {
    known = await knownOnDisk(deps.vaultDir);
    const done = await commitWorktree(repo, known, !untracked);
    if (done.parent === undefined) return done;
    untracked = true;
    made = done.head !== null && done.parent !== null ? { head: done.head, parent: done.parent } : null;
    return done;
  };
  let closed = false;
  let vaultUrl: string | null = null; // read once per run; the app push compares against it
  const background = new Set<Promise<void>>(); // app pushes that outlive the run that started them
  const live = (): void => {
    if (closed) throw new Closed();
  };

  const publish = async (next: SyncState): Promise<SyncState> => {
    current = Object.freeze(next);
    await deps.writeState(next).catch((err: unknown) => log(`state not saved: ${err instanceof KeyrefError ? err.code : "io"}`));
    return current;
  };
  const failure = (problem: SyncState["problem"]): Promise<SyncState> => publish({ ...current, status: "pending", problem });
  const queued = <T,>(keys: Keys, job: () => Promise<T>): Promise<T> =>
    deps.core.enqueue(async () => {
      if (deps.keys() !== keys) throw new Stop(null); // locked meanwhile
      return job();
    });

  async function sideOf(entry: RecordEntry | undefined, id: string, keys: Keys): Promise<Side | "bad" | null> {
    if (entry === undefined) return null;
    const text = await runLocal(repo, ["cat-file", "blob", entry.hash]);
    const opened = openRecordText(text, id, keys);
    return opened === null ? "bad" : { secret: opened.secret, rev: opened.rev, hash: entry.hash, text };
  }

  async function apply(plan: Plan, keys: Keys, id: string): Promise<Problem | null> {
    if (plan.kind === "keep") return plan.problem;
    try {
      if (plan.kind === "adopt") await writeRecordText(deps.vaultDir, id, plan.text);
      else await writeRecord(deps.vaultDir, plan.secret, keys, { minRev: plan.minRev });
      return null;
    } catch (err) {
      if (!(err instanceof KeyrefError) || err.code !== "integrity") throw err;
      log(`record ${id.slice(0, 8)} not merged: integrity`); // the local file cannot be read: it is left as it is
      return "corrupt";
    }
  }

  const treeOf = (commit: string): Promise<Tree> =>
    readTree(repo, commit).catch((err: unknown) => {
      throw err instanceof TreeReadError ? new Stop(err.kind) : err;
    });

  // The record this merge wrote: its blob ids, once its rev is above both parents' (D120).
  async function written(id: string, keys: Keys, parents: readonly (Side | "bad" | null)[]): Promise<string[]> {
    const bytes = await fsp.readFile(join(recordsDir, `${id}.json`));
    const rev = openRecordText(bytes.toString("utf8"), id, keys)?.rev ?? 0;
    if (parents.every((p) => p === null || p === "bad" || p.rev < rev)) return blobIds(bytes);
    log(`record ${id.slice(0, 8)} not merged: its rev is not above both parents`);
    throw new Stop("stuck"); // what the merge wrote stays on disk; the next run commits it and merges again
  }

  // The records of three commits side by side, and what to do with each (design §6.4). `planned`: for each record, the
  // blob ids the merge commit may hold for it (a parent's file, or the file written here); none: no record.
  async function mergeRecords(keys: Keys, local: string, remote: string, base: string): Promise<{ problem: Problem | null; planned: Map<string, readonly string[]> }> {
    const lt = await treeOf(local);
    const rt = await treeOf(remote);
    const bt = await treeOf(base);
    let problem: Problem | null = rt.rejected > 0 ? "corrupt" : null; // links, big files and odd names are not taken (S2)
    const planned = new Map<string, readonly string[]>();
    for (const id of new Set([...lt.records.keys(), ...rt.records.keys()])) {
      const l = lt.records.get(id);
      const r = rt.records.get(id);
      const ours = l === undefined ? [] : [l.hash];
      if (l?.hash === r?.hash) {
        planned.set(id, ours);
        continue;
      }
      const base = await sideOf(bt.records.get(id), id, keys);
      const sides = { local: await sideOf(l, id, keys), remote: await sideOf(r, id, keys) };
      const plan = planRecord({ base: base === "bad" ? null : base, ...sides }); // an unreadable base only means there is nothing to compare with
      const result = await apply(plan, keys, id);
      problem = worse(problem, result);
      if (plan.kind === "keep" || result !== null) planned.set(id, ours);
      else planned.set(id, plan.kind === "adopt" && r !== undefined ? [r.hash] : await written(id, keys, [sides.local, sides.remote]));
    }
    return { problem, planned };
  }

  // D120: the tree to commit holds for every record what the merge planned. Anything else is not committed: what the
  // merge wrote stays on disk, the run shows stuck, and the next run commits the folder and merges again.
  async function assertPlanned(tree: string, planned: ReadonlyMap<string, readonly string[]>): Promise<void> {
    const got = (await treeOf(tree)).records;
    for (const id of new Set([...planned.keys(), ...got.keys()])) {
      const want = planned.get(id) ?? [];
      const hash = got.get(id)?.hash;
      if (hash === undefined ? want.length === 0 : want.includes(hash)) continue;
      log(`record ${id.slice(0, 8)} not merged: the tree differs from the plan`);
      throw new Stop("stuck");
    }
  }

  // A run of an older version that ended between `merge --no-commit` and `commit` left the merge open (this version
  // runs no `git merge`, D119): undo it, the next merge redoes it.
  // When git will not (a record the merge touched was written again), the records on disk that are neither HEAD's nor
  // the remote's file (what the merge itself wrote, which the next merge writes again) are kept aside in the data folder
  // with the HEAD they are kept from, then the folder is reset; restoreKept brings them back (D76, D105).
  async function undoOpenMerge(): Promise<void> {
    const mergeHead = join(deps.vaultDir, ".git", "MERGE_HEAD");
    if (!existsSync(mergeHead)) return; // a file check: this runs on every poll, a git process does not need to
    if ((await repo.run(["merge", "--abort"])).code === 0) return;
    const head = await headOf(repo);
    const theirs = (await fsp.readFile(mergeHead, "utf8").catch(() => "")).trim().split(/\s/)[0] ?? "";
    const known = new Set<string>();
    for (const commit of [head, theirs].filter((c) => COMMIT_RE.test(c))) {
      const tree = await readTree(repo, commit).catch(() => null); // unreadable: keep more, never less
      for (const [id, entry] of tree?.records ?? []) known.add(`${id}:${entry.hash}`);
    }
    await fsp.mkdir(keptDir, { recursive: true, mode: 0o700 });
    const into = join(keptDir, `${Date.now()}-${process.pid}`);
    await fsp.mkdir(into, { mode: 0o700 }); // a new folder: one that is there already is never written over
    await atomicWrite(join(into, KEPT_BASE), `${head}\n`);
    for (const name of await fsp.readdir(recordsDir).catch(() => [] as string[])) {
      const id = RECORD_FILE_RE.exec(name)?.[1];
      if (id === undefined) continue;
      const bytes = await fsp.readFile(join(recordsDir, name));
      if (!blobIds(bytes).some((blob) => known.has(`${id}:${blob}`))) await atomicWrite(join(into, name), bytes);
    }
    await runLocal(repo, ["reset", "--quiet", "--hard", "HEAD"]);
  }

  const keptFolders = async (): Promise<string[]> =>
    (await fsp.readdir(keptDir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory()) // .DS_Store, Thumbs.db stay (M2)
      .map((e) => join(keptDir, e.name))
      .sort();

  // Kept records go back by content against the HEAD they were kept from (planKept), never by rev alone. Each copy is
  // marked done or held as soon as it is dealt with, before the commit: a run that dies after it never applies it again,
  // so a delete or edit made in between stays (D110). What is back is on disk, and the next commit takes it.
  async function restoreKept(keys: Keys): Promise<Problem | null> {
    let problem: Problem | null = null;
    for (const from of await keptFolders()) {
      const recorded = (await fsp.readFile(join(from, KEPT_BASE), "utf8").catch(() => "")).trim();
      // an older version wrote no base, and a base that is gone cannot be read: HEAD now is the best one left
      const baseTree = COMMIT_RE.test(recorded) ? await readTree(repo, recorded).catch(() => treeOf("HEAD")) : await treeOf("HEAD");
      for (const name of await fsp.readdir(from)) {
        if (name.endsWith(KEPT_HELD)) problem = worse(problem, "corrupt"); // shown on every run until a person removes it
        const id = RECORD_FILE_RE.exec(name)?.[1];
        if (id === undefined) continue;
        const side = (text: string, hash: string): Side | "bad" => {
          const opened = openRecordText(text, id, keys);
          return opened === null ? "bad" : { secret: opened.secret, rev: opened.rev, hash, text };
        };
        const entry = baseTree.records.get(id);
        const base = entry === undefined ? null : side(await runLocal(repo, ["cat-file", "blob", entry.hash]), entry.hash);
        const now = await fsp.readFile(join(recordsDir, name), "utf8").catch(() => null);
        const plan = planKept({ base: base === "bad" ? null : base, now: now === null ? null : side(now, "disk"), kept: side(await fsp.readFile(join(from, name), "utf8"), "kept") });
        const result = await apply(plan, keys, id);
        await fsp.rename(join(from, name), join(from, name + (result === null ? KEPT_DONE : KEPT_HELD)));
        if (result === null) continue;
        problem = worse(problem, result);
        log(`kept record ${id.slice(0, 8)} not restored: ${result}`);
      }
    }
    return problem;
  }

  // After the commit that holds them: the copies that are back go, file by file; a folder goes when nothing is left in it
  // to apply or to look at. A held copy keeps its folder and base.
  async function clearKept(): Promise<void> {
    for (const from of await keptFolders()) {
      const names = await fsp.readdir(from);
      for (const name of names.filter((n) => n.endsWith(KEPT_DONE))) await fsp.rm(join(from, name), { force: true });
      if (!names.some((n) => RECORD_FILE_RE.test(n) || n.endsWith(KEPT_HELD))) await fsp.rm(from, { recursive: true, force: true });
    }
  }

  const prepareLocal = (keys: Keys): Promise<Problem | null> =>
    queued(keys, async () => {
      await removeStaleTemps(deps.vaultDir);
      if (!(await clearStaleLocks(deps.vaultDir))) throw new Stop("stuck"); // a git may still be working in the folder
      await undoOpenMerge();
      const problem = await restoreKept(keys);
      await ensureAttributes(deps.vaultDir);
      await commitLocal();
      await clearKept(); // only now that what they brought back is committed (D105)
      return problem;
    });

  async function fetchRemote(): Promise<string | null> {
    vaultUrl = await remoteUrlOf(repo);
    await assertPrivate(vaultUrl, gh);
    const r = await repo.run(["fetch", "--no-tags", "--no-recurse-submodules", REMOTE_NAME, `refs/heads/${VAULT_BRANCH}`]);
    if (r.code !== 0) {
      if (/couldn't find remote ref/i.test(r.stderr)) return null; // nothing pushed yet: the first push creates the branch
      throw new Stop(classifyFailure(r.stderr));
    }
    return (await runLocal(repo, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
  }

  async function checkRemoteVault(remote: string, keys: Keys): Promise<void> {
    const size = await repo.run(["cat-file", "-s", `${remote}:vault.json`]); // the size first: the file is the remote's to make as big as it likes (F2)
    if (size.code !== 0 || !(Number(size.stdout.trim()) <= MAX_VAULT_JSON_BYTES)) throw new Stop("corrupt");
    const r = await repo.run(["show", `${remote}:vault.json`]);
    let vaultId: unknown;
    try {
      vaultId = (JSON.parse(r.stdout) as { vaultId?: unknown }).vaultId;
    } catch {
      throw new Stop("corrupt");
    }
    if (r.code !== 0 || vaultId !== keys.vaultId) throw new Stop("corrupt"); // S6: another vault is not ours to write
  }

  // Local data is committed first; then the remote head becomes the second parent of a merge commit (S14) whose
  // records are the merged ones. Returns the commit to push and what was wrong on the way.
  const mergeRemote = (keys: Keys, remote: string | null): Promise<{ head: string; problem: Problem | null; checked: number }> =>
    queued(keys, async () => {
      // After this the folder holds nothing HEAD lacks: what goes out below carries every local record (D76).
      const done = await commitLocal();
      if (done.parent !== undefined && (await changes(repo, known)).changed !== "") throw new Stop("stuck");
      const checked = Date.now(); // every record written before this is in what goes out (the queue holds writes back)
      const own: Problem | null = known.odd.length > 0 ? "corrupt" : null; // shown; the other records still go (M4)
      const local = done.head;
      if (local === null) throw new Stop("stuck"); // no commit at all: nothing to push or merge into
      if (remote === null) return { head: local, problem: own, checked };
      const seen = current.lastSeenRemote;
      if (seen !== null && seen !== remote && !(await isAncestor(repo, seen, remote))) throw new Stop("rollback"); // before anything else: a rewound remote is also "behind"
      const onRemote = made !== null && made.head === local && made.parent === remote; // made here on top of it: one git less (D67)
      if (remote === local || onRemote || (await isAncestor(repo, remote, local))) return { head: local, problem: own, checked };
      await checkRemoteVault(remote, keys);
      const base = (await repo.run(["merge-base", local, remote])).stdout.trim();
      if (base === "") throw new Stop("corrupt"); // histories with nothing in common
      const merged = await mergeRecords(keys, local, remote, base);
      const problem = worse(own, merged.problem);
      known = await knownOnDisk(deps.vaultDir); // the merge wrote records
      await stageAll(repo, known, known.records);
      await untrackUnknown(repo); // the tree is the local one: what an old clone tracked must not make it differ (D80)
      const tree = await writeTree(repo);
      await assertPlanned(tree, merged.planned);
      // Only behind, and the checked records add up to exactly the remote tree: take the remote commit itself and push
      // nothing, so idle devices make no commits. Anything left out or kept (S2, S3) needs the merge commit (D76).
      if (base === local && problem === null && tree === (await runLocal(repo, ["rev-parse", "--verify", `${remote}^{tree}`])).trim()) {
        await moveHead(repo, remote, local);
        return { head: remote, problem, checked: Date.now() }; // the merge itself wrote records
      }
      const head = await commitTree(repo, tree, [local, remote]);
      await moveHead(repo, head, local);
      return { head, problem, checked: Date.now() }; // the merge itself wrote records
    });

  // Pushed without force, then read back: the remote must hold exactly what was pushed.
  async function pushHead(head: string): Promise<"ok" | "again"> {
    const r = await repo.run(["push", REMOTE_NAME, `${head}:refs/heads/${VAULT_BRANCH}`]);
    if (r.code !== 0) {
      if (/rejected|non-fast-forward|fetch first|stale info/i.test(r.stderr)) return "again";
      throw new Stop(classifyFailure(r.stderr));
    }
    const listed = await must(repo, ["ls-remote", REMOTE_NAME, `refs/heads/${VAULT_BRANCH}`]);
    return listed.split(/\s/)[0] === head ? "ok" : "again";
  }

  function pushAppAlong(): void {
    if (closed || deps.appCheckout === undefined) return;
    const job = (async () => {
      const checkout = await deps.appCheckout?.().catch(() => null);
      if (checkout && !closed) await pushApp(checkout).catch((err: unknown) => log(`app not pushed: ${err instanceof KeyrefError ? `${err.code}: ${err.message}` : "internal"}`));
    })().finally(() => void background.delete(job));
    background.add(job);
  }

  async function cycle(keys: Keys): Promise<SyncState> {
    let problem: Problem | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      live();
      problem = worse(problem, await prepareLocal(keys));
      live();
      const remote = await fetchRemote();
      live();
      const merged = await mergeRemote(keys, remote);
      problem = worse(problem, merged.problem);
      live();
      if (merged.head === remote || (await pushHead(merged.head)) === "ok") {
        sentUpTo = merged.checked;
        refusedRuns = 0;
        const state = await publish({ status: "synced", lastSyncedAt: new Date(deps.now()).toISOString(), lastSeenRemote: merged.head, problem });
        pushAppAlong(); // a slow app push must not hold up the answer about the vault
        return state;
      }
    }
    refusedRuns++; // somebody keeps pushing, or the remote refuses every push; the next run goes on
    return failure(refusedRuns >= REFUSED_RUNS_SHOWN ? "stuck" : null);
  }

  // One run. Null: nothing to do (locked, or no repository yet).
  async function once(): Promise<SyncState | null> {
    await loaded;
    const keys = deps.keys();
    if (closed || keys === null || !existsSync(join(deps.vaultDir, ".git"))) return null;
    try {
      return await cycle(keys);
    } catch (err) {
      if (err instanceof Closed) return null;
      if (err instanceof Stop) {
        if (err.note !== null && current.problem !== err.problem) log(err.note); // once per change, not at every poll
        return err.problem === null && deps.keys() === null ? null : failure(err.problem);
      }
      log(`sync failed: ${err instanceof KeyrefError ? err.code : "internal"}`);
      return failure(err instanceof KeyrefError && err.code === "integrity" ? "corrupt" : "stuck"); // not offline: nothing says the network failed (D76)
    }
  }

  // Calls while a run is going ask for one more run after it: a write made after the run began is then sent too.
  const syncNow = (): Promise<SyncState> => {
    if (closed) return Promise.resolve(current);
    if (running !== null) {
      again = true;
      return running;
    }
    const run = (async () => {
      let state = current;
      try {
        do {
          again = false;
          state = (await once()) ?? current;
        } while (again);
      } finally {
        running = null;
      }
      return state;
    })();
    running = run;
    return run;
  };

  // D66: never push to a repository the vault does not live in. Returns the app folder's URL. K1 and K3 hold here too.
  async function sameRemoteUrl(app: Repo): Promise<string> {
    const theirs = await readRemoteAddress(app.run);
    if (!theirs.ok) {
      throw new KeyrefError("git", `pushing the app failed: ${theirs.why === "credentials" ? CREDENTIALS_NOTE : theirs.why === "ambiguous" ? AMBIGUOUS_NOTE : "its remote cannot be read"}`);
    }
    const ours = vaultUrl ?? (await repo.run(["remote", "get-url", REMOTE_NAME])).stdout;
    if (!sameRepo(theirs.url, ours)) {
      throw new KeyrefError("git", "pushing the app failed: its folder belongs to another repository than the vault");
    }
    return theirs.url;
  }

  async function pushApp(checkout: string): Promise<void> {
    const app: Repo = { run: (args) => deps.git(args, { cwd: checkout }) };
    try {
      if ((await app.run(["rev-parse", "-q", "--verify", "refs/heads/main"])).code !== 0) return;
      await assertPrivate(await sameRemoteUrl(app), gh);
      const r = await app.run(["push", REMOTE_NAME, "refs/heads/main:refs/heads/main"]);
      if (r.code !== 0) throw new Stop(/rejected|non-fast-forward|fetch first/i.test(r.stderr) ? null : classifyFailure(r.stderr));
    } catch (err) {
      if (!(err instanceof Stop)) throw err;
      throw new KeyrefError("git", `pushing the app failed${err.problem === null ? "" : ` (${err.problem})`}`);
    }
  }

  // After this resolves no git command of this module is running or will start. A run in progress ends at its next step.
  async function close(): Promise<void> {
    closed = true;
    await running?.catch(() => {});
    await Promise.allSettled([...background]);
  }

  function startPolling(): () => void {
    let stopped = false;
    let handle: unknown;
    let failures = 0;
    const delay = (): number => (failures === 0 ? POLL_MS : Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MAX_MS));
    const schedule = (): void => void (handle = timers.setTimeout(() => void tick(), delay()));
    const tick = async (): Promise<void> => {
      if (stopped) return;
      const before = current;
      const state = await syncNow();
      failures = state.status === "synced" || state === before ? 0 : failures + 1;
      if (!stopped) schedule();
    };
    schedule();
    return () => {
      stopped = true;
      timers.clearTimeout(handle);
    };
  }

  return { state: shown, syncNow, startPolling, pushApp, close };
}

export function createDaemonSync(core: Core, home: string): Sync {
  return createSync({
    vaultDir: join(home, "vault"),
    git: runGit,
    core,
    keys: () => core.keys(),
    ...stateFile(home),
    appCheckout: appCheckoutFrom(home),
    now: () => Date.now(),
    log: (line) => void process.stderr.write(`keyref: ${line}\n`),
  });
}
