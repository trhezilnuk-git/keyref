// Settings, file backup (ui/backup-view.js; screens SCR-004 and 005), against a scripted server.
import { describe, expect, test } from "bun:test";
import type { FakeElement } from "./helpers/fake-dom";
import { reader, Refusal, screenDeps, usePage, type Answer } from "./helpers/screen-deps";
import { en, ko } from "./helpers/ui-text";

const { backupLine, buildBackupSettings, problemText, sizeText } = (await import(`../ui/backup-view.js?as-module`.toString())) as typeof import("../ui/backup-view.js");
const page = usePage();
const FOLDER = {
  dir: "/Volumes/KEYS/keyref-backup", cloud: false, cloudPlace: false, sameDisk: false, there: "file", diskChecked: true, changed: false, late: false, lastOkAt: "2026-12-30T05:10:00.000Z", lastFile: "keyref-backup-3fa9c1d2-7b21e0aa-20261230-051000Z.krbak",
  lastTriedAt: "2026-12-30T05:10:00.000Z", lastError: null as string | null, pendingSince: null as string | null, lastBytes: 84_000 as number | null,
};
const PLACES = [{ name: "KEYS", path: "/Volumes/KEYS", freeBytes: 14e9 }, { name: "Backup HD", path: "/Volumes/Backup HD", freeBytes: 412e9 }];
const status = (folder: unknown = FOLDER, places: unknown = PLACES) => ({ folder, places, restorePending: false, recovered: null });
const PASSWORD_BOX = ko("common.password_check");

function open(backup: unknown, form: string | null = null, answers: Record<string, Answer> = {}, remote: unknown = { mode: "off" }, sync: unknown = null) {
  const s = screenDeps(answers, { remote, backup, sync });
  const view = buildBackupSettings({ ...s.deps, form }) as { node: FakeElement; update(): void };
  return { ...s, view, on: reader(view.node, s.fields) };
}

describe("the state", () => {
  test("backed up: the time, the folder on an external disk, the last file and its size, the warning about the initial key", () => {
    const { on } = open(status());
    for (const piece of [ko("backup.ok"), FOLDER.dir, ko("backup.external"), FOLDER.lastFile, "84", ko("backup.key_apart"), ko("backup.inside")]) expect(on.text()).toContain(piece);
    expect(on.text()).not.toContain("`");
    expect([on.link("폴더 바꾸기"), on.link("이 폴더의 파일로 복구"), on.link("파일 백업 끄기")]).toEqual(["#/settings/backup/folder", "#/settings/restore", "#/settings/backup/off"]);
  });
  test("no folder: it says so, and the main button chooses one", () => {
    const { on } = open(status(null));
    expect(on.text()).toContain(ko("backup.none"));
    expect(on.link("백업 폴더 정하기")).toBe("#/settings/backup/folder");
  });
  test.each([["ko", ko], ["en", en]] as const)("%s: every failure has its own words, and the last good time stays", (_lang, t) => {
    const words = ["folder-missing", "no-space", "write-failed", "verify-failed", "too-big"].map((lastError) => problemText(t, { ...FOLDER, lastError }));
    expect(new Set(words).size).toBe(5);
    expect(words[0]).toContain("KEYS");
    expect(problemText(t, { ...FOLDER, dir: "/Users/x/keyref-backup", lastError: "folder-missing" })).toBe(t("backup.error.folder-gone"));
    // a disk that was put away only has to come back: that is said first, another folder after it
    for (const key of ["backup.error.folder-missing", "backup.error.folder-gone"]) {
      const text = t(key, { disk: "KEYS" });
      const [back, other] = [text.search(/다시 꽂|plug (it|the disk ‘KEYS’) in again/i), text.search(/폴더를 (바꾸|다시 정하)|choose (another|the) folder/i)];
      expect([key, back > 0, other > back]).toEqual([key, true, true]);
    }
    const { on } = open(status({ ...FOLDER, lastError: "no-space" }));
    expect(on.text()).toContain(ko("backup.bad"));
    expect(on.text()).toContain("마지막으로 성공한 백업");
  });
  test("a cloud folder and one on the same disk are named", () => {
    expect(open(status({ ...FOLDER, cloud: true, cloudPlace: true })).on.text()).toContain(ko("backup.cloud"));
    expect(open(status({ ...FOLDER, dir: "/Users/x/keyref-backup", sameDisk: true })).on.text()).toContain(ko("backup.same_disk"));
  });
  test("the line in the settings list, and a size in this language", () => {
    expect(backupLine(ko, status())).toContain("백업됨");
    expect([backupLine(ko, status(null)), backupLine(ko, null), backupLine(ko, status({ ...FOLDER, lastError: "no-space" }))]).toEqual([ko("settings.backup_none"), ko("settings.unread"), ko("backup.bad")]);
    expect([sizeText(en, 999), sizeText(en, 84_000), sizeText(en, 1_500_000), sizeText(en, 14e9)]).toEqual(["999 byte", "84 kB", "1.5 MB", "14 GB"]);
  });
});

describe("back up now", () => {
  test("makes one, reads the state again and says it was checked", async () => {
    const s = open(status(), null, { "POST /web/backup/now": () => ({ file: "new.krbak", at: "2026-12-30T06:00:00.000Z" }), "GET /web/backup": () => status({ ...FOLDER, lastFile: "new.krbak" }) });
    await s.on.button("지금 백업").fire("click");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /web/backup/now", "GET /web/backup"]);
    expect([s.on.text().includes("new.krbak"), s.notices]).toEqual([true, [ko("backup.done")]]);
  });
  test("a try that leaves the state as it was says itself why nothing was made", async () => {
    for (const [reason, there, words] of [["folder-missing", "away", ko("backup.error.folder-missing", { disk: "KEYS" })], ["no-answer", "unseen", ko("backup.error.no-answer")]] as const) {
      const now = status({ ...FOLDER, there, lastError: reason === "folder-missing" ? reason : null });
      const s = open(now, null, { "POST /web/backup/now": () => { throw new Refusal("unavailable", reason); }, "GET /web/backup": () => now });
      await s.on.button("지금 백업").fire("click");
      expect([reason, s.notices]).toEqual([reason, [words]]);
    }
  });
  test("a failure shows in the state; while a cut restore is not undone the box says why, and the poll leaves it there", async () => {
    let why = new Refusal("unavailable", "no-space");
    const s = open(status(), null, { "POST /web/backup/now": () => { throw why; }, "GET /web/backup": () => status({ ...FOLDER, lastError: "no-space" }) });
    await s.on.button("지금 백업").fire("click");
    expect(s.on.text()).toContain(ko("backup.error.no-space"));
    expect(s.notices).toEqual([]);
    why = new Refusal("unavailable", "restore-pending");
    await s.on.button("지금 백업").fire("click");
    s.deps.model.backup = status();
    s.view.update();
    expect(s.on.text()).toContain("blocked");
  });
});

describe("choose the folder", () => {
  const good: Record<string, Answer> = { "POST /web/backup/folder": () => status(), "POST /web/backup/now": () => ({}), "GET /web/backup": () => status() };
  test("a USB stick or an external disk is advised over a folder that syncs to the internet, whatever is plugged in", () => {
    for (const places of [PLACES, []]) expect(open(status(null, places), "folder").on.text()).toContain("인터넷에 동기화되는 폴더 대신 USB나 외장 디스크를 권합니다.");
  });
  test("the disks that are plugged in, the first one chosen; the password; then the first backup at once", async () => {
    const s = open(status(null), "folder", good);
    expect(s.on.text()).toContain("KEYS");
    expect(s.on.text()).toContain("412");
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.calls[0]).toEqual({ method: "POST", path: "/web/backup/folder", body: { password: "pw", path: "/Volumes/KEYS", acceptCloud: false } });
    expect(s.calls[1]?.path).toBe("/web/backup/now");
    expect(page.hash).toBe("#/settings/backup");
  });
  test("no disk: it says so and asks for a path; an empty path sends nothing", async () => {
    const s = open(status(null, []), "folder", good);
    expect(s.on.text()).toContain(ko("backup.no_disks"));
    await s.on.submit();
    expect(s.calls).toEqual([]);
    expect(s.on.text()).toContain(ko("backup.folder.not-absolute"));
  });
  test("a cloud folder is asked about: only with the tick is it sent again, and another path forgets the tick", async () => {
    const s = open(status(null, []), "folder", { ...good, "POST /web/backup/folder": (body) => { if (!body.acceptCloud) throw new Refusal("conflict", "cloud"); return status(); } });
    s.on.input("폴더 경로").value = "/Users/x/Library/Mobile Documents/com~apple~CloudDocs";
    const warning = () => s.on.all().find((n) => n.props.class === "notice warn" && n.textContent.includes(ko("backup.cloud_title"))) as FakeElement;
    expect(warning().hidden).toBe(true);
    await s.on.submit();
    expect(warning().hidden).toBe(false);
    await s.on.submit();
    expect(s.calls).toHaveLength(1);
    expect(s.on.text()).toContain(ko("backup.cloud_first"));
    s.on.byId("cloud-ok").checked = true;
    await s.on.input("폴더 경로").fire("input");
    expect([warning().hidden, s.on.byId("cloud-ok").checked]).toEqual([true, false]);
    await s.on.submit();
    s.on.byId("cloud-ok").checked = true;
    await s.on.submit();
    expect(s.calls.filter((c) => c.path === "/web/backup/folder").map((c) => c.body.acceptCloud)).toEqual([false, false, true]);
  });
  test.each(["no-folder", "not-absolute", "not-writable", "inside-vault", "link", "network-path"])("%s: the reason in words, and the typed path stays", async (reason) => {
    const s = open(status(null, []), "folder", { "POST /web/backup/folder": () => { throw new Refusal("bad_request", reason); } });
    s.on.input("폴더 경로").value = "/somewhere";
    await s.on.submit();
    expect(s.on.text()).toContain(ko(`backup.folder.${reason}`));
    expect(s.on.input("폴더 경로").value).toBe("/somewhere");
  });
  test("the first backup fails: the folder is set all the same and the state says why", async () => {
    const s = open(status(null), "folder", { ...good, "POST /web/backup/now": () => { throw new Refusal("unavailable", "no-space"); } });
    await s.on.submit();
    expect(page.hash).toBe("#/settings/backup");
    expect(s.notices).toEqual([ko("backup.folder_set")]);
  });
});

test("off: warns when nothing else is a backup, sends the password", async () => {
  const s = open(status(), "off", { "POST /web/backup/folder/off": () => status(null), "GET /web/backup": () => status(null) });
  expect(s.on.text()).toContain(ko("backup.off_none"));
  s.on.input(PASSWORD_BOX).value = "pw";
  await s.on.submit();
  expect(s.calls[0]).toEqual({ method: "POST", path: "/web/backup/folder/off", body: { password: "pw" } });
  expect(open(status(), "off", {}, { mode: "on" }, { problem: null, lastSyncedAt: new Date().toISOString(), lastSeenRemote: "a".repeat(40) }).on.text()).not.toContain(ko("backup.off_none"));
});
