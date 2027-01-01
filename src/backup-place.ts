// What the folder of the file backup is like right now (D185): is the last file in it, is its disk away, is it on another disk
// than the computer or in the real place of a cloud program. Names and sizes only: no backup file is opened.
import * as fsp from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, relative, sep, win32 } from "node:path";
import { isThatFolder } from "./backup-folder";
import { hostOf, isThisComputer, networkSource } from "./network-drive";
import { powershellEnv, runTool, type RunTool } from "./platform";
import type { BackupFile } from "./state-files";

// away: the whole disk is not there. no-folder: the disk is there and the folder is not (or is another one). unseen: no answer.
export type There = "file" | "no-file" | "no-folder" | "away" | "unseen";
export type Look = { there: There; sameDisk: boolean; cloudPlace: boolean; bytes: number | null };
export type LookedAt = Pick<BackupFile, "dir" | "folderId" | "sameDisk" | "lastFile" | "lastBytes">;
export type DeviceOf = (path: string) => Promise<bigint>;
type Env = Readonly<Record<string, string | undefined>>;

const GONE = ["ENOENT", "ENOTDIR"];
const isGone = (err: unknown): boolean => GONE.includes((err as NodeJS.ErrnoException)?.code ?? "");
const deviceOfPath: DeviceOf = async (path) => (await fsp.stat(path, { bigint: true })).dev;

const below = (path: string, folder: string): string[] => {
  const rest = relative(folder.toLowerCase(), path.toLowerCase()).split(sep);
  return rest[0] === ".." || rest[0] === "" || win32.isAbsolute(rest[0] ?? "") ? [] : rest;
};

// A drive, the folder of the person or one above it is no folder of OneDrive, whatever the variable says: every folder would be a cloud.
const isWide = (place: string, userHome: string): boolean => dirname(place) === place || place.toLowerCase() === userHome.toLowerCase() || below(userHome, place).length > 0;

// Only a place that the system or the program itself gives to a cloud, by where the folder really is. A name proves nothing.
async function isCloudPlace(dir: string, userHome: string, env: Env, platform: NodeJS.Platform): Promise<boolean> {
  const real = await fsp.realpath(dir);
  if (platform === "darwin") {
    const library = join(await fsp.realpath(userHome), "Library");
    return below(real, join(library, "Mobile Documents", "com~apple~CloudDocs")).length > 0 || below(real, join(library, "CloudStorage")).length > 1; // in a program's folder, not beside it
  }
  if (platform !== "win32") return false;
  const user = await fsp.realpath(userHome).catch(() => userHome);
  for (const name of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const place = env[name];
    if (!place || (await fsp.lstat(place).then((s) => s.isSymbolicLink(), () => true))) continue; // a junction is a link here too
    const given = await fsp.realpath(place);
    if (!isWide(given, user) && below(real, given).length > 0) return true;
  }
  return false;
}

export function createLook(opts: { home: string; userHome: string; env?: Env; platform?: NodeJS.Platform; deviceOf?: DeviceOf }): (folder: LookedAt) => Promise<Look> {
  const { home, userHome, env = process.env, platform = process.platform, deviceOf = deviceOfPath } = opts;

  // The nearest folder above that is there is on the computer itself (/Volumes), or there is none (a drive letter that is gone).
  async function isAway(dir: string): Promise<boolean> {
    const own = await Promise.all([home, ...(platform === "win32" ? [] : ["/"])].map((path) => deviceOf(path).catch(() => null)));
    for (let at = dir; ; at = dirname(at)) {
      const device = await deviceOf(at).catch((err: unknown) => (isGone(err) ? null : Promise.reject(err)));
      if (device !== null) return own.includes(device);
      if (dirname(at) === at) return true;
    }
  }

  async function lookAt(folder: LookedAt): Promise<Look> {
    const none = { sameDisk: folder.sameDisk, cloudPlace: false, bytes: null };
    const stat = await fsp.lstat(folder.dir).catch((err: unknown) => (isGone(err) ? null : Promise.reject(err)));
    if (stat === null) return { ...none, there: !folder.sameDisk && (await isAway(folder.dir)) ? "away" : "no-folder" };
    if (!(await isThatFolder(folder.dir, folder.folderId))) return { ...none, there: "no-folder" };
    const [cloudPlace, here, own] = [await isCloudPlace(folder.dir, userHome, env, platform), await deviceOf(folder.dir), await deviceOf(home)];
    const sameDisk = folder.sameDisk || here === own; // the folder of the disk may have been copied to this computer since
    const file = folder.lastFile === null ? null : await fsp.lstat(join(folder.dir, folder.lastFile)).catch((err: unknown) => (isGone(err) ? null : Promise.reject(err)));
    const whole = file !== null && file.isFile() && file.size > 0 && (folder.lastBytes === undefined || file.size === folder.lastBytes);
    return { there: whole ? "file" : "no-file", sameDisk, cloudPlace, bytes: whole ? file.size : null };
  }
  return (folder) => lookAt(folder).catch(() => ({ there: "unseen", sameDisk: folder.sameDisk, cloudPlace: false, bytes: null }));
}

/**
 * One question at a time to a disk that may hang (a sleeping or broken disk, a cloud that is offline): nobody waits longer than
 * the limit, null is "no answer yet", and a question that hangs is not asked again on top of itself.
 */
export function patient<T>(ask: (key: string) => Promise<T>): (key: string, limitMs: number) => Promise<T | null> {
  const open = new Map<string, Promise<T>>();
  return async (key, limitMs) => {
    const answer = open.get(key) ?? ask(key).finally(() => open.delete(key));
    open.set(key, answer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([answer, new Promise<null>((resolve) => (timer = setTimeout(resolve, limitMs, null)))]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export const DRIVE_TIMEOUT_MS = 5000;
const plistSays = (plist: string, key: string, value: string): boolean => new RegExp(`<key>${key}</key>\\s*${value}`).test(plist);

const LETTER_RE = /^[A-Z]:$/;
// Where a drive leads: a network drive "Z:=\\nas\backup"; else the disks of it and of the computer's own, "D:=Disk #1, Partition #0", with
// words in the language of Windows. Only these two letters are asked about: a network drive that is gone takes long to say so. Not
// Get-Partition: the storage commands may want an administrator. scripts/ci-disk-query.ts asks it as a user who is none.
const lettersQuery = (drive: string, own: string): string =>
  `$ErrorActionPreference='Stop'; if (([IO.DriveInfo]'${drive}').DriveType -eq 'Network') { '${drive}=' + (Get-CimInstance Win32_LogicalDisk -Filter 'DeviceID=''${drive}''').ProviderName } ` +
  `else { foreach ($letter in '${drive}', '${own}') { Get-CimInstance -Query ('ASSOCIATORS OF {Win32_LogicalDisk.DeviceID=''' + $letter + '''} WHERE AssocClass=Win32_LogicalDiskToPartition') | ForEach-Object { $letter + '=' + $_.DeviceID } } }`;

const ownName = (): string => hostname().split(".")[0]!;

/**
 * Is the folder on a disk that breaks together with the computer? The same volume, or another volume of the built-in disk, which
 * has a number of its own. A network drive is another device, unless this computer is connected to itself (D187). null: no answer, which is not "another disk".
 * shortcut: a virtual disk file (VHD) on Windows is not noticed; ask Win32_DiskDrive for its model when someone keeps backups in one.
 */
export async function sharesDrive(opts: { dir: string; home: string; run?: RunTool; platform?: NodeJS.Platform; deviceOf?: DeviceOf }): Promise<boolean | null> {
  const { dir, home, platform = process.platform, deviceOf = deviceOfPath } = opts;
  const run: RunTool = opts.run ?? ((tool, args, env, input) => runTool(tool, args, env, input, DRIVE_TIMEOUT_MS));
  try {
    const volumeOfDir = await deviceOf(dir);
    if (volumeOfDir === (await deviceOf(home))) return true;
    if (platform === "win32") {
      const [drive, own] = [dir, home].map((path) => path.slice(0, 2).toUpperCase()) as [string, string];
      if (!LETTER_RE.test(drive) || !LETTER_RE.test(own)) return null;
      const { code, stdout } = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", lettersQuery(drive, own)], powershellEnv());
      const answersFor = (letter: string): string[] => stdout.split(/\r?\n/).filter((line) => line.slice(0, 3).toUpperCase() === `${letter}=`).map((line) => line.slice(3));
      const host = answersFor(drive).map(hostOf).find((found) => found !== null);
      if (host) return isThisComputer(host, [ownName()]);
      const disksOf = (letter: string): (string | undefined)[] => answersFor(letter).map((answer) => /\d+/.exec(answer)?.[0]);
      const [one, other] = [disksOf(drive), disksOf(own)];
      return code !== 0 || [...one, ...other].includes(undefined) || one.length === 0 || other.length === 0 ? null : one.some((disk) => other.includes(disk));
    }
    if (platform !== "darwin") return null;
    let volume = dir;
    while (dirname(volume) !== volume && (await deviceOf(dirname(volume))) === volumeOfDir) volume = dirname(volume);
    const source = networkSource((await run("mount", [])).stdout, volume);
    if (source !== null) {
      const host = hostOf(source);
      const names = [await run("scutil", ["--get", "ComputerName"]), await run("scutil", ["--get", "LocalHostName"])];
      return host === null || names.some((name) => name.code !== 0) ? null : isThisComputer(host, [ownName(), ...names.map((name) => name.stdout)]);
    }
    const { code, stdout } = await run("diskutil", ["info", "-plist", volume]);
    if (code !== 0) return null;
    if (plistSays(stdout, "BusProtocol", "<string>Disk Image</string>") || plistSays(stdout, "RemovableMediaOrExternalDevice", "<false/>")) return true;
    return plistSays(stdout, "RemovableMediaOrExternalDevice", "<true/>") ? false : null;
  } catch {
    return null;
  }
}
