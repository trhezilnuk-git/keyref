// Restore from a backup file (ui/restore-view.js): on a computer in use (SCR-006) and in the first setup (SCR-010).
import { describe, expect, test } from "bun:test";
import { focused, type FakeElement } from "./helpers/fake-dom";
import { reader, Refusal, screenDeps, usePage, type Answer } from "./helpers/screen-deps";
import { ko } from "./helpers/ui-text";

const { buildRestoreSettings } = (await import(`../ui/restore-view.js?as-module`.toString())) as typeof import("../ui/restore-view.js");
const { buildSetupView } = (await import(`../ui/setup.js?as-module`.toString())) as typeof import("../ui/setup.js");
const page = usePage();
const PASSWORD_BOX = ko("common.password_check");
const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY - 60_000).toISOString();
const FILES = [
  { path: "/Volumes/KEYS/keyref-backup/new.krbak", name: "new.krbak", at: ago(0), bytes: 84_000, disk: "KEYS", thisComputer: true },
  { path: "/Volumes/KEYS/keyref-backup/old.krbak", name: "old.krbak", at: ago(9), bytes: 81_000, disk: "KEYS", thisComputer: false },
];
const PLAN = {
  token: "tok-1", createdAt: ago(0), relation: "diverged", add: ["stripe/test-key", "aws/s3-readonly"], change: ["aws/deploy"], conflict: ["openai/api-key"],
  deletedHere: [{ ref: "github/old-token", deletedAt: ago(3) }], remove: ["old/gone"], same: 14,
};
const EMPTY_PLAN = { ...PLAN, relation: "same", add: [], change: [], conflict: [], deletedHere: [], remove: [], same: 17 };
const APPLIED = { keptAt: "/tmp/restore-kept/1", added: 2, changed: 1, conflicts: 1, revived: 1, removed: 1, problem: null };
const HAVE = { folder: { dir: "/Volumes/KEYS/keyref-backup" }, places: [], restorePending: false, recovered: null };

async function open(answers: Record<string, Answer> = {}, backup: unknown = HAVE, remote: unknown = { mode: "off" }) {
  const s = screenDeps({ "GET /web/restore/files": () => ({ items: FILES }), "POST /web/restore/preview": () => PLAN, "GET /web/backup": () => HAVE, ...answers }, { backup, remote });
  const view = buildRestoreSettings(s.deps) as { node: FakeElement; update(): void };
  await Bun.sleep(1);
  return { ...s, view, on: reader(view.node, s.fields) };
}

describe("a computer in use", () => {
  test("the newest file is chosen and looked at; names and numbers only, in five groups", async () => {
    const { on, calls } = await open();
    expect(calls.map((c) => [c.path, c.body?.path])).toEqual([["/web/restore/files", undefined], ["/web/restore/preview", FILES[0]!.path]]);
    for (const piece of ["새로 생기는 키 2개", "stripe/test-key", "바뀌는 키 2개", "aws/deploy", "openai/api-key", ko("restore.conflict_note"), "여기서 지운 키 1개", "github/old-token", "복구하면 지워지는 키 1개", "old/gone", "그대로인 키 14개", ko("restore.passed")]) expect(on.text()).toContain(piece);
    expect(on.text()).toContain(ko("restore.other_computer")); // the file another computer made
    expect(on.text()).not.toContain(ko("restore.old"));
  });
  test("apply sends the password, the token and the ticked keys, then says what changed and where the old data is", async () => {
    const s = await open({ "POST /web/restore/apply": () => APPLIED });
    s.on.byId("revive-0").checked = true;
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.calls.find((c) => c.path === "/web/restore/apply")?.body).toEqual({ password: "pw", token: "tok-1", revive: ["github/old-token"] });
    expect(s.calls.map((c) => c.path)).toContain("refresh");
    expect(s.on.text()).toContain("/tmp/restore-kept/1");
    expect(focused.current?.textContent).toBe(ko("restore.applied"));
  });
  test("it says before the restore that the keys also go to GitHub, but not on a computer that keeps them to itself", async () => {
    for (const remote of [{ mode: "on" }, { mode: "stopped", reason: "offline" }, null]) expect((await open({}, HAVE, remote)).on.text()).toContain(ko("restore.apply_sends"));
    expect((await open()).on.text()).not.toContain(ko("restore.apply_sends"));
  });
  test("while a restore runs the screen says so, it cannot be sent twice, and coming back to it shows the same", async () => {
    const reply = Promise.withResolvers<unknown>();
    const s = await open({ "POST /web/restore/apply": () => reply.promise });
    s.on.input(PASSWORD_BOX).value = "pw";
    const sent = s.on.submit();
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.applying"));
    expect(s.on.text()).not.toContain(ko("restore.apply_title"));

    const again = await open(); // the person went to another screen and came back
    expect(again.on.text()).toContain(ko("restore.applying"));
    expect(again.calls).toEqual([]);

    reply.resolve(APPLIED);
    await sent;
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.applied"));
    expect(s.on.text()).not.toContain(ko("restore.applying"));
    expect(again.on.text()).not.toContain(ko("restore.applying"));
    expect(again.calls.map((c) => c.path)).toContain("/web/restore/files");
    expect(s.calls.filter((c) => c.path === "/web/restore/apply")).toHaveLength(1);
  });
  test("a wrong password brings the plan back as it was, with the ticks", async () => {
    const s = await open({ "POST /web/restore/apply": () => Promise.reject(new Refusal("wrong_password")) });
    s.on.byId("revive-0").checked = true;
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.apply_title"));
    expect(s.on.byId("revive-0").checked).toBe(true);
    expect(s.on.text()).not.toContain(ko("restore.applying"));
  });
  test("an answer that never came does not say that nothing was changed", async () => {
    const s = await open({ "POST /web/restore/apply": () => Promise.reject(new TypeError("fetch failed")) });
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.no_answer"));
    expect(s.on.text()).not.toContain(ko("restore.nothing_changed"));
  });
  test("nothing would change: apply is off until a deleted key is ticked", async () => {
    expect((await open({ "POST /web/restore/preview": () => EMPTY_PLAN })).on.text()).toContain(ko("restore.same_vault"));
    const s = await open({ "POST /web/restore/preview": () => ({ ...EMPTY_PLAN, deletedHere: PLAN.deletedHere }) });
    expect(s.on.text()).toContain(ko("restore.nothing"));
    expect(s.on.button("복구 적용").disabled).toBe(true);
    s.on.byId("revive-0").checked = true;
    await s.on.byId("revive-0").fire("change");
    expect(s.on.button("복구 적용").disabled).toBe(false);
  });
  test("a file older than a week is a warning, not an error", async () => {
    const { on } = await open({ "POST /web/restore/preview": () => ({ ...PLAN, createdAt: ago(9) }) });
    expect(on.text()).toContain(ko("restore.old"));
    expect(on.text()).toContain("9일 전");
  });
  test.each(["damaged", "other-vault", "newer-version", "too-big", "no-file", "unreadable", "no-space"])("%s: the reason, and that nothing was changed; no apply", async (reason) => {
    const { on } = await open({ "POST /web/restore/preview": () => { throw new Refusal("integrity", reason); } });
    expect(on.text()).toContain(ko(`restore.error.${reason}`));
    expect(on.text()).toContain(ko("restore.nothing_changed"));
    expect(on.has("button", "복구 적용")).toBe(false);
  });
  test("a preview that is over takes the plan away; a wrong password keeps it and empties the password", async () => {
    let why = new Refusal("wrong_password");
    const s = await open({ "POST /web/restore/apply": () => { throw why; } });
    s.on.input(PASSWORD_BOX).value = "pw";
    await s.on.submit();
    expect(s.on.text()).toContain("새로 생기는 키 2개");
    expect(s.on.input(PASSWORD_BOX).value).toBe("");
    why = new Refusal("not_found", "preview-over");
    await s.on.submit();
    expect(s.on.text()).toContain(ko("restore.error.preview-over"));
    expect(s.on.text()).not.toContain("새로 생기는 키 2개");
  });
  test("another file: the plan of the last one goes at once, and a late answer about it is not shown", async () => {
    let late: (v: unknown) => void = () => {};
    let n = 0;
    const s = await open({ "POST /web/restore/preview": () => (++n === 1 ? new Promise((r) => (late = r)) : { ...EMPTY_PLAN }) });
    const [first, second] = [s.on.byId("file-0"), s.on.byId("file-1")];
    first.checked = false;
    second.checked = true;
    await second.fire("change");
    late(PLAN);
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.same_vault"));
    expect(s.on.text()).not.toContain("stripe/test-key");
    second.checked = false;
    s.on.byId("file-other").checked = true;
    await s.on.byId("file-other").fire("change");
    expect(s.on.text()).not.toContain(ko("restore.same_vault"));
    expect(focused.current).toBe(s.on.input("파일 경로"));
  });
  test("a chosen file and what is shown never differ: the plan and its button go before the answer about the next file, and at the first letter typed in the path", async () => {
    const plans = { [FILES[0]!.path]: PLAN, [FILES[1]!.path]: { ...EMPTY_PLAN, token: "tok-2", deletedHere: PLAN.deletedHere }, "/tmp/a.krbak": { ...PLAN, token: "tok-3" } } as Record<string, unknown>;
    let gate: Promise<unknown> = Promise.resolve();
    const s = await open({ "POST /web/restore/preview": async ({ path }: { path: string }) => (await gate, plans[path]), "POST /web/restore/apply": () => APPLIED });
    const shown = () => s.on.text().includes(ko("restore.apply_title"));
    expect(shown()).toBe(true);

    const answer = Promise.withResolvers<void>();
    gate = answer.promise;
    s.on.byId("file-0").checked = false;
    s.on.byId("file-1").checked = true;
    const picked = s.on.byId("file-1").fire("change");
    expect([shown(), s.on.text().includes("stripe/test-key")]).toEqual([false, false]);
    answer.resolve();
    await picked;
    await Bun.sleep(1);
    expect(shown()).toBe(true);

    s.on.byId("file-1").checked = false;
    s.on.byId("file-other").checked = true;
    await s.on.byId("file-other").fire("change");
    s.on.input("파일 경로").value = "/tmp/a.krbak";
    await s.on.input("파일 경로").fire("change");
    await Bun.sleep(1);
    expect(shown()).toBe(true);
    s.on.input("파일 경로").value = "/tmp/ab.krbak";
    await s.on.input("파일 경로").fire("input");
    expect([shown(), s.on.text().includes("stripe/test-key")]).toEqual([false, false]);
    expect(s.calls.some((c) => c.path === "/web/restore/apply")).toBe(false);
  });
  test("no file found: it says so and asks for a path", async () => {
    const s = await open({ "GET /web/restore/files": () => ({ items: [] }) });
    expect(s.on.text()).toContain(ko("restore.none_used"));
    s.on.input("파일 경로").value = "/tmp/a.krbak";
    await s.on.button("미리 보기").fire("click");
    expect(s.calls.at(-1)?.body).toEqual({ path: "/tmp/a.krbak" });
  });
  test("while a cut restore is not undone there is nothing to choose; when it is, the files come", async () => {
    const s = await open({}, { ...HAVE, restorePending: true });
    expect([s.on.text().includes("blocked"), s.calls]).toEqual([true, []]);
    s.deps.model.backup = HAVE;
    s.view.update();
    await Bun.sleep(1);
    expect(s.on.text()).toContain("새로 생기는 키 2개");
    expect(page.hash).toBe("");
  });
});

describe("an empty computer", () => {
  const KEY: string = crypto.randomUUID();
  const PASSWORD = "correct horse battery staple";
  async function openEmpty(answers: Record<string, Answer> = {}) {
    const s = screenDeps({ "GET /web/setup/restore/files": () => ({ items: FILES }), "POST /web/setup/restore/preview": () => ({ token: "tok-e", createdAt: FILES[0]!.at, keys: 17, unreadable: 0 }), "POST /web/setup/restore": () => ({ session: "s" }), ...answers }, {});
    const done: unknown[] = [];
    const view = buildSetupView({ ...s.deps, places: {}, webdriverNotice: () => [], onDone: (reply: unknown, about: unknown) => void done.push([reply, about]) }) as { node: FakeElement; busy(): boolean };
    const on = reader(view.node, s.fields);
    await on.button("백업 파일에서 복구").fire("click");
    await Bun.sleep(1);
    const fill = () => {
      s.fields.filter((f) => f.label === "최초 키").at(-1)!.input.value = KEY;
      on.input("새 비밀번호").value = PASSWORD;
      on.input("새 비밀번호 확인").value = PASSWORD;
    };
    return { ...s, on, done, fill };
  }
  test("the file and the initial key are checked together, then the number of keys is shown", async () => {
    const s = await openEmpty();
    expect(s.calls.map((c) => c.path)).toEqual(["/web/setup/restore/files"]);
    s.on.input("최초 키").value = KEY;
    await s.on.input("최초 키").fire("change");
    await Bun.sleep(1);
    expect(s.calls.at(-1)).toEqual({ method: "POST", path: "/web/setup/restore/preview", body: { path: FILES[0]!.path, initialKey: KEY } });
    expect(s.on.text()).toContain("키 17개");
  });
  test("another key after the check is checked again, also when it was filled in without typing", async () => {
    const s = await openEmpty();
    const other = crypto.randomUUID();
    for (const key of [KEY, other]) {
      s.on.input("최초 키").value = key;
      await s.on.input("최초 키").fire("change");
      await Bun.sleep(1);
    }
    expect(s.calls.slice(1).map((c) => c.body.initialKey)).toEqual([KEY, other]);
  });
  test("while it recovers the screen says so and nothing can be pressed; an answer that never came is not called a failure", async () => {
    const reply = Promise.withResolvers<unknown>();
    const s = await openEmpty({ "POST /web/setup/restore": () => reply.promise });
    s.fill();
    const sent = s.on.submit();
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.applying"));
    expect([s.on.button("복구하기").disabled, s.on.button("뒤로").disabled, s.on.form().hidden]).toEqual([true, true, true]);
    await s.on.submit(); // Enter in a box: the browser sends no form whose button is off, the page does not count on it
    expect(s.calls.filter((c) => c.path === "/web/setup/restore")).toHaveLength(1);

    reply.reject(new TypeError("fetch failed"));
    await sent;
    expect(s.on.text()).toContain(ko("restore.no_answer"));
    expect(s.on.text()).not.toContain(ko("restore.nothing_made"));
    expect([s.on.button("뒤로").disabled, s.on.form().hidden]).toEqual([false, false]);
  });
  test("Recover: checks once, restores with the token and goes on with the session and no repository", async () => {
    const s = await openEmpty();
    s.fill();
    await s.on.submit();
    await Bun.sleep(1);
    expect(s.calls.slice(1).map((c) => c.path)).toEqual(["/web/setup/restore/preview", "/web/setup/restore"]);
    expect(s.calls.at(-1)?.body).toEqual({ token: "tok-e", initialKey: KEY, password: PASSWORD });
    expect(s.done).toEqual([[{ session: "s" }, null]]);
  });
  test("a wrong key or a damaged file: the reason and that nothing was made; nothing is restored", async () => {
    for (const [refusal, word] of [[new Refusal("wrong_initial_key"), "wrong_initial_key"], [new Refusal("integrity", "damaged"), "damaged"], [new Refusal("bad_request", "newer-version"), "newer-version"]] as const) {
      const s = await openEmpty({ "POST /web/setup/restore/preview": () => { throw refusal; } });
      s.fill();
      await s.on.submit();
      expect(s.on.text()).toContain(ko(`restore.error.${word}`));
      expect(s.on.text()).toContain(ko("restore.nothing_made"));
      expect([s.done, s.calls.some((c) => c.path === "/web/setup/restore")]).toEqual([[], false]);
    }
  });
  test("an empty key and a short password are refused on the page", async () => {
    const s = await openEmpty();
    await s.on.submit();
    expect(s.on.text()).toContain(ko("restore.key_missing"));
    s.on.input("최초 키").value = KEY;
    await s.on.submit();
    expect(s.on.text()).toContain("12자 이상");
    expect(s.calls.map((c) => c.path)).toEqual(["/web/setup/restore/files"]);
  });
  test("a failed restore checks the file again on the next try: the server let its copy go", async () => {
    let fail = true;
    const s = await openEmpty({ "POST /web/setup/restore": () => { if (fail) throw new Refusal("unavailable", "no-space"); return { session: "s" }; } });
    s.fill();
    await s.on.submit();
    await Bun.sleep(1);
    expect(s.on.text()).toContain(ko("restore.error.no-space"));
    fail = false;
    s.fill();
    await s.on.submit();
    await Bun.sleep(1);
    expect(s.calls.filter((c) => c.path.endsWith("/preview"))).toHaveLength(2);
    expect(s.done).toHaveLength(1);
  });
  test("the list cannot be read: a path can still be typed; Back goes to the start", async () => {
    const s = await openEmpty({ "GET /web/setup/restore/files": () => { throw new Refusal("internal"); } });
    expect(s.on.input("파일 경로")).toBeDefined();
    await s.on.button("뒤로").fire("click");
    expect(s.on.text()).toContain("keyref 시작하기");
  });
});
