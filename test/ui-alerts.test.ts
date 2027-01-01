// The bands over every screen, the chip and the box for "nothing can be saved" (ui/alerts.js; SCR-009 and 012).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { reader } from "./helpers/screen-deps";
import { en, ko } from "./helpers/ui-text";

const { alertsOf, buildAlertBands, buildBlockedBox, chipOf } = (await import(`../ui/alerts.js?as-module`.toString())) as typeof import("../ui/alerts.js");
const { buildKeysView } = (await import(`../ui/keys-view.js?as-module`.toString())) as typeof import("../ui/keys-view.js");
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const daysAgo = (n: number): string => new Date(NOW - n * 86_400_000).toISOString();
const FOLDER = { dir: "/Volumes/KEYS/keyref-backup", there: "file", diskChecked: true, lastOkAt: daysAgo(1), lastError: null as string | null, pendingSince: null as string | null };
const backup = (folder: unknown, restorePending = false) => ({ folder, places: [], restorePending });
const ON = { mode: "on", repo: "octo-fake/vault-fake", account: "octo-fake", reason: null };
const stopped = (reason: string) => ({ ...ON, mode: "stopped", reason });
const kinds = (remote: unknown, state: unknown) => alertsOf({ t: ko, remote, backup: state, now: NOW }).map((a: { kind: string }) => a.kind);

describe("which band", () => {
  test("none while there is one backup that is not late; the strongest one when there is none at all", () => {
    expect(kinds(ON, backup(null))).toEqual([]);
    expect(kinds({ mode: "off" }, backup(FOLDER))).toEqual([]);
    expect(alertsOf({ t: ko, remote: { mode: "off" }, backup: backup(null), now: NOW })).toMatchObject([{ kind: "none", overdue: true }]);
  });
  test("a state that could not be read says nothing: no false alarm", () => {
    expect([kinds(null, null), kinds({ mode: "off" }, null), kinds(null, backup(null))]).toEqual([[], [], []]);
  });
  test("a disk that is away is quiet for a week and then late; other failures are said at once", () => {
    expect(kinds(ON, backup({ ...FOLDER, lastError: "folder-missing", pendingSince: daysAgo(6) }))).toEqual([]);
    expect(kinds(ON, backup({ ...FOLDER, lastError: "folder-missing", pendingSince: daysAgo(7) }))).toEqual(["stale"]);
    const [late] = alertsOf({ t: ko, remote: ON, backup: backup({ ...FOLDER, lastError: "folder-missing", pendingSince: daysAgo(9) }), now: NOW });
    expect(late).toMatchObject({ kind: "stale" });
    expect(late!.text).toContain("9일째");
    expect(late!.text).toContain("KEYS");
    expect(kinds(ON, backup({ ...FOLDER, lastError: "no-space" }))).toEqual(["failed"]);
  });
  test("a stop says why and whether a file backup is left; what passes by itself gets no band", () => {
    const [alone] = alertsOf({ t: ko, remote: stopped("public"), backup: backup(null), now: NOW });
    expect(alone).toMatchObject({ kind: "stopped", overdue: true });
    expect(alone!.text).toContain("파일 백업도 꺼져 있어");
    expect(alertsOf({ t: ko, remote: stopped("public"), backup: backup(FOLDER), now: NOW })[0]!.text).toContain("파일 백업은 계속됩니다");
    expect(alertsOf({ t: ko, remote: stopped("ask"), backup: backup(FOLDER), now: NOW })[0]).toMatchObject({ kind: "ask", actions: [{ href: "#/settings/github" }] });
    for (const reason of ["offline", "bad-answer", "git-blocked"]) expect([reason, kinds(stopped(reason), backup(FOLDER)), chipOf({ t: ko, remote: stopped(reason), backup: backup(FOLDER) })]).toEqual([reason, [], null]);
  });
  test("a cut restore that is not undone comes before every other band", () => {
    expect(kinds(stopped("public"), backup(FOLDER, true))).toEqual(["undo", "stopped"]);
  });
  test.each([["ko", ko], ["en", en]] as const)("%s: every band reads as whole sentences", (_lang, t) => {
    for (const remote of [{ mode: "off" }, stopped("ask"), stopped("public"), stopped("no-gh"), stopped("account-changed")]) {
      for (const state of [backup(null), backup({ ...FOLDER, lastError: "no-space" }), backup({ ...FOLDER, pendingSince: daysAgo(8) }, true)]) {
        for (const a of alertsOf({ t, remote, backup: state, now: NOW })) expect(a.text).not.toMatch(/[{}]|undefined|null|\.\.|  /);
      }
    }
  });
});

test("the chip: only here, sending stopped, saving stopped, or the sync state as before", () => {
  expect(chipOf({ t: ko, remote: { mode: "off" }, backup: backup(null) })).toEqual({ text: ko("chip.off"), kind: "off", href: "#/settings/github" });
  // D180: a file backup that works is not "only on this computer"; one on the same disk is
  expect(chipOf({ t: ko, remote: { mode: "off" }, backup: backup(FOLDER) })).toEqual({ text: ko("chip.files"), kind: "synced", href: "#/settings/backup" });
  expect(chipOf({ t: ko, remote: { mode: "off" }, backup: backup({ ...FOLDER, sameDisk: true }) })?.text).toBe(ko("chip.off"));
  expect(chipOf({ t: ko, remote: stopped("public"), backup: null })?.text).toBe(ko("chip.stopped"));
  expect(chipOf({ t: ko, remote: { mode: "off" }, backup: backup(null, true) })).toMatchObject({ text: ko("chip.undo"), kind: "problem", href: "#/settings/restore" });
  expect(chipOf({ t: ko, remote: ON, backup: backup(null) })).toBeNull();
});

test("Try again in the band waits for its answer and cannot be pressed twice", async () => {
  let finish: () => void = () => {};
  const asked: string[] = [];
  const alerts = alertsOf({ t: ko, remote: ON, backup: backup({ ...FOLDER, lastError: "no-space" }), now: NOW });
  const [band] = buildAlertBands({ el, t: ko, alerts, run: (name: string) => { asked.push(name); return new Promise<void>((r) => (finish = r)); } }) as FakeElement[];
  const button = reader(band!, []).button("다시 시도");
  const pressed = button.fire("click");
  expect([button.disabled, button.textContent, asked]).toEqual([true, ko("backup.running"), ["backup"]]);
  finish();
  await pressed;
  expect([button.disabled, button.textContent]).toEqual([false, "다시 시도"]);
});

describe("nothing can be saved (SCR-012)", () => {
  test("the box: three things to do; a try that did not help says when, one that failed says why", async () => {
    let answer: () => Promise<boolean> = async () => false;
    const box = buildBlockedBox({ el, t: ko, messageOf: () => "no answer", recover: () => answer() }) as unknown as FakeElement;
    const on = reader(box, []);
    expect(on.all().filter((n) => n.tag === "li")).toHaveLength(3);
    await on.button("다시 시도").fire("click");
    expect(on.text()).toContain("방금 다시 시도했습니다");
    answer = async () => Promise.reject(new Error("x"));
    await on.button("다시 시도").fire("click");
    expect(on.text()).toContain("no answer");
    expect(on.button("다시 시도").disabled).toBe(false);
  });
  test("a key being edited keeps its new value and the password, and shows the box instead of an error", async () => {
    const box = el("div", { class: "save-blocked" }, "blocked box");
    const fields: { label: string; input: FakeElement }[] = [];
    let n = 0;
    const secret = { id: "s1", ref: "keyref://a/b?mcp=keyref", service: "a", name: "b", description: "", envName: null, exposed: false, conflicts: [], updatedAt: daysAgo(1), createdAt: daysAgo(2) };
    const view = buildKeysView({
      el, t: ko, model: { secrets: [secret], projects: [], approvals: [] }, guide: () => null, field: (label: string, input: FakeElement) => { fields.push({ label, input }); return el("div", {}, label, input); },
      secretInput: () => el("textarea", {}), accountName: () => null, badge: (text: string) => el("span", {}, text), webdriverNotice: () => [], notify: () => {}, messageOf: () => "an error", dropSessionOn: () => false,
      api: async () => Promise.reject({ code: "unavailable", reason: "restore-pending" }), refresh: async () => {}, redraw: (c: FakeElement, build: () => FakeElement[]) => c.replaceChildren(...build()), when: () => "", refLabel: (r: string) => r,
      nextFieldId: () => ++n, selectedId: "s1", form: "edit", ApiError: Error, gettingStarted: () => null, saveBlocked: (err: { reason?: string }) => (err.reason === "restore-pending" ? box : null),
    }) as { detail: FakeElement };
    const on = reader(view.detail, fields);
    on.input(ko("key.new_value")).value = "typed value";
    on.input(ko("common.password_check")).value = "pw";
    await on.submit();
    expect(on.text()).toContain("blocked box");
    expect(on.text()).not.toContain("an error");
    expect([on.input(ko("key.new_value")).value, on.input(ko("common.password_check")).value]).toEqual(["typed value", "pw"]);
  });
});

// app.js runs only in a browser, so this reads its source.
test("the sync button also reads the state of the repository: its check may just have stopped the upload", () => {
  const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
  const pressed = /syncChip\.addEventListener\("click"[\s\S]*?\n  \}\);/.exec(app)?.[0] ?? "";
  expect(pressed.indexOf('api("POST", "/web/sync"')).toBeGreaterThan(0);
  expect(pressed.indexOf("takeBackups(await loadBackups())")).toBeGreaterThan(pressed.indexOf('api("POST", "/web/sync"'));
});
