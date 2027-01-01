// What the folder of the file backup is like right now (D185): is the last file there, is the disk away, and is it really the
// place of a cloud program. Only names and sizes are looked at. Every disk here is a folder; the numbers of the disks are made up.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { mkdtempSync, realpathSync } from "node:fs";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createLook, patient, sharesDrive, type Look } from "../src/backup-place";
import type { RunTool, ToolResult } from "../src/platform";
import { fakeDisk, type FakeDisk } from "./helpers/fake-disk";
import { removeDir } from "./helpers/remove-dir";

const ID = "ab".repeat(16);
const FILE = "keyref-backup-a.krbak";
let root: string;
let home: string;
let user: string;
let disk: FakeDisk;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "kr-place-")));
  [home, user] = [join(root, "data"), join(root, "user")];
  for (const dir of [home, user]) await fsp.mkdir(dir);
  disk = fakeDisk(root);
});
afterEach(() => removeDir(root));

// Everything below the made-up external disk has another disk number than the rest, as a real one has.
const deviceOf = async (path: string): Promise<bigint> => {
  await fsp.stat(path);
  return path.startsWith(disk.path) ? 2n : 1n;
};
async function folderIn(place: string): Promise<string> {
  const dir = join(place, "keyref-backup");
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(join(dir, ".keyref-backup-folder"), JSON.stringify({ format: 1, folderId: ID }));
  await fsp.writeFile(join(dir, FILE), "sealed");
  return dir;
}
const look = (dir: string, over: { sameDisk?: boolean; lastBytes?: number; lastFile?: string | null } = {}, env: Record<string, string> = {}, platform: NodeJS.Platform = "darwin"): Promise<Look> =>
  createLook({ home, userHome: user, env, platform, deviceOf })({ dir, folderId: ID, sameDisk: false, lastFile: FILE, ...over });

describe("is the last backup file there", () => {
  test("there, with its size", async () => {
    const dir = await folderIn(disk.path);
    expect(await look(dir, { lastBytes: 6 })).toEqual({ there: "file", sameDisk: false, cloudPlace: false, bytes: 6 });
    expect((await look(dir)).there).toBe("file"); // a backup made before the size was kept
  });
  test.each([
    ["deleted", async (dir: string) => fsp.rm(join(dir, FILE))],
    ["cut short", async (dir: string) => fsp.writeFile(join(dir, FILE), "sea")],
    ["empty", async (dir: string) => fsp.writeFile(join(dir, FILE), "")],
    ["a folder in its place", async (dir: string) => (await fsp.rm(join(dir, FILE)), fsp.mkdir(join(dir, FILE)))],
    ["a link in its place", async (dir: string) => (await fsp.rename(join(dir, FILE), join(root, "x")), fsp.symlink(join(root, "x"), join(dir, FILE)))],
  ])("%s: no file", async (_name, spoil) => {
    const dir = await folderIn(disk.path);
    await spoil(dir);
    expect(await look(dir, { lastBytes: 6 })).toMatchObject({ there: "no-file", bytes: null });
  });
  test("an empty file is no backup, also when its size was not kept", async () => {
    const dir = await folderIn(disk.path);
    await fsp.writeFile(join(dir, FILE), "");
    expect((await look(dir)).there).toBe("no-file");
  });
  test("the folder deleted, its marker gone, or a link to another folder: no folder", async () => {
    const dir = await folderIn(disk.path);
    await fsp.rm(join(dir, ".keyref-backup-folder"));
    expect((await look(dir)).there).toBe("no-folder");
    await removeDir(dir);
    expect((await look(dir)).there).toBe("no-folder");
    await fsp.symlink(await folderIn(user), dir);
    expect((await look(dir)).there).toBe("no-folder");
  });
});

describe("is the disk away", () => {
  test("unplugged, also when something left an empty folder in its place", async () => {
    const dir = await folderIn(disk.path);
    disk.unplug();
    const away = createLook({ home, userHome: user, env: {}, platform: "darwin", deviceOf: async (path) => (await fsp.stat(path), 1n) });
    expect(await away({ dir, folderId: ID, sameDisk: false, lastFile: FILE })).toEqual({ there: "away", sameDisk: false, cloudPlace: false, bytes: null });
    await fsp.mkdir(disk.path);
    expect((await away({ dir, folderId: ID, sameDisk: false, lastFile: FILE })).there).toBe("away");
  });
  test("a folder on the disk of the computer can not be away: it was deleted", async () => {
    expect((await look(join(user, "backup", "keyref-backup"), { sameDisk: true })).there).toBe("no-folder");
  });
  test("another disk with the same name is not ours", async () => {
    const dir = await folderIn(disk.path);
    disk.replace();
    expect((await look(dir)).there).toBe("no-folder");
  });
  test("a drive letter that is gone (Windows): away", async () => {
    const gone = async (): Promise<never> => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }));
    const windows = createLook({ home, userHome: user, env: {}, platform: "win32", deviceOf: gone });
    expect((await windows({ dir: join(root, "no", "such", "keyref-backup"), folderId: ID, sameDisk: false, lastFile: FILE })).there).toBe("away");
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder that cannot be looked into is not known, not gone", async () => {
    const dir = await folderIn(disk.path);
    await fsp.chmod(disk.path, 0);
    try {
      expect((await look(dir)).there).toBe("unseen");
    } finally {
      await fsp.chmod(disk.path, 0o700);
    }
  });
});

describe("is it on another disk than the computer, or in a real cloud place", () => {
  test("a copy of the folder on this computer, where the disk was: the same disk", async () => {
    const dir = await folderIn(user);
    expect(await look(dir, { sameDisk: false })).toMatchObject({ there: "file", sameDisk: true });
  });
  test.each([["Sync"], ["Dropbox"], ["Google Drive"], ["OneDrive"], ["Library/CloudStorage"], ["Library/Mobile Documents"], ["Library/Mobile Documents/com~apple~Pages"]])("the name alone is no cloud: ~/%s", async (path) => {
    expect(await look(await folderIn(join(user, path)), { sameDisk: true })).toMatchObject({ there: "file", sameDisk: true, cloudPlace: false });
  });
  test.each([["Library/Mobile Documents/com~apple~CloudDocs"], ["Library/Mobile Documents/com~apple~CloudDocs/a"], ["Library/CloudStorage/Dropbox"], ["Library/CloudStorage/GoogleDrive-x/My Drive"]])("a place macOS gives to a cloud: ~/%s", async (path) => {
    const dir = await folderIn(join(user, path));
    expect((await look(dir, { sameDisk: true })).cloudPlace).toBe(true);
    expect((await look(dir, { sameDisk: true }, {}, "win32")).cloudPlace).toBe(false); // that place is of macOS only
  });
  test("a link counts as the place it leads to, in both directions", async () => {
    const plain = join(user, "plain");
    await fsp.mkdir(plain);
    for (const place of ["Library/CloudStorage/Dropbox", "Library/Mobile Documents/com~apple~CloudDocs"]) {
      await fsp.mkdir(join(user, place, ".."), { recursive: true });
      await fsp.symlink(plain, join(user, place));
      await folderIn(plain);
      expect([place, (await look(join(user, place, "keyref-backup"), { sameDisk: true })).cloudPlace]).toEqual([place, false]);
      await fsp.unlink(join(user, place));
    }
    await folderIn(join(user, "Library/CloudStorage/Box"));
    await fsp.symlink(join(user, "Library/CloudStorage/Box"), join(user, "Box"));
    expect((await look(join(user, "Box", "keyref-backup"), { sameDisk: true })).cloudPlace).toBe(true);
  });
  test("the whole cloud folder of macOS as a link to this disk is no cloud", async () => {
    await folderIn(join(user, "mine", "Dropbox"));
    await fsp.mkdir(join(user, "Library"));
    await fsp.symlink(join(user, "mine"), join(user, "Library", "CloudStorage"));
    expect((await look(join(user, "Library", "CloudStorage", "Dropbox", "keyref-backup"), { sameDisk: true })).cloudPlace).toBe(false);
  });
  test("OneDrive on Windows: the folder Windows names, when it is a real one", async () => {
    const dir = await folderIn(join(user, "OneDrive"));
    for (const name of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) expect((await look(dir, { sameDisk: true }, { [name]: join(user, "OneDrive") }, "win32")).cloudPlace).toBe(true);
    expect((await look(dir, { sameDisk: true }, {}, "win32")).cloudPlace).toBe(false);
    expect((await look(dir, { sameDisk: true }, { OneDrive: join(user, "OneDrive") }, "darwin")).cloudPlace).toBe(false);
    for (const wide of [user, root, "/", `${user}/`]) expect([wide, (await look(dir, { sameDisk: true }, { OneDrive: wide }, "win32")).cloudPlace]).toEqual([wide, false]); // then every folder would be a cloud
    await fsp.symlink(join(user, "OneDrive"), join(user, "way"));
    expect((await look(dir, { sameDisk: true }, { OneDrive: join(user, "way") }, "win32")).cloudPlace).toBe(false);
  });
});

describe("a disk that does not answer", () => {
  test("is asked once, holds nobody longer than the limit, and its late answer is used", async () => {
    let asked = 0;
    let answer: (v: string) => void = () => {};
    const ask = patient((_key: string) => (asked++, new Promise<string>((resolve) => (answer = resolve))));
    const from = Date.now();
    expect(await Promise.all([ask("E", 50), ask("E", 50)])).toEqual([null, null]);
    expect(Date.now() - from).toBeLessThan(2000);
    expect(asked).toBe(1);
    const last = ask("E", 5000);
    answer("here");
    expect(await last).toBe("here");
    expect(asked).toBe(1);
  });
});

describe("another volume of the same disk", () => {
  const tool = (calls: unknown[], result: Partial<ToolResult>): RunTool => async (name, args, env) => (calls.push([name, args, env?.KEYREF_LETTER]), { code: 0, stdout: "", stderr: "", ...result });
  const plist = (external: boolean, bus: string): string => `<dict><key>BusProtocol</key>\n\t<string>${bus}</string><key>RemovableMediaOrExternalDevice</key>\n\t<${external}/></dict>`;
  test.each([["a partition of the built-in disk", plist(false, "Apple Fabric"), true], ["a disk image", plist(true, "Disk Image"), true], ["a USB disk", plist(true, "USB"), false], ["nothing that can be read", "", null]])("macOS, %s", async (_name, stdout, same) => {
    const calls: unknown[] = [];
    const dir = await folderIn(disk.path);
    expect(await sharesDrive({ dir, home, run: tool(calls, { stdout }), platform: "darwin", deviceOf })).toBe(same);
    expect(calls).toEqual([["mount", [], undefined], ["diskutil", ["info", "-plist", disk.path], undefined]]); // the volume, not the folder: diskutil knows no folders
  });
  // The words in the names of the partitions are in the language of Windows; only the first number is the disk.
  const LISTS = { same: "C:=Disk #0, Partition #2\r\nD:=Disk #0, Partition #3\r\n", usb: "C:=\ub514\uc2a4\ud06c #0, \ud30c\ud2f0\uc158 #2\r\nD:=\ub514\uc2a4\ud06c #1, \ud30c\ud2f0\uc158 #0\r\n", spanned: "C:=Disk #0, Partition #1\r\nD:=Disk #1, Partition #0\r\nD:=Disk #0, Partition #4\r\n" };
  const onWindows = (result: Partial<ToolResult>, calls: unknown[] = []) => sharesDrive({ dir: "d:\\keyref-backup", home: "C:\\Users\\x\\keyref", run: tool(calls, result), platform: "win32", deviceOf: async (path) => BigInt(path.charCodeAt(0)) });
  test("Windows: are both letters on one disk", async () => {
    const calls: [string, readonly string[]][] = [];
    expect([await onWindows({ stdout: LISTS.same }, calls), await onWindows({ stdout: LISTS.usb }), await onWindows({ stdout: LISTS.spanned })]).toEqual([true, false, true]);
    expect(calls.map((c) => c[0])).toEqual(["powershell"]);
    expect(calls[0]![1].at(-1)).toContain("Win32_LogicalDiskToPartition"); // Get-Partition may need an administrator
  });
  test("Windows: only the two letters are asked about, so a network drive that is gone holds no answer about a USB disk", async () => {
    const calls: [string, readonly string[]][] = [];
    await onWindows({ stdout: LISTS.usb }, calls);
    const query = calls[0]![1].at(-1)!;
    expect([...new Set(query.match(/[A-Z]:/g))].sort()).toEqual(["C:", "D:"]);
    for (const asked of query.split("Get-CimInstance ").slice(1)) expect(asked).toMatch(/^(Win32_LogicalDisk -Filter 'DeviceID='{2}D:'{3}|-Query \('ASSOCIATORS OF \{Win32_LogicalDisk\.DeviceID='{3} \+ \$letter)/);
    expect(query).not.toContain('"');
  });
  test("Windows: a place without a letter is asked nothing and gets no answer", async () => {
    const calls: unknown[] = [];
    for (const dir of ["\\\\nas\\backup", "';:\\x"]) expect(await sharesDrive({ dir, home: "C:\\x", run: tool(calls, { stdout: LISTS.usb }), platform: "win32", deviceOf: async (path) => BigInt(path.charCodeAt(0)) })).toBeNull();
    expect(calls).toEqual([]);
  });
  test("Windows: an error, or a letter that is on no disk it knows, is no answer", async () => {
    expect([await onWindows({ code: 1, stdout: LISTS.usb }), await onWindows({ stdout: "" }), await onWindows({ stdout: "C:=Disk #0, Partition #2" })]).toEqual([null, null, null]);
  });
  // D187: another device, unless the computer is connected to itself.
  const ownAddress = Object.values(networkInterfaces()).flat().find((a) => a?.internal === false && a.family === "IPv4")?.address ?? "127.0.0.1";
  const onNetwork = async (source: string, type: string, names: Partial<ToolResult> = {}): Promise<boolean | null> => {
    const run: RunTool = async (name, args) => {
      if (name === "mount") return { code: 0, stdout: `/dev/disk3s1 on / (apfs, local)\n${source} on ${disk.path} (${type}, nodev, nosuid)\n`, stderr: "" };
      if (name === "scutil") return { code: 0, stdout: args[1] === "ComputerName" ? "\uc11c\uc7ac\u2019s Mac\n" : "seojae-mac\n", stderr: "", ...names };
      return { code: 1, stdout: "", stderr: "" }; // diskutil knows no network drive
    };
    return sharesDrive({ dir: await folderIn(disk.path), home, run, platform: "darwin", deviceOf });
  };
  test.each([
    ["//me@nas.local/backup", "smbfs"], ["//me:x%40y@DiskStation._smb._tcp.local/My%20Files", "smbfs"], ["//192.0.2.7:4450/backup", "smbfs"], ["//me@[2001:db8::7]/backup", "smbfs"],
    ["//me@nas/backup", "afpfs"], ["nas.local:/volume1/backup", "nfs"], ["[2001:db8::7]:/backup", "nfs"], ["https://dav.example.com:5006/home/", "webdav"],
  ])("macOS, a network drive is another device: %s (%s)", async (source, type) => {
    expect(await onNetwork(source, type)).toBe(false);
  });
  test.each([
    ["//me@localhost/backup", "smbfs"], ["//me@LOCALHOST:4450/backup", "smbfs"], ["//me@127.0.0.1/backup", "smbfs"], ["//me@[::1]/backup", "smbfs"], ["localhost:/backup", "nfs"], ["http://127.0.0.1:8080/", "webdav"],
    [`//me@${hostname()}/backup`, "smbfs"], [`//me@${ownAddress}/backup`, "smbfs"], ["//me@Seojae-Mac.local/backup", "smbfs"], ["//me@%EC%84%9C%EC%9E%AC%E2%80%99s%20Mac._smb._tcp.local/backup", "smbfs"],
  ])("macOS, this computer connected to itself is not: %s (%s)", async (source, type) => {
    expect(await onNetwork(source, type)).toBe(true);
  });
  test("macOS: a network drive whose computer cannot be read, or an own name that cannot, is no answer", async () => {
    expect([await onNetwork("afp_0TQCeP0IXk2v", "afpfs"), await onNetwork("//me@nas.local/backup", "smbfs", { code: 1 }), await onNetwork("//me@%E0%A4%A/backup", "smbfs")]).toEqual([null, null, null]);
  });
  test("macOS: a program that shows a folder as a disk is not a network drive that macOS knows", async () => {
    expect(await onNetwork("me@nas.local:/backup", "macfuse")).toBeNull();
  });
  test("Windows: a network drive is another device, this computer connected to itself is not, also when the disks are refused", async () => {
    const drive = (provider: string, code = 0) => onWindows({ code, stdout: `D:=${provider}\r\n${code === 0 ? "C:=Disk #0, Partition #2\r\n" : ""}` });
    for (const there of ["\\\\nas\\backup", "\\\\192.0.2.7\\backup 1", "\\\\dav.example.com@SSL@5006\\DavWWWRoot"]) expect([there, await drive(there), await drive(there, 1)]).toEqual([there, false, false]);
    for (const own of ["\\\\localhost\\backup", "\\\\127.0.0.1\\d$", `\\\\${hostname().toUpperCase()}\\backup`, `\\\\${ownAddress}\\backup`, "\\\\wsl$\\Ubuntu", "\\\\wsl.localhost\\Ubuntu"]) expect([own, await drive(own)]).toEqual([own, true]);
    expect(await drive("")).toBeNull();
  });
  test("the same volume: yes, and no tool is asked", async () => {
    const calls: unknown[] = [];
    expect(await sharesDrive({ dir: await folderIn(user), home, run: tool(calls, { stdout: plist(true, "USB") }), platform: "darwin", deviceOf })).toBe(true);
    expect(calls).toEqual([]);
  });
  test("a tool that fails gives no answer, which is not another disk", async () => {
    expect(await sharesDrive({ dir: await folderIn(disk.path), home, run: async () => Promise.reject(new Error("x")), platform: "darwin", deviceOf })).toBeNull();
    expect(await sharesDrive({ dir: await folderIn(disk.path), home, run: tool([], { code: 1, stdout: plist(true, "USB") }), platform: "darwin", deviceOf })).toBeNull();
  });
});
