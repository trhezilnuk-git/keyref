// Git synchronisation of the vault branch (design §6.4, S2, S3, S14). Everything the remote branch holds is untrusted
// input: it is only read through `git cat-file`, checked, authenticated and merged record by record.
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Core, SyncPort } from "./core";
import type { Keys } from "./crypto";
import { KeyrefError } from "./errors";
import { classifyFailure, createLocalGit, type GitRunner } from "./git-tools";
import { atomicWrite } from "./platform";
import { SyncStateSchema } from "./protocol";
import { REMOTE_NAME } from "./remote-address";
import { Refused, type GateReason, type RepoGate } from "./repo-gate";
import { openRecordText, writeRecord, writeRecordText } from "./store";
import { groupOf, planKept, planRecord, planRestore, type Plan, type PlanInput, type Problem, type RestoreGroup, type Side } from "./sync-records";
import { clearStaleLocks, removeStaleTemps } from "./sync-recover";
import { NAME_FILE_RE, deviceNameOnDisk, deviceNamePath, openDeviceName } from "./device-name";
import { MAX_NAME_BYTES, nameEntries, nameToWrite, restoreDue } from "./sync-names";
import { MAX_VAULT_JSON_BYTES, readTree, TreeReadError, VAULT_BRANCH, type RecordEntry, type Repo, type Tree } from "./sync-tree";
import type { SyncState } from "./types";

export type { GitRunner };
export { MAX_VAULT_JSON_BYTES, VAULT_BRANCH };
export * from "./remote-address"; // src/setup.ts takes them from here
export const VAULT_ATTRIBUTES = "* -text -ident -filter -eol -working-tree-encoding\n"; // bytes of a record are never converted or expanded (K2)
export const POLL_MS = 60_000;
export const RETRY_FIRST_MS = 5_000;
export const RETRY_MAX_MS = 300_000;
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
  git: GitRunner; // no network: every command that needs one goes through the gate
  gate: Pick<RepoGate, "status" | "pass" | "run">;
  core: Pick<Core, "enqueue">;
  keys(): Keys | null;
  readState(): Promise<SyncState>;
  writeState(state: SyncState): Promise<void>;
  now(): number;
  timers?: Timers;
  log?: (line: string) => void; // codes only, never values
};
export type Sync = SyncPort & {
  // The repository was changed or switched off: the last commit seen there is dropped, and a run that is going saves nothing.
  forgetSeen(): Promise<void>;
  // For a restore (src/restore.ts). These run in the write queue of the caller and never queue anything themselves. No network,
  // no FETCH_HEAD, no lastSeenRemote: a backup is no remote. A failure leaves what was written to restore.recover().
  commitPending(): Promise<string>; // the folder as it is becomes HEAD
  planFrom(commit: string): Promise<RestorePlan>; // against HEAD; writes nothing
  // from: the answer of commitPending. With it no other commit is made first, so the way back finds the head it knows.
  mergeFrom(commit: string, opts: { revive: readonly string[]; keepLocalDeletes: true; from?: string }): Promise<{ head: string; problem: Problem | null }>;
  close(): Promise<void>;
};

export type RestorePlan = Record<RestoreGroup, string[]>; // refs, sorted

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
// S08-2 A: the sealed computer names. An older version does not know this path: it drops the files from its tree at its
// next merge. The records are never touched by that, so no value is lost; the names are put back from the disk copy.
const HEX = "[0-9a-f]";
const DEVICE_FILES = `:(glob)devices/${HEX.repeat(8)}-${HEX.repeat(4)}-${HEX.repeat(4)}-${HEX.repeat(4)}-${HEX.repeat(12)}.json`;
const KNOWN_FILES = [":(literal)vault.json", ":(literal).gitattributes", RECORD_FILES, DEVICE_FILES];
const UNKNOWN_FILES = [".", ...KNOWN_FILES.map((p) => p.replace(":(", ":(exclude,"))];

// What the folder holds under the known names. `odd`: known names that are not plain files (a link would go out as the
// path it points to, a folder as its contents); they stay out of every commit, so the index and the remote keep the
// record as HEAD has it (M4). `records`: a plain record file is there; without one the record pathspec matches nothing
// and `git add` would refuse the whole command (M5).
// `names`: a plain name file is there (same reason as `records`). `held`: name files left out of this commit on purpose.
type Known = { odd: string[]; records: boolean; names: boolean; held: string[] };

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
  let names = false;
  for (const entry of await fsp.readdir(join(dir, "devices"), { withFileTypes: true }).catch(() => [])) {
    if (!NAME_FILE_RE.test(entry.name)) continue;
    if (entry.isFile()) names = true;
    else odd.push(`devices/${entry.name}`);
  }
  return { odd, records, names, held: [] };
}
const leftOut = (known: Known): string[] => [...known.odd, ...known.held].map((p) => `:(exclude,literal)${p}`);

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
// `names`: also stage devices/. git add stops with "pathspec did not match" when every name file is left out (held) and none is
// in the index, so the name pattern goes in only when something besides the held files matches it (security review H1 found it).
async function stageAll(repo: Repo, known: Known, records: boolean, names: boolean): Promise<string> {
  const withNames = names && (await runLocal(repo, ["ls-files", "--cached", "--others", "--", DEVICE_FILES, ...leftOut(known)])).trim() !== "";
  return runLocal(repo, ["add", "--all", "--force", "--", ":(literal)vault.json", ":(literal).gitattributes", ...(records ? [RECORD_FILES] : []), ...(withNames ? [DEVICE_FILES] : []), ...leftOut(known)]);
}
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
  await stageAll(repo, known, known.records || changed.includes("records/"), known.names || changed.includes("devices/"));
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

// What the screen's state file says for a refusal of the gate; the exact reason is in the gate's own status.
function problemOf(reason: string): SyncState["problem"] {
  if (reason === "public") return "public-repo";
  return (["offline", "bad-answer", "git-blocked"] satisfies GateReason[] as string[]).includes(reason) ? "offline" : "auth";
}
// Trouble that ends by itself is tried again soon; for these a person or GitHub has to change something first.
const SOON: readonly (GateReason | null)[] = [null, "offline", "bad-answer", "git-blocked", "no-gh", "signed-out", "no-access"] satisfies (GateReason | null)[];

const worse = (a: Problem | null, b: Problem | null): Problem | null => (a === "rollback" || b === "rollback" ? "rollback" : (a ?? b));

export function createSync(deps: SyncDeps): Sync {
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
  let refusedState: SyncState | null = null; // the state that a refusal of the gate left
  const shown = (): SyncState => {
    // The gate passed since: its refusal is over, and what the next run finds is not known yet. Only the screen's word; every run asks the gate itself.
    if (current === refusedState && deps.gate.status().mode === "on") return Object.freeze({ ...current, problem: null });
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
  let known: Known = { odd: [], records: false, names: false, held: [] }; // as the last commit saw the folder
  // S08-2 A4: name files an older version dropped from the remote. Putting them back would start a push by itself, so
  // they stay out of commits (path -> the text that was held) until another change goes out, one is edited, or a day
  // has passed since the last time they were put back.
  let held: ReadonlyMap<string, string> = new Map();
  // Starts at "just now": a restart must not allow a second restore inside the same day.
  let lastRestoreAt: number | null = deps.now();
  let made: { head: string; parent: string } | null = null; // the last commit made here and the one it was made on
  const nameTexts = async (): Promise<Map<string, string>> => {
    const texts = new Map<string, string>();
    for (const name of await fsp.readdir(join(deps.vaultDir, "devices")).catch(() => [] as string[])) {
      const id = NAME_FILE_RE.exec(name)?.[1];
      const text = id === undefined ? null : await fsp.readFile(join(deps.vaultDir, "devices", name), "utf8").catch(() => null);
      if (id !== undefined && text !== null) texts.set(deviceNamePath(id), text);
    }
    return texts;
  };
  // The folder as the next commit sees it. Held names stay out only while nothing else is going out, they are the same
  // files that were held, and the day has not passed.
  const folderToCommit = async (): Promise<{ known: Known; released: boolean }> => {
    const seen = await knownOnDisk(deps.vaultDir);
    if (held.size === 0) return { known: seen, released: false };
    const texts = await nameTexts();
    // Only the held files are compared. Another name file on the disk is either the same as in HEAD (then it is no change, and
    // changes() below sees it) or different (then changes() sees that); neither may release the held ones (security review H1).
    const same = [...held].every(([path, text]) => texts.get(path) === text);
    const aside: Known = { ...seen, held: [...held.keys()] };
    if (same && !restoreDue(lastRestoreAt, deps.now()) && (await changes(repo, aside)).changed === "") return { known: aside, released: false };
    held = new Map();
    return { known: seen, released: true };
  };
  const commitLocal = async (): Promise<{ head: string | null; parent?: string | null }> => {
    const folder = await folderToCommit();
    known = folder.known;
    const done = await commitWorktree(repo, known, !untracked);
    if (folder.released && done.parent !== undefined) lastRestoreAt = deps.now();
    if (done.parent === undefined) return done;
    untracked = true;
    made = done.head !== null && done.parent !== null ? { head: done.head, parent: done.parent } : null;
    return done;
  };
  let closed = false;
  let epoch = 0; // goes up when the repository changes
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
  async function mergeRecords(
    keys: Keys,
    local: string,
    remote: string,
    base: string,
    decide: (input: PlanInput) => Plan = planRecord,
  ): Promise<{ problem: Problem | null; planned: Map<string, readonly string[]> }> {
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
      const plan = decide({ base: base === "bad" ? null : base, ...sides }); // an unreadable base only means there is nothing to compare with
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

  async function prepare(keys: Keys): Promise<Problem | null> {
    await removeStaleTemps(deps.vaultDir);
    if (!(await clearStaleLocks(deps.vaultDir))) throw new Stop("stuck"); // a git may still be working in the folder
    await undoOpenMerge();
    const problem = await restoreKept(keys);
    await ensureAttributes(deps.vaultDir);
    await commitLocal();
    await clearKept(); // only now that what they brought back is committed (D105)
    return problem;
  }
  const prepareLocal = (keys: Keys): Promise<Problem | null> => queued(keys, () => prepare(keys));

  async function fetchRemote(): Promise<string | null> {
    const r = await deps.gate.run(await deps.gate.pass("fetch"), deps.vaultDir, ["fetch", "--no-tags", "--no-recurse-submodules", REMOTE_NAME, `refs/heads/${VAULT_BRANCH}`]);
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

  // The name files of the remote go into the folder when they open with this key and are newer than the ones here (a
  // missing file is not a deletion, and a file that does not open is not taken). Returns the paths of the names that
  // this device holds and the remote lacks, when this device is only behind (an older version dropped them).
  async function mergeNames(keys: Keys, local: string, remote: string, onlyBehind: boolean): Promise<string[]> {
    const theirs = await nameEntries(repo, remote);
    for (const [path, entry] of theirs) {
      const blob = await repo.run(["cat-file", "blob", entry.hash], { maxOutputBytes: MAX_NAME_BYTES });
      if (blob.code !== 0) continue;
      const mine = await fsp.readFile(deviceNameOnDisk(deps.vaultDir, entry.id), "utf8").catch(() => null);
      const text = nameToWrite(mine, blob.stdout, entry.id, keys, deps.now());
      if (text === null) {
        if (mine !== blob.stdout && openDeviceName(blob.stdout, keys, path, entry.id, deps.now()) === null) log(`name ${entry.id.slice(0, 8)} not taken`);
        continue;
      }
      await fsp.mkdir(join(deps.vaultDir, "devices"), { recursive: true, mode: 0o700 });
      await atomicWrite(deviceNameOnDisk(deps.vaultDir, entry.id), text);
    }
    if (!onlyBehind) return [];
    const mine = await nameEntries(repo, local);
    return [...mine.keys()].filter((path) => !theirs.has(path));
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
      const gone = await mergeNames(keys, local, remote, base === local); // S08-2 A: names the remote has; the ones it lost
      known = await knownOnDisk(deps.vaultDir); // the merge wrote records
      // Only behind, and only the names are missing from the remote (an older version dropped them): leave them out of this
      // tree. If it then equals the remote tree, no push is started just to put them back (S08-2 A4).
      const aside = restoreDue(lastRestoreAt, deps.now()) ? [] : [...new Set([...gone, ...held.keys()])];
      if (aside.length > 0) {
        await stageAll(repo, { ...known, held: aside }, known.records, known.names);
        await runLocal(repo, ["rm", "--cached", "-f", "-q", "--ignore-unmatch", "--", ...aside.map((p) => `:(literal)${p}`)]);
      } else await stageAll(repo, known, known.records, known.names);
      await untrackUnknown(repo); // the tree is the local one: what an old clone tracked must not make it differ (D80)
      let tree = await writeTree(repo);
      await assertPlanned(tree, merged.planned);
      const remoteTree = (await runLocal(repo, ["rev-parse", "--verify", `${remote}^{tree}`])).trim();
      // Only behind, and the checked records add up to exactly the remote tree: take the remote commit itself and push
      // nothing, so idle devices make no commits. Anything left out or kept (S2, S3) needs the merge commit (D76).
      if (base === local && problem === null && tree === remoteTree) {
        held = new Map([...(await nameTexts())].filter(([path]) => aside.includes(path)));
        await moveHead(repo, remote, local);
        return { head: remote, problem, checked: Date.now() }; // the merge itself wrote records
      }
      if (aside.length > 0) {
        await stageAll(repo, known, known.records, known.names); // something else goes out: the names go along
        tree = await writeTree(repo);
      }
      if (aside.length > 0 || held.size > 0) lastRestoreAt = deps.now();
      held = new Map();
      const head = await commitTree(repo, tree, [local, remote]);
      await moveHead(repo, head, local);
      return { head, problem, checked: Date.now() }; // the merge itself wrote records
    });

  // ---- a restore ----

  async function forRestore<T>(work: (keys: Keys) => Promise<T>): Promise<T> {
    const keys = deps.keys();
    if (keys === null) throw new KeyrefError("locked", "keyref is locked");
    try {
      return await work(keys);
    } catch (err) {
      if (!(err instanceof Stop)) throw err;
      throw err.problem === "corrupt" ? new KeyrefError("integrity", "this backup does not belong to this vault") : new KeyrefError("git", "git could not work in the vault folder");
    }
  }

  // The commit both sides come from. Refused: a name in place of a number (FETCH_HEAD is the sync's), another vault, no common commit.
  async function commonBase(commit: string, local: string, keys: Keys): Promise<string> {
    if (!COMMIT_RE.test(commit)) throw new Stop("corrupt");
    await checkRemoteVault(commit, keys);
    const base = (await repo.run(["merge-base", local, commit])).stdout.trim();
    if (base === "") throw new Stop("corrupt");
    return base;
  }

  const planFrom = (commit: string): Promise<RestorePlan> =>
    forRestore(async (keys) => {
      const local = await headOf(repo);
      const base = await commonBase(commit, local, keys);
      const [lt, rt, bt] = [await treeOf(local), await treeOf(commit), await treeOf(base)];
      const plan: RestorePlan = { add: [], change: [], conflict: [], deletedHere: [], remove: [], same: [] };
      for (const id of new Set([...lt.records.keys(), ...rt.records.keys()])) {
        const from = await sideOf(bt.records.get(id), id, keys);
        const found = groupOf({ base: from === "bad" ? null : from, local: await sideOf(lt.records.get(id), id, keys), remote: await sideOf(rt.records.get(id), id, keys) });
        if (found !== null) plan[found.group].push(found.ref);
      }
      for (const refs of Object.values(plan)) refs.sort();
      return plan;
    });

  const mergeFrom: Sync["mergeFrom"] = (commit, { revive, from }) =>
    forRestore(async (keys) => {
      const local = from ?? (await commitLocal()).head;
      if (local === null) throw new Stop("stuck");
      const base = await commonBase(commit, local, keys);
      const [chosen, now] = [new Set(revive), new Date(deps.now()).toISOString()];
      const { problem, planned } = await mergeRecords(keys, local, commit, base, (input) => planRestore(input, chosen, now));
      await mergeNames(keys, local, commit, false);
      known = await knownOnDisk(deps.vaultDir);
      await stageAll(repo, known, known.records, known.names);
      await untrackUnknown(repo);
      const tree = await writeTree(repo);
      await assertPlanned(tree, planned);
      held = new Map();
      const treeIs = async (of: string): Promise<boolean> => (await runLocal(repo, ["rev-parse", "--verify", `${of}^{tree}`])).trim() === tree;
      if (base === commit && (await treeIs(local))) return { head: local, problem }; // an older backup, and nothing chosen from it
      const taken = base === local && problem === null && (await treeIs(commit)); // a newer backup: its commit as it is
      const head = taken ? commit : await commitTree(repo, tree, base === commit ? [local] : [local, commit]);
      await moveHead(repo, head, local);
      return { head, problem };
    });

  const commitPending = (): Promise<string> =>
    forRestore(async (keys) => {
      await prepare(keys);
      return headOf(repo);
    });

  // Pushed without force, then read back: the remote must hold exactly what was pushed.
  async function pushHead(head: string): Promise<"ok" | "again"> {
    const pass = await deps.gate.pass("push"); // asked again right before: the merge in between may have taken a while
    const r = await deps.gate.run(pass, deps.vaultDir, ["push", REMOTE_NAME, `${head}:refs/heads/${VAULT_BRANCH}`]);
    if (r.code !== 0) {
      if (/rejected|non-fast-forward|fetch first|stale info/i.test(r.stderr)) return "again";
      throw new Stop(classifyFailure(r.stderr));
    }
    const listed = await deps.gate.run(pass, deps.vaultDir, ["ls-remote", REMOTE_NAME, `refs/heads/${VAULT_BRANCH}`]);
    return listed.stdout.split(/\s/)[0] === head ? "ok" : "again";
  }

  // This computer only: committed, and nothing is asked or sent. Saved only when it says something new.
  const localOnly = (problem: Problem | null): Promise<SyncState> | SyncState =>
    current.status === "pending" && current.problem === problem ? current : failure(problem);

  async function cycle(keys: Keys, began: number): Promise<SyncState> {
    let problem: Problem | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      live();
      problem = worse(problem, await prepareLocal(keys));
      live();
      if (deps.gate.status().mode === "off") return localOnly(problem);
      const remote = await fetchRemote();
      live();
      const merged = await mergeRemote(keys, remote);
      problem = worse(problem, merged.problem);
      live();
      if (merged.head === remote || (await pushHead(merged.head)) === "ok") {
        if (epoch !== began) throw new Stop(null); // sent to the repository of before
        sentUpTo = merged.checked;
        refusedRuns = 0;
        return publish({ status: "synced", lastSyncedAt: new Date(deps.now()).toISOString(), lastSeenRemote: merged.head, problem });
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
    const began = epoch;
    try {
      return await cycle(keys, began);
    } catch (err) {
      if (err instanceof Closed) return null;
      if (err instanceof Refused) return epoch === began ? (refusedState = await failure(problemOf(err.reason))) : failure(null);
      if (err instanceof Stop) {
        if (err.note !== null && current.problem !== err.problem) log(err.note); // once per change, not at every poll
        return err.problem === null && deps.keys() === null ? null : failure(epoch === began ? err.problem : null);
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

  // After this resolves no git command of this module is running or will start. A run in progress ends at its next step.
  async function close(): Promise<void> {
    closed = true;
    await running?.catch(() => {});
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
      const gate = deps.gate.status();
      const settled = gate.mode === "off" || !SOON.includes(gate.reason);
      failures = settled || state.status === "synced" || state === before ? 0 : failures + 1;
      if (!stopped) schedule();
    };
    schedule();
    return () => {
      stopped = true;
      timers.clearTimeout(handle);
    };
  }

  async function forgetSeen(): Promise<void> {
    await loaded;
    epoch += 1;
    await publish({ ...current, status: "pending", lastSeenRemote: null, problem: null });
  }

  return { state: shown, syncNow, startPolling, forgetSeen, commitPending, planFrom, mergeFrom, close };
}

export function createDaemonSync(core: Core, home: string): Sync {
  return createSync({
    vaultDir: join(home, "vault"),
    git: createLocalGit(),
    gate: core.remote,
    core,
    keys: () => core.keys(),
    ...stateFile(home),
    now: () => Date.now(),
    log: (line) => void process.stderr.write(`keyref: ${line}\n`),
  });
}
