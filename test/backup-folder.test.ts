// Where backups may go and how they are found again (design 5.8, 5.12): the refusals that come before the file system is touched,
// cloud folders, the marker that tells one disk from another, and the list of external disks.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanPath, externalDisks, findBackups, isThatFolder, prepareFolder } from "../src/backup-folder";
import { removeDir } from "./helpers/remove-dir";

let root: string;
let home: string; // the data folder
let user: string; // the person's own folder
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "kr-folder-")));
  [home, user] = [join(root, "data"), join(root, "user")];
  for (const dir of [home, join(home, "vault"), user]) await fsp.mkdir(dir);
});
afterEach(() => removeDir(root));

const prepare = (path: string, acceptCloud = false): ReturnType<typeof prepareFolder> => prepareFolder(path, { home, userHome: user, acceptCloud });
const made = async (...path: string[]): Promise<string> => {
  const dir = join(root, ...path);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
};

describe("TC-108 paths that are refused by their text alone", () => {
  test.each(["\\\\server\\share", "//server/share", "\\\\?\\UNC\\server\\share", "\\\\?\\C:\\x", "/\\server\\share"])("%s", (path) => {
    for (const platform of ["win32", "darwin"] as const) expect(() => cleanPath(path, platform)).toThrow(expect.objectContaining({ code: "bad_request", reason: "network-path" }));
  });
  test("only a full path is taken, and on Windows only one with a drive letter", () => {
    for (const path of ["relative/x", "", "~/Backup", "/a\0b"]) expect(() => cleanPath(path, "darwin")).toThrow(expect.objectContaining({ reason: "not-absolute" }));
    for (const path of ["\\server", "/server", "C:relative", "C:"]) expect(() => cleanPath(path, "win32")).toThrow(expect.objectContaining({ reason: "not-absolute" }));
    expect(cleanPath("/Volumes/USB/../USB/", "darwin")).toBe("/Volumes/USB");
    expect(cleanPath("E:\\a\\", "win32")).toBe("E:\\a");
  });
});

// chmod does nothing to a folder on Windows: there a rule in its access list refuses new files and folders to everyone.
async function noNewFilesIn(dir: string): Promise<void> {
  if (process.platform !== "win32") return fsp.chmod(dir, 0o500);
  const r = Bun.spawnSync(["icacls", dir, "/deny", "*S-1-1-0:(WD,AD)"], { stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode, `icacls /deny failed: ${r.stdout.toString()}${r.stderr.toString()}`).toBe(0);
}

describe("choosing the folder", () => {
  test("folders made right after the data folder are not taken for it", async () => {
    const taken: string[] = [];
    for (let i = 0; i < 40; i++) await prepare(await made(`next-${i}`)).catch((err: { reason?: string }) => taken.push(`${i}: ${err.reason}`));
    expect(taken).toEqual([]);
  });
  test("makes keyref-backup with a marker inside the place that was chosen", async () => {
    const usb = await made("USB");
    const folder = await prepare(usb);
    expect(folder).toMatchObject({ dir: join(usb, "keyref-backup"), cloud: false, sameDisk: true });
    expect(await isThatFolder(folder.dir, folder.folderId)).toBe(true);
    expect(await isThatFolder(folder.dir, "0".repeat(32))).toBe(false);
    expect(await isThatFolder(usb, folder.folderId)).toBe(false);
  });
  test("a second computer, or the folder itself chosen again, takes the marker that is there", async () => {
    const usb = await made("USB");
    const first = await prepare(usb);
    expect((await prepare(usb)).folderId).toBe(first.folderId);
    expect(await prepare(first.dir)).toEqual(first);
  });
  test("a marker that cannot be read is replaced", async () => {
    const usb = await made("USB");
    const { dir } = await prepare(usb);
    await fsp.writeFile(join(dir, ".keyref-backup-folder"), "{");
    const { folderId } = await prepare(usb);
    expect(await isThatFolder(dir, folderId)).toBe(true);
  });
  test("refused: the data folder, a folder in it (through a link in the path too), a link, a file, nothing there, no right to write", async () => {
    await fsp.symlink(home, join(root, "way"));
    const usb = await made("USB");
    await fsp.symlink(usb, join(root, "link"));
    await fsp.writeFile(join(root, "file"), "");
    const readOnly = await made("ro");
    await noNewFilesIn(readOnly);
    const reasons: [string, string][] = [
      [home, "inside-vault"],
      [join(home, "vault"), "inside-vault"],
      [join(root, "way", "vault"), "inside-vault"],
      [join(root, "link"), "link"],
      [join(root, "file"), "no-folder"],
      [join(root, "gone"), "no-folder"],
      [readOnly, "not-writable"],
    ];
    for (const [path, reason] of reasons) await expect(prepare(path)).rejects.toMatchObject({ code: "bad_request", reason });
    expect(await fsp.readdir(home)).toEqual(["vault"]);
    expect(await Bun.file(join(root, "gone")).exists()).toBe(false);
  });
  test("a link in the place of keyref-backup is not written through", async () => {
    const [usb, elsewhere] = [await made("USB"), await made("elsewhere")];
    await fsp.symlink(elsewhere, join(usb, "keyref-backup"));
    await expect(prepare(usb)).rejects.toMatchObject({ reason: "link" });
    expect(await fsp.readdir(elsewhere)).toEqual([]);
  });
});

describe("a cloud folder needs a yes", () => {
  test.each([["Library/CloudStorage/OneDrive-Me/x"], ["Library/Mobile Documents/com~apple~CloudDocs"], ["Dropbox"], ["OneDrive - Work"], ["Google Drive/a"], ["Dropbox (Personal)"], ["GoogleDrive"], ["My Drive"], ["Box"], ["Box Sync"], ["Nextcloud/a"], ["ownCloud"], ["MEGA"], ["MEGAsync"], ["pCloudDrive"], ["pCloud Drive"], ["Sync"], ["내 드라이브"], ["내 드라이브".normalize("NFD")]])("%s", async (path) => {
    const dir = await made("user", ...path.split("/"));
    await expect(prepare(dir)).rejects.toMatchObject({ code: "conflict", reason: "cloud" });
    expect(await fsp.readdir(dir)).toEqual([]); // nothing is made before the yes
    expect(await prepare(dir, true)).toMatchObject({ cloud: true });
  });
  test("a folder that only begins like one needs none", async () => {
    for (const name of ["Boxes", "Syncopation", "Mega mix", "My Drives"]) expect(await prepare(await made("user", name))).toMatchObject({ cloud: false });
  });
  test("a link to one, the folder of Dropbox kept on another disk, and the desktop only while iCloud holds it", async () => {
    const cloud = await made("user", "Library", "CloudStorage", "Box");
    await made("user", "Library", "CloudStorage", "Box", "in");
    await fsp.symlink(cloud, join(user, "to-box"));
    await expect(prepare(join(user, "to-box", "in"))).rejects.toMatchObject({ reason: "cloud" });
    const moved = await made("disk", "Dropbox-files");
    await fsp.symlink(moved, join(user, "Dropbox"));
    await expect(prepare(moved)).rejects.toMatchObject({ reason: "cloud" });
    const desk = await made("user", "Desktop", "usb copies");
    expect(await prepare(desk)).toMatchObject({ cloud: false });
    await made("user", "Library", "Mobile Documents", "com~apple~CloudDocs", "Desktop");
    await expect(prepare(desk)).rejects.toMatchObject({ reason: "cloud" });
    expect(await prepare(await made("user", "Dropbox2"))).toMatchObject({ cloud: false });
  });
});

const system = (process.env.SystemDrive ?? "C:").toUpperCase();
test.skipIf(process.platform !== "win32")("external disks on Windows: every drive letter that answers but the one of the system", async () => { // drive letters exist on Windows only
  const found = await externalDisks();
  const here = root.slice(0, 2).toUpperCase();
  for (const drive of new Set([here, import.meta.dir.slice(0, 2).toUpperCase()])) expect([drive, found.some((d) => d.name === drive)]).toEqual([drive, drive !== system]);
  for (const d of found) expect(d).toEqual({ name: expect.stringMatching(/^[C-Z]:$/), path: `${d.name}\\`, freeBytes: expect.any(Number) });
});
// Windows has no /Volumes: its disks are drive letters (the test above).
test.skipIf(process.platform === "win32")("external disks: what is mounted under Volumes, not the link to the system and not a folder somebody left there", async () => {
  const volumes = await made("Volumes");
  for (const name of ["USB", "left-behind", ".hidden"]) await made("Volumes", name);
  await fsp.symlink("/", join(volumes, "Macintosh HD"));
  const found = await externalDisks({ volumes, isDisk: (path) => !path.endsWith("left-behind") });
  expect(found).toEqual([{ name: "USB", path: join(volumes, "USB"), freeBytes: expect.any(Number) }]);
  expect(await externalDisks({ volumes })).toEqual([]); // plain folders are on the disk of Volumes itself: no disk is mounted there
  expect(await externalDisks({ volumes: join(root, "none") })).toEqual([]);
});

test("the files of one vault, newest first, with whose they are; every vault when none is given", async () => {
  const dir = await made("USB", "keyref-backup");
  const name = (vault: string, device: string, at: string): string => `keyref-backup-${vault}-${device}-${at}Z.krbak`;
  const [mine, theirs, other] = [name("aaaaaaaa", "11111111", "20261230-061509"), name("aaaaaaaa", "22222222", "20261231-000000"), name("bbbbbbbb", "11111111", "20250101-000000")];
  for (const file of [mine, theirs, other, `${mine}.00.part`, "notes.txt"]) await fsp.writeFile(join(dir, file), "12345");
  await fsp.symlink(join(dir, mine), join(dir, name("aaaaaaaa", "33333333", "20270101-000000")));
  const places = [{ dir, disk: "USB" }, { dir, disk: null }, { dir: join(root, "gone"), disk: "x" }];
  expect(await findBackups(places, { vault: "aaaaaaaa", device: "11111111" })).toEqual([
    { path: join(dir, theirs), name: theirs, at: "2026-12-31T00:00:00.000Z", bytes: 5, disk: "USB", thisComputer: false },
    { path: join(dir, mine), name: mine, at: "2026-12-30T06:15:09.000Z", bytes: 5, disk: "USB", thisComputer: true },
  ]);
  expect((await findBackups(places, null)).map((f) => f.name)).toEqual([theirs, mine, other]);
});

// A disk somebody else gave may hold a link to a server: on Windows, looking through it alone sends the sign-in data there.
test("a backup folder that is a link is never opened: nothing behind it is listed", async () => {
  const behind = await made("elsewhere");
  await fsp.writeFile(join(behind, "keyref-backup-aaaaaaaa-11111111-20261230-061509Z.krbak"), "12345");
  const dir = join(await made("USB"), "keyref-backup");
  await fsp.symlink(behind, dir, "junction");
  const opened = spyOn(fsp, "readdir");
  try {
    expect(await findBackups([{ dir, disk: "USB" }], null)).toEqual([]);
    expect(opened).not.toHaveBeenCalled();
  } finally {
    opened.mockRestore();
  }
});
