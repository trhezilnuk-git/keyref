// Getting keys back from a backup file (design 5.9): the preview, applying it to a vault that is in use, and a computer that has
// no vault yet. The merge itself is the sync's (mergeFrom); what goes wrong in the middle is undone (src/restore-undo.ts).
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, join } from "node:path";
import { BackupFailure, isNoSpace, NO_SPACE_RE, noSpace, openBackupFile, removeTemps, tempPath, VAULT_REF, writeBackupFile, type BackupHeader, type Reader } from "./backup-file";
import { backupFolders, cleanPath, externalDisks, findBackups, freeBytesOf, ownerOf, stamp, type FoundBackup, type Place } from "./backup-folder";
import type { Core } from "./core";
import { deriveKeys, parseInitialKey, type Keys } from "./crypto";
import { KeyrefError } from "./errors";
import { createLocalGit, type GitRunner } from "./git-tools";
import { RESTORE_REFS, noteOthers, removeMarker, removeRefs, undoRestore, writeMarker, type Recovered } from "./restore-undo";
import { deviceExists, readBackup, readDevice } from "./state-files";
import { openRecordText, readAll } from "./store";
import type { RestorePlan, Sync } from "./sync";
import type { Problem } from "./sync-records";
import { MAX_VAULT_JSON_BYTES, readTree } from "./sync-tree";

export type { Recovered };
const TEMP_PREFIX = ".restore-";
const TOKEN_TTL_MS = 10 * 60_000;
const SPACE_FACTOR = 3; // the kept copy, the objects of the backup, and the records written again
const KEPT_DIR = "restore-kept";
const KEPT_RE = /^before-\d{8}-\d{6}Z\.krbak$/;
const KEEP = 3;

export type Relation = "same" | "older" | "newer" | "diverged"; // the backup against this computer
// Refs, never values. same: how many stay as they are.
export type Preview = {
  token: string;
  createdAt: string;
  relation: Relation;
  add: string[];
  change: string[];
  conflict: string[];
  deletedHere: { ref: string; deletedAt: string }[];
  remove: string[];
  same: number;
};
// problem: some keys of the backup could not be taken over (a record that cannot be read, or an old one that came back).
export type Applied = { keptAt: string; added: number; changed: number; conflicts: number; revived: number; removed: number; problem: Problem | null };
export type EmptyPreview = { token: string; createdAt: string; keys: number; unreadable: number };

export type RestorePort = {
  // Needs no keys. The caller is in the write queue, so it must never queue anything itself.
  recover(): Promise<Recovered>;
  recovered(): "undone" | "finished" | null; // what recover() did about a restore that was cut, since the daemon started
  applying(): boolean; // a restore is running now: its marker on the disk is not one that was cut
  // Drops every preview and its temporary copy: on locking and when the daemon ends.
  forget(): Promise<void>;
  files(): Promise<FoundBackup[]>;
  preview(path: string): Promise<Preview>;
  apply(token: string, revive: readonly string[]): Promise<Applied>;
  previewEmpty(path: string, initialKey: string): Promise<EmptyPreview>;
  applyEmpty(token: string, initialKey: string, password: string): Promise<void>;
};

export type RestoreDeps = {
  home: string;
  vaultDir: string;
  git: GitRunner;
  core: Pick<Core, "enqueue" | "keys" | "syncNow" | "setup">;
  sync: () => Pick<Sync, "commitPending" | "planFrom" | "mergeFrom"> | null; // made after this one
  now(): number;
  freeBytes(): Promise<number | null>; // on the disk of the data folder
  places(): Promise<readonly Place[]>;
  log(line: string): void; // codes only
};

type Checked = { dir: string; bundle: string; header: BackupHeader; bytes: number };
type Waiting = Checked & { token: string; kind: "used" | "empty"; until: number; timer: ReturnType<typeof setTimeout> };

const locked = (): KeyrefError => new KeyrefError("locked", "keyref is locked");
const damaged = (): KeyrefError => new KeyrefError("integrity", "this backup file is damaged or was changed", { reason: "damaged" });

export function createRestore(deps: RestoreDeps): RestorePort {
  const { home, vaultDir, core } = deps;
  const live = new Set<string>(); // temporary folders in use
  let waiting: Waiting | null = null; // one at a time: another preview ends the one before
  let epoch = 0; // goes up when everything is forgotten
  let last: "undone" | "finished" | null = null;
  let applying = false;

  async function run(cwd: string, ...args: string[]): Promise<string> {
    const r = await deps.git(args, { cwd });
    if (r.code === 0) return r.stdout;
    throw NO_SPACE_RE.test(r.stderr) ? noSpace() : new KeyrefError("git", "git could not work with the backup");
  }

  async function drop(dir: string): Promise<void> {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); // what stays goes when the daemon starts again
    live.delete(dir);
  }
  function end(): Waiting | null {
    const was = waiting;
    waiting = null;
    if (was !== null) clearTimeout(was.timer);
    return was;
  }
  async function wait(checked: Checked, kind: Waiting["kind"]): Promise<string> {
    const before = end();
    const token = randomBytes(32).toString("hex");
    const timer = setTimeout(() => void (waiting?.token === token && end() !== null && drop(checked.dir)), TOKEN_TTL_MS);
    timer.unref();
    waiting = { ...checked, token, kind, until: deps.now() + TOKEN_TTL_MS, timer };
    if (before !== null) await drop(before.dir);
    return token;
  }
  async function find(token: string, kind: Waiting["kind"]): Promise<Waiting> {
    if (waiting !== null && deps.now() > waiting.until) await drop((end() as Waiting).dir);
    if (waiting === null || waiting.kind !== kind || waiting.token !== token) throw new KeyrefError("not_found", "this preview is over: choose the file again", { reason: "preview-over" });
    const free = await deps.freeBytes();
    if (free !== null && free < waiting.bytes * SPACE_FACTOR) throw noSpace(); // the preview stays: there may be room in a moment
    return waiting;
  }

  // From a file on this computer, through a runner that knows no network. The commit is then used by the number that was signed;
  // FETCH_HEAD belongs to the sync and is neither written nor read.
  async function bring(cwd: string, { bundle, header, dir }: Checked): Promise<void> {
    const ref = `${RESTORE_REFS}${basename(dir).slice(TEMP_PREFIX.length)}`;
    await run(cwd, "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", bundle, `${VAULT_REF}:${ref}`);
    if ((await run(cwd, "rev-parse", "--verify", ref)).trim() !== header.head) throw damaged();
  }

  // Checks 1 to 9 of the design. The bundle is opened in a folder of its own first, so git has read all of it before the vault does.
  async function checkFile<T>(path: string, reader: Reader, look: (repo: string, header: BackupHeader) => Promise<T>): Promise<Checked & { seen: T }> {
    const file = cleanPath(path);
    const dir = tempPath(home, TEMP_PREFIX);
    const began = epoch;
    live.add(dir);
    try {
      await fsp.mkdir(dir, { mode: 0o700 });
      const bundle = join(dir, "vault.bundle");
      const checked: Checked = { dir, bundle, ...(await openBackupFile(file, reader, bundle)) };
      const repo = join(dir, "check.git");
      await fsp.mkdir(repo);
      await run(repo, "init", "--bare", "--quiet");
      const seen = await readCommit(repo, checked).then(() => look(repo, checked.header));
      await fsp.rm(repo, { recursive: true, force: true });
      return { ...checked, seen };
    } catch (err) {
      await drop(dir);
      if (epoch !== began) throw locked(); // forgotten meanwhile: the folder went away under it
      throw isNoSpace(err) ? noSpace() : err;
    }
  }
  async function readCommit(repo: string, checked: Checked): Promise<void> {
    const { head, vaultId } = checked.header;
    try {
      await bring(repo, checked);
      if (!(Number(await run(repo, "cat-file", "-s", `${head}:vault.json`)) <= MAX_VAULT_JSON_BYTES)) throw damaged();
      const file = JSON.parse(await run(repo, "cat-file", "blob", `${head}:vault.json`)) as { vaultId?: unknown } | null;
      if (file?.vaultId !== vaultId) throw damaged();
      await readTree({ run: (args, opts) => deps.git(args, { cwd: repo, ...opts }) }, head);
    } catch (err) {
      throw err instanceof KeyrefError && err.reason === "no-space" ? err : damaged();
    }
  }

  const vaultSync = (): NonNullable<ReturnType<RestoreDeps["sync"]>> => {
    const sync = deps.sync();
    if (sync === null) throw new KeyrefError("unavailable", "the vault is not ready yet");
    return sync;
  };
  // Brings the commits of the backup into the vault repository for as long as the work goes on. In the write queue.
  async function withBackup<T>(checked: Checked, work: () => Promise<T>): Promise<T> {
    try {
      await bring(vaultDir, checked);
      return await work();
    } finally {
      await removeRefs({ vaultDir, git: deps.git }).catch(() => {}); // recover() removes what stays
    }
  }

  async function relationTo(local: string, head: string): Promise<Relation> {
    if (local === head) return "same";
    const base = (await deps.git(["merge-base", local, head], { cwd: vaultDir })).stdout.trim();
    return base === head ? "older" : base === local ? "newer" : "diverged";
  }

  async function preview(path: string): Promise<Preview> {
    const keys = core.keys();
    if (keys === null) throw locked();
    const began = epoch;
    const checked = await checkFile(path, { vaultId: keys.vaultId, keysFor: () => keys }, async () => null).catch((err: unknown) => {
      throw core.keys() === keys ? err : locked(); // the keys were wiped while they were in use here
    });
    try {
      return await core.enqueue(async () => {
        if (core.keys() !== keys || epoch !== began) throw locked();
        const sync = vaultSync();
        const local = await sync.commitPending();
        const { head, createdAt } = checked.header;
        const { plan, relation } = await withBackup(checked, async () => ({ plan: await sync.planFrom(head), relation: await relationTo(local, head) }));
        const deletedAt = new Map((await readAll(vaultDir, keys)).secrets.map((s) => [s.ref, s.updatedAt]));
        const { add, change, conflict, remove, same } = plan;
        const deletedHere = plan.deletedHere.map((ref) => ({ ref, deletedAt: deletedAt.get(ref) ?? "" }));
        return { token: await wait(checked, "used"), createdAt, relation, add, change, conflict, deletedHere, remove, same: same.length };
      });
    } catch (err) {
      await drop(checked.dir);
      throw err;
    }
  }

  // The vault as it is before anything is changed, in the same format: it can be restored from like any other backup.
  async function keep(keys: Keys, head: string): Promise<string> {
    const dir = join(home, KEPT_DIR);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    let ms = deps.now();
    while (existsSync(join(dir, `before-${stamp(new Date(ms))}.krbak`))) ms += 1000;
    const at = new Date(ms);
    const name = `before-${stamp(at)}.krbak`;
    await writeBackupFile({ git: deps.git, home, vaultDir, keys, head, at, target: join(dir, name) });
    const old = (await fsp.readdir(dir)).filter((n) => KEPT_RE.test(n) && n !== name).sort().reverse().slice(KEEP - 1);
    await Promise.all(old.map((n) => fsp.rm(join(dir, n), { force: true })));
    return join(dir, name);
  }

  const undo = (): Promise<Recovered> => undoRestore({ home, vaultDir, git: deps.git, log: deps.log });

  // Steps 3 to 8 of the design, in one job of the write queue. Until the marker is written nothing in the vault has changed.
  async function applyNow(checked: Checked, keys: Keys, revive: readonly string[]): Promise<Applied> {
    const sync = vaultSync();
    const { head } = checked.header;
    const headBefore = await sync.commitPending();
    const notKept = (err: unknown): never => {
      throw err instanceof BackupFailure && err.why === "no-space" ? noSpace() : new KeyrefError("unavailable", "the vault of now could not be kept, so nothing was restored", { cause: err, reason: "not-kept" });
    };
    const keptAt = await keep(keys, headBefore).catch(notKept);
    return withBackup(checked, async () => {
      const plan: RestorePlan = await sync.planFrom(head);
      const others = await noteOthers({ vaultDir, git: deps.git }).catch(notKept);
      await writeMarker(home, { headBefore, backupHead: head, startedAt: new Date(deps.now()).toISOString(), others });
      let problem: Problem | null = null;
      try {
        ({ problem } = await sync.mergeFrom(head, { revive, keepLocalDeletes: true, from: headBefore }));
      } catch (err) {
        const result = await undo().catch((): Recovered => "pending");
        if (result === "pending") throw new KeyrefError("unavailable", "the restore failed and is not undone yet: nothing is saved until it is", { cause: err, reason: "restore-pending" });
        if (result !== "finished") throw new KeyrefError("unavailable", "the restore failed: nothing was changed", { cause: err, reason: "restore-undone" });
      }
      await removeMarker(home).catch(() => deps.log("the marker of a finished restore was not removed")); // the next write removes it
      const asked = new Set(revive);
      const revived = plan.deletedHere.filter((ref) => asked.has(ref)).length;
      return { keptAt, added: plan.add.length, changed: plan.change.length, conflicts: plan.conflict.length, revived, removed: plan.remove.length, problem };
    });
  }

  async function apply(token: string, revive: readonly string[]): Promise<Applied> {
    const done = await core.enqueue(async () => {
      const keys = core.keys();
      if (keys === null) throw locked();
      const checked = await find(token, "used");
      end();
      applying = true;
      return applyNow(checked, keys, revive).finally(() => {
        applying = false;
        return drop(checked.dir);
      });
    });
    void core.syncNow(); // sends the result when a repository is connected
    return done;
  }

  // ---- a computer without a vault ----

  const assertEmpty = (): void => {
    if (deviceExists(home)) throw new KeyrefError("conflict", "this device is already set up");
  };

  async function countKeys(repo: string, head: string, keys: Keys): Promise<{ keys: number; unreadable: number }> {
    const { records } = await readTree({ run: (args, opts) => deps.git(args, { cwd: repo, ...opts }) }, head);
    const count = { keys: 0, unreadable: 0 };
    for (const [id, { hash }] of records) {
      const opened = openRecordText(await run(repo, "cat-file", "blob", hash), id, keys);
      if (opened === null) count.unreadable += 1;
      else if (!opened.secret.deleted) count.keys += 1;
    }
    return count;
  }

  async function previewEmpty(path: string, initialKey: string): Promise<EmptyPreview> {
    assertEmpty();
    const key = parseInitialKey(initialKey);
    let keys: Keys | null = null;
    try {
      const keysFor = (vaultId: string): Keys => (keys = deriveKeys(key, vaultId));
      const { seen, ...checked } = await checkFile(path, { vaultId: null, keysFor }, (repo, { head, vaultId }) => countKeys(repo, head, keys ?? keysFor(vaultId)));
      return { token: await wait(checked, "empty"), createdAt: checked.header.createdAt, ...seen };
    } finally {
      const made = keys as Keys | null;
      for (const buffer of [key, made?.record, made?.id]) buffer?.fill(0);
    }
  }

  async function applyEmpty(token: string, initialKey: string, password: string): Promise<void> {
    assertEmpty();
    const checked = await find(token, "empty");
    await core.setup.setupFromBundle(checked.bundle, initialKey, password); // it queues itself; a wrong password leaves the preview for another try
    if (waiting?.token === token) end();
    await drop(checked.dir);
  }

  return {
    async recover() {
      const result = await undo();
      if (result === "undone" || result === "finished") last = result;
      if (result === "pending") return result;
      await removeRefs({ vaultDir, git: deps.git });
      await removeTemps(home, TEMP_PREFIX, live);
      return result;
    },
    recovered: () => last,
    applying: () => applying,
    async forget() {
      epoch += 1;
      end();
      await removeTemps(home, TEMP_PREFIX);
      live.clear();
    },
    async files() {
      const [device, folder, places] = [await readDevice(home), await readBackup(home).catch(() => null), await deps.places()];
      const dirs = [...backupFolders(places), ...(folder === null ? [] : [{ dir: folder.dir, disk: null }])];
      return findBackups(dirs, device === null ? null : ownerOf(device.vaultId, device.deviceId));
    },
    preview,
    apply,
    previewEmpty,
    applyEmpty,
  };
}

export const createDaemonRestore = (core: Core, home: string, sync: RestoreDeps["sync"]): RestorePort =>
  createRestore({
    home,
    vaultDir: join(home, "vault"),
    git: createLocalGit(),
    core,
    sync,
    now: () => Date.now(),
    freeBytes: () => freeBytesOf(home),
    places: () => externalDisks(),
    log: (line) => void process.stderr.write(`keyref: ${line}\n`),
  });
