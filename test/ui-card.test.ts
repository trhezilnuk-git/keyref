// The recovery card with the initial key on it (ui/card.js, D147): the key in 11 groups of 5, the repository, the day, the two
// places and the line that a lost key cannot be recovered; printed from a card in the page, or drawn on a canvas and saved as
// a PNG. Everything is made in the page and everything is taken away after use. Fake canvas, document, URL and window only:
// no real key, no real download, no real printer. The screen that calls it: test/ui-setup.test.ts.
// User's instruction (verbatim): "화면 안(canvas)에서만 만든다. 서버, 저장 공간, 클립보드, 로그, 주소에 키를 보내거나 남기지
// 않는다. 카드 DOM, canvas, blob 주소는 쓰고 나면 지운다. CSP를 느슨하게 하지 않는다. 바깥 라이브러리를 쓰지 않는다."
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

const card = (await import("../ui/card.js?as-module".toString())) as typeof import("../ui/card.js");
const source = readFileSync(join(import.meta.dir, "..", "ui", "card.js"), "utf8");

// A fake key made while the test runs (32 letters and digits the way the real alphabet is): 11 groups of 5.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PLAIN = Array.from({ length: 55 }, (_, i) => ALPHABET[(i * 7 + 3) % 32]).join("");
const GROUPS = Array.from({ length: 11 }, (_, i) => PLAIN.slice(i * 5, i * 5 + 5));
const SHOWN = GROUPS.join("-");
const REPO = "octo-fake/vault-fake";
const DATE = "2026-12-26";

type Ink = { text: string; font: string };
function fakeCanvas() {
  const ink: Ink[] = [];
  const rects: { kind: string; w: number; h: number }[] = [];
  const ctx = {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    textBaseline: "",
    textAlign: "",
    lineWidth: 0,
    fillText(text: string) {
      ink.push({ text, font: ctx.font });
    },
    measureText: (text: string) => ({ width: text.length * 10 }),
    fillRect(_x: number, _y: number, w: number, h: number) {
      rects.push({ kind: "fill", w, h });
    },
    strokeRect(_x: number, _y: number, w: number, h: number) {
      rects.push({ kind: "stroke", w, h });
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    sized: [] as number[][],
    getContext: (kind: string) => (kind === "2d" ? ctx : null),
    toBlob(cb: (b: unknown) => void, type: string) {
      canvas.typeAsked = type;
      cb(canvas.nextBlob);
    },
    typeAsked: "",
    nextBlob: { size: 1234, type: "image/png" } as unknown,
  };
  return { canvas, ink, rects, ctx };
}
function fakePage() {
  const made = fakeCanvas();
  const names = new Set<string>();
  const kids: any[] = [];
  const body = {
    append(n: any) {
      kids.push(n);
      n.remove ??= () => void kids.splice(kids.indexOf(n), 1);
    },
    classList: { add: (c: string) => void names.add(c), remove: (c: string) => void names.delete(c), names },
    all: (): FakeElement[] => kids.flatMap((k) => (k instanceof FakeElement ? [k, ...k.all()] : [])),
    get textContent(): string {
      return kids.map((k) => (k instanceof FakeElement ? k.textContent : "")).join("");
    },
  };
  const anchors: { href: string; download: string; clicks: number; removed: boolean; rel?: string }[] = [];
  const document = {
    body,
    createElement(tag: string) {
      if (tag === "canvas") return made.canvas;
      const a = { href: "", download: "", clicks: 0, removed: false, click() { a.clicks += 1; }, remove() { a.removed = true; }, setAttribute() {}, style: {} as Record<string, string> };
      anchors.push(a);
      return a;
    },
  };
  const listeners = new Map<string, (() => void)[]>();
  const printed: number[] = [];
  const window = {
    addEventListener: (name: string, fn: () => void) => void listeners.set(name, [...(listeners.get(name) ?? []), fn]),
    removeEventListener: (name: string, fn: () => void) => void listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== fn)),
    print: () => void printed.push(body.all().length),
  };
  const urls = { made: [] as unknown[], revoked: [] as string[] };
  const URLish = {
    createObjectURL: (blob: unknown) => {
      urls.made.push(blob);
      return `blob:fake/${urls.made.length}`;
    },
    revokeObjectURL: (u: string) => void urls.revoked.push(u),
  };
  const timers: (() => void)[] = [];
  const setTimeoutFake = (fn: () => void) => void timers.push(fn);
  const fire = (name: string) => (listeners.get(name) ?? []).slice().forEach((fn) => fn());
  return { ...made, body, names, anchors, document, window, urls, URL: URLish, timers, setTimeout: setTimeoutFake, fire, printed, listeners };
}
const model = (t = ko, places: string[] = ["종이", "비밀번호 관리자"]) =>
  card.keyCardModel({ t, initialKey: SHOWN, repo: REPO, date: DATE, places });

describe("the key in groups", () => {
  test("11 groups of 5, whatever dashes, blanks and case the key was shown in", () => {
    expect(card.keyGroups(SHOWN)).toEqual(GROUPS);
    expect(card.keyGroups(PLAIN.toLowerCase())).toEqual(GROUPS);
    expect(card.keyGroups(SHOWN.replaceAll("-", " "))).toEqual(GROUPS);
  });
  test("the sizes are the ones the screen says", () => {
    expect(card.KEY_GROUPS).toBe(11);
    expect(card.GROUP_SIZE).toBe(5);
  });
});

describe("what is on the card", () => {
  test("Korean: title, key in groups, repository, day, two places, and that a lost key cannot be recovered", () => {
    const m = model();
    expect(m.blank).toBe(false);
    expect(m.groups).toEqual(GROUPS);
    expect(m.title).toBe("keyref 복구 카드");
    const text = JSON.stringify(m);
    for (const word of [REPO, DATE, "종이", "비밀번호 관리자", "되찾을 수 없습니다"]) expect(text).toContain(word);
    expect(m.details.map((d) => d[1])).toEqual([REPO, DATE, "종이", "비밀번호 관리자"]);
  });
  test("English: the same card in English", () => {
    const m = model(en, ["paper", "password manager"]);
    const text = JSON.stringify(m);
    expect(text).toContain("recovery card");
    expect(text).toMatch(/cannot be recovered/);
    expect(text).toContain("password manager");
  });
  test("places not chosen yet are empty lines to write on, and a missing repository is an empty line too", () => {
    const m = card.keyCardModel({ t: ko, initialKey: SHOWN, repo: null, date: DATE, places: [] });
    expect(m.details.map((d) => d[1])).toEqual(["", DATE, "", ""]);
  });
  test("the blank card is named 빈 카드, has no key, and its 11 boxes are empty", () => {
    const m = card.blankCardModel({ t: ko });
    expect(m.blank).toBe(true);
    expect(m.title).toContain("빈 카드");
    expect(m.groups).toBeNull();
    const node = card.cardNode(el, m) as FakeElement;
    const boxes = node.all().filter((n) => String(n.props.class).split(" ").includes("card-box"));
    expect(boxes).toHaveLength(11);
    expect(boxes.map((b) => b.textContent)).toEqual(Array(11).fill(""));
  });
});

describe("the printed card", () => {
  let page: ReturnType<typeof fakePage>;
  beforeEach(() => void (page = fakePage()));
  test("the card carries the 11 groups, each in its own box, and is in the page while the printer is asked", () => {
    card.printCard({ el, document: page.document, window: page.window, model: model() });
    expect(page.printed).toEqual([page.body.all().length]);
    const boxes = page.body.all().filter((n) => String(n.props.class).split(" ").includes("card-box"));
    expect(boxes.map((b) => b.textContent)).toEqual(GROUPS);
    expect(page.names.has("printing-card")).toBe(true);
    expect(page.body.textContent).toContain(REPO);
  });
  test("after printing, the card and the print class are gone and the listeners with them", () => {
    card.printCard({ el, document: page.document, window: page.window, model: model() });
    page.fire("afterprint");
    expect(page.body.all()).toEqual([]);
    expect(page.body.textContent).not.toContain(GROUPS[0] as string);
    expect(page.names.size).toBe(0);
    expect(page.listeners.get("afterprint")).toEqual([]);
    expect(page.listeners.get("pagehide")).toEqual([]);
  });
  test("a page that is left before afterprint arrives is cleaned as well", () => {
    card.printCard({ el, document: page.document, window: page.window, model: model() });
    page.fire("pagehide");
    expect(page.body.all()).toEqual([]);
    expect(page.names.size).toBe(0);
  });
  test("the card is gone even when the printer call throws", () => {
    page.window.print = () => {
      throw new Error("no printer");
    };
    expect(() => card.printCard({ el, document: page.document, window: page.window, model: model() })).toThrow("no printer");
    expect(page.body.all()).toEqual([]);
    expect(page.names.size).toBe(0);
  });
  test("the blank card prints the same way with no key in it", () => {
    card.printCard({ el, document: page.document, window: page.window, model: card.blankCardModel({ t: ko }) });
    expect(page.body.textContent).toContain("빈 카드");
    for (const g of GROUPS) expect(page.body.textContent).not.toContain(g);
    page.fire("afterprint");
    expect(page.body.all()).toEqual([]);
  });
});

describe("G2: a card with the key never stays in the page when afterprint does not come", () => {
  let page: ReturnType<typeof fakePage>;
  const print = (m = model()) => card.printCard({ el, document: page.document, window: page.window, model: m });
  beforeEach(() => void (page = fakePage()));
  test("a change of address (hashchange) takes the card out", () => {
    print();
    page.fire("hashchange");
    expect(page.body.all()).toEqual([]);
    expect(page.names.size).toBe(0);
  });
  test("pressing print again does not pile up cards: the first is gone before the second is made", () => {
    print();
    print();
    expect(page.body.all().filter((n) => n.props.class === "print-card")).toHaveLength(1);
    page.fire("afterprint");
    expect(page.body.all()).toEqual([]);
  });
  test("clearPrintCard() takes it out whenever the screen calls it, and again is harmless", () => {
    print();
    card.clearPrintCard();
    expect(page.body.all()).toEqual([]);
    expect(page.names.size).toBe(0);
    expect(() => card.clearPrintCard()).not.toThrow();
  });
  test("two ends in a row (afterprint, then pagehide, then hashchange) are harmless", () => {
    print();
    for (const name of ["afterprint", "pagehide", "hashchange"]) page.fire(name);
    expect(page.body.all()).toEqual([]);
  });
  test("a card made after an earlier one was cleared is its own: clearing the old one does not touch it", () => {
    print();
    page.fire("afterprint");
    print();
    expect(page.body.all().filter((n) => n.props.class === "print-card")).toHaveLength(1);
  });
  test("the setup screen: going on from the key screen, and every other change of its screen, takes the card out", async () => {
    const { buildSetupView } = (await import("../ui/setup.js?as-module".toString())) as typeof import("../ui/setup.js");
    const t = ko;
    const view = buildSetupView({
      el, t, field: (label: string, input: FakeElement) => el("div", {}, label, input), secretInput: () => el("textarea", {}), webdriverNotice: () => [],
      api: async () => ({ pendingId: "p1", initialKey: SHOWN }), messageOf: () => "", places: { paper: "종이", safe: "금고" },
      printKeyCard: (data: { initialKey: string }) => card.printCard({ el, document: page.document, window: page.window, model: card.keyCardModel({ t, ...data, repo: null, date: DATE, places: [] }) }),
      saveKeyCard: async () => "x", clearCard: card.clearPrintCard, onDone: () => {},
    }) as { node: FakeElement };
    await view.node.all().find((n) => n.tag === "button" && n.textContent === "새 금고 만들기")?.fire("click");
    await view.node.all().find((n) => n.tag === "button" && n.textContent === "복구 카드 인쇄")?.fire("click");
    expect(page.body.all().some((n) => n.props.class === "print-card")).toBe(true);
    for (const box of view.node.all().filter((n) => n.tag === "input" && n.props.name === "place").slice(0, 2)) box.checked = true;
    await view.node.all().find((n) => n.tag === "form")?.fire("submit"); // on to the retype screen
    expect(view.node.texts().join("|")).toContain("다시 입력");
    expect(page.body.all()).toEqual([]);
    expect(page.names.size).toBe(0);
  });
  test("app.js clears the card at every change of screen and when the setup is finished", () => {
    const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
    expect(/function show\(next, redraw = null(?:, place = null)?\) \{[\s\S]*?\n\}/.exec(app)?.[0]).toContain("clearPrintCard()");
    expect(/async function finishSetup\(reply(?:, chosen = null)?\) \{[\s\S]*?\n\}/.exec(app)?.[0]).toContain("clearPrintCard()");
    expect(app).toMatch(/buildSetupView\(\{[^}]*\bclearCard: clearPrintCard\b/);
  });
});

describe("the saved image", () => {
  let page: ReturnType<typeof fakePage>;
  const save = () => card.saveCardImage({ document: page.document, URL: page.URL, setTimeout: page.setTimeout, model: model() });
  beforeEach(() => void (page = fakePage()));
  test("is drawn on a canvas: white ground first, each group as its own text in a fixed-width font, then the rest", async () => {
    await save();
    expect(page.rects[0]).toMatchObject({ kind: "fill" });
    const groups = page.ink.filter((i) => GROUPS.includes(i.text));
    expect(groups.map((g) => g.text)).toEqual(GROUPS);
    for (const g of groups) expect(g.font).toMatch(/monospace/);
    const all = page.ink.map((i) => i.text).join("\n");
    for (const word of [REPO, DATE, "종이", "비밀번호 관리자", "keyref 복구 카드"]) expect(all).toContain(word);
    expect(all.replace(/\s+/g, "")).toContain("되찾을수없습니다");
  });
  test("is a PNG that goes to the user as a download with a name that has no key and no account in it", async () => {
    const name = await save();
    expect(page.canvas.typeAsked).toBe("image/png");
    expect(name).toBe("keyref-recovery-card-2026-12-26.png");
    expect(page.anchors).toHaveLength(1);
    const a = page.anchors[0] as (typeof page.anchors)[number];
    expect(a.download).toBe(name);
    expect(a.href).toBe("blob:fake/1");
    expect(a.clicks).toBe(1);
    for (const secret of [...GROUPS, PLAIN, "octo", "fake"]) expect(name).not.toContain(secret);
  });
  test("afterwards the link is out of the page, the canvas is emptied, and the blob address is given back", async () => {
    await save();
    expect((page.anchors[0] as { removed: boolean }).removed).toBe(true);
    expect(page.canvas.width).toBe(0);
    expect(page.canvas.height).toBe(0);
    expect(page.urls.revoked).toEqual([]); // the browser needs a moment to start the download
    expect(page.timers).toHaveLength(1);
    page.timers[0]?.();
    expect(page.urls.revoked).toEqual(["blob:fake/1"]);
    expect(page.body.all()).toEqual([]);
  });
  test("when the browser cannot make the image, nothing is left: no address, no link, an empty canvas, and the error is told", async () => {
    page.canvas.nextBlob = null;
    await expect(save()).rejects.toThrow();
    expect(page.urls.made).toEqual([]);
    expect(page.canvas.width).toBe(0);
    expect(page.canvas.height).toBe(0);
  });
  test("a canvas that gives no 2d context is an error, and the canvas is emptied", async () => {
    page.canvas.getContext = () => null as never;
    await expect(save()).rejects.toThrow();
    expect(page.canvas.width).toBe(0);
  });
  test("the blank card cannot be saved as an image (it has no key; it is for the printer)", async () => {
    await expect(card.saveCardImage({ document: page.document, URL: page.URL, setTimeout: page.setTimeout, model: card.blankCardModel({ t: ko }) })).rejects.toThrow();
  });
});

describe("how the screen uses it", () => {
  const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
  const webTs = readFileSync(join(import.meta.dir, "..", "src", "web.ts"), "utf8");
  test("app.js loads the card module, which the server hands out like the other assets, with the same strict CSP", () => {
    expect(app).toMatch(/from "\/assets\/card\.js"/);
    expect(webTs).toMatch(/\["\/assets\/card\.js", \{ body: cardJs, type: "text\/javascript; charset=utf-8" \}\]/);
    expect(webTs).toContain("img-src 'self'"); // not loosened: a download link needs no image source
    expect(webTs).not.toMatch(/img-src[^;]*(blob:|data:)/);
  });
  test("the day on the card is the local day, and the card is made from the screen's own words", () => {
    expect(app).toMatch(/keyCardModel\(\{ t, \.\.\.data, date: localDay\(\) \}\)/);
    expect(app).toMatch(/blankCardModel\(\{ t \}\)/);
  });
  test("the printed card is black on white whatever the theme of the screen", () => {
    const css = readFileSync(join(import.meta.dir, "..", "ui", "app.css"), "utf8");
    expect(css).toMatch(/body\.printing-card\s*\{[^}]*background:\s*#fff/);
    expect(css).toMatch(/body\.printing-card \.print-card\s*\{[^}]*color:\s*#000/);
  });
  test("the blank card builder that lived in app.js is gone: one place builds cards", () => {
    expect(app).not.toMatch(/"card-box"/);
  });
});

describe("the key goes nowhere else", () => {
  test("the module never touches the server, storage, clipboard, console, address bar or other windows", () => {
    const code = source.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const word of ["fetch", "XMLHttpRequest", "sendBeacon", "WebSocket", "localStorage", "sessionStorage", "indexedDB", "clipboard", "console", "location", "history", "postMessage", "cookie", "import(", "eval(", "innerHTML", "document.write"]) {
      expect([word, code.includes(word)]).toEqual([word, false]);
    }
  });
  test("no import: the module needs no other file, and no outside library", () => {
    expect(source).not.toMatch(/^\s*import\s/m);
  });
  test("a fixed secret-shaped string is not in the module (the key of a test is made while the test runs)", () => {
    expect(source).not.toMatch(/[A-Z2-7]{5}(-[A-Z2-7]{5}){5,}/);
  });
});
