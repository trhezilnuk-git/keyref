// Settings, GitHub backup (ui/remote.js; screens SCR-003, 007, 008, 011): the state, the reason and what to do, the address with
// "is this your own account?", off, and asking again. The first setup's address box: test/ui-setup.test.ts.
import { describe, expect, test } from "bun:test";
import { focused, type FakeElement } from "./helpers/fake-dom";
import { reader, Refusal, screenDeps, usePage, type Answer } from "./helpers/screen-deps";
import { en, ko } from "./helpers/ui-text";

const { buildRemoteSettings, reasonLines, remoteLine, whyStopped } = (await import(`../ui/remote.js?as-module`.toString())) as typeof import("../ui/remote.js");
const page = usePage();
const REPO = "octo-fake/vault-fake";
const ADDRESS = `https://github.com/${REPO}`;
const ON = { mode: "on", repo: REPO, account: "octo-fake", reason: null, checkedAt: "2026-12-30T05:00:00.000Z", inherited: false };
const OFF = { mode: "off" };
const stopped = (reason: string, more = {}) => ({ ...ON, mode: "stopped", reason, ...more });
const PASSED = { ok: true, repo: REPO, account: "octo-fake", ownerId: 42, vault: "none" };
const PASSWORD_BOX = ko("common.password_check");
const REASONS = ["not-owner", "org", "public", "fork", "shared", "invited", "deploy-key", "moved", "account-changed", "address", "cannot-check", "other-vault", "vault-unreadable", "vault-unrelated", "not-github"];

function open(remote: unknown, form: string | null = null, answers: Record<string, Answer> = {}, more: Record<string, unknown> = {}) {
  const s = screenDeps(answers, { remote, backup: { folder: null }, refused: null, ...more });
  const view = buildRemoteSettings({ ...s.deps, form }) as { node: FakeElement; update(): void };
  return { ...s, view, on: reader(view.node, s.fields) };
}

describe("the reasons", () => {
  test.each([["ko", ko], ["en", en]] as const)("%s: every reason has a title, what happened and something to do, with every name filled in", (_lang, t) => {
    for (const reason of REASONS) {
      for (const where of ["field", "settings"]) {
        const { title, what, todo } = reasonLines(t, { reason, repo: REPO, account: "octo-fake", where });
        expect([reason, title.length > 5, what.length > 10, todo.length > 0]).toEqual([reason, true, true, true]);
        expect([title, what, ...todo].join(" ")).not.toMatch(/[{}]|undefined|null/);
      }
    }
  });
  test("a check that could not be made: nothing was sent, with the same things to do; a reason without a repository name still reads as a sentence", () => {
    const one = reasonLines(ko, { reason: "cannot-check", repo: REPO, account: null });
    for (const reason of ["offline", "bad-answer", "git-blocked"]) expect(reasonLines(ko, { reason, repo: REPO, account: null })).toEqual(one);
    for (const reason of ["no-gh", "signed-out", "no-access"]) expect(reasonLines(ko, { reason, repo: REPO, account: null })).toEqual({ title: ko(`alert.why.${reason}`).replace(/\.$/, ""), what: `${one.title}.`, todo: one.todo });
    expect(reasonLines(ko, { reason: "public", repo: "", account: null }).what).toContain(ko("remote.this_repo"));
  });
  test("the band gets one short sentence for a stop", () => {
    expect(whyStopped(ko, stopped("signed-out"))).toBe(ko("alert.why.signed-out"));
    expect(whyStopped(ko, stopped("public"))).toMatch(/^[^:]+\.$/);
    for (const reason of REASONS) expect([reason, whyStopped(en, stopped(reason))]).toEqual([reason, expect.stringMatching(/^[A-Z][^:]+\.$/)]);
  });
  test.each([["ko", ko], ["en", en]] as const)("%s: the band and the settings give the same reason in the same words", (_lang, t) => {
    for (const reason of [...REASONS, "no-gh", "signed-out", "offline", "no-access", "bad-answer", "git-blocked"]) {
      const { title } = reasonLines(t, { reason, repo: REPO, account: "octo-fake" });
      expect([reason, title.toLowerCase()]).toEqual([reason, expect.stringContaining(whyStopped(t, stopped(reason)).slice(0, -1).toLowerCase())]);
    }
  });
  test("the next check by itself comes about every 10 minutes, and no text promises it within 10", () => {
    expect(ko("remote.again_settings")).toContain("약 10분마다");
    expect(en("remote.again_settings")).toContain("about every 10 minutes");
  });
});

describe("the state", () => {
  test("on: the repository, the account, the time and the four checks, with the three buttons", () => {
    const { on } = open(ON);
    for (const piece of [ko("remote.on"), REPO, ko("remote.step_alone_note")]) expect(on.text()).toContain(piece);
    expect(on.link("주소 바꾸기")).toBe("#/settings/github/change");
    expect(on.link("끄기")).toBe("#/settings/github/off");
    on.button("다시 확인");
  });
  test("on but not looked at since the start: it says so and shows no check as done", () => {
    const { on } = open({ ...ON, checkedAt: null });
    expect(on.text()).toContain(ko("remote.not_checked"));
    expect(on.text()).not.toContain(ko("remote.step_alone_note"));
  });
  test("an address taken over from before says whose account it goes to", () => {
    expect(open({ ...ON, inherited: true }).on.text()).toContain("‘octo-fake’ 계정의 ‘octo-fake/vault-fake’에 계속 올립니다");
  });
  test("stopped: the reason, what to do, and that the address is remembered; commands are code", () => {
    const { on } = open(stopped("not-owner"));
    expect(on.text()).toContain(ko.list("remote.reason.not-owner")[0]!);
    expect(on.all().filter((n) => n.tag === "code").map((n) => n.textContent)).toContain("gh repo create keyref-data --private");
    expect(on.text()).not.toContain("`");
    expect(open(stopped("public")).on.text()).toContain(ko("remote.remembered"));
  });
  test("off: one button that turns it on; a state that could not be read says so", () => {
    expect(open(OFF).on.link("GitHub 백업 켜기")).toBe("#/settings/github/change");
    expect(open(null).on.text()).toContain(ko("remote.unread"));
  });
  test("the setup could not connect the address: the page says so and why", () => {
    const { on } = open(OFF, null, {}, { refused: { reason: "public", repo: REPO, account: "octo-fake" } });
    expect(on.text()).toContain(ko("setup.remote_failed"));
    expect(on.text()).toContain(ko.list("remote.reason.public")[0]!);
  });
  test("check again shows the new state and when; a failed one says why and gives the button back", async () => {
    const s = open(stopped("public"), null, { "POST /web/remote/recheck": () => ON });
    await s.on.button("다시 확인").fire("click");
    expect(s.on.text()).toContain(ko("remote.on"));
    expect(s.on.text()).toContain("방금 다시 확인했습니다");
    const bad = open(ON, null, { "POST /web/remote/recheck": () => { throw new Refusal("internal"); } });
    await bad.on.button("다시 확인").fire("click");
    expect(bad.on.text()).toContain("fallback:internal");
    expect(bad.on.button("다시 확인").disabled).toBe(false);
  });
  test("the poll draws a changed state again, and leaves an open form alone", () => {
    const s = open(ON);
    s.deps.model.remote = stopped("public");
    s.view.update();
    expect(s.on.text()).toContain(ko("remote.stopped"));
    const form = open(ON, "change");
    form.on.input("새 저장소 주소").value = "typed";
    form.deps.model.remote = stopped("public");
    form.view.update();
    expect(form.on.input("새 저장소 주소").value).toBe("typed");
    expect(form.on.has("h2", "주소 바꾸기")).toBe(true);
  });
  test("the line in the settings list", () => {
    expect(remoteLine(ko, ON)).toContain(REPO);
    expect(remoteLine(ko, OFF)).toBe(ko("settings.remote_off"));
    expect(remoteLine(ko, null)).toBe(ko("settings.unread"));
    expect(remoteLine(ko, stopped("ask"))).not.toBe(remoteLine(ko, stopped("public")));
  });
});

describe("change the address", () => {
  const answers = (probe: unknown = PASSED): Record<string, Answer> => ({ "POST /web/remote/probe": () => probe, "POST /web/remote/connect": () => ON });
  async function checked(probe: unknown = PASSED) {
    const s = open(ON, "change", answers(probe));
    s.on.input("새 저장소 주소").value = ADDRESS;
    await s.on.button("주소 확인").fire("click");
    return s;
  }
  test("check, own account, password: then one request with all of it, and back to the state", async () => {
    const s = await checked();
    expect(focused.current?.textContent).toBe("‘octo-fake’ 계정의 ‘octo-fake/vault-fake’에 올립니다. 본인 계정이 맞나요?");
    s.on.byId("own-yes").checked = true;
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.calls.at(-1)).toEqual({ method: "POST", path: "/web/remote/connect", body: { password: "pw", address: ADDRESS, ownerId: 42 } });
    expect(page.hash).toBe("#/settings/github");
  });
  test("without the tick nothing is connected, and the password stays typed", async () => {
    const s = await checked();
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.calls.map((c) => c.path)).toEqual(["/web/remote/probe"]);
    expect(s.on.text()).toContain(ko("remote.yes_first"));
    expect(s.on.input(PASSWORD_BOX).value).toBe("pw");
  });
  test("sent without a check: it is checked first, and nothing is connected", async () => {
    const s = open(ON, "change", answers());
    s.on.input("새 저장소 주소").value = ADDRESS;
    await s.on.submit();
    expect(s.calls.map((c) => c.path)).toEqual(["/web/remote/probe"]);
    expect(s.on.text()).toContain("본인 계정이 맞나요?");
  });
  test("an answer that comes after the address was changed is not shown", async () => {
    const reply = Promise.withResolvers<unknown>();
    const s = open(ON, "change", { "POST /web/remote/probe": () => reply.promise });
    s.on.input("새 저장소 주소").value = ADDRESS;
    const asked = s.on.button("주소 확인").fire("click");
    s.on.input("새 저장소 주소").value = `${ADDRESS}-2`;
    await s.on.input("새 저장소 주소").fire("input");
    reply.resolve(PASSED);
    await asked;
    expect(s.on.text()).not.toContain("본인 계정이 맞나요?");
  });
  test("another address after the check asks again: the old answer does not count", async () => {
    const s = await checked();
    s.on.byId("own-yes").checked = true;
    await s.on.input("새 저장소 주소").fire("input");
    expect(s.on.text()).not.toContain("본인 계정이 맞나요?");
    s.on.input("새 저장소 주소").value = "";
    await s.on.submit();
    expect(s.calls.map((c) => c.path)).toEqual(["/web/remote/probe"]);
  });
  test("Enter in the address checks it and never sends the panel", async () => {
    const s = open(ON, "change", answers());
    let stopped = false;
    s.on.input("새 저장소 주소").value = ADDRESS;
    await s.on.input("새 저장소 주소").fire("keydown", { key: "Enter", preventDefault: () => void (stopped = true) });
    await Bun.sleep(1);
    expect([stopped, s.calls.map((c) => c.path)]).toEqual([true, ["/web/remote/probe"]]);
  });
  test("a refused address, another vault in it, or one that cannot be read: the reason and what to do, no question", async () => {
    for (const [probe, reason] of [[{ ok: false, reason: "fork", repo: REPO, account: "octo-fake" }, "fork"], [{ ...PASSED, vault: "other" }, "other-vault"], [{ ...PASSED, vault: "unknown" }, "vault-unreadable"]] as const) {
      const s = await checked(probe);
      expect(s.on.text()).toContain(ko.list(`remote.reason.${reason}`)[0]!);
      expect(s.on.text()).not.toContain("본인 계정이 맞나요?");
    }
  });
  test("the server refuses at the last moment: its reason stands there; a wrong password only empties the password", async () => {
    let why = new Refusal("conflict", "shared");
    const s = open(ON, "change", { ...answers(), "POST /web/remote/connect": () => { throw why; } });
    s.on.input("새 저장소 주소").value = ADDRESS;
    await s.on.button("주소 확인").fire("click");
    s.on.byId("own-yes").checked = true;
    why = new Refusal("wrong_password");
    await s.on.submit();
    expect(s.on.text()).toContain("fallback:wrong_password");
    expect(s.on.text()).toContain("본인 계정이 맞나요?");
    why = new Refusal("conflict", "shared");
    await s.on.submit();
    expect(s.on.text()).toContain(ko.list("remote.reason.shared")[0]!);
  });
});

describe("off, and asking again", () => {
  test("off says what is left: the file backup, or nothing at all", async () => {
    const s = open(ON, "off", { "POST /web/remote/off": () => OFF });
    expect(s.on.text()).toContain(ko("remote.off_files_off"));
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.calls).toEqual([{ method: "POST", path: "/web/remote/off", body: { password: "pw" } }]);
    expect(s.deps.model.remote).toEqual(OFF);
    const files = open(ON, "off", {}, { backup: { folder: { dir: "/Volumes/KEYS/keyref-backup", lastOkAt: ON.checkedAt, lastError: null, sameDisk: false, there: "file", diskChecked: true, changed: false } } });
    expect(files.on.text()).toContain("/Volumes/KEYS/keyref-backup");
  });
  test("ask: the question has the focus, the tick is needed, and the number of the account comes from a new check", async () => {
    const s = open(stopped("ask"), null, { "POST /web/remote/probe": () => PASSED, "POST /web/remote/connect": () => ON });
    await Bun.sleep(1);
    expect(focused.current?.textContent).toContain("본인 계정이 맞나요?");
    expect(s.on.link(ko("remote.ask_no"))).toBe("#/settings/github/off");
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.calls).toEqual([]);
    s.on.byId("own-yes").checked = true;
    await s.on.submit();
    expect(s.calls.map((c) => [c.path, c.body.ownerId])).toEqual([["/web/remote/probe", undefined], ["/web/remote/connect", 42]]);
    expect(s.on.text()).toContain(ko("remote.on"));
  });
  test("ask: another account is signed in now: nothing is connected, and the question names that account", async () => {
    const s = open(stopped("ask"), null, { "POST /web/remote/probe": () => ({ ...PASSED, account: "someone-fake" }) });
    s.on.byId("own-yes").checked = true;
    await s.on.submit();
    expect(s.calls.map((c) => c.path)).toEqual(["/web/remote/probe"]);
    expect(s.on.text()).toContain("‘someone-fake’ 계정의");
    expect(s.on.byId("own-yes").checked).toBe(false);
  });
});
