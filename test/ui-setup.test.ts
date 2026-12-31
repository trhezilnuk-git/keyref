// The setup screen (ui/setup.js) driven through a small fake DOM: what is drawn, what is sent, what is forgotten.
// The routes behind it: test/web-setup.test.ts. The words for errors: test/ui-setup-text.test.ts.
import { beforeEach, describe, expect, test } from "bun:test";
import { el, FakeElement, focused } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

// A query keeps this import apart from web.ts, which loads the same file as text.
const { buildSetupView } = (await import(`../ui/setup.js?as-module`.toString())) as typeof import("../ui/setup.js");

const KEY = "ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345";
const PASSWORD = "correct horse battery staple";
let fields: { label: string; input: FakeElement; hint: string | undefined }[];
let calls: { method: string; path: string; body: any }[];
let done: unknown[];
let about: unknown[]; // the repository the page chose, told with each session
let reply: (method: string, path: string, body: any) => Promise<unknown>;
const PLACE_NAMES = { paper: "종이", "password-manager": "비밀번호 관리자", safe: "금고·서랍", "trusted-person": "가족 등 믿는 사람", other: "그 밖" };

const field = (label: string, input: FakeElement, hint?: string): FakeElement => {
  fields.push({ label, input, hint });
  return el("div", { class: "field" }, label, input, hint ?? null);
};
const secretInput = (): FakeElement => el("textarea", { class: "masked" });
// The real one answers [notice, null] outside an automated browser: the null is part of the test.
const webdriverNotice = (): (FakeElement | null)[] => [el("div", { class: "notice warn" }, "browser warning"), null];

type CardAsk = { initialKey: string; repo: string | null; places: string[] };
let cardAsks: { how: "print" | "save"; data: CardAsk }[];
let saveAnswer: () => Promise<string>;
function boot(lang: typeof ko = ko) {
  const view = buildSetupView({
    el,
    t: lang,
    field,
    secretInput,
    webdriverNotice,
    api: async (method: string, path: string, body: any) => {
      calls.push({ method, path, body });
      return reply(method, path, body);
    },
    messageOf: (err: { code: string }) => `fallback:${err.code}`,
    places: PLACE_NAMES,
    printKeyCard: (data: CardAsk) => void cardAsks.push({ how: "print", data }),
    saveKeyCard: async (data: CardAsk) => {
      cardAsks.push({ how: "save", data });
      return saveAnswer();
    },
    guide: (place: string) => el("a", { class: "guide-more", href: `guide:${place}` }, "가이드에서 보기"),
    onDone: (result: unknown, chosen: unknown) => {
      done.push(result);
      about.push(chosen);
    },
  }) as { node: FakeElement; focus(): void; update(): void; busy(): boolean };
  const root = view.node;
  const button = (text: string): FakeElement => {
    const found = root.all().find((n) => n.tag === "button" && n.textContent === text);
    if (!found) throw new Error(`no button "${text}"`);
    return found;
  };
  const input = (label: string): FakeElement => {
    const found = fields.filter((f) => f.label === label).at(-1); // the screen drawn last
    if (!found) throw new Error(`no field "${label}"`);
    return found.input;
  };
  const forms = (): FakeElement[] => root.all().filter((n) => n.tag === "form");
  const errors = (): FakeElement[] => root.all().filter((n) => n.props.class === "error");
  const shown = (): string => root.texts().join("|");
  // B (D135): ticks the kinds of place the key is kept in, by their stored kind
  const choose = (...kinds: string[]): void => {
    for (const box of root.all().filter((n) => n.tag === "input" && n.props.name === "place")) box.checked = kinds.includes(String(box.props.value));
  };
  return { view, root, button, input, forms, errors, shown, choose };
}

beforeEach(() => {
  fields = [];
  calls = [];
  done = [];
  about = [];
  focused.current = null;
  cardAsks = [];
  saveAnswer = async () => "keyref-recovery-card-2026-12-26.png";
  reply = async () => ({});
});

const PASSED = { ok: true, repo: "octo-fake/vault-fake", account: "octo-fake", ownerId: 42, vault: "none" };
const ADDRESS = "https://github.com/octo-fake/vault-fake";
// Types an address, checks it and lets the server answer.
async function check(s: ReturnType<typeof boot>, answer: Record<string, unknown> | { code: string }): Promise<void> {
  reply = async () => ("code" in answer ? Promise.reject(answer) : answer);
  const box = s.input("저장소 주소");
  box.value = ADDRESS;
  await box.fire("input");
  await s.forms()[0]?.fire("submit");
}
const YES = "네, 내 계정입니다";
// The join screen, the way a person gets there: the address has a vault and the account is their own.
async function joinScreen() {
  const s = boot();
  await check(s, { ...PASSED, vault: "other" });
  await s.button(YES).fire("click");
  await s.button("내 GitHub의 금고 가져오기").fire("click");
  calls = [];
  return s;
}

describe("what is drawn", () => {
  test("no screen shows the word null, whatever the notice helper hands back (the start, the retype and the join screens)", async () => {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    expect(s.root.texts()).not.toContain("null");
    await s.button("새 금고 만들기").fire("click");
    expect(s.root.texts()).not.toContain("null"); // the key screen
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    expect(s.shown()).toContain("최초 키를 다시 입력하세요");
    expect(s.root.texts()).not.toContain("null");
    const joined = await joinScreen();
    expect(joined.shown()).toContain("금고 가져오기");
    expect(joined.shown()).toContain("‘octo-fake/vault-fake’에 keyref 금고가 있습니다");
    expect(joined.root.texts()).not.toContain("null");
  });

  test("the start screen offers a new vault, a vault from GitHub and a backup file, and the heading takes the focus", () => {
    const s = boot();
    expect(s.shown()).toContain("keyref 시작하기");
    expect(s.shown()).toContain("browser warning");
    expect(focused.current?.tag).toBe("h1");
    s.button("내 GitHub의 금고 가져오기");
    s.button("백업 파일에서 복구");
  });

  test("the join form opens with the key box focused; the returned view has update and focus", async () => {
    const s = await joinScreen();
    expect(focused.current).toBe(s.input("최초 키"));
    expect(s.view.update()).toBeUndefined();
    expect(() => s.view.focus()).not.toThrow();
  });
});

describe("a new vault", () => {
  async function toKeyScreen() {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    await s.button("새 금고 만들기").fire("click");
    return s;
  }

  test("the key is asked for with a POST, drawn once, and the box that says it was written down is required", async () => {
    const s = await toKeyScreen();
    expect(calls).toEqual([{ method: "POST", path: "/web/setup/new", body: {} }]);
    expect(s.shown()).toContain(KEY);
    const check = s.root.all().find((n) => n.tag === "input" && n.props.type === "checkbox");
    expect(check?.props.required).toBe(true);
  });

  test("going on removes the key from the page for good and asks for it again", async () => {
    const s = await toKeyScreen();
    const keyBox = s.root.all().find((n) => String(n.props.class).includes("initial-key")) as FakeElement;
    expect(keyBox.textContent).toBe(KEY);
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    expect(keyBox.textContent).toBe(""); // the node itself forgets it, not only the page that no longer shows it
    expect(s.shown()).not.toContain(KEY);
    expect(s.shown()).toContain("최초 키를 다시 입력하세요");
    expect(JSON.stringify(calls)).not.toContain(KEY); // nothing went over the wire with it
  });

  test("a failed request for the key says why and lets the person press the button again", async () => {
    reply = async () => Promise.reject({ code: "conflict" });
    const s = boot();
    const button = s.button("새 금고 만들기");
    await button.fire("click");
    expect(s.errors()[0]?.hidden).toBe(false);
    expect(s.errors()[0]?.textContent).toContain("설정을 마무리하는 중");
    expect(button.disabled).toBe(false);
  });

  test("the retype step sends the pending id, the typed key and the password; the page then goes on", async () => {
    const s = await toKeyScreen();
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    reply = async () => ({ session: "s", expiresAt: "t" });
    s.input("최초 키 다시 입력").value = KEY.toLowerCase();
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    await s.forms()[0]?.fire("submit");
    expect(calls[1]).toEqual({ method: "POST", path: "/web/setup/new/confirm", body: { pendingId: "p1", initialKey: KEY.toLowerCase(), password: PASSWORD, places: ["paper", "safe"], remote: null } });
    expect(done).toEqual([{ session: "s", expiresAt: "t" }]);
  });

  test("an empty key, a short password and two different passwords are refused on the page, before anything is sent", async () => {
    const s = await toKeyScreen();
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    const sentBefore = calls.length;
    const form = s.forms()[0] as FakeElement;
    await form.fire("submit");
    expect(s.errors()[0]?.textContent).toContain("최초 키가 맞지 않습니다");
    expect(focused.current).toBe(s.input("최초 키 다시 입력"));
    s.input("최초 키 다시 입력").value = KEY;
    s.input("새 비밀번호").value = "short";
    s.input("새 비밀번호 확인").value = "short";
    await form.fire("submit");
    expect(s.errors()[0]?.textContent).toContain("12자 이상");
    expect(focused.current).toBe(s.input("새 비밀번호"));
    s.input("새 비밀번호").value = "x".repeat(8); // eight is not enough either (the server rule is twelve)
    s.input("새 비밀번호 확인").value = "x".repeat(8);
    await form.fire("submit");
    expect(s.errors()[0]?.textContent).toContain("12자 이상");
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = `${PASSWORD}!`;
    await form.fire("submit");
    expect(s.errors()[0]?.textContent).toContain("같지 않습니다");
    expect(focused.current).toBe(s.input("새 비밀번호 확인"));
    expect(calls.length).toBe(sentBefore);
  });

  test("a refused confirmation shows the server's words, empties both password boxes and enables the button again", async () => {
    const s = await toKeyScreen();
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    reply = async () => Promise.reject({ code: "wrong_initial_key" });
    s.input("최초 키 다시 입력").value = KEY;
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    await s.forms()[0]?.fire("submit");
    expect(s.errors()[0]?.textContent).toContain("최초 키가 맞지 않습니다");
    expect([s.input("새 비밀번호").value, s.input("새 비밀번호 확인").value]).toEqual(["", ""]);
    expect(s.button("설정 완료").disabled).toBe(false);
    expect(done).toEqual([]);
  });
});

describe("B (D135): where the initial key is kept", () => {
  async function keyScreen() {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    await s.button("새 금고 만들기").fire("click");
    return s;
  }
  const places = (s: Awaited<ReturnType<typeof keyScreen>>) => s.root.all().filter((n) => n.tag === "input" && n.props.name === "place");

  test("five kinds to tick, by name; the box that says it was written down stays first and required", async () => {
    const s = await keyScreen();
    expect(places(s).map((b) => b.props.value)).toEqual(["paper", "password-manager", "safe", "trusted-person", "other"]);
    for (const name of Object.values(PLACE_NAMES)) expect(s.shown()).toContain(name);
    const first = s.root.all().find((n) => n.tag === "input" && n.props.type === "checkbox");
    expect(first?.props.required).toBe(true);
    expect(first?.props.name).not.toBe("place");
  });

  test("none, one or three kinds keep the key screen (and the key) with a reason; two different ones go on", async () => {
    const s = await keyScreen();
    for (const picked of [[], ["paper"], ["paper", "safe", "other"]]) {
      s.choose(...picked);
      await s.forms()[0]?.fire("submit");
      expect(s.shown()).toContain(KEY);
      expect(s.errors().some((e) => !e.hidden && e.textContent.includes("두 곳"))).toBe(true);
    }
    s.choose("password-manager", "trusted-person");
    await s.forms()[0]?.fire("submit");
    expect(s.shown()).toContain("최초 키를 다시 입력하세요");
    reply = async () => ({ session: "s", expiresAt: "t" });
    s.input("최초 키 다시 입력").value = KEY;
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    await s.forms()[0]?.fire("submit");
    expect(calls[1]?.body.places).toEqual(["password-manager", "trusted-person"]);
  });

  test("D147: the key screen offers the card with the key on it, to print and as an image; the old blank-card button is gone from it", async () => {
    const s = await keyScreen();
    s.button("복구 카드 인쇄");
    s.button("이미지로 저장");
    expect(s.shown()).not.toContain("빈 복구 카드");
    expect(s.shown()).not.toContain("카드에는 키를 넣지 않습니다");
  });
  test("D147: only the screen where the key is visible has them", async () => {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    const has = (root: FakeElement): boolean => root.all().some((n) => n.tag === "button" && (n.textContent === "복구 카드 인쇄" || n.textContent === "이미지로 저장"));
    expect(has(s.root)).toBe(false); // start
    await s.button("새 금고 만들기").fire("click");
    expect(has(s.root)).toBe(true); // key
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    expect(has(s.root)).toBe(false); // retype
    expect(has((await joinScreen()).root)).toBe(false); // join
  });
  test("D147: print and save hand the card the key, the repository and the places chosen so far, and nothing goes to the server", async () => {
    const s = boot();
    await check(s, PASSED);
    await s.button(YES).fire("click");
    calls = [];
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    await s.button("새 금고 만들기").fire("click");
    s.choose("paper");
    await s.button("복구 카드 인쇄").fire("click");
    s.choose("paper", "safe");
    await s.button("이미지로 저장").fire("click");
    expect(cardAsks).toEqual([
      { how: "print", data: { initialKey: KEY, repo: "octo-fake/vault-fake", places: ["종이"] } },
      { how: "save", data: { initialKey: KEY, repo: "octo-fake/vault-fake", places: ["종이", "금고·서랍"] } },
    ]);
    expect(calls).toEqual([{ method: "POST", path: "/web/setup/new", body: {} }]); // the card is made in the page: no request carries the key
    expect(s.shown()).toContain(KEY); // saving a card does not take the key off the screen
  });
  test("D147: without a repository name or a choice the card gets nulls and an empty list, not a guess", async () => {
    const s = await keyScreen();
    await s.button("복구 카드 인쇄").fire("click");
    expect(cardAsks[0]?.data).toEqual({ initialKey: KEY, repo: null, places: [] });
  });
  test("D147: saving says the file name; a failure says so and the key stays", async () => {
    const s = await keyScreen();
    await s.button("이미지로 저장").fire("click");
    expect(s.shown()).toContain("keyref-recovery-card-2026-12-26.png");
    saveAnswer = async () => {
      throw new Error("no canvas");
    };
    await s.button("이미지로 저장").fire("click");
    expect(s.shown()).toContain("카드를 만들지 못했습니다");
    expect(s.shown()).not.toContain("no canvas"); // the browser's own words are not shown
    expect(s.shown()).toContain(KEY);
  });
  test("D147: before the buttons are pressed the screen says where the file stays and what to do with it (Korean)", async () => {
    const s = await keyScreen();
    for (const phrase of [
      "'다운로드' 폴더에 파일로 남습니다",
      "비밀번호 관리자나 USB로 옮긴 뒤 파일을 지우고 휴지통도 비우세요",
      "저장소, 채팅, 사진 앨범, 동기화 폴더에는 두지 마세요",
      "'PDF로 저장'을 고르면 PDF 파일이 남습니다",
      "보관 장소 두 곳을 고르고 키를 다시 입력하는 단계는 건너뛰지 않습니다",
      "파일 이름에는 키도 계정도 들어가지 않습니다",
      "인쇄 기록이나 공유 프린터에 카드가 남을 수 있습니다",
      "카드에는 최초 키와 함께 저장소 이름과 보관 장소가 적힙니다",
      "keyref는 남기지 않습니다",
    ]) expect([phrase, s.shown().includes(phrase)]).toEqual([phrase, true]);
  });
  test("D147: and in English", async () => {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot(en);
    await s.button("Make a new vault").fire("click");
    s.button("Print recovery card");
    s.button("Save as image");
    for (const phrase of ["Downloads folder", "password manager or a USB drive", "empty the Trash", "repository, a chat, a photo album or a sync folder", "Save as PDF", "two places", "no key and no account", "print history or on a shared printer", "repository name and the places", "keyref does not keep it"]) {
      expect([phrase, s.shown().includes(phrase)]).toEqual([phrase, true]);
    }
  });
});
describe("joining an existing vault", () => {
  test("the form sends the address, the number of its owner, the key and the password to /web/setup/remote", async () => {
    const s = await joinScreen();
    reply = async () => ({ session: "s", expiresAt: "t", remote: { ok: true } });
    s.input("최초 키").value = KEY;
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    await s.forms()[0]?.fire("submit");
    expect(calls).toEqual([{ method: "POST", path: "/web/setup/remote", body: { address: ADDRESS, ownerId: 42, initialKey: KEY, password: PASSWORD } }]);
    expect(done).toHaveLength(1);
    expect(about).toEqual([{ repo: "octo-fake/vault-fake", account: "octo-fake" }]);
  });

  test("a wrong key is reported in the server's words and the passwords are emptied", async () => {
    const s = await joinScreen();
    reply = async () => Promise.reject({ code: "integrity" });
    s.input("최초 키").value = KEY;
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    await s.forms()[0]?.fire("submit");
    expect(s.errors()[0]?.textContent).toContain("손상");
    expect(s.input("새 비밀번호").value).toBe("");
  });

  test("a repository that is not good any more is named with the reason of the gate, not with a general word", async () => {
    const s = await joinScreen();
    reply = async () => Promise.reject({ code: "conflict", reason: "public" });
    s.input("최초 키").value = KEY;
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    await s.forms()[0]?.fire("submit");
    expect(s.errors()[0]?.textContent).toBe(ko.list("remote.reason.public")[0]!);
  });

  test("Back goes to the start screen with the address and the answer still there", async () => {
    const s = await joinScreen();
    await s.button("뒤로").fire("click");
    expect(s.shown()).toContain("keyref 시작하기");
    expect(s.input("저장소 주소").value).toBe(ADDRESS);
    expect(s.button("내 GitHub의 금고 가져오기").props["aria-disabled"]).toBeUndefined();
  });
});

// REQ-001, REQ-002: an address is a choice, and nothing is sent to it before the person said it is their own account.
describe("the address of the repository", () => {
  const off = (s: ReturnType<typeof boot>, text: string): boolean => s.button(text).props["aria-disabled"] === "true";
  const NEW = "새 금고 만들기";
  const JOIN = "내 GitHub의 금고 가져오기";
  const gate = (s: ReturnType<typeof boot>) => s.root.all().find((n) => n.props.id === "setup-gate") as FakeElement;

  test("empty: a new vault needs no GitHub and nothing asks for it; getting a vault waits for an address and says so", async () => {
    const s = boot();
    expect(calls).toEqual([]);
    expect([off(s, NEW), off(s, JOIN), off(s, "백업 파일에서 복구")]).toEqual([false, true, false]);
    expect(s.shown()).toContain("이 컴퓨터에만 저장");
    expect(gate(s).textContent).toBe(ko("setup.gate.empty"));
    expect(s.button(JOIN).props["aria-describedby"]).toBe("setup-gate");
    expect(s.button(JOIN).disabled).toBe(false); // still reached with Tab, so the reason is read
    await s.button(JOIN).fire("click");
    expect(calls).toEqual([]);
    expect(s.shown()).toContain("keyref 시작하기");
  });

  test("typed and not checked: neither button goes on, so nobody makes a vault for an address nobody looked at", async () => {
    const s = boot();
    const box = s.input("저장소 주소");
    box.value = ADDRESS;
    await box.fire("input");
    expect([off(s, NEW), off(s, JOIN)]).toEqual([true, true]);
    expect(gate(s).textContent).toBe(ko("setup.gate.typed"));
    await s.button(NEW).fire("click");
    expect(calls).toEqual([]);
    box.value = "";
    await box.fire("input");
    expect(off(s, NEW)).toBe(false);
  });

  test("a good address asks whose account it is; the question has the focus, not its yes, and nothing goes on before the answer", async () => {
    const s = boot();
    await check(s, PASSED);
    expect(calls).toEqual([{ method: "POST", path: "/web/remote/probe", body: { address: ADDRESS } }]);
    expect(focused.current?.textContent).toBe("‘octo-fake’ 계정의 ‘octo-fake/vault-fake’에 올립니다. 본인 계정이 맞나요?");
    expect([off(s, NEW), off(s, JOIN)]).toEqual([true, true]);
    expect(s.button(YES).props.class).toBe("btn"); // not the main button
  });

  test("yes: the confirmation carries the address and the owner; no: the address is gone and it stays on this computer", async () => {
    const s = boot();
    await check(s, PASSED);
    await s.button(YES).fire("click");
    expect([off(s, NEW), off(s, JOIN)]).toEqual([false, true]);
    expect(gate(s).textContent).toBe(ko("setup.gate.no_vault"));
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    await s.button(NEW).fire("click");
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    s.input("최초 키 다시 입력").value = KEY;
    s.input("새 비밀번호").value = PASSWORD;
    s.input("새 비밀번호 확인").value = PASSWORD;
    reply = async () => ({ session: "s", remote: { ok: false, reason: "offline" } });
    await s.forms()[0]?.fire("submit");
    expect(calls.at(-1)?.body.remote).toEqual({ address: ADDRESS, ownerId: 42 });
    expect(about).toEqual([{ repo: "octo-fake/vault-fake", account: "octo-fake" }]);

    const other = boot();
    await check(other, PASSED);
    await other.button("아니요, 이 컴퓨터에만 저장").fire("click");
    expect(other.input("저장소 주소").value).toBe("");
    expect([off(other, NEW), other.shown().includes("이 컴퓨터에만 저장")]).toEqual([false, true]);
  });

  test("a repository with a vault: only getting it goes on, so a second vault is never made over it", async () => {
    const s = boot();
    await check(s, { ...PASSED, vault: "other" });
    await s.button(YES).fire("click");
    expect([off(s, NEW), off(s, JOIN)]).toEqual([true, false]);
    calls = [];
    await s.button(NEW).fire("click");
    expect(calls).toEqual([]);
  });

  test("refused: the reason, what to do and three buttons; keeping it on this computer goes on without the address", async () => {
    const s = boot();
    await check(s, { ok: false, reason: "public", repo: "octo-fake/vault-fake", account: "octo-fake" });
    const [title, , ...todo] = ko.list("remote.reason.public", { repo: "octo-fake/vault-fake", owner: "octo-fake", account: "octo-fake", put: ko("remote.put_field"), again: ko("remote.again_field") });
    expect(s.shown()).toContain(title!);
    expect(s.root.all().filter((n) => n.tag === "li" && todo.map((line) => line.replaceAll("`", "")).includes(n.textContent))).toHaveLength(todo.length);
    for (const text of ["다시 확인", "주소 지우기"]) s.button(text);
    expect(s.root.all().find((n) => n.props.class === "dialog-actions" && n.textContent.includes(NEW))?.hidden).toBe(true);
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    await s.button("이 컴퓨터에만 저장하고 계속").fire("click");
    expect(s.shown()).toContain(KEY);
    await s.button("복구 카드 인쇄").fire("click");
    expect(cardAsks[0]?.data.repo).toBeNull();
  });

  test("an answer about an address that was changed meanwhile is not shown", async () => {
    const s = boot();
    let answer: (value: unknown) => void = () => {};
    reply = () => new Promise((resolve) => (answer = resolve));
    const box = s.input("저장소 주소");
    box.value = ADDRESS;
    await box.fire("input");
    const sent = s.forms()[0]?.fire("submit");
    box.value = "https://github.com/octo-fake/other";
    await box.fire("input");
    answer(PASSED);
    await sent;
    expect(s.shown()).not.toContain("본인 계정이 맞나요");
    expect(off(s, NEW)).toBe(true);
  });

  test("a check that could not be asked says why and leaves the address to try again", async () => {
    const s = boot();
    await check(s, { code: "internal" });
    expect(s.shown()).toContain("fallback:internal");
    expect(s.input("저장소 주소").value).toBe(ADDRESS);
    expect(s.button("주소 확인").disabled).toBe(false);
  });
});

describe("what the page must not lose", () => {
  test("busy() is true only while the key is on the screen or being typed again, so a new language never wipes it", async () => {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    expect(s.view.busy()).toBe(false);
    await s.button("새 금고 만들기").fire("click");
    expect(s.view.busy()).toBe(true);
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    expect(s.view.busy()).toBe(true);
    expect((await joinScreen()).view.busy()).toBe(false);
  });
});
describe("a guide link at every step (D150)", () => {
  const places = (s: { root: FakeElement }): string[] => s.root.all().filter((n) => n.tag === "a" && String(n.props.href).startsWith("guide:")).map((n) => String(n.props.href).slice(6));
  test("the start screen, the join form, the key screen and the retype screen each point at their own place", async () => {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    expect(places(s)).toEqual(["setup.start", "setup.github", "setup.create"]);
    await s.button("새 금고 만들기").fire("click");
    expect(places(s)).toEqual(["setup.key", "setup.card"]);
    s.choose("paper", "safe");
    await s.forms()[0]?.fire("submit");
    expect(places(s)).toEqual(["setup.retype"]);
    expect(places(await joinScreen())).toEqual(["setup.join"]);
  });
  test("the link on the key screen is a plain link, so pressing it cannot lose the key (it opens a new window)", async () => {
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const s = boot();
    await s.button("새 금고 만들기").fire("click");
    const link = s.root.all().find((n) => n.tag === "a" && String(n.props.href).startsWith("guide:"));
    expect(link?.tag).toBe("a");
    expect(s.shown()).toContain(KEY);
  });
  test("the two links of the key screen have different names, each saying what it explains", async () => {
    const { guideSeeLink } = (await import("../ui/guide-links.js?as-module".toString())) as typeof import("../ui/guide-links.js");
    reply = async () => ({ pendingId: "p1", initialKey: KEY });
    const view = buildSetupView({ el, t: ko, guide: (place: string) => guideSeeLink(el, ko, "system", place), field, secretInput, webdriverNotice, api: async () => reply("POST", "/web/setup/new", {}), messageOf: () => "", places: PLACE_NAMES, printKeyCard: () => {}, saveKeyCard: async () => "x", onDone: () => {} }) as { node: FakeElement };
    await view.node.all().find((n) => n.tag === "button" && n.textContent === "새 금고 만들기")?.fire("click");
    const names = view.node.all().filter((n) => n.tag === "a").map((n) => n.textContent);
    expect(names).toEqual(["가이드에서 보기: 키를 적어 두는 방법", "가이드에서 보기: 카드 인쇄와 이미지"]);
  });
  test("a screen built without the guide helper still draws (the helper is optional)", () => {
    const view = buildSetupView({ el, t: ko, field, secretInput, webdriverNotice, api: async () => ({}), messageOf: () => "", places: PLACE_NAMES, onDone: () => {} }) as { node: FakeElement };
    expect(view.node.texts().join("|")).toContain("keyref 시작하기");
  });
});
