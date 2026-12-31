// Computer names (S08-2 A): the sealed file, the limits, the first name, the label a screen gets. Fake keys only.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveKeys, generateInitialKey, type Keys } from "../src/crypto";
import {
  cleanDeviceName,
  defaultDeviceName,
  deviceNamePath,
  labelDevice,
  mergeDeviceName,
  normalizeDeviceName,
  openDeviceName,
  readComputerName,
  readDeviceNames,
  sealDeviceName,
  type DeviceNameFile,
} from "../src/device-name";
const ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "ffffffff-1111-4222-8333-444444444444";
const AT = "2026-12-25T05:00:00.000Z";
const LATER = "2026-12-25T06:00:00.000Z";
const DAY = 86_400_000;
const keys = (): Keys => deriveKeys(generateInitialKey(), randomBytes(16).toString("hex"));
const file = (over: Partial<DeviceNameFile> = {}): DeviceNameFile => ({ format: 1, deviceId: ID, name: "Office", updatedAt: AT, ...over });
describe("the limits of a name", () => {
  test("a name is kept composed, trimmed and plain; what cannot be stored is refused", () => {
    expect(normalizeDeviceName("  Office  ")).toBe("Office");
    expect(normalizeDeviceName("한글")).toBe("한글");
    expect(normalizeDeviceName("a".repeat(40))).toBe("a".repeat(40));
    for (const bad of ["a".repeat(41), "", "  ", "a/b", "a\\b", "a<b>", "a\nb", "a\u0000b", "a\u200bb"]) expect(normalizeDeviceName(bad)).toBeNull();
  });
  test("the first name is cut and cleaned, never refused: it is the computer's own name", () => {
    expect(cleanDeviceName("  Mac   Studio \n")).toBe("Mac Studio");
    expect(cleanDeviceName("Alice's <Mac>/Pro")).toBe("Alice's MacPro");
    expect([...(cleanDeviceName("x".repeat(60)) ?? "")].length).toBe(40);
    expect(cleanDeviceName("\u200b\u0000")).toBeNull();
    expect(defaultDeviceName("", ID)).toBe("Computer aaaa"); // "Computer " + the first 4 of the id
    expect(defaultDeviceName("///", ID)).toBe("Computer aaaa");
    expect(defaultDeviceName("desk", ID)).toBe("desk");
  });
});
describe("reading the computer's own name", () => {
  test("macOS: ComputerName from a fixed program, never a shell", async () => {
    const calls: string[][] = [];
    const run = async (argv: readonly string[]) => (calls.push([...argv]), { code: 0, stdout: "  Mac Studio  \n", stderr: "" });
    expect(await readComputerName(run, "darwin", ID)).toBe("Mac Studio");
    expect(calls).toEqual([["/usr/sbin/scutil", "--get", "ComputerName"]]);
  });
  test("no program on other systems, and a failing or empty answer falls back to the host name", async () => {
    let called = 0;
    const run = async () => (called++, { code: 1, stdout: "", stderr: "" });
    expect((await readComputerName(run, "win32", ID)).length).toBeGreaterThan(0);
    expect(called).toBe(0); // Windows and Linux: the OS API only
    expect((await readComputerName(run, "darwin", ID)).length).toBeGreaterThan(0);
    expect(called).toBe(1);
  });
});
describe("the sealed file", () => {
  test("nothing readable about the name is in it, and it opens only with the right key, path and id", () => {
    const k = keys();
    const path = deviceNamePath(ID);
    const sealed = sealDeviceName(file(), k, path);
    expect(sealed).not.toContain("Office");
    expect(sealed).not.toContain(ID);
    expect(openDeviceName(sealed, k, path, ID)).toEqual(file());
    expect(openDeviceName(sealed, k, deviceNamePath(OTHER), ID)).toBeNull(); // another path
    expect(openDeviceName(sealed, k, deviceNamePath(OTHER), OTHER)).toBeNull(); // another id: the associated data is path + id
    expect(openDeviceName(sealed, keys(), path, ID)).toBeNull();
    expect(openDeviceName(sealed.replace(/"tag":"(.)/, (_, first: string) => `"tag":"${first === "A" ? "B" : "A"}`), k, path, ID)).toBeNull();
  });
  test("a file for another id, an extra field or a date more than one day ahead is refused", () => {
    const k = keys();
    const path = deviceNamePath(ID);
    expect(openDeviceName(sealDeviceName(file({ deviceId: OTHER }), k, path), k, path, ID)).toBeNull();
    expect(openDeviceName(sealDeviceName({ ...file(), thisDevice: true } as DeviceNameFile, k, path), k, path, ID)).toBeNull(); // "this computer" is never in a file
    const ahead = new Date(Date.parse(AT) + 2 * DAY).toISOString();
    const sealed = sealDeviceName(file({ updatedAt: ahead }), k, path);
    expect(openDeviceName(sealed, k, path, ID, Date.parse(AT))).toBeNull();
    expect(openDeviceName(sealed, k, path, ID, Date.parse(AT) + 2 * DAY)).toEqual(file({ updatedAt: ahead }));
    const justInside = sealDeviceName(file({ updatedAt: new Date(Date.parse(AT) + DAY).toISOString() }), k, path);
    expect(openDeviceName(justInside, k, path, ID, Date.parse(AT))).not.toBeNull();
  });
});
describe("merging two files of one computer", () => {
  test("the later time wins; at a tie the larger bytes win, the same on both sides", () => {
    expect(mergeDeviceName(file({ name: "Old" }), file({ name: "New", updatedAt: LATER }))?.name).toBe("New");
    expect(mergeDeviceName(file({ name: "New", updatedAt: LATER }), file({ name: "Old" }))?.name).toBe("New");
    const a = file({ name: "Aaa" });
    const b = file({ name: "Zzz" });
    const left = sealDeviceName(a, keys(), deviceNamePath(ID));
    const right = sealDeviceName(b, keys(), deviceNamePath(ID));
    const winner = Buffer.from(left).compare(Buffer.from(right)) > 0 ? a : b;
    expect(mergeDeviceName(a, b, left, right)).toEqual(winner);
    expect(mergeDeviceName(b, a, right, left)).toEqual(winner);
    expect(mergeDeviceName(file({ deviceId: OTHER }), file({ updatedAt: LATER }))).toBeNull(); // another id is not a merge
  });
});
describe("what a screen gets beside an id", () => {
  test("an unknown id has a null name; the flag comes from the id, not from the name", () => {
    const names = new Map([[ID, "Office"]]);
    expect(labelDevice(OTHER, names, ID)).toEqual({ name: null, thisDevice: false, mark: null });
    expect(labelDevice(ID, names, ID)).toEqual({ name: "Office", thisDevice: true, mark: null });
    expect(labelDevice(ID, names, null)).toEqual({ name: "Office", thisDevice: false, mark: null });
    expect(labelDevice(OTHER, new Map(), OTHER)).toEqual({ name: null, thisDevice: true, mark: null }); // this computer, no name yet
  });
  test("the same name twice, or a look-alike letter, shows the first 8 characters of the id after it", () => {
    const twice = new Map([[ID, "Office"], [OTHER, "Office"]]);
    expect(labelDevice(ID, twice, null).mark).toBe(ID.slice(0, 8));
    expect(labelDevice(OTHER, twice, null).mark).toBe(OTHER.slice(0, 8));
    const look = new Map([[ID, "Office"], [OTHER, "Оffice"]]); // the second starts with a Cyrillic О
    expect(labelDevice(OTHER, look, null).mark).toBe(OTHER.slice(0, 8));
    expect(labelDevice(ID, look, null).mark).toBe(ID.slice(0, 8));
    expect(labelDevice(ID, new Map([[ID, "Office"], [OTHER, "Desk"]]), null).mark).toBeNull();
  });
  test("N1: a name that says this computer, in either language, shows the first 8 characters of the id after it", () => {
    for (const said of ["Office (이 컴퓨터)", "Office (This Computer)", "this-computer", "Оffice (thіs computer)"]) {
      expect(labelDevice(OTHER, new Map([[OTHER, said]]), ID)).toEqual({ name: said, thisDevice: false, mark: OTHER.slice(0, 8) });
    }
    expect(labelDevice(OTHER, new Map([[OTHER, "Computer room"]]), ID).mark).toBeNull();
  });
});
describe("reading the folder", () => {
  test("only files that open with this key become names; the rest is left out without an error", () => {
    const k = keys();
    const dir = mkdtempSync(join(tmpdir(), "kr-names-"));
    mkdirSync(join(dir, "devices"));
    writeFileSync(join(dir, "devices", `${ID}.json`), sealDeviceName(file(), k, deviceNamePath(ID)));
    writeFileSync(join(dir, "devices", `${OTHER}.json`), sealDeviceName(file({ deviceId: OTHER }), keys(), deviceNamePath(OTHER))); // another key
    writeFileSync(join(dir, "devices", "notes.txt"), "plain words");
    writeFileSync(join(dir, "devices", `${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.json`), "not json");
    expect([...readDeviceNames(dir, k)]).toEqual([[ID, "Office"]]);
    expect([...readDeviceNames(join(dir, "nowhere"), k)]).toEqual([]);
  });
});
