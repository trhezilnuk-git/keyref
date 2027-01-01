// The file backup of a whole computer (design 5.8): real core, real sync, real git, a stand-in for the external disk.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { openBackupFile, putOnDisk } from "../src/backup-file";
import { restorePendingPath, readBackup, type BackupFile } from "../src/state-files";
import { makeBackupWorld, ref, type BackupWorld, type Computer } from "./helpers/backup-world";
import { fakeValue, makeFixture, PASSWORD, type Fixture } from "./helpers/core-fixture";
import { fakeDisk, type FakeDisk } from "./helpers/fake-disk";
import { findLeaks, needlesOf } from "./helpers/leak-scan";
import { removeDir } from "./helpers/remove-dir";

setDefaultTimeout(60_000);
const MINUTE = 60_000;
let fx: Fixture & { dispose(): void };
let world: BackupWorld;
let a: Computer;
let disk: FakeDisk;
beforeAll(async () => void (fx = await makeFixture()));
afterAll(() => fx.dispose());
beforeEach(async () => {
  world = await makeBackupWorld(fx);
  disk = fakeDisk(world.root);
  world.places.push({ name: "USB", path: disk.path, freeBytes: 1 });
  a = await world.computer("a");
  await a.backup.tick(); // sees that it is unlocked: what comes after is an ordinary change
});
afterEach(() => world.dispose());

const folder = (): string => join(disk.path, "keyref-backup");
const files = (): string[] => readdirSync(folder()).filter((n) => n.endsWith(".krbak")).sort();
const state = async (c: Computer = a): Promise<BackupFile> => (await readBackup(c.home)) as BackupFile;
const check = (path: string): ReturnType<typeof openBackupFile> => openBackupFile(path, { vaultId: fx.vaultId, keysFor: () => fx.keys }, null);
const commit = async (c: Computer = a): Promise<void> => void (await c.sync.syncNow());
const minutes = async (n: number, c: Computer = a): Promise<void> => {
  for (let i = 0; i < n * 6; i++) {
    c.clock.advance(MINUTE / 6);
    await c.backup.tick();
  }
};

test("TC-040 a backup now: the file is there, passes every check and holds the last change", async () => {
  await a.backup.setFolder(disk.path, false);
  await a.put(ref("a"), fakeValue()); // not committed yet
  const { file, at } = await a.backup.now();
  expect(files()).toEqual([file]);
  expect(file).toMatch(new RegExp(`^keyref-backup-${fx.vaultId.slice(0, 8)}-${a.deviceId.slice(0, 8)}-20261230-060000Z\\.krbak$`));
  const head = (await a.git("rev-parse", "HEAD")).trim();
  expect((await check(join(folder(), file))).header.head).toBe(head);
  expect(await a.git("status", "--porcelain")).toBe("");
  expect(await state()).toMatchObject({ lastOkAt: at, lastHead: head, lastFile: file, lastError: null, pendingSince: null });
});

test("TC-040 by itself: 60 seconds after the last change, at the latest 5 minutes after the first, and not again without one", async () => {
  await a.backup.setFolder(disk.path, false);
  await a.backup.now();
  await a.put(ref("a"), fakeValue());
  await commit();
  await minutes(0.5);
  expect(files()).toHaveLength(1);
  expect((await state()).pendingSince).not.toBeNull();
  await minutes(1);
  expect(files()).toHaveLength(2);
  await minutes(20);
  expect(files()).toHaveLength(2);
  for (let i = 0; i < 12; i++) {
    await a.put(ref("a"), fakeValue()); // a change every half minute
    await commit();
    await minutes(0.5);
  }
  expect(files()).toHaveLength(3);
});

test("what waited while the computer was locked is backed up as soon as it is unlocked", async () => {
  await a.backup.setFolder(disk.path, false);
  await a.backup.now();
  await a.put(ref("a"), fakeValue());
  await commit();
  a.core.lock();
  await minutes(10);
  expect(files()).toHaveLength(1);
  await a.core.unlock(PASSWORD);
  await a.backup.tick();
  expect(files()).toHaveLength(2);
});

test("TC-041 no plain value, password, initial key or settings file of this computer in a backup", async () => {
  const values = [fakeValue(), fakeValue(), fakeValue()];
  await a.put(ref("a"), values[0] as string, { description: `note ${values[2]}` });
  await commit();
  await a.put(ref("a"), values[1] as string);
  await a.backup.setFolder(disk.path, false);
  const { file } = await a.backup.now();
  const path = join(folder(), file);
  const bundle = join(world.root, "x.bundle");
  await openBackupFile(path, { vaultId: fx.vaultId, keysFor: () => fx.keys }, bundle);
  // The bundle is packed, so every file it holds, old ones included, is taken out and searched as well.
  const out = join(world.root, "x.git");
  await a.git("clone", "--quiet", "--mirror", bundle, out);
  const inside = (...args: string[]): Promise<string> => a.git("--git-dir", out, ...args);
  const ids = (await inside("cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)")).trim().split("\n");
  const blobs = await Promise.all(ids.filter((l) => l.endsWith(" blob")).map((l) => inside("cat-file", "blob", l.split(" ")[0] as string)));
  const commits = await inside("log", "--all", "--format=%H %s %an %ae");
  const names = (await inside("log", "--all", "--name-only", "--format=")).split("\n").filter((l) => l !== "");
  const device = JSON.parse(readFileSync(join(a.home, "device.json"), "utf8")) as { wrapped: { ciphertext: string } };
  const needles = needlesOf([
    ...values.map((value, i) => ({ label: `value ${i}`, value })),
    { label: "password", value: PASSWORD },
    { label: "initial key", value: fx.initialKey },
    { label: "record key", value: fx.keys.record },
    { label: "wrapped key", value: device.wrapped.ciphertext },
    { label: "folder", value: a.home },
  ]);
  expect(blobs.length).toBeGreaterThan(4);
  for (const [name, bytes] of [["file", readFileSync(path)], ["objects", Buffer.from(blobs.join("\n"))], ["commits", Buffer.from(commits)]] as const) expect(findLeaks(name, bytes, needles)).toEqual([]);
  expect([...new Set(names.map((l) => l.replace(/[0-9a-f-]{36,64}/, "*")))].sort()).toEqual([".gitattributes", "devices/*.json", "records/*.json", "vault.json"]);
});

test("TC-042 two computers in one folder: five files each, and neither touches the other's or anything else", async () => {
  await a.put(ref("a"), fakeValue());
  await commit();
  const b = await world.computer("b", { from: a, start: Date.parse("2026-12-30T05:30:00.000Z") });
  await a.backup.setFolder(disk.path, false);
  await b.backup.setFolder(disk.path, false);
  const other = ["keyref-backup-00000000-11111111-20200101-000000Z.krbak", "notes.txt", `keyref-backup-${fx.vaultId.slice(0, 8)}-${a.deviceId.slice(0, 8)}-old.krbak`];
  for (const name of other) writeFileSync(join(folder(), name), "x");
  const first = await b.backup.now();
  for (let i = 0; i < 6; i++) {
    a.clock.advance(MINUTE);
    await a.backup.now();
  }
  expect(files()).toContain(first.file);
  for (let i = 0; i < 5; i++) {
    b.clock.advance(MINUTE);
    await b.backup.now();
  }
  const of = (c: Computer): string[] => files().filter((n) => n.includes(`-${c.deviceId.slice(0, 8)}-2026`));
  expect([of(a).length, of(b).length]).toEqual([5, 5]);
  for (const name of [...of(a), ...of(b)]) await check(join(folder(), name));
  for (const name of other) expect(readFileSync(join(folder(), name), "utf8")).toBe("x");
});

test("two backups in one second, and a clock that was set back: the new file is never the one that goes", async () => {
  await a.backup.setFolder(disk.path, false);
  const made = new Set<string>();
  for (let i = 0; i < 6; i++) made.add((await a.backup.now()).file);
  expect(made.size).toBe(6);
  a.clock.advance(-48 * 60 * MINUTE);
  const { file } = await a.backup.now();
  expect(files()).toContain(file);
  expect(files()).toHaveLength(5);
});

describe("TC-043 the disk", () => {
  test("pulled out: nothing is written elsewhere, and it is backed up when it is back", async () => {
    await a.backup.setFolder(disk.path, false);
    await a.backup.now();
    await a.put(ref("a"), fakeValue());
    await commit();
    disk.unplug();
    await expect(a.backup.now()).rejects.toMatchObject({ code: "unavailable", reason: "folder-missing" });
    await minutes(30);
    expect(readdirSync(join(world.root, "Volumes"))).toEqual([]);
    const waiting = await state();
    expect(waiting).toMatchObject({ lastError: "folder-missing" });
    expect(waiting.lastFile).not.toBeNull(); // the last good one is still named
    disk.plug();
    await minutes(11);
    expect(files()).toHaveLength(2);
    expect(await state()).toMatchObject({ lastError: null, pendingSince: null });
  });
  test("another disk with the same name is not written to", async () => {
    await a.backup.setFolder(disk.path, false);
    disk.replace();
    await expect(a.backup.now()).rejects.toMatchObject({ reason: "folder-missing" });
    expect(readdirSync(disk.path)).toEqual([]);
    await fsp.mkdir(folder());
    await expect(a.backup.now()).rejects.toMatchObject({ reason: "folder-missing" });
    expect(readdirSync(folder())).toEqual([]);
  });
  test("seven days away: the time of the first change that waits stays", async () => {
    await a.backup.setFolder(disk.path, false);
    await a.backup.now();
    await a.put(ref("a"), fakeValue());
    await commit();
    disk.unplug();
    await minutes(1);
    const { pendingSince } = await state();
    for (let day = 0; day < 8; day++) {
      a.clock.advance(24 * 60 * MINUTE);
      await a.put(ref("a"), fakeValue());
      await commit();
      await a.backup.tick();
    }
    expect((await state()).pendingSince).toBe(pendingSince as string);
    expect(a.clock.now() - Date.parse(pendingSince as string)).toBeGreaterThan(7 * 24 * 60 * MINUTE);
  });
  test("pulled out in the middle of the write: folder-missing, and the vault as it was", async () => {
    await a.backup.setFolder(disk.path, false);
    const before = a.files();
    a.hook.current = async (args) => {
      if (args[0] === "bundle" && args[1] === "list-heads") disk.unplug();
      return null;
    };
    await expect(a.backup.now()).rejects.toMatchObject({ reason: "folder-missing" });
    expect(readdirSync(join(world.root, "Volumes"))).toEqual([]);
    expect(a.files()).toEqual(before);
  });
});

// D185: what the screen says is what is on the disk now, not what was true when the backup was made.
describe("the state says what is there now", () => {
  const shown = async () => (await a.backup.status()).folder;
  // The made-up disk gets a number of its own, as a real one has.
  const twoDisks = (): void => {
    world.disks.deviceOf = async (path) => (await fsp.stat(path), path.startsWith(disk.path) && existsSync(join(world.root, "Volumes", "USB")) ? 2n : 1n);
  };
  const backedUp = async (): Promise<string> => {
    await a.put(ref("first"), fakeValue());
    await a.backup.setFolder(disk.path, false);
    return (await a.backup.now()).file;
  };

  test("the file is there; then it is deleted; a new backup puts it right", async () => {
    twoDisks();
    const file = await backedUp();
    expect(await shown()).toMatchObject({ there: "file", sameDisk: false, cloudPlace: false, changed: false, late: false });
    await fsp.rm(join(folder(), file));
    expect(await shown()).toMatchObject({ there: "no-file", lastError: null, lastBytes: null });
    await a.backup.now();
    expect(await shown()).toMatchObject({ there: "file" });
  });
  test("a file that was cut short since is no backup", async () => {
    const file = await backedUp();
    await fsp.truncate(join(folder(), file), 100);
    expect(await shown()).toMatchObject({ there: "no-file", lastBytes: null });
  });
  test("the folder is deleted while the disk is plugged in", async () => {
    twoDisks();
    await backedUp();
    await removeDir(folder());
    expect(await shown()).toMatchObject({ there: "no-folder", lastError: null });
  });
  test("the disk is pulled out: away, and whether a key changed since", async () => {
    twoDisks();
    await backedUp();
    disk.unplug();
    expect(await shown()).toMatchObject({ there: "away", changed: false });
    await a.put(ref("second"), fakeValue());
    expect(await shown()).toMatchObject({ there: "away", changed: true }); // also before the commit
    await commit();
    expect(await shown()).toMatchObject({ there: "away", changed: true });
    disk.plug();
    await minutes(2);
    expect(await shown()).toMatchObject({ there: "file", changed: false });
  });
  test("a changed key that is not in a backup after fifteen minutes: late, though nothing failed", async () => {
    await backedUp();
    await a.put(ref("second"), fakeValue());
    await commit();
    await a.backup.tick(); // sees the change; then no backup is made, whatever the reason
    expect(await shown()).toMatchObject({ changed: true, late: false, lastError: null });
    a.clock.advance(16 * MINUTE);
    expect(await shown()).toMatchObject({ late: true, lastError: null });
  });
  test("a changed key that could not even be committed is late too", async () => {
    await backedUp();
    a.clock.advance(Date.now() - a.clock.now()); // the time of the file is the real one
    await a.put(ref("second"), fakeValue());
    expect(await shown()).toMatchObject({ changed: true, late: false });
    a.clock.advance(16 * MINUTE);
    await a.backup.tick();
    expect(await shown()).toMatchObject({ changed: true, late: true });
  });
  describe("is it on another disk: asked when the app starts and with each backup, also for a folder that is chosen already", () => {
    let asked: string[];
    let answer: boolean | null;
    // What 0.1 left: no answer to the question and no size of the last file.
    const fromOldVersion = async (): Promise<BackupFile> => {
      twoDisks();
      await backedUp();
      const { lastBytes: _bytes, diskChecked: _checked, ...old } = await state();
      a.core.lock();
      writeFileSync(join(a.home, "backup.json"), JSON.stringify(old));
      a = await world.computer("a", { home: a.home }); // the new version starts
      [asked, answer] = [[], false];
      world.disks.sharesDrive = async (dir) => (asked.push(dir), answer);
      return old as BackupFile;
    };
    const started = async (ready: () => Promise<boolean>): Promise<void> => {
      const stop = a.backup.start();
      try {
        for (let i = 0; i < 100 && !(await ready()); i++) await Bun.sleep(20);
      } finally {
        stop();
      }
    };
    const checked = async (): Promise<boolean> => (await shown())?.diskChecked === true;

    test("a good USB disk after the update: not known for a moment, then known by itself, with the same folder and file", async () => {
      const old = await fromOldVersion();
      expect(await shown()).toMatchObject({ there: "file", sameDisk: false, diskChecked: false });
      expect(asked).toEqual([]); // looking at the state starts no program
      await started(checked);
      expect(await shown()).toMatchObject({ there: "file", sameDisk: false, diskChecked: true, changed: false, late: false, lastError: null });
      expect(await state()).toEqual({ ...old, diskChecked: true });
      await minutes(5);
      await shown();
      expect(asked).toEqual([folder()]); // once
    });
    test("also while the computer is locked", async () => {
      await fromOldVersion();
      a.core.lock();
      await started(checked);
      expect(await checked()).toBe(true);
    });
    test("the other volume of the computer's own disk, chosen with the old version: the same disk", async () => {
      await fromOldVersion();
      answer = true;
      await started(checked);
      expect(await shown()).toMatchObject({ there: "file", sameDisk: true, diskChecked: true });
    });
    test("the disk is unplugged at the start: asked when it is back, without a restart or a changed key", async () => {
      await fromOldVersion();
      disk.unplug();
      await started(async () => false);
      expect([await checked(), asked]).toEqual([false, []]);
      disk.plug();
      await minutes(1);
      expect([await checked(), asked]).toEqual([true, [folder()]]);
    });
    test("no answer: still not known, and asked again after a minute, not at every tick", async () => {
      await fromOldVersion();
      answer = null;
      await started(async () => asked.length > 0);
      await minutes(0.5);
      expect([await checked(), asked.length]).toEqual([false, 1]);
      answer = false;
      await minutes(1);
      expect([await checked(), asked.length]).toEqual([true, 2]);
    });
    test("still no answer after three times: it cannot be checked, until an answer comes after all", async () => {
      await fromOldVersion();
      answer = null;
      const cannot = async (): Promise<boolean | undefined> => (await shown())?.diskUncheckable;
      expect(await cannot()).toBe(false); // not asked yet
      await started(async () => asked.length > 0);
      await minutes(1);
      expect([asked.length, await cannot()]).toEqual([2, false]); // a slow start is no reason to buy a disk
      await minutes(2);
      expect([asked.length, await cannot()]).toEqual([3, true]);
      answer = false;
      await minutes(4);
      expect([await checked(), await cannot()]).toEqual([true, false]);
      answer = null;
      for (let i = 0; i < 3; i++) await a.backup.now();
      expect([await checked(), await cannot()]).toEqual([true, false]); // what was known stays
    });
    test("without an answer it is asked less and less often: after 1, 2, 4 minutes, and at last once an hour", async () => {
      await fromOldVersion();
      answer = null;
      await started(async () => asked.length > 0);
      const after: number[] = [];
      for (let minute = 1, before = 1; minute <= 260; minute++) {
        await minutes(1);
        if (asked.length > before) after.push(minute);
        before = asked.length;
      }
      expect(after).toEqual([1, 3, 7, 15, 31, 63, 123, 183, 243]);
    });
    test("a disk that is plugged in again, or a press on 'back up now', is asked about at once", async () => {
      await fromOldVersion();
      answer = null;
      await started(async () => asked.length > 0);
      await minutes(20);
      const before = asked.length;
      disk.unplug();
      await minutes(0.5);
      expect(asked.length).toBe(before);
      disk.plug();
      await minutes(0.2);
      expect(asked.length).toBe(before + 1);
      await a.backup.now();
      expect(asked.length).toBe(before + 2);
    });
    test("a disk that stops while it is asked about holds no save, no choice of a folder and no backup by itself", async () => {
      await fromOldVersion();
      world.disks.sharesDrive = (dir) => (asked.push(dir), new Promise(() => {}));
      const from = Date.now();
      const choosing = a.backup.setFolder(disk.path, false);
      await a.put(ref("second"), fakeValue());
      expect(Date.now() - from).toBeLessThan(350); // not after the limit of the disk
      await choosing;
      expect(await shown()).toMatchObject({ there: "no-file", diskChecked: false });
      await minutes(2);
      expect(await shown()).toMatchObject({ there: "file", changed: false, lastError: null });
      await a.put(ref("third"), fakeValue());
      await commit();
      await minutes(2);
      expect(await shown()).toMatchObject({ there: "file", changed: false });
      expect(asked).toHaveLength(1); // a question that hangs is not asked again on top of itself
    });
    test("choosing a folder looks at the disk outside the line of saves", async () => {
      let open = (): void => {};
      const busy = a.core.enqueue(() => new Promise<void>((resolve) => (open = resolve)), { vault: false });
      await expect(a.backup.setFolder(join(world.root, "no-such-folder"), false)).rejects.toMatchObject({ reason: "no-folder" });
      open();
      await busy;
    });
    test("another folder is asked about from the beginning", async () => {
      await fromOldVersion();
      answer = null;
      for (let i = 0; i < 3; i++) await a.backup.now();
      expect((await shown())?.diskUncheckable).toBe(true);
      await a.backup.setFolder(disk.path, false);
      expect((await shown())?.diskUncheckable).toBe(false);
    });
    test("each backup asks once more, and what was known stays when there is no answer", async () => {
      await fromOldVersion();
      await a.backup.now();
      expect([await checked(), asked.length]).toEqual([true, 1]);
      answer = null;
      await a.backup.now();
      expect([await checked(), (await shown())?.sameDisk, asked.length]).toEqual([true, false, 2]);
      answer = true;
      await a.backup.now();
      expect([await checked(), (await shown())?.sameDisk, asked.length]).toEqual([true, true, 3]);
    });
    test("a folder chosen without an answer is not known either", async () => {
      await fromOldVersion();
      answer = null;
      await a.backup.setFolder(disk.path, false);
      expect(await shown()).toMatchObject({ sameDisk: false, diskChecked: false });
    });
  });
  test("a cloud folder by its name only is no cloud place", async () => {
    await fsp.mkdir(join(world.root, "user", "Sync"));
    await a.backup.setFolder(join(world.root, "user", "Sync"), true);
    await a.backup.now();
    expect(await shown()).toMatchObject({ there: "file", sameDisk: true, cloud: true, cloudPlace: false });
  });
  test("another volume of the computer's own disk is the same disk", async () => {
    twoDisks();
    for (const [bus, sameDisk] of [["USB", false], ["Disk Image", true]] as const) {
      world.disks.bus = bus;
      await a.backup.setFolder(disk.path, false);
      expect([bus, (await state()).sameDisk]).toEqual([bus, sameDisk]);
    }
  });
  test("a disk that does not answer: the state comes all the same, a save goes on, and a backup gives up without one", async () => {
    await backedUp();
    const before = files();
    world.disks.look = () => new Promise(() => {});
    const from = Date.now();
    expect(await shown()).toMatchObject({ there: "unseen" });
    const failed = a.backup.now().catch((err: unknown) => err);
    await a.put(ref("second"), fakeValue());
    expect(Date.now() - from).toBeLessThan(2000);
    expect(await failed).toMatchObject({ code: "unavailable", reason: "no-answer" });
    expect(files()).toEqual(before);
    expect(await state()).toMatchObject({ lastError: null });
  });
  test("a list of disks that does not answer does not hold the state", async () => {
    await backedUp();
    world.disks.places = () => new Promise(() => {});
    expect(await a.backup.status()).toMatchObject({ folder: { there: "file" }, places: [] });
  });
});

// A network drive that goes away in the middle of a write must not stop the saving of keys.
describe("the disk stops while the backup is written", () => {
  // The write waits at the gate; then it goes on as the real one.
  const gate = (): { puts: string[]; open: () => void } => {
    let open = (): void => {};
    const closed = new Promise<void>((resolve) => (open = resolve));
    const puts: string[] = [];
    world.disks.put = async (sealed, target, signal) => {
      puts.push(target);
      await closed;
      await putOnDisk(sealed, target, signal);
    };
    return { puts, open: () => open() };
  };
  const writing = async (puts: string[]): Promise<void> => {
    for (let i = 0; i < 200 && puts.length === 0; i++) await Bun.sleep(5);
  };
  const late = (work: Promise<unknown>): Promise<unknown> => work.catch((err: unknown) => err);

  test("keys are saved all the while, the backup gives up, and nothing half is left when the disk comes back", async () => {
    await a.backup.setFolder(disk.path, false);
    const { file } = await a.backup.now();
    const { puts, open } = gate();
    const failed = late(a.backup.now());
    await writing(puts);
    const from = Date.now();
    await a.put(ref("a"), fakeValue());
    expect(Date.now() - from).toBeLessThan(300); // before the backup gives up
    expect(await failed).toMatchObject({ code: "unavailable", reason: "no-answer" });
    expect(await state()).toMatchObject({ lastError: "no-answer", lastFile: file });
    expect(await late(a.backup.now())).toMatchObject({ reason: "no-answer" });
    expect(puts).toHaveLength(1); // no second write on top of the one that hangs
    open();
    await Bun.sleep(50);
    expect(readdirSync(folder()).filter((n) => n.includes("krbak"))).toEqual([file]);
    await minutes(12);
    expect(files()).toHaveLength(2);
    expect(await state()).toMatchObject({ lastError: null, pendingSince: null });
    expect(readdirSync(a.home).filter((n) => n.startsWith(".backup-"))).toEqual([]);
  });
  test("a key that changes meanwhile is in the next backup", async () => {
    await a.backup.setFolder(disk.path, false);
    const { puts, open } = gate();
    const first = a.backup.now();
    await writing(puts);
    await a.put(ref("meanwhile"), fakeValue());
    await commit();
    open();
    await first;
    expect((await a.backup.status()).folder).toMatchObject({ changed: true, lastError: null });
    await minutes(2);
    expect(files()).toHaveLength(2);
    expect((await a.backup.status()).folder).toMatchObject({ changed: false });
    expect((await check(join(folder(), files()[1]!))).header.head).toBe((await state()).lastHead!);
  });
  test("locked meanwhile: the file is whole and counts", async () => {
    await a.backup.setFolder(disk.path, false);
    const { puts, open } = gate();
    const made = a.backup.now();
    await writing(puts);
    a.core.lock();
    await a.core.enqueue(async () => {}, { vault: false }); // the keys are wiped now
    open();
    const { file } = await made;
    await check(join(folder(), file));
    expect(await state()).toMatchObject({ lastFile: file, lastError: null });
  });
  test("another folder, or none, chosen meanwhile: what was chosen stays, and the new folder gets its own backup", async () => {
    await a.backup.setFolder(disk.path, false);
    const { puts, open } = gate();
    const made = a.backup.now();
    await writing(puts);
    const other = join(world.root, "other");
    await fsp.mkdir(other);
    await a.backup.setFolder(other, false);
    open();
    await made;
    expect(await state()).toMatchObject({ dir: join(other, "keyref-backup"), lastFile: null, lastOkAt: null });
    await minutes(2);
    expect(readdirSync(join(other, "keyref-backup")).filter((n) => n.endsWith(".krbak"))).toHaveLength(1);
    const again = gate();
    const last = a.backup.now();
    await writing(again.puts);
    await a.backup.off();
    again.open();
    await last;
    expect(await readBackup(a.home)).toBeNull();
  });
  test("two that were asked for at once are written one after the other", async () => {
    await a.backup.setFolder(disk.path, false);
    let [busy, most] = [0, 0];
    world.disks.put = async (...given) => {
      most = Math.max(most, ++busy);
      await Bun.sleep(30);
      await putOnDisk(...given);
      busy--;
    };
    await Promise.all([a.backup.now(), a.backup.now(), minutes(2)]);
    expect([most, files().length]).toEqual([1, 2]);
  });
});

describe("a backup that fails", () => {
  test("keeps the files that are there, says why, and is tried again after ten minutes, not before", async () => {
    await a.backup.setFolder(disk.path, false);
    const { file } = await a.backup.now();
    await a.put(ref("a"), fakeValue());
    await commit();
    a.hook.current = async (args) => (args[0] === "bundle" ? { code: 128, stdout: "", stderr: "fatal: write error: No space left on device" } : null);
    await minutes(2);
    expect(files()).toEqual([file]);
    expect(await state()).toMatchObject({ lastError: "no-space", lastFile: file });
    a.hook.current = null;
    await minutes(8);
    expect(files()).toHaveLength(1);
    await minutes(2);
    expect(files()).toHaveLength(2);
  });
  test("a backup that was asked for and failed is made good later, though nothing changed, and counts no days", async () => {
    await a.backup.setFolder(disk.path, false);
    await a.backup.now();
    disk.unplug();
    await expect(a.backup.now()).rejects.toMatchObject({ reason: "folder-missing" });
    disk.plug();
    await minutes(5);
    expect(await state()).toMatchObject({ lastError: "folder-missing", pendingSince: null });
    await minutes(7);
    expect(await state()).toMatchObject({ lastError: null, pendingSince: null });
  });
  test("too-big is tried again only after a change", async () => {
    await a.backup.setFolder(disk.path, false);
    a.hook.current = async (args) => {
      if (args[0] !== "bundle" || args[1] !== "create") return null;
      await fsp.writeFile(String(args[3]), "");
      await fsp.truncate(String(args[3]), 256 * 1024 * 1024 + 1);
      return { code: 0, stdout: "", stderr: "" };
    };
    await minutes(2);
    expect(await state()).toMatchObject({ lastError: "too-big" });
    const tries = (): number => a.calls.filter((c) => c[0] === "bundle" && c[1] === "create").length;
    const before = tries();
    await minutes(60);
    expect(tries()).toBe(before);
    await a.put(ref("a"), fakeValue());
    await commit();
    await minutes(2);
    expect(tries()).toBe(before + 1);
  });
  test("what a write that was cut left on the disk goes with the next one", async () => {
    await a.backup.setFolder(disk.path, false);
    const { file } = await a.backup.now();
    const left = join(folder(), `${file}.0123456789abcdef.part`);
    const theirs = join(folder(), `keyref-backup-${fx.vaultId.slice(0, 8)}-22222222-20261230-060000Z.krbak.0123456789abcdef.part`);
    for (const path of [left, theirs]) writeFileSync(path, "half");
    await a.backup.now();
    expect([await Bun.file(left).exists(), await Bun.file(theirs).exists()]).toEqual([false, true]);
  });
});

describe("the folder and what the screen gets", () => {
  test("off: no more backups, and the files stay", async () => {
    await a.backup.setFolder(disk.path, false);
    const { file } = await a.backup.now();
    await a.backup.off();
    expect(await readBackup(a.home)).toBeNull();
    await expect(a.backup.now()).rejects.toMatchObject({ code: "bad_request", reason: "not-set" });
    await a.put(ref("a"), fakeValue());
    await commit();
    await minutes(10);
    expect(files()).toEqual([file]);
  });
  test("the state: folder, last file with its size, disks, and whether a restore waits", async () => {
    expect(await a.backup.status()).toEqual({ folder: null, places: world.places, restorePending: false });
    await a.backup.setFolder(disk.path, false);
    const { file, at } = await a.backup.now();
    writeFileSync(restorePendingPath(a.home), "{}");
    const shown = await a.backup.status();
    expect(shown).toMatchObject({ folder: { dir: folder(), cloud: false, lastOkAt: at, lastFile: file, lastError: null }, restorePending: true });
    expect(shown.folder?.lastBytes).toBe((await fsp.stat(join(folder(), file))).size);
    expect(Object.keys(shown.folder ?? {})).not.toContain("folderId");
  });
  test("a cloud folder without a yes changes nothing", async () => {
    const cloud = join(world.root, "user", "Dropbox");
    await fsp.mkdir(cloud);
    await expect(a.backup.setFolder(cloud, false)).rejects.toMatchObject({ reason: "cloud" });
    expect(await readBackup(a.home)).toBeNull();
    await a.backup.setFolder(cloud, true);
    expect(await state()).toMatchObject({ cloud: true });
  });
  test("locked: no backup", async () => {
    await a.backup.setFolder(disk.path, false);
    a.core.lock();
    await expect(a.backup.now()).rejects.toMatchObject({ code: "locked" });
    expect(files()).toEqual([]);
  });
});
