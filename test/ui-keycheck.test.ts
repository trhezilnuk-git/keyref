// The initial key check screen (ui/keycheck.js, D135, D137) driven through the small fake DOM: what it says, what it sends,
// that the box is emptied at once, and the band and settings lines. The routes behind it: test/web-keycheck.test.ts.
import { beforeEach, describe, expect, test } from "bun:test";
import { el, FakeElement, focused } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";

// A query keeps this import apart from web.ts, which loads the same file as text.
const ui = (await import(`../ui/keycheck.js?as-module`.toString())) as typeof import("../ui/keycheck.js");

type Check = { stage: string; dueAt: string; overdueAt: string; snoozedUntil: string | null; lastCheckAt: string | null; places: string[] | null };
const check = (over: Partial<Check> = {}): Check => ({
  stage: "due",
  dueAt: "2027-01-01T00:00:00.000Z",
  overdueAt: "2027-01-15T00:00:00.000Z",
  snoozedUntil: null,
  lastCheckAt: null,
  places: ["paper", "password-manager"],
  ...over,
});

let calls: { method: string; path: string; body: any; boxAtSend: string }[];
let reply: (path: string) => Promise<unknown>;
let passed: unknown[];
let later: unknown[];
let skipped: number;
let box: FakeElement | null;

function boot(c: Check, withSkip = false) {
  box = null;
  const view = ui.buildKeyCheckView({
    el,
    t: ko,
    field: (label: string, input: FakeElement, hint?: string) => {
      if (label === "최초 키") box = input;
      return el("div", { class: "field" }, label, input, hint ?? null);
    },
    api: async (method: string, path: string, body: any) => {
      calls.push({ method, path, body, boxAtSend: box?.value ?? "" });
      return reply(path);
    },
    messageOf: (err: { code: string }) => `fallback:${err.code}`,
    dropSessionOn: (err: { code: string }) => err.code === "unauthorized",
    webdriverNotice: () => [el("div", { class: "notice warn" }, "browser warning"), null],
    check: c,
    onPassed: (next: unknown) => void passed.push(next),
    onLater: (next: unknown) => void later.push(next),
    ...(withSkip ? { onSkip: () => void (skipped += 1) } : {}),
  }) as { node: FakeElement; focus(): void };
  const root = view.node;
  const shown = (): string => root.texts().join("|");
  const button = (text: string): FakeElement | undefined => root.all().find((n) => n.tag === "button" && n.textContent === text);
  const form = (): FakeElement => root.all().find((n) => n.tag === "form") as FakeElement;
  return { root, shown, button, form };
}

beforeEach(() => {
  calls = [];
  passed = [];
  later = [];
  skipped = 0;
  focused.current = null;
  reply = async () => ({ check: check({ stage: "ok" }) });
});

describe("what it says", () => {
  test("A4: the words of the design, the places chosen, and the warning about chats", () => {
    const s = boot(check());
    expect(s.shown()).toContain("적어 둔 최초 키를 보고 입력하세요.");
    expect(s.shown()).toContain("비밀번호를 잊거나 컴퓨터가 고장 나면 최초 키로만 되살릴 수 있어, 적어 둔 키가 맞는지 확인합니다.");
    expect(s.shown()).toContain("고른 보관 장소: 종이, 비밀번호 관리자");
    expect(s.shown()).toContain("keyref와 AI는 최초 키를 채팅으로 묻지 않습니다. 채팅에 넣었다면 키가 노출된 것입니다.");
    expect(s.root.texts()).not.toContain("null");
  });

  test("no places line when none were chosen (a device that joined)", () => {
    expect(boot(check({ places: null })).shown()).not.toContain("고른 보관 장소");
  });

  test("K3: the box is a password box without autocomplete or spell check", () => {
    boot(check());
    expect(box?.props).toMatchObject({ type: "password", autocomplete: "off", spellcheck: "false" });
  });

  test("buttons: 확인 and 키를 찾을 수 없습니다 always, 내일 다시 only while due, the skip only before adding a key", () => {
    const due = boot(check());
    expect(due.button("확인")).toBeDefined();
    expect(due.button("키를 찾을 수 없습니다")).toBeDefined();
    expect(due.button("내일 다시")).toBeDefined();
    expect(due.button("점검하지 않고 키 추가")).toBeUndefined();
    const overdue = boot(check({ stage: "overdue" }), true);
    expect(overdue.button("내일 다시")).toBeUndefined();
    expect(overdue.button("점검하지 않고 키 추가")).toBeDefined();
  });
});

describe("what it does", () => {
  test("the key is sent once and the box is already empty when the answer comes; a pass goes on", async () => {
    const s = boot(check());
    box!.value = "abcde-fghij";
    await s.form().fire("submit");
    expect(calls).toEqual([{ method: "POST", path: "/web/keycheck", body: { initialKey: "abcde-fghij" }, boxAtSend: "" }]);
    expect(passed).toEqual([check({ stage: "ok" })]);
  });

  test("a wrong key: the reason beside the form, the box empty and focused, nothing passed", async () => {
    reply = async () => Promise.reject({ code: "wrong_initial_key" });
    const s = boot(check());
    box!.value = "wrong";
    await s.form().fire("submit");
    expect(s.shown()).toContain("최초 키가 맞지 않습니다");
    expect(box!.value).toBe("");
    expect(focused.current).toBe(box);
    expect(passed).toEqual([]);
  });

  test("내일 다시 puts it off on the server and goes on", async () => {
    reply = async () => ({ check: check({ snoozedUntil: "2027-01-02T00:00:00.000Z" }) });
    const s = boot(check());
    await s.button("내일 다시")!.fire("click");
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([["POST", "/web/keycheck/snooze", {}]]);
    expect(later.length).toBe(1);
  });

  test("the skip goes on to adding the key without sending anything", async () => {
    const s = boot(check({ stage: "overdue" }), true);
    await s.button("점검하지 않고 키 추가")!.fire("click");
    expect(skipped).toBe(1);
    expect(calls).toEqual([]);
  });

  test("A6: 키를 찾을 수 없습니다 shows the confirmed steps, in order, and the full guide; it can go back", async () => {
    const s = boot(check());
    await s.button("키를 찾을 수 없습니다")!.fire("click");
    expect(ui.lostKeySteps(ko).length).toBe(6); // move to a new vault while this one still opens
    const items = s.root.all().filter((n: FakeElement) => n.tag === "li").map((n: FakeElement) => n.textContent);
    expect(items).toEqual([...ui.lostKeySteps(ko)]);
    expect(s.shown()).toContain("새 금고");
    expect(s.shown()).not.toContain("확인된 절차가 아직 없습니다");
    const guide = s.root.all().find((n: FakeElement) => n.tag === "a" && n.props.href === "/guide");
    expect(guide?.props.target).toBe("_blank");
    expect(guide?.props.rel).toBe("noopener noreferrer");
    await s.button("점검으로 돌아가기")!.fire("click");
    expect(s.button("확인")).toBeDefined();
  });
});

describe("the band and the settings lines", () => {
  test("opens by itself only when due or overdue and not put off", () => {
    expect(ui.opensByItself(check({ stage: "ok" }))).toBe(false);
    expect(ui.opensByItself(check())).toBe(true);
    expect(ui.opensByItself(check({ snoozedUntil: "2027-01-02T00:00:00.000Z" }))).toBe(false);
    expect(ui.opensByItself(check({ stage: "overdue" }))).toBe(true);
    expect(ui.opensByItself(null)).toBe(false);
  });

  test("the band: nothing when ok, a line and a way to the check otherwise", () => {
    expect(ui.buildKeyCheckBand({ el, t: ko, check: check({ stage: "ok" }) })).toBeNull();
    for (const c of [check(), check({ stage: "overdue" }), check({ snoozedUntil: "2027-01-02T00:00:00.000Z" })]) {
      const band = ui.buildKeyCheckBand({ el, t: ko, check: c }) as FakeElement;
      expect(band.texts().join("")).toContain("최초 키");
      expect(band.all().some((n) => n.tag === "a" && n.props.href === "#/keycheck")).toBe(true);
    }
  });

  test("settings: the next date or that it is needed, the last check, and 지금 점검", () => {
    const ok = ui.buildKeyCheckSettings({ el, t: ko, check: check({ stage: "ok", lastCheckAt: "2026-12-20T00:00:00.000Z" }) }) as FakeElement;
    expect(ok.texts().join("")).toContain("다음 점검");
    expect(ok.all().some((n) => n.tag === "a" && n.props.href === "#/keycheck" && n.textContent === "지금 점검")).toBe(true);
    const due = ui.buildKeyCheckSettings({ el, t: ko, check: check() }) as FakeElement;
    expect(due.texts().join("")).toContain("점검이 필요합니다");
  });
});
describe("the blank card (D147): where the key is not on the screen", () => {
  const build = (extra: Record<string, unknown>) =>
    (ui.buildKeyCheckView({
      el, t: ko, field: (label: string, input: FakeElement) => el("div", {}, label, input), api: async () => ({}), messageOf: () => "", dropSessionOn: () => false,
      webdriverNotice: () => [], check: check(), onPassed: () => {}, onLater: () => {}, ...extra,
    }) as { node: FakeElement }).node;
  test("the check screen offers a blank card to print, named 빈 카드, and says it has no key", async () => {
    let printed = 0;
    const node = build({ printBlankCard: () => void (printed += 1) });
    const button = node.all().find((n) => n.tag === "button" && n.textContent === "빈 카드 인쇄");
    expect(button).toBeDefined();
    await button?.fire("click");
    expect(printed).toBe(1);
    expect(node.texts().join("|")).toContain("키가 없는 카드입니다");
  });
  test("without the helper there is no button", () => {
    expect(build({}).all().some((n) => n.tag === "button" && n.textContent === "빈 카드 인쇄")).toBe(false);
  });
});
describe("D150: guide links", () => {
  const guide = (place: string): FakeElement => el("a", { class: "guide-more", href: `guide:${place}` }, "가이드에서 보기");
  const hrefs = (root: FakeElement): string[] => root.all().filter((n) => n.tag === "a").map((n) => String(n.props.href));
  test("the check screen and the settings line each point at the key check place", () => {
    const view = ui.buildKeyCheckView({
      el, t: ko, field: (label: string, input: FakeElement) => el("div", {}, label, input), api: async () => ({}), messageOf: () => "", dropSessionOn: () => false,
      webdriverNotice: () => [], check: check(), onPassed: () => {}, onLater: () => {}, guide,
    }) as { node: FakeElement };
    expect(hrefs(view.node)).toContain("guide:keycheck");
    expect(hrefs(ui.buildKeyCheckSettings({ el, t: ko, check: check(), guide }) as FakeElement)).toContain("guide:keycheck");
  });
});
