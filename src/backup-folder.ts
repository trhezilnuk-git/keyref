// Where backup files go and how they are found again (design 5.8, 5.12): the folder a person chooses, the marker in it, cloud
// folders, external disks, and the names of the files.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, join, posix, sep, win32 } from "node:path";
import { z } from "zod";
import { openNew } from "./backup-file";
import { KeyrefError } from "./errors";

const FOLDER_NAME = "keyref-backup";
const MARKER_NAME = ".keyref-backup-folder";
const MAX_MARKER_BYTES = 4096;
const FILE_RE = /^keyref-backup-([0-9a-f]{8})-([0-9A-Za-z-]{1,8})-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})Z\.krbak$/;
const markerSchema = z.strictObject({ format: z.literal(1), folderId: z.string().regex(/^[0-9a-f]{32}$/) });

const refused = (reason: string, message: string): KeyrefError => new KeyrefError("bad_request", message, { reason });

/**
 * A path a person gave, in one spelling. Refused by its text, before the file system sees it: a network path, because Windows sends
 * the login of the person to that server when it only looks at one, and anything that is not a full path.
 */
export function cleanPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\\/]{2}/.test(raw)) throw refused("network-path", "a network folder cannot be used: choose one on a disk of this computer");
  const paths = platform === "win32" ? win32 : posix;
  if (raw.includes("\0") || !(platform === "win32" ? /^[A-Za-z]:[\\/]/.test(raw) : paths.isAbsolute(raw))) throw refused("not-absolute", "a full path is needed");
  return paths.resolve(raw);
}

// ---- the marker: which folder this is, so another disk with the same name is not taken for it ----

async function readMarker(dir: string): Promise<string | null> {
  const path = join(dir, MARKER_NAME);
  try {
    const stat = await fsp.lstat(path);
    if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) return null;
    return markerSchema.parse(JSON.parse(await fsp.readFile(path, "utf8"))).folderId;
  } catch {
    return null; // not there, not readable, not ours: not the folder
  }
}
export const isThatFolder = async (dir: string, folderId: string): Promise<boolean> =>
  (await fsp.lstat(dir).then((s) => s.isDirectory(), () => false)) && (await readMarker(dir)) === folderId;

async function writeMarker(dir: string): Promise<string> {
  const folderId = randomBytes(16).toString("hex");
  const path = join(dir, MARKER_NAME);
  await fsp.rm(path, { force: true }); // what readMarker could not read
  const handle = await openNew(path);
  try {
    await handle.writeFile(JSON.stringify({ format: 1, folderId }));
    await handle.sync();
  } finally {
    await handle.close();
  }
  return folderId;
}

// ---- choosing the folder ----

// By identity, not by text: a disk that ignores case, or a link on the way, spells the same folder in many ways.
// bigint: a file number of Windows has 64 bits, and as a plain number two folders made one after the other can look the same.
async function isInside(dir: string, folder: string): Promise<boolean> {
  const wanted = await fsp.stat(folder, { bigint: true });
  for (let at = dir; ; at = dirname(at)) {
    const here = await fsp.stat(at, { bigint: true });
    if (here.dev === wanted.dev && here.ino === wanted.ino) return true;
    if (dirname(at) === at) return false;
  }
}

const under = (path: string, folder: string): boolean => {
  const [a, b] = [path.toLowerCase(), folder.toLowerCase()];
  return a === b || a.startsWith(b + sep);
};

// The folders that sync programs make in the home folder. One under another name is not known: the screen has a sentence for that.
const SYNC_NAME_RE = /^(?:onedrive.*|dropbox(?: \(.*\))?|google ?drive|my drive|내 드라이브|box(?: sync)?|nextcloud\d*|owncloud\d*|mega(?:sync)?|pcloud ?drive|sync)$/i;

// Google Drive as a drive letter of its own (Windows) cannot be told from a disk: the screen has a sentence for that.
async function isCloud(real: string, userHome: string, env: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  const library = join(userHome, "Library");
  const iCloud = join(library, "Mobile Documents");
  const synced = (await fsp.readdir(userHome).catch(() => [] as string[])).filter((n) => SYNC_NAME_RE.test(n.normalize("NFC")));
  const folders = [iCloud, join(library, "CloudStorage"), ...synced.map((n) => join(userHome, n))];
  for (const name of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) if (env[name]) folders.push(env[name]);
  // iCloud's "Desktop and Documents": then the two folders are there in iCloud Drive as well.
  for (const name of ["Desktop", "Documents"]) {
    const there = await fsp.lstat(join(iCloud, "com~apple~CloudDocs", name)).then(() => true, () => false);
    if (there) folders.push(join(userHome, name));
  }
  const reals = await Promise.all(folders.map((f) => fsp.realpath(f).catch(() => f)));
  return reals.some((folder) => under(real, folder));
}

export type FolderOptions = { home: string; userHome: string; acceptCloud: boolean; env?: Readonly<Record<string, string | undefined>> };
// cloud: it looks like one. Enough for a warning, no proof that it is one (src/backup-place.ts looks for that).
export type Folder = { dir: string; folderId: string; cloud: boolean };

/** Checks the place a person chose and makes the folder in it. The place itself has to be there: it is never made. */
export async function prepareFolder(path: string, opts: FolderOptions): Promise<Folder> {
  const chosen = cleanPath(path);
  const stat = await fsp.lstat(chosen).catch(() => null);
  if (stat?.isSymbolicLink()) throw refused("link", "this is a link: choose the folder it leads to");
  if (!stat?.isDirectory()) throw refused("no-folder", "there is no such folder");
  const real = await fsp.realpath(chosen);
  if (await isInside(real, opts.home)) throw refused("inside-vault", "a backup cannot be kept in the data folder of keyref");
  const cloud = await isCloud(real, await fsp.realpath(opts.userHome).catch(() => opts.userHome), opts.env ?? process.env);
  if (cloud && !opts.acceptCloud) throw new KeyrefError("conflict", "this folder may be sent to a cloud", { reason: "cloud" });
  const itself = basename(chosen) === FOLDER_NAME && (await readMarker(chosen)) !== null;
  const dir = itself ? chosen : join(chosen, FOLDER_NAME);
  try {
    if (!itself) await fsp.mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => (err.code === "EEXIST" ? undefined : Promise.reject(err)));
    if (!(await fsp.lstat(dir)).isDirectory()) throw refused("link", `${FOLDER_NAME} is there and is not a folder`);
    const folderId = (await readMarker(dir)) ?? (await writeMarker(dir)); // another computer may keep its backups here too
    await fsp.access(dir, constants.W_OK);
    return { dir, folderId, cloud };
  } catch (err) {
    if (err instanceof KeyrefError) throw err;
    throw new KeyrefError("bad_request", "nothing can be written in this folder", { cause: err, reason: "not-writable" });
  }
}

// ---- external disks ----

export type Place = { name: string; path: string; freeBytes: number | null };
export const freeBytesOf = async (path: string): Promise<number | null> => fsp.statfs(path).then((s) => s.bavail * s.bsize, () => null);

// A folder under /Volumes that is on the disk of /Volumes itself is no disk: something wrote there while the disk was away.
const mounted = async (path: string): Promise<boolean> => (await fsp.stat(path)).dev !== (await fsp.stat(dirname(path))).dev;

export async function externalDisks(opts: { volumes?: string; isDisk?: (path: string) => boolean | Promise<boolean> } = {}): Promise<Place[]> {
  const found: Place[] = [];
  const add = async (name: string, path: string): Promise<void> => void found.push({ name, path, freeBytes: await freeBytesOf(path) });
  if (process.platform === "win32") {
    const system = (process.env.SystemDrive ?? "C:").toUpperCase();
    for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
      const path = `${letter}:\\`;
      if (`${letter}:` !== system && (await fsp.stat(path).then((s) => s.isDirectory(), () => false))) await add(`${letter}:`, path);
    }
    return found;
  }
  const volumes = opts.volumes ?? "/Volumes";
  for (const entry of await fsp.readdir(volumes, { withFileTypes: true }).catch(() => [])) {
    const path = join(volumes, entry.name);
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue; // the system disk is a link
    if (await Promise.resolve((opts.isDisk ?? mounted)(path)).catch(() => false)) await add(entry.name, path);
  }
  return found;
}

// ---- the files ----

export type Owner = { vault: string; device: string }; // the first 8 characters of each
export const ownerOf = (vaultId: string, deviceId: string): Owner => ({ vault: vaultId.slice(0, 8), device: deviceId.slice(0, 8) });
export const backupPrefix = (owner: Owner): string => `keyref-backup-${owner.vault}-${owner.device}-`;
export const backupName = (owner: Owner, at: Date): string => `${backupPrefix(owner)}${stamp(at)}.krbak`;
// No colon: Windows allows none in a name.
export const stamp = (at: Date): string => at.toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\.\d+Z$/, "Z");

export type FoundBackup = { path: string; name: string; at: string; bytes: number; disk: string | null; thisComputer: boolean };

/** The backup files of these folders, the newest first. owner null: of every vault (a computer that has none yet). */
export async function findBackups(places: readonly { dir: string; disk: string | null }[], owner: Owner | null): Promise<FoundBackup[]> {
  const found = new Map<string, FoundBackup>();
  for (const { dir, disk } of places) {
    // a link is not looked through: on a disk from somebody else it may lead to a server, which Windows would send the sign-in data to
    if (!(await fsp.lstat(dir).then((s) => s.isDirectory(), () => false))) continue;
    for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
      const m = FILE_RE.exec(name);
      const path = join(dir, name);
      if (m === null || found.has(path) || (owner !== null && m[1] !== owner.vault)) continue;
      const stat = await fsp.lstat(path).catch(() => null);
      if (!stat?.isFile()) continue;
      const at = `${m[3]}-${m[4]}-${m[5]}T${m[6]}:${m[7]}:${m[8]}.000Z`;
      found.set(path, { path, name, at, bytes: stat.size, disk, thisComputer: owner !== null && m[2] === owner.device });
    }
  }
  return [...found.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.name < b.name ? 1 : -1));
}
export const backupFolders = (places: readonly Place[]): { dir: string; disk: string }[] => places.map((p) => ({ dir: join(p.path, FOLDER_NAME), disk: p.name }));
