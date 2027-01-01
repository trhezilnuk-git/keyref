// D179 and D180: one of the two backups is enough, and only when it really works. One function decides; the settings list, the two
// backup pages, the band and the chip say the same for every state.
import { describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { reader, screenDeps, usePage } from "./helpers/screen-deps";
import { en, ko } from "./helpers/ui-text";

const load = (file: string) => import(`../ui/${file}?as-module`.toString());
const { backupChoice } = (await load("backup-choice.js")) as typeof import("../ui/backup-choice.js");
const { alertsOf, chipOf } = (await load("alerts.js")) as typeof import("../ui/alerts.js");
const { buildSettingsView } = (await load("settings-view.js")) as typeof import("../ui/settings-view.js");
const { buildBackupSettings } = (await load("backup-view.js")) as typeof import("../ui/backup-view.js");
const { buildRemoteSettings } = (await load("remote.js")) as typeof import("../ui/remote.js");
const { buildKeyCheckSettings } = (await load("keycheck.js")) as typeof import("../ui/keycheck.js");
usePage();

const AT = "2026-12-30T05:10:00.000Z";
const NOW = Date.now(); // the last upload has to be a fresh one
const OFF = { mode: "off" };
const ON = { mode: "on", repo: "octo-fake/vault-fake", account: "octo-fake", reason: null, checkedAt: AT, inherited: false };
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const SENT = { status: "synced", lastSyncedAt: ago(1), lastSeenRemote: "a".repeat(40), problem: null as string | null };
const files = (extra: Record<string, unknown> = {}) => ({
  folder: { dir: "/Volumes/KEYS/keyref-backup", cloud: null, sameDisk: false, lastOkAt: AT, lastError: null, pendingSince: null, lastFile: "a.krbak", lastBytes: 84_000, there: "file", cloudPlace: false, diskChecked: true, changed: false, late: false, ...extra },
  places: [], restorePending: false, recovered: null,
});
const NO_FILES = { ...files(), folder: null };
type State = { remote: unknown; backup: unknown; sync: unknown };
const both = (remote: unknown, backup: unknown, sync: unknown = SENT): State => ({ remote, backup, sync });

// state: [GitHub mark, file mark, the line under "Backup", which band, the chip (null: the sync state as before)]
const STATES: [string, State, [string | null, string | null, string, string[], string | null]][] = [
  ["both off", both(OFF, NO_FILES), ["mark.one", "mark.one", "settings.backup_needed", ["none"], "chip.off"]],
  ["GitHub only", both(ON, NO_FILES), ["mark.done", "mark.skip", "settings.backup_done", [], null]],
  ["files only", both(OFF, files()), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["both", both(ON, files()), ["mark.done", "mark.done", "settings.backup_both", [], null]],
  ["GitHub stopped, no files", both({ ...ON, mode: "stopped", reason: "public" }, NO_FILES), ["mark.one", "mark.one", "settings.backup_needed", ["stopped"], "chip.stopped"]],
  ["GitHub stopped, files work", both({ ...ON, mode: "stopped", reason: "public" }, files()), ["mark.skip", "mark.done", "settings.backup_done", ["stopped"], "chip.stopped"]],
  ["GitHub never sent", both(ON, NO_FILES, { ...SENT, lastSeenRemote: null }), ["mark.one", "mark.one", "settings.backup_needed", [], null]],
  ["GitHub has a sync problem", both(ON, NO_FILES, { ...SENT, problem: "auth" }), ["mark.one", "mark.one", "settings.backup_needed", [], null]],
  ["files fail", both(OFF, files({ lastError: "no-space" })), ["mark.one", "mark.one", "settings.backup_needed", ["failed"], "chip.off"]],
  ["files fail, GitHub works", both(ON, files({ lastError: "no-space" })), ["mark.done", "mark.skip", "settings.backup_done", ["failed"], null]],
  ["files on the same disk", both(OFF, files({ sameDisk: true })), ["mark.one", "mark.one", "settings.backup_needed", ["same-disk"], "chip.off"]],
  ["files in a cloud folder", both(OFF, files({ sameDisk: true, cloud: true, cloudPlace: true })), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["files wait for the first one", both(OFF, files({ lastOkAt: null })), ["mark.one", "mark.one", "settings.backup_needed", [], "chip.off"]],
  ["nothing read yet, or locked", both(null, null, null), ["mark.one", "mark.one", "settings.backup_unknown", [], null]],
  ["offline, no files", both(ON, NO_FILES, { ...SENT, problem: "offline" }), ["mark.one", "mark.one", "settings.backup_unknown", [], null]],
  ["offline at the check, no files", both({ ...ON, mode: "stopped", reason: "offline" }, NO_FILES), ["mark.one", "mark.one", "settings.backup_unknown", [], null]],
  ["files work, GitHub not read", both(null, files(), null), [null, "mark.done", "settings.backup_some", [], null]],
  // D185: each way in which "done" stops being true
  ["the last file was deleted", both(OFF, files({ there: "no-file", lastBytes: null })), ["mark.one", "mark.one", "settings.backup_needed", ["gone"], "chip.off"]],
  ["the folder was deleted", both(OFF, files({ there: "no-folder", lastBytes: null })), ["mark.one", "mark.one", "settings.backup_needed", ["gone"], "chip.off"]],
  ["the folder was deleted and the next backup failed", both(OFF, files({ there: "no-folder", lastError: "folder-missing", changed: true })), ["mark.one", "mark.one", "settings.backup_needed", ["gone"], "chip.off"]],
  ["the folder was deleted before the first backup", both(OFF, files({ there: "no-folder", lastOkAt: null })), ["mark.one", "mark.one", "settings.backup_needed", ["gone"], "chip.off"]],
  ["the folder was deleted, GitHub works", both(ON, files({ there: "no-folder" })), ["mark.done", "mark.skip", "settings.backup_done", ["gone"], null]],
  ["the disk is unplugged, nothing changed", both(OFF, files({ there: "away", lastBytes: null })), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["the same, after a try without the disk", both(OFF, files({ there: "away", lastError: "folder-missing" })), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["the disk is unplugged, a key changed", both(OFF, files({ there: "away", changed: true })), ["mark.one", "mark.one", "settings.backup_needed", [], "chip.off"]],
  ["the disk is unplugged, and the last backup failed", both(OFF, files({ there: "away", lastError: "no-space" })), ["mark.one", "mark.one", "settings.backup_needed", ["failed"], "chip.off"]],
  ["plugged in again, nothing changed", both(OFF, files({ lastError: "folder-missing" })), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["plugged in again, a key changed", both(OFF, files({ lastError: "folder-missing", changed: true })), ["mark.one", "mark.one", "settings.backup_needed", [], "chip.off"]],
  ["a cloud by its name only, on this disk", both(OFF, files({ sameDisk: true, cloud: true })), ["mark.one", "mark.one", "settings.backup_needed", ["same-disk"], "chip.off"]],
  ["a change waits too long, without an error", both(OFF, files({ changed: true, late: true, pendingSince: ago(20) })), ["mark.one", "mark.one", "settings.backup_needed", [], "chip.off"]],
  ["a change waits since a moment", both(OFF, files({ changed: true, pendingSince: ago(2) })), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["another disk or not: not checked yet", both(OFF, files({ diskChecked: false })), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.checking"]],
  ["another disk or not: cannot be checked", both(OFF, files({ diskChecked: false, diskUncheckable: true })), ["mark.one", "mark.one", "settings.backup_needed", [], "chip.uncheckable"]],
  ["cannot be checked, and unplugged", both(OFF, files({ there: "away", diskChecked: false, diskUncheckable: true })), ["mark.one", "mark.one", "settings.backup_needed", [], "chip.uncheckable"]],
  ["cannot be checked, GitHub works", both(ON, files({ diskChecked: false, diskUncheckable: true })), ["mark.done", "mark.skip", "settings.backup_done", [], null]],
  ["cannot be checked, GitHub stopped", both({ ...ON, mode: "stopped", reason: "public" }, files({ diskChecked: false, diskUncheckable: true })), ["mark.one", "mark.one", "settings.backup_needed", ["stopped"], "chip.stopped"]],
  ["a state without that check", both(OFF, files({ diskChecked: undefined })), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.checking"]],
  ["not checked yet, and unplugged", both(OFF, files({ there: "away", diskChecked: false })), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.checking"]],
  ["not checked yet, GitHub works", both(ON, files({ diskChecked: false })), ["mark.done", null, "settings.backup_some", [], null]],
  ["not checked yet, GitHub stopped", both({ ...ON, mode: "stopped", reason: "public" }, files({ diskChecked: false })), ["mark.one", "mark.one", "settings.backup_unknown", ["stopped"], "chip.stopped"]],
  ["a real cloud place on this disk needs no such check", both(OFF, files({ sameDisk: true, cloudPlace: true, diskChecked: false })), ["mark.skip", "mark.done", "settings.backup_done", [], "chip.files"]],
  ["the disk does not answer", both(OFF, files({ there: "unseen" })), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.off"]],
  ["a state without the look at the disk", both(OFF, files({ there: undefined })), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.off"]],
  ["the repository was deleted", both({ ...ON, mode: "stopped", reason: "no-access" }, NO_FILES), ["mark.one", "mark.one", "settings.backup_needed", ["stopped"], "chip.stopped"]],
  ["signed out of GitHub", both({ ...ON, mode: "stopped", reason: "signed-out" }, NO_FILES), ["mark.one", "mark.one", "settings.backup_needed", ["stopped"], "chip.stopped"]],
  ["on, but nothing was sent for a while", both(ON, NO_FILES, { ...SENT, lastSyncedAt: ago(20) }), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.old"]],
  ["the same, and a key waits", both(ON, NO_FILES, { ...SENT, status: "pending", lastSyncedAt: ago(20) }), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.old"]],
  ["never a time of an upload", both(ON, NO_FILES, { ...SENT, lastSyncedAt: null }), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.old"]],
  ["a time that is still to come (the clock was set back)", both(ON, NO_FILES, { ...SENT, lastSyncedAt: ago(-60) }), ["mark.one", "mark.one", "settings.backup_unknown", [], "chip.old"]],
  ["a changed key is on its way", both(ON, NO_FILES, { ...SENT, status: "pending", lastSyncedAt: ago(2) }), ["mark.done", "mark.skip", "settings.backup_done", [], null]],
  ["GitHub works, files not read", both(ON, null), ["mark.done", null, "settings.backup_some", [], null]],
];

function screen(state: State, id: string | null = null, t: typeof ko = ko, keyCheck: unknown = { stage: "ok", dueAt: "2027-03-30T00:00:00.000Z", lastCheckAt: null, snoozedUntil: null, places: null }) {
  const s = screenDeps({}, { ...state, keyCheck }, t);
  const deps = {
    ...s.deps, selectedId: id, webdriverNotice: () => [], bindListKeys: () => {}, buildRemoteSettings, buildBackupSettings, buildKeyCheckSettings,
    buildRestoreSettings: () => ({ node: el("div") }), buildPasswordForm: () => ({ node: el("div") }), buildComputerForm: () => ({ node: el("div") }),
  };
  const view = buildSettingsView(deps) as unknown as { node: FakeElement; detail: FakeElement; update(): void };
  const row = (name: string) => view.node.all().find((n) => n.props.id === `settings-${name}`)!;
  const mark = (name: string) => row(name).all().find((n) => /^badge( |$)/.test(n.props.class ?? "")) ?? null;
  return { ...s, view, row, mark, on: reader(view.detail, s.fields), model: s.deps.model };
}
const groups = (view: { node: FakeElement }) => view.node.all().filter((n) => n.props.role === "group");

describe.each([["ko", ko], ["en", en]] as const)("%s: every state says one thing everywhere", (_lang, t) => {
  test.each(STATES)("%s", (_name, state, [github, file, line, bands, chip]) => {
    const { mark, row, view } = screen(state, null, t);
    expect([mark("github")?.textContent ?? null, mark("backup")?.textContent ?? null]).toEqual([github && t(github), file && t(file)]);
    expect(groups(view)[0]!.textContent).toContain(t(line));
    expect(alertsOf({ t, ...state, now: NOW } as any).map((a) => a.kind)).toEqual(bands);
    expect(chipOf({ t, ...state } as any)?.text ?? null).toEqual(chip && t(chip));
    // the line of the row does not say "backed up" where the mark says it is not done
    if (file === "mark.one" && state.backup) expect(row("backup").all().find((n) => n.props.class === "s")!.textContent).not.toBe(t("settings.backup_ok", { when: t.date(AT) }));
  });
  test.each(STATES)("%s: the two pages open with the same note, and never say 'not needed' without a backup that works", (_name, state, [github, file]) => {
    for (const [id, side, other, own, others] of [["github", "github", "files", github, file], ["backup", "files", "github", file, github]] as const) {
      const { view, on } = screen(state, id, t);
      const note = view.detail.all().find((n) => n.props.class === "notice backup-choice");
      const text = note?.textContent ?? "";
      if ((id === "github" ? state.remote : state.backup) === null) {
        expect([id, note]).toEqual([id, undefined]); // the page says only that it could not be read
        continue;
      }
      expect([id, text.includes(t(`choice.skip.${side}`))]).toEqual([id, own === "mark.skip"]);
      if (own === "mark.one") for (const key of ["choice.github", "choice.files"]) expect([id, key, text.includes(t(key))]).toEqual([id, key, true]);
      if (own === "mark.done") expect([id, text.includes(t(others === "mark.done" ? "choice.both" : `choice.done.${side}`)), text.includes(t(`choice.skip_short.${other}`))]).toEqual([id, true, others === "mark.skip"]);
      // nothing presses the person when the other one works
      if (own === "mark.skip") expect([id, on.all().filter((n) => /btn primary/.test(n.props.class ?? "")).length]).toEqual([id, 0]);
    }
  });
});

test("the decision itself: done, off and why not", () => {
  const of = (state: State) => backupChoice(state as any);
  expect(of(both(ON, files()))).toEqual({ github: "done", files: "done", state: "done" });
  expect(of(both(OFF, files({ sameDisk: true })))).toEqual({ github: "off", files: "same-disk", state: "needed" });
  expect(of(both(null, null, undefined))).toEqual({ github: "unread", files: "unread", state: "unknown" });
  // the repository was changed: the old time of the last upload is no proof for the new one
  expect(of(both(ON, NO_FILES, { ...SENT, lastSeenRemote: null })).github).toBe("waiting");
});

describe("the settings list", () => {
  test("three groups with a name, and the rows of each; the addresses and ids stay", () => {
    const { view } = screen(both(ON, NO_FILES));
    const list = view.node.all().find((n) => n.props.role === "listbox")!;
    expect(list.props["aria-label"]).toBe(ko("view.settings"));
    const found = groups(view).map((group) => {
      const title = group.all().find((n) => n.props.id === group.props["aria-labelledby"])!;
      return [title.textContent, title.props.role, group.all().filter((n) => n.props.role === "option").map((n) => [n.props.id, n.all().find((a) => a.tag === "a")!.props.href])];
    });
    const rows = (...ids: string[]) => ids.map((id) => [`settings-${id}`, `#/settings/${id}`]);
    expect(found).toEqual([
      ["백업", "presentation", rows("github", "backup", "restore")],
      ["비밀번호와 최초 키", "presentation", rows("password", "keycheck")],
      ["이 컴퓨터", "presentation", rows("computer")],
    ]);
    const first = groups(view)[0]!;
    expect(first.all().find((n) => n.props.id === first.props["aria-describedby"])!.textContent).toBe(ko("settings.backup_done"));
  });
  test("the marks of the other rows, in words", () => {
    const { mark, row } = screen(both(ON, NO_FILES));
    expect(["restore", "password", "keycheck", "computer"].map((id) => mark(id)!.textContent)).toEqual(["필요할 때", "완료", "완료", "선택"]);
    expect(row("password").textContent).toContain("바꾸기는 선택");
    expect(row("keycheck").textContent).toContain(ko("settings.keycheck_status", { date: ko.day("2027-03-30T00:00:00.000Z") }));
  });
  test("a check that is due is something to do now", () => {
    for (const stage of ["due", "overdue"]) {
      const { mark, row } = screen(both(ON, NO_FILES), null, ko, { stage, dueAt: AT, overdueAt: AT, lastCheckAt: null, snoozedUntil: null, places: null });
      expect([mark("keycheck")!.textContent, row("keycheck").textContent.includes(ko("settings.keycheck_now"))]).toEqual(["필수", true]);
    }
  });
  test("the marks and the line follow the state while the list is open", () => {
    const { mark, view, model } = screen(both(ON, NO_FILES), "backup");
    model.remote = { ...ON, mode: "stopped", reason: "public" };
    view.update();
    expect([mark("github")!.textContent, mark("backup")!.textContent]).toEqual([ko("mark.one"), ko("mark.one")]);
    expect(groups(view)[0]!.textContent).toContain(ko("settings.backup_needed"));
    expect(view.detail.textContent).toContain(ko("choice.needed"));
  });
});

describe("D185: the page says what is there now and what to do", () => {
  const page = (extra: Record<string, unknown>, remote: unknown = OFF) => screen(both(remote, files(extra)), "backup");
  const primary = (s: ReturnType<typeof page>) => s.on.all().filter((n) => n.props.class === "btn primary").map((n) => [n.textContent, n.props.href ?? "button"]);

  test("the folder is gone: choose it again", () => {
    const s = page({ there: "no-folder", lastBytes: null });
    expect(s.on.text()).toContain(ko("choice.why.files.no-folder"));
    expect(primary(s)).toEqual([[ko("backup.choose_again"), "#/settings/backup/folder"]]);
    expect(s.row("backup").textContent).toContain(ko("settings.backup_gone"));
  });
  test("the file is gone: back up now", () => {
    const s = page({ there: "no-file", lastBytes: null });
    expect(s.on.text()).toContain(ko("choice.why.files.no-file"));
    expect(primary(s)).toEqual([[ko("backup.now"), "button"]]);
  });
  test.each([["no-folder", "#/settings/backup/folder"], ["no-file", "backup"]] as const)("the band, %s: what to do is its first button", (there, act) => {
    const band = alertsOf({ t: ko, ...both(OFF, files({ there })), now: NOW } as any)[0]!;
    expect(band).toMatchObject({ kind: "gone", overdue: true, text: ko(`alert.${there}`) });
    expect(band.actions[0]).toMatchObject(act === "backup" ? { key: "backup.now", run: act } : { key: "backup.choose_again", href: act });
    expect(alertsOf({ t: ko, ...both(ON, files({ there })), now: NOW } as any)[0]).toMatchObject({ kind: "gone", overdue: false });
  });
  test("an unplugged disk: done, and the page and the list say that it is unplugged", () => {
    const s = page({ there: "away", lastBytes: null });
    expect(s.on.text()).toContain(ko("backup.unplugged"));
    expect(s.row("backup").textContent).toContain("디스크를 뽑아 둔 상태");
    const changed = page({ there: "away", changed: true });
    expect(changed.on.text()).toContain(ko("choice.why.files.away"));
    expect(changed.on.text()).not.toContain(ko("backup.unplugged"));
  });
  test("a cloud place: done, and keyref says that it does not know whether the file was sent", () => {
    const s = page({ sameDisk: true, cloud: true, cloudPlace: true });
    expect(s.on.text()).toContain(ko("backup.cloud_unknown"));
    expect(s.on.text()).toContain("올라갔는지");
  });
  test("a folder that is only named like a cloud: the same disk, and why it does not count", () => {
    const s = page({ sameDisk: true, cloud: true });
    expect(s.on.text()).toContain(ko("backup.same_disk"));
    expect(s.on.text()).toContain(ko("backup.cloud_guess"));
    expect(s.on.text()).not.toContain(ko("backup.cloud_unknown"));
  });
  test("not checked yet: says so and what comes next, and does not send the person to choose a folder", () => {
    const s = page({ diskChecked: false });
    expect(s.on.text()).toContain(ko("choice.why.files.checking"));
    expect(s.row("backup").textContent).toContain("확인 중");
    expect(primary(s)).toEqual([[ko("backup.now"), "button"]]);
    (s.model as any).backup = files();
    s.view.update();
    expect(s.mark("backup")!.textContent).toBe(ko("mark.done"));
  });
  test("a disk that cannot be checked: says so and what to do, never that it is still checking", () => {
    for (const extra of [{}, { there: "away" }]) {
      const s = page({ diskChecked: false, diskUncheckable: true, ...extra });
      expect(s.on.text()).toContain(ko("choice.why.files.uncheckable"));
      expect(s.on.text()).toContain("다른 USB나 외장 디스크");
      expect(s.row("backup").textContent).toContain("확인할 수 없음");
      for (const text of [s.on.text(), s.row("backup").textContent]) expect(text).not.toContain("확인 중");
    }
  });
  test("only a backup that counts wears the green badge", () => {
    const green = (extra: Record<string, unknown>) => page(extra).on.all().some((n) => n.tag === "span" && n.props.class === "badge ok" && n.textContent === ko("backup.ok"));
    expect([green({}), green({ there: "away" })]).toEqual([true, true]);
    for (const extra of [{ there: "no-file" }, { there: "no-folder" }, { there: "unseen" }, { diskChecked: false }, { diskChecked: false, diskUncheckable: true }, { there: "away", changed: true }, { late: true }, { sameDisk: true }, { lastError: "no-space" }]) expect([extra, green(extra)]).toEqual([extra, false]);
  });
  test("the open page follows when the folder is deleted", () => {
    const s = page({});
    (s.model as any).backup = files({ there: "no-folder", lastBytes: null });
    s.view.update();
    expect(s.mark("backup")!.textContent).toBe(ko("mark.one"));
    expect(s.on.text()).toContain(ko("choice.why.files.no-folder"));
  });
});

describe("the words of a backup that is not complete", () => {
  test("a file backup on the same disk says why it does not count, on its page and in the list", () => {
    const { on, row } = screen(both(OFF, files({ sameDisk: true })), "backup");
    expect(on.text()).toContain(ko("choice.why.files.same-disk"));
    expect(row("backup").textContent).toContain("같은 디스크에만");
  });
  test("a stop says the file backup goes on only when that one works", () => {
    const stopped = { ...ON, mode: "stopped", reason: "public" };
    const text = (backup: unknown) => alertsOf({ t: ko, ...both(stopped, backup), now: NOW } as any).find((a) => a.kind === "stopped")!.text;
    expect(text(files())).toContain("파일 백업은 계속됩니다");
    for (const weak of [files({ sameDisk: true }), files({ lastError: "no-space" }), null]) expect(text(weak)).not.toContain("파일 백업은 계속됩니다");
    expect(text(NO_FILES)).toContain("파일 백업도 꺼져 있어");
  });
  test("turning one off warns unless the other one works", () => {
    const panel = (build: typeof buildBackupSettings | typeof buildRemoteSettings, state: State) => (build({ ...screenDeps({}, { ...state }).deps, form: "off" }) as unknown as { node: FakeElement }).node.textContent;
    expect(panel(buildRemoteSettings, both(ON, files()))).toContain(ko("remote.off_files_on"));
    expect(panel(buildRemoteSettings, both(ON, files({ sameDisk: true })))).not.toContain(ko("remote.off_files_on"));
    expect(panel(buildBackupSettings, both(ON, files()))).not.toContain(ko("backup.off_none"));
    expect(panel(buildBackupSettings, both(ON, files(), { ...SENT, lastSeenRemote: null }))).toContain(ko("backup.off_none"));
  });
  test("the password and initial key pages say nothing about backups", () => {
    const keycheck = screen(both(OFF, NO_FILES), "keycheck").view.detail.textContent;
    const password = ["pw.title", "pw.lede", "pw.hint"].map((key) => ko(key)).join(" ");
    for (const text of [keycheck, password]) expect(text).not.toContain("백업");
  });
});
