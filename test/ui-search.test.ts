// The search in the top bar (ui/search.js, D141 C6) driven through the small fake DOM: it finds by name and words, moves
// with the arrows, goes with Enter, closes with Esc, says when nothing is found, and keeps the term nowhere.
import { beforeEach, describe, expect, test } from "bun:test";
import { el, FakeElement, focused } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

// A query keeps this import apart from web.ts, which loads the same file as text.
const ui = (await import(`../ui/search.js?as-module`.toString())) as typeof import("../ui/search.js");

type Item = { group: string; label: string; words: string; go: () => void };
let went: string[];
let loads: number;
const item = (group: string, label: string, words = ""): Item => ({ group, label, words, go: () => void went.push(label) });
const ITEMS = [item("키", "github / ci", "keyref://github/ci?mcp=keyref CI token"), item("키", "stripe / prod", "payments"), item("프로젝트", "shop", "/w/shop"), item("도움말", "백업 상태", "GitHub 저장소")];

async function open(t = ko, items: Item[] = ITEMS, note: string | null = null) {
  const view = ui.buildSearch({ el, t, items: async () => ((loads += 1), { items, note }) });
  const node = view.node as FakeElement;
  const input = node.all().find((n) => n.tag === "input") as FakeElement;
  const list = node.all().find((n) => n.props.role === "listbox") as FakeElement;
  const pop = list && (node.all().find((n) => n.props.class === "search-pop") as FakeElement);
  const type = async (text: string) => {
    input.value = text;
    await input.fire("input");
  };
  const key = (k: string) => input.fire("keydown", { key: k });
  const options = () => list.children.filter((c): c is FakeElement => c instanceof FakeElement);
  const said = () => (node.all().find((n) => n.props.class === "search-said") as FakeElement).textContent;
  await input.fire("focus");
  return { view, node, input, list, pop, type, key, options, said };
}

beforeEach(() => {
  went = [];
  loads = 0;
  focused.current = null;
});

describe("D141 C6: search everything", () => {
  test("a labelled combobox that owns a listbox; the term box keeps no history", async () => {
    const s = await open();
    expect(s.input.props.role).toBe("combobox");
    expect(s.input.props["aria-controls"]).toBe(s.list.props.id);
    expect(s.input.props.autocomplete).toBe("off");
    const label = s.node.all().find((n) => n.tag === "label") as FakeElement;
    expect(label.props.htmlFor).toBe(s.input.props.id);
    expect(label.textContent).toBe("전체 검색");
  });

  test("finds by name and by words, case does not matter, and each result names its group", async () => {
    const s = await open();
    await s.type("GITHUB");
    expect(s.options().map((o) => o.texts().join("|"))).toEqual(["키|github / ci", "도움말|백업 상태"]);
    expect(s.input.props["aria-expanded"]).toBe("true");
    expect(s.said()).toBe("2개 찾음");
  });

  test("the arrows move the active result, Enter goes there and closes, and the term is gone", async () => {
    const s = await open();
    await s.type("o");
    expect(s.input.props["aria-activedescendant"]).toBe(s.options()[0]?.props.id);
    await s.key("ArrowDown");
    expect(s.input.props["aria-activedescendant"]).toBe(s.options()[1]?.props.id);
    expect(s.options()[1]?.props["aria-selected"]).toBe("true");
    await s.key("ArrowUp");
    await s.key("ArrowUp"); // wraps to the last
    expect(s.input.props["aria-activedescendant"]).toBe(s.options().at(-1)?.props.id);
    await s.key("Enter");
    expect(went).toEqual([ITEMS.filter((i) => `${i.label} ${i.words}`.toLowerCase().includes("o")).at(-1)?.label ?? ""]);
    expect(s.input.value).toBe("");
    expect(s.input.props["aria-expanded"]).toBe("false");
  });

  // Verification, round 2: the Enter that ends a Korean syllable comes as a composing keydown (isComposing, keyCode 229) and must
  // not pick a result; only the Enter after the word is done does.
  test("Enter while a Korean syllable is being composed picks nothing; the next Enter does", async () => {
    const s = await open();
    await s.type("o");
    await s.input.fire("keydown", { key: "Enter", isComposing: true, keyCode: 13 });
    await s.input.fire("keydown", { key: "Enter", isComposing: false, keyCode: 229 });
    await s.input.fire("keydown", { key: "Process", keyCode: 229 });
    expect(went).toEqual([]);
    expect(s.input.value).toBe("o");
    expect(s.input.props["aria-expanded"]).toBe("true");
    await s.key("Enter");
    expect(went.length).toBe(1);
  });

  test("Esc closes and empties the box without going anywhere", async () => {
    const s = await open();
    await s.type("shop");
    await s.key("Escape");
    expect(went).toEqual([]);
    expect(s.input.value).toBe("");
    expect(s.input.props["aria-expanded"]).toBe("false");
    expect(s.pop.hidden).toBe(true);
  });

  test("nothing found is said in words, and Enter then does nothing", async () => {
    const s = await open();
    await s.type("zzz");
    expect(s.options()).toEqual([]);
    expect(s.said()).toBe("찾은 것이 없습니다.");
    await s.key("Enter");
    expect(went).toEqual([]);
    const english = await open(en);
    await english.type("zzz");
    expect(english.said()).toBe("Nothing found.");
  });

  test("a click on a result goes there too", async () => {
    const s = await open();
    await s.type("stripe");
    await s.options()[0]?.fire("click");
    expect(went).toEqual(["stripe / prod"]);
  });

  test("the note (help only, while locked) is said when there is one", async () => {
    const s = await open(ko, ITEMS.slice(3), "잠금을 풀면 키, 프로젝트, 기록도 찾습니다.");
    await s.type("백업");
    expect(s.said()).toContain("잠금을 풀면");
    expect(s.options().length).toBe(1);
  });

  test("typing without a focus event first (a window in the background) still finds", async () => {
    const view = ui.buildSearch({ el, t: ko, items: async () => ((loads += 1), { items: ITEMS, note: null }) });
    const input = (view.node as FakeElement).all().find((n) => n.tag === "input") as FakeElement;
    input.value = "stripe";
    await input.fire("input");
    expect((view.node as FakeElement).all().filter((n) => n.props.role === "option").length).toBe(1);
    expect(loads).toBe(1);
  });

  test("the list is fetched when the box gets the focus, not on every key", async () => {
    const s = await open();
    await s.type("s");
    await s.type("sh");
    expect(loads).toBe(1);
  });

  test("matchItems: everything only with a term, and at most the limit", () => {
    expect(ui.matchItems(ITEMS, "")).toEqual([]);
    expect(ui.matchItems(ITEMS, "  ")).toEqual([]);
    const many = Array.from({ length: 50 }, (_, i) => item("키", `k${i}`));
    expect(ui.matchItems(many, "k").length).toBe(ui.SEARCH_LIMIT);
  });

  test("the search module keeps nothing: no storage, no request of its own", async () => {
    const code = await Bun.file(new URL("../ui/search.js", import.meta.url)).text();
    expect(code).not.toMatch(/localStorage|sessionStorage|fetch\(|indexedDB|document\.cookie|history\./);
  });
});
