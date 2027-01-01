// The file backup (design 5.8): the folder a person chose, a backup now, the backups the daemon makes by itself, and how many are
// kept. A backup holds the vault as the last commit has it, sealed as it is; it is made in the write queue.
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BackupFailure, VAULT_REF, writeBackupFile, type BackupError } from "./backup-file";
import { backupName, backupPrefix, externalDisks, findBackups, isThatFolder, ownerOf, prepareFolder, type Owner, type Place } from "./backup-folder";
import { createLook, patient, sharesDrive, type Look, type LookedAt } from "./backup-place";
import type { Core } from "./core";
import { KeyrefError } from "./errors";
import { createLocalGit, type GitRunner } from "./git-tools";
import { readBackup, readDevice, removeBackup, restorePendingPath, writeBackup, type BackupFile } from "./state-files";
import type { Sync } from "./sync";

const TICK_MS = 10_000;
const QUIET_MS = 60_000; // after the last change
const LONGEST_WAIT_MS = 5 * 60_000; // after the first one, however many follow
const RETRY_MS = 10 * 60_000;
const DRIVE_RETRY_MS = 60_000; // after a question about the disk that got no answer, then twice as long each time
const DRIVE_RETRY_MAX_MS = 60 * 60_000;
const DRIVE_TRIES = 3; // without an answer: the disk cannot be checked, which the screen says (D187)
const KEEP = 5;
const CUT_WRITE_RE = /^\d{8}-\d{6}Z\.krbak\.[0-9a-f]{16}\.part$/; // what writeBackupFile leaves when the power goes

const LATE_MS = 15 * 60_000; // a change that waits longer than this is not "backed up soon" any more
const WAITS = { status: 2000, make: 30_000 }; // how long a disk may take to answer: the screen waits, a backup

// How it is now, not how it was after the last backup (D185). there, sameDisk, cloudPlace: src/backup-place.ts. lastBytes: null when
// the last file is not there. diskChecked: sameDisk false is an answer and no guess. diskUncheckable: asked often enough, and no answer. changed: a key is not in the last backup. late: and that for too long, whatever the reason.
export type BackupFolderView = Omit<BackupFile, "format" | "folderId" | "lastHead" | "lastBytes"> &
  Pick<Look, "there" | "cloudPlace"> & { diskChecked: boolean; diskUncheckable: boolean; lastBytes: number | null; changed: boolean; late: boolean };
export type BackupStatus = { folder: BackupFolderView | null; places: readonly Place[]; restorePending: boolean };
export type BackupPort = {
  // Begins the backups the daemon makes by itself; the answer ends them.
  start(): () => void;
  setFolder(path: string, acceptCloud: boolean): Promise<void>;
  off(): Promise<void>; // the files stay
  now(): Promise<{ file: string; at: string }>;
  status(): Promise<BackupStatus>;
};
export type BackupDeps = {
  home: string;
  vaultDir: string;
  userHome: string;
  git: GitRunner;
  core: Pick<Core, "enqueue" | "keys">;
  sync: () => Pick<Sync, "commitPending"> | null; // made after this one
  now(): number;
  places(): Promise<readonly Place[]>;
  look?(folder: LookedAt): Promise<Look>;
  sharesDrive?(dir: string): Promise<boolean | null>;
  waits?: typeof WAITS;
  log(line: string): void; // codes only
};

const codeOf = (err: unknown): string => (err instanceof KeyrefError ? (err.reason ?? err.code) : err instanceof BackupFailure ? err.why : "internal");

export function createBackup(deps: BackupDeps): BackupPort & { tick(): Promise<void> } {
  const iso = (): string => new Date(deps.now()).toISOString();
  // Since when the vault is another one than the last backup, as this daemon saw it; the days are in backup.json (pendingSince).
  let seen: { head: string; first: number; last: number } | null = null;
  let locked = true;
  let tooBig: string | null = null; // the commit that did not fit: the same one never will
  let driveDue: number | null = 0; // from when on to ask whether the folder is on another disk; null: asked since the start
  let unanswered = 0; // questions about this folder in a row
  const { look = createLook(deps), waits = WAITS } = deps;
  const askDrive = patient((dir) => deps.sharesDrive?.(dir) ?? sharesDrive({ dir, home: deps.home }));
  async function onOwnDrive(dir: string): Promise<boolean | null> {
    const sameDisk = await askDrive(dir, waits.make);
    driveDue = sameDisk === null ? deps.now() + Math.min(DRIVE_RETRY_MS * 2 ** unanswered, DRIVE_RETRY_MAX_MS) : null;
    unanswered = sameDisk === null ? unanswered + 1 : 0;
    return sameDisk;
  }
  const looks = patient((folder) => look(JSON.parse(folder) as LookedAt));
  const placesOf = patient(() => deps.places());
  const prepared = patient((choice) => {
    const { path, acceptCloud } = JSON.parse(choice) as { path: string; acceptCloud: boolean };
    return prepareFolder(path, { home: deps.home, userHome: deps.userHome, acceptCloud });
  });
  let lastPlaces: readonly Place[] = [];

  // No answer in time: not known. It is not asked in the write queue, so a disk that hangs holds no save.
  const lookNow = async ({ dir, folderId, sameDisk, lastFile, lastBytes }: BackupFile, limitMs: number): Promise<Look> =>
    (await looks(JSON.stringify({ dir, folderId, sameDisk, lastFile, lastBytes }), limitMs)) ?? { there: "unseen", sameDisk, cloudPlace: false, bytes: null };

  const isHere = ({ there }: Look): boolean => there === "file" || there === "no-file";

  // Is the folder that was chosen on another disk than the computer? This starts a program, so it is asked once after the start, as
  // soon as the disk is there, and with each backup, and never for a look at the state. Outside the write queue, as every look.
  async function checkDrive(folder: BackupFile): Promise<Look> {
    const seenNow = await lookNow(folder, waits.make);
    if (!isHere(seenNow)) return seenNow;
    const sameDisk = await onOwnDrive(folder.dir);
    if (sameDisk === null || (folder.diskChecked === true && folder.sameDisk === sameDisk)) return seenNow;
    await deps.core.enqueue(async () => {
      const latest = await readBackup(deps.home);
      if (latest?.dir === folder.dir && latest.folderId === folder.folderId) await writeBackup(deps.home, { ...latest, sameDisk, diskChecked: true });
    }, { vault: false });
    return seenNow;
  }

  async function checkDriveWhenDue(): Promise<void> {
    if (driveDue === null) return;
    try {
      const folder = await readBackup(deps.home);
      if (folder === null) return;
      if (deps.now() >= driveDue) await checkDrive(folder);
      else if (!isHere(await lookNow(folder, waits.make))) driveDue = 0; // plugged in again: asked at once
    } catch (err) {
      deps.log(`disk of the backup not checked: ${codeOf(err)}`);
    }
  }

  // Since when a record waits for its commit: normally for a moment, but a git that cannot commit leaves it there. Infinity: none
  // does. A git that hangs holds the state no longer than a disk does.
  const uncommittedSince = patient(async () => {
    const r = await deps.git(["--no-optional-locks", "status", "--porcelain", "--", "records/*.json"], { cwd: deps.vaultDir }).catch(() => null);
    if (r?.code === 0 && r.stdout === "") return Infinity;
    return fsp.stat(join(deps.vaultDir, "records")).then((s) => s.mtimeMs, () => Infinity);
  });

  async function headNow(): Promise<string | null> {
    const file = await fsp.readFile(join(deps.vaultDir, ".git", ...VAULT_REF.split("/")), "utf8").catch(() => ""); // every ten seconds: no process for it
    if (file.trim() !== "") return file.trim();
    const r = await deps.git(["rev-parse", "--verify", "--quiet", VAULT_REF], { cwd: deps.vaultDir });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  // Only files of this computer and this vault are counted and removed, never the one just made: a clock that was set back would
  // make it the oldest by name.
  async function tidy(dir: string, owner: Owner, made: string): Promise<void> {
    const old = (await findBackups([{ dir, disk: null }], owner)).filter((f) => f.thisComputer && f.name !== made).slice(KEEP - 1);
    const own = backupPrefix(owner);
    const cut = (await fsp.readdir(dir)).filter((n) => n.startsWith(own) && CUT_WRITE_RE.test(n.slice(own.length)));
    for (const name of [...old.map((f) => f.name), ...cut]) await fsp.rm(join(dir, name));
  }

  async function freeName(dir: string, owner: Owner): Promise<{ file: string; at: Date }> {
    for (let ms = deps.now(); ; ms += 1000) {
      const at = new Date(ms);
      const file = backupName(owner, at);
      if (!existsSync(join(dir, file))) return { file, at };
    }
  }

  async function make(folder: BackupFile): Promise<{ file: string; at: string }> {
    const keys = deps.core.keys();
    if (keys === null) throw new KeyrefError("locked", "keyref is locked");
    const [sync, device] = [deps.sync(), await readDevice(deps.home)];
    if (sync === null || device === null) throw new KeyrefError("unavailable", "there is no vault to back up yet");
    const there = (): Promise<boolean> => isThatFolder(folder.dir, folder.folderId);
    const head = await sync.commitPending();
    const owner = ownerOf(device.vaultId, device.deviceId);
    try {
      if (!(await there())) throw new BackupFailure("folder-missing"); // never made again: without its disk it would be on the system disk
      const { file, at } = await freeName(folder.dir, owner);
      await writeBackupFile({ git: deps.git, home: deps.home, vaultDir: deps.vaultDir, keys, head, at, target: join(folder.dir, file) });
      const done = { file, at: iso() };
      await writeBackup(deps.home, { ...folder, lastOkAt: done.at, lastTriedAt: done.at, lastHead: head, lastFile: file, lastBytes: (await fsp.stat(join(folder.dir, file))).size, lastError: null, pendingSince: null });
      seen = tooBig = null;
      await tidy(folder.dir, owner, file).catch((err: unknown) => deps.log(`old backups not removed: ${codeOf(err)}`)); // the backup itself is good
      return done;
    } catch (err) {
      if (!(err instanceof BackupFailure)) throw err;
      const why: BackupError = err.why === "too-big" || err.why === "no-space" || (await there()) ? err.why : "folder-missing"; // pulled out meanwhile
      if (why === "too-big") tooBig = head;
      await writeBackup(deps.home, { ...folder, lastTriedAt: iso(), lastError: why, pendingSince: folder.pendingSince ?? (head === folder.lastHead ? null : iso()) });
      throw new KeyrefError("unavailable", "the backup could not be made", { cause: err, reason: why });
    }
  }

  async function chosenFolder(): Promise<BackupFile> {
    const folder = await readBackup(deps.home);
    if (folder === null) throw new KeyrefError("bad_request", "no folder for backups was chosen", { reason: "not-set" });
    return folder;
  }

  async function now(): Promise<{ file: string; at: string }> {
    if ((await checkDrive(await chosenFolder())).there === "unseen") throw new KeyrefError("unavailable", "the disk of the backup folder does not answer", { reason: "no-answer" });
    return deps.core.enqueue(async () => make(await chosenFolder()));
  }

  async function isDue(folder: BackupFile, head: string, unlocked: boolean): Promise<boolean> {
    const at = deps.now();
    if (seen?.head !== head) seen = { head, first: seen?.first ?? at, last: at };
    if (folder.pendingSince === null && head !== folder.lastHead) {
      await deps.core.enqueue(async () => {
        const latest = await readBackup(deps.home);
        if (latest !== null && latest.lastHead !== head) await writeBackup(deps.home, { ...latest, pendingSince: latest.pendingSince ?? iso() });
      }, { vault: false });
    }
    if (folder.lastError === "too-big" && tooBig === head) return false;
    if (unlocked) return true;
    const since = at - Date.parse(folder.lastTriedAt ?? "");
    if (folder.lastError !== null && folder.lastError !== "too-big" && since >= 0 && since < RETRY_MS) return false; // below 0: the clock was set back
    return at - seen.last >= QUIET_MS || at - seen.first >= LONGEST_WAIT_MS;
  }

  async function tick(): Promise<void> {
    await checkDriveWhenDue(); // also while locked
    const unlocked = locked;
    locked = deps.core.keys() === null;
    if (locked) return;
    try {
      const folder = await readBackup(deps.home);
      const head = folder === null ? null : await headNow();
      if (folder === null || head === null || (head === folder.lastHead && folder.lastError === null)) seen = null;
      else if (await isDue(folder, head, unlocked)) await now();
    } catch (err) {
      deps.log(`no backup: ${codeOf(err)}`);
    }
  }

  return {
    now,
    tick,
    start() {
      let running = true;
      void checkDriveWhenDue().finally(() => (running = false));
      const timer = setInterval(() => {
        if (running) return;
        running = true;
        void tick().finally(() => (running = false));
      }, TICK_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
    async setFolder(path, acceptCloud) {
      // Outside the write queue, as every look: a disk that stops holds no save.
      const made = await prepared(JSON.stringify({ path, acceptCloud }), waits.make);
      if (made === null) throw new KeyrefError("unavailable", "the disk of the chosen folder does not answer", { reason: "no-answer" });
      const { dir, folderId, cloud } = made;
      unanswered = 0;
      const sameDisk = await onOwnDrive(dir);
      await deps.core.enqueue(async () => {
        const before = await readBackup(deps.home).catch(() => null); // a file that cannot be read is replaced by this choice
        await writeBackup(deps.home, {
          format: 1, dir, folderId, cloud, sameDisk: sameDisk === true, diskChecked: sameDisk !== null,
          lastOkAt: null, lastHead: null, lastFile: null, lastTriedAt: null, lastError: null,
          pendingSince: before?.pendingSince ?? iso(),
        });
        seen = null;
      }, { vault: false });
    },
    off: () => deps.core.enqueue(() => removeBackup(deps.home), { vault: false }),
    async status() {
      const folder = await readBackup(deps.home);
      const [places, seenNow, head, waiting] = await Promise.all([
        placesOf("", waits.status),
        folder && lookNow(folder, waits.status),
        folder && headNow(),
        folder && uncommittedSince("", waits.status),
      ]);
      lastPlaces = places ?? lastPlaces;
      const restorePending = existsSync(restorePendingPath(deps.home));
      if (folder === null || seenNow === null) return { folder: null, places: lastPlaces, restorePending };
      const { format: _format, folderId: _folderId, lastHead, ...shown } = folder;
      const since = Math.min(waiting ?? Infinity, folder.pendingSince === null ? Infinity : Date.parse(folder.pendingSince));
      const { bytes, ...live } = seenNow;
      const changes = { changed: head !== lastHead || waiting !== Infinity, late: deps.now() - since > LATE_MS };
      const diskChecked = folder.diskChecked === true;
      return { folder: { ...shown, ...live, diskChecked, diskUncheckable: !diskChecked && unanswered >= DRIVE_TRIES, lastBytes: bytes, ...changes }, places: lastPlaces, restorePending };
    },
  };
}

export const createDaemonBackup = (core: Core, home: string, sync: BackupDeps["sync"]): BackupPort =>
  createBackup({
    home,
    vaultDir: join(home, "vault"),
    userHome: homedir(),
    git: createLocalGit(),
    core,
    sync,
    now: () => Date.now(),
    places: () => externalDisks(),
    log: (line) => void process.stderr.write(`keyref: ${line}\n`),
  });
