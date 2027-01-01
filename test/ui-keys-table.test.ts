// D183: the middle column of the keys screen is a table: sort by the head, one chip, the words that were found marked, and a button that
// copies the stand-in key (never the value). What needs a real page (widths, the head that stays, focus) is in ui-keys-page.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

const table = await import(`../ui/keys-table.js?as-module`.toString());
const { buildKeysView } = await import(`../ui/keys-view.js?as-module`.toString());

type Secret = { id: string; ref: string; service: string; name: string; description: string; envName: string | null; exposed: boolean; conflicts: object[]; updatedAt: string; deviceId: string };
const secret = (id: string, over: Partial<Secret> = {}): Secret => ({
  id, service: "svc", name: id, ref: `keyref://svc/${id}?mcp=keyref`, description: `about ${id}`, envName: null, exposed: false, conflicts: [],
  updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "d", ...over,
});
const other = { value: 1, updatedAt: "2026-01-02T00:00:00.000Z", deviceId: "e" };
const project = (id: string, ...refs: string[]) => ({ id, name: `site ${id}`, root: null, grants: refs });

const SECRETS = [
  secret("mango", { updatedAt: "2026-03-01T00:00:00.000Z", envName: "MANGO_KEY" }),
  secret("apple", { updatedAt: "2026-01-01T00:00:00.000Z", exposed: true }),
  secret("zebra", { updatedAt: "2026-02-01T00:00:00.000Z", conflicts: [other], description: "<b>bold</b> & Apple pay" }),
];
const PROJECTS = [project("p1", SECRETS[0]!.ref, SECRETS[2]!.ref), project("p2", SECRETS[0]!.ref)];

const clipboard: string[] = [];
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
const realLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
afterEach(() => {
  clipboard.length = 0;
  Object.defineProperty(globalThis, "navigator", realNavigator);
  if (realLocation) Object.defineProperty(globalThis, "location", realLocation);
  else delete (globalThis as { location?: unknown }).location;
});

function open(extra: Record<string, unknown> = {}, secrets: Secret[] = SECRETS, projects: object[] = PROJECTS, t = ko) {
  const called: string[] = [];
  const kept: unknown[] = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (text: string) => void clipboard.push(text) } } });
  const view = buildKeysView({
    el, t, model: { secrets, projects, approvals: [] }, guide: () => null, field: (label: string, input: unknown) => el("div", { class: "field" }, label, input),
    secretInput: () => el("textarea", {}), accountName: () => el("input", { hidden: true }), badge: (text: string, warn = false) => el("span", { class: warn ? "badge warn" : "badge" }, text),
    webdriverNotice: () => [], notify: (text: string) => void called.push(`notify ${text}`), messageOf: (e: Error) => e.message, dropSessionOn: () => false,
    api: async (method: string, path: string) => (called.push(`${method} ${path}`), {}), refresh: async () => {}, redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
    when: (iso: string) => iso.slice(0, 10), refLabel: (ref: string) => ref.replace(/^keyref:\/\/(.+)\?.*$/, "$1"), copyValue: async () => void called.push("value copied"),
    nextFieldId: () => 1, startAdd: () => {}, bindListKeys: () => {}, gettingStarted: () => null, ApiError: Error, keepKeysShown: (state: unknown) => void kept.push(state), ...extra,
  });
  const node = view.node as FakeElement;
  const rows = (): FakeElement[] => node.all().filter((n) => n.tag === "tr" && String(n.props.id ?? "").startsWith("key-"));
  const chips = (): FakeElement[] => node.all().filter((n) => String(n.props["data-fk"] ?? "").startsWith("only:"));
  const byFk = (fk: string): FakeElement => node.all().find((n) => n.props["data-fk"] === fk)!;
  const find = node.all().find((n) => n.tag === "input" && n.props.type === "search")!;
  return {
    view, node, called, kept, rows, chips, byFk, find, detail: view.detail as FakeElement,
    ids: () => rows().map((r) => r.props.id.slice(4)),
    press: (fk: string) => byFk(fk).fire("click", { stopPropagation() {} }),
    look: (words: string) => ((find.value = words), find.fire("input")),
    empty: () => node.querySelector(".empty")!,
  };
}

describe("the state of a key", () => {
  test("is told from what the screen already has: pasted in chat, two values, allowed to a project or not", () => {
    const state = (over: Partial<Secret>, users: number): string[] => table.statusOf(secret("x", over), users);
    expect(state({}, 0)).toEqual(["unused"]);
    expect(state({}, 2)).toEqual(["used"]);
    expect(state({ exposed: true }, 0)).toEqual(["replace", "unused"]);
    expect(state({ exposed: true }, 1)).toEqual(["replace", "used"]);
    expect(state({ conflicts: [other] }, 1)).toEqual(["differ", "used"]);
    expect(state({ exposed: true, conflicts: [other, other] }, 0)).toEqual(["replace", "differ", "unused"]);
  });

  test("shows in words, with a colour of its own for what has to be done", () => {
    const cells = open().rows().map((r) => r.all().filter((n) => String(n.props.class ?? "").startsWith("badge")).map((n) => [n.textContent, n.props.class]));
    expect(cells).toEqual([
      [["쓰는 중", "badge ok"]],
      [["바꾸세요", "badge warn"], ["안 씀", "badge"]],
      [["두 값이 다름", "badge warn"], ["쓰는 중", "badge ok"]],
    ]);
  });
});

describe("the table", () => {
  test("has a head for every column, a row for every key with the chosen one marked, and the number of projects", () => {
    const page = open({ selectedId: "apple" });
    const heads = page.node.all().filter((n) => n.tag === "th");
    expect(heads.map((h) => h.textContent)).toEqual(["이름", "대체키", "앱이 읽는 이름", "프로젝트", "마지막 변경", "상태"]);
    expect(heads.every((h) => h.props.scope === "col" && h.props.role === "columnheader")).toBe(true);
    expect(page.rows().map((r) => [r.props.role, r.props["aria-selected"]])).toEqual([["row", "false"], ["row", "true"], ["row", "false"]]);
    expect(page.rows().map((r) => r.querySelector(".k-projects")!.textContent)).toEqual(["2", "0", "1"]);
    expect(page.rows()[0]!.querySelector(".k-env")!.textContent).toBe("MANGO_KEY");
    expect(page.rows().every((r) => r.all().some((n) => n.tag === "button"))).toBe(true); // something to focus
  });

  test("starts in the order the app gives; a press on a head sorts, another turns it round, a third gives the first order back", async () => {
    const page = open();
    const sortOf = (): (string | undefined)[] => page.node.all().filter((n) => n.tag === "th").map((h) => h.props["aria-sort"]);
    expect(page.ids()).toEqual(["mango", "apple", "zebra"]);
    await page.press("sort:name");
    expect(page.ids()).toEqual(["apple", "mango", "zebra"]);
    expect(sortOf()).toEqual(["ascending", undefined, undefined, undefined, "none", undefined]);
    await page.press("sort:name");
    expect(page.ids()).toEqual(["zebra", "mango", "apple"]);
    await page.press("sort:name");
    expect(page.ids()).toEqual(["mango", "apple", "zebra"]);
    await page.press("sort:when"); // the newest first: that is what one looks for
    expect(page.ids()).toEqual(["mango", "zebra", "apple"]);
    expect(sortOf()).toEqual(["none", undefined, undefined, undefined, "descending", undefined]);
    await page.press("sort:when");
    expect(page.ids()).toEqual(["apple", "zebra", "mango"]);
    expect(SECRETS.map((s) => s.id)).toEqual(["mango", "apple", "zebra"]); // the list of the app itself stays as it was
  });

  test.each([0, 1, 60])("with %i keys", (n) => {
    const page = open({}, Array.from({ length: n }, (_, i) => secret(`k${i}`)), []);
    expect(page.rows().length).toBe(n);
    expect(page.node.querySelector(".keys-table")!.hidden).toBe(n === 0);
    expect(page.empty().hidden).toBe(n > 0);
    expect(page.chips().map((c) => c.textContent)).toEqual(n === 0 ? [] : [`전체 ${n}`, "쓰는 중 0", `안 씀 ${n}`]);
    if (n === 0) expect(page.empty().textContent).toContain(ko("keys.empty"));
  });
});

describe("a row stays low", () => {
  test("the stand-in key column has only the button, which says for which key; the whole address is on the right", () => {
    const page = open({ selectedId: "mango" });
    const cell = page.rows()[0]!.querySelector(".k-ref")!;
    expect(cell.textContent).toBe(ko("add.copy_ref"));
    expect(cell.querySelector("button")!.props["aria-label"]).toContain("svc/mango");
    expect(page.rows().map((r) => r.textContent).join()).not.toContain("keyref://");
    expect(page.detail.querySelector(".ref")!.textContent).toBe(SECRETS[0]!.ref);
  });

  test("the list still finds by the address", async () => {
    const page = open();
    await page.look("keyref://svc/zebra");
    expect(page.ids()).toEqual(["zebra"]);
  });

  test("the last change is a short date with the exact time in the markup, and in words on the right", () => {
    const page = open({ selectedId: "mango", when: (iso: string) => `exactly ${iso}` });
    const time = page.rows()[0]!.querySelector(".k-when")!.all().find((n) => n.tag === "time")!;
    expect(time.props.datetime).toBe(SECRETS[0]!.updatedAt);
    expect(time.textContent).toBe(ko.brief(SECRETS[0]!.updatedAt));
    expect(page.detail.textContent).toContain(`exactly ${SECRETS[0]!.updatedAt}`);
  });

  test("a short date has the year only when it is not this one", () => {
    const now = new Date(2027, 0, 1, 12);
    const on = (y: number, m: number, d: number): string => new Date(y, m, d, 12).toISOString();
    expect([ko.brief(on(2027, 0, 1), now), ko.brief(on(2026, 11, 30), now)]).toEqual(["1월 1일", "2026. 12. 30."]);
    expect([en.brief(on(2027, 0, 1), now), en.brief(on(2026, 11, 30), now)]).toEqual(["Jan 1", "Dec 30, 2026"]);
  });

  test("a name is kept in whole words: the service and the name are one piece each, and what was found is marked in them", async () => {
    const page = open({ refLabel: (ref: string) => ref.replace(/^keyref:\/\/(.+)\/(.+)\?.*$/, "$1 / $2") });
    await page.look("mang");
    const name = page.byFk("key:mango");
    expect(name.textContent).toBe("svc / mango");
    expect(name.all().filter((n) => n.props.class === "word").map((n) => n.textContent)).toEqual(["svc /", "mango"]);
    expect(name.all().filter((n) => n.tag === "mark").map((n) => n.textContent)).toEqual(["mang"]);
  });
});

describe("the chips", () => {
  test("count inside what the words find, so a number is never more than the rows it gives", async () => {
    const page = open();
    const said = (): string[] => page.chips().map((c) => c.textContent);
    await page.look("zebra");
    expect(said()).toEqual(["전체 1", "할 일 있음 1", "쓰는 중 1", "안 씀 0"]);
    await page.look("mango"); // nothing to do in it, but there is something to do in the list: the chip stays
    expect(said()).toEqual(["전체 1", "할 일 있음 0", "쓰는 중 1", "안 씀 0"]);
    await page.press("only:todo");
    expect(page.ids()).toEqual([]);
    expect(page.byFk("only:todo").props["aria-pressed"]).toBe("true");
    await page.look("");
    expect(said()).toEqual(["전체 3", "할 일 있음 2", "쓰는 중 2", "안 씀 1"]);
  });

  test("say how many, one is chosen, and work together with the words to find", async () => {
    const page = open();
    expect(page.chips().map((c) => [c.textContent, c.props["aria-pressed"]])).toEqual([["전체 3", "true"], ["할 일 있음 2", "false"], ["쓰는 중 2", "false"], ["안 씀 1", "false"]]);
    await page.press("only:todo");
    expect(page.ids()).toEqual(["apple", "zebra"]);
    expect(page.chips().filter((c) => c.props["aria-pressed"] === "true").map((c) => c.props["data-fk"])).toEqual(["only:todo"]);
    await page.look("bold");
    expect(page.ids()).toEqual(["zebra"]);
    await page.press("only:unused");
    expect(page.ids()).toEqual([]);
    await page.press("only:all");
    expect(page.ids()).toEqual(["zebra"]);
  });

  test("nothing to do: no such chip, and a chosen one that runs out goes back to all", async () => {
    expect(open({}, [secret("a")], []).chips().map((c) => c.props["data-fk"])).toEqual(["only:all", "only:used", "only:unused"]);
    const model = { secrets: SECRETS as Secret[], projects: PROJECTS, approvals: [] };
    const page = open({ model });
    await page.press("only:todo");
    model.secrets = [SECRETS[0]!];
    page.view.update();
    expect(page.ids()).toEqual(["mango"]);
    expect(page.byFk("only:all").props["aria-pressed"]).toBe("true");
  });

  test("once the chosen to do chip has run out the choice is all, also when something to do comes later", async () => {
    const model = { secrets: SECRETS as Secret[], projects: PROJECTS, approvals: [] };
    const page = open({ model });
    await page.look("a");
    await page.press("only:todo");
    model.secrets = [SECRETS[0]!];
    page.view.update();
    expect(page.kept.at(-1)).toEqual({ find: "a", only: "all", sort: null }); // the screen that is built next starts with it too
    model.secrets = SECRETS;
    page.view.update();
    expect(page.byFk("only:all").props["aria-pressed"]).toBe("true");
    expect(page.ids()).toEqual(["mango", "apple", "zebra"]);
  });

  test("the chosen key stays on the right when it is filtered out, and so does a form with what was typed", async () => {
    const page = open({ selectedId: "mango" });
    await page.press("only:todo");
    expect(page.ids()).not.toContain("mango");
    expect(page.detail.querySelector("h2")!.textContent).toBe("svc/mango");
    const editing = open({ selectedId: "mango", form: "edit" });
    const box = editing.detail.all().find((n) => n.tag === "input" && n.props.type === "text")!;
    box.value = "typed";
    await editing.press("only:todo");
    await editing.look("zebra");
    expect(editing.detail.all().includes(box)).toBe(true);
    expect(box.value).toBe("typed");
  });

  // a press on a row builds the whole screen again
  test("the words, the chip and the order are handed over, so the screen that is built next starts with them", async () => {
    const page = open();
    await page.look("apple");
    await page.press("only:todo");
    await page.press("sort:name");
    expect(page.kept.at(-1)).toEqual({ find: "apple", only: "todo", sort: { by: "name", down: false } });
    const next = open({ keysShown: page.kept.at(-1), selectedId: "apple" });
    expect(next.find.value).toBe("apple");
    expect(next.ids()).toEqual(["apple", "zebra"]);
    expect(next.byFk("only:todo").props["aria-pressed"]).toBe("true");
  });
});

describe("the words that were found", () => {
  const show = (text: string, find: string): string => table.marked(el, text, find).map((n: FakeElement | string) => (typeof n === "string" ? n : `[${n.tag}:${n.textContent}]`)).join("");

  test("are marked wherever they are, in any case of letters, and the text stays letter for letter", () => {
    expect(show("Apple pie, apple", "APPLE")).toBe("[mark:Apple] pie, [mark:apple]");
    expect(show("aaaa", "aa")).toBe("[mark:aa][mark:aa]");
    expect(show("plain", "")).toBe("plain");
    expect(show("plain", "x")).toBe("plain");
    expect(show("a.b*c", ".b*")).toBe("a[mark:.b*]c"); // not a pattern
    expect(show("결제 키", "결제")).toBe("[mark:결제] 키");
    for (const [text, find] of [["<b>bold</b>", "b"], ["İstanbul key", "key"], ["a & b", "&"]] as const) {
      expect(el("p", {}, table.marked(el, text, find)).textContent).toBe(text);
    }
  });

  test("a description with tags in it is text, marked or not", async () => {
    const page = open();
    await page.look("bold");
    const cell = page.rows()[0]!;
    expect(cell.textContent).toContain("<b>bold</b> & Apple pay");
    expect(cell.all().filter((n) => n.tag === "b")).toEqual([]);
    expect(cell.all().filter((n) => n.tag === "mark").map((n) => n.textContent)).toEqual(["bold"]);
  });
});

describe("the name the app reads", () => {
  test("may turn after an underscore, also inside what was found, and stays letter for letter", async () => {
    const page = open({}, [secret("a", { envName: "CLOUD_DNS_TOKEN" })], []);
    const cell = (): FakeElement => page.rows()[0]!.querySelector(".k-env")!;
    expect(cell().all().filter((n) => n.tag === "wbr").length).toBe(2);
    await page.look("dns_tok");
    expect(cell().textContent).toBe("CLOUD_DNS_TOKEN");
    expect(cell().all().filter((n) => n.tag === "mark").map((n) => n.textContent)).toEqual(["DNS_TOK"]);
    expect(cell().all().filter((n) => n.tag === "wbr").length).toBe(2);
  });
});

describe("an empty result", () => {
  test("says why it is empty, and one button takes the words and the chip away", async () => {
    const page = open({}, [SECRETS[0]!], PROJECTS);
    await page.look("nothing like this");
    expect(page.empty().textContent).toContain(ko("keys.no_match"));
    await page.press("only:unused");
    expect(page.empty().textContent).toContain(ko("keys.none_both", { only: "안 씀" }));
    await page.look("");
    expect(page.empty().textContent).toContain(ko("keys.none_only", { only: "안 씀" }));
    await page.look("nothing");
    expect(page.empty().querySelectorAll("button").filter((b) => !b.hidden).map((b) => b.textContent)).toEqual(["조건 지우기"]);
    await page.press("keys-clear");
    expect(page.empty().hidden).toBe(true);
    expect([page.find.value, ...page.ids()]).toEqual(["", "mango"]);
    expect(page.byFk("only:all").props["aria-pressed"]).toBe("true");
  });
});

describe("the stand-in key", () => {
  test("is copied from the row and from the right without a password, and nothing asks for the value or opens the key", async () => {
    const hashes: string[] = [];
    Object.defineProperty(globalThis, "location", { configurable: true, value: { set hash(v: string) { hashes.push(v); } } });
    for (const t of [ko, en]) {
      const page = open({ selectedId: "apple" }, SECRETS, PROJECTS, t);
      const button = page.byFk("ref:apple");
      expect(button.textContent).toBe(t("add.copy_ref"));
      expect(button.textContent).not.toBe(t("key.copy")); // that one copies the value
      let passedOn = true;
      await button.fire("click", { stopPropagation: () => (passedOn = false) });
      expect(passedOn).toBe(false); // the row does not take the press
      await page.detail.all().find((n) => n.props["data-fk"] === "ref-side:apple")!.fire("click", { stopPropagation() {} });
      await Bun.sleep(0);
      expect(clipboard.splice(0)).toEqual([SECRETS[1]!.ref, SECRETS[1]!.ref]);
      expect(page.called).toEqual([`notify ${t("add.ref_copied")}`, `notify ${t("add.ref_copied")}`]);
    }
    expect(hashes).toEqual([]);
  });

  test("Enter on that button copies; it does not pick the row", async () => {
    let passedOn = true;
    await open().byFk("ref:apple").fire("keydown", { key: "Enter", stopPropagation: () => (passedOn = false) });
    expect(passedOn).toBe(false);
  });
});

test("the right side lists the projects that use the key, each a link to it, or says that none does", () => {
  const links = (id: string): string[][] => open({ selectedId: id }).detail.all().filter((n) => n.tag === "a" && n.props.href.startsWith("#/projects/")).map((n) => [n.textContent, n.props.href]);
  expect(links("mango")).toEqual([["site p1", "#/projects/p1"], ["site p2", "#/projects/p2"]]);
  expect(links("apple")).toEqual([]);
  expect(open({ selectedId: "apple" }).detail.textContent).toContain(ko("keys.used_by_none"));
});
