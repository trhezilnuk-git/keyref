// S08-1d: the middle column of keys is title, short text, Add key, find, list; getting started is in the right column
// while nothing is picked (D161), under the list below 1200. The empty right column of each menu says what to pick.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

const ui = (name: string): string => readFileSync(join(import.meta.dir, "..", "ui", name), "utf8");
const secret = {
  id: "s1", ref: "keyref://mail/token?mcp=keyref", service: "mail", name: "token", description: "the token",
  envName: null, exposed: false, conflicts: [], updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "d",
};

async function keysView(selectedId: string | null) {
  const keys = await import(`../ui/keys-view.js?as-module`.toString());
  const help = await import(`../ui/help.js?as-module`.toString());
  return keys.buildKeysView({
    el, t: ko, model: { secrets: [secret], approvals: [], projects: [], keyCheck: { stage: "ok" } }, selectedId,
    guide: () => null, field: (label: string, input: unknown) => el("div", { class: "field" }, label, input),
    secretInput: () => el("textarea", {}), accountName: () => el("input", { hidden: true }), badge: (text: string) => el("span", {}, text),
    webdriverNotice: () => [], notify: () => {}, messageOf: (e: Error) => e.message, dropSessionOn: () => false, api: async () => ({}),
    refresh: async () => {}, redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()), when: (iso: string) => iso,
    refLabel: (ref: string) => ref, copyValue: async () => {}, nextFieldId: () => 1, startAdd: (open: () => void) => open(), bindListKeys: () => {},
    gettingStarted: help.buildGettingStarted, ApiError: Error, aiText: (text: string) => el("p", {}, text),
  });
}

describe("the keys columns", () => {
  test("the middle column is title, short text, Add key, find, list, and getting started comes last", async () => {
    const view = await keysView(null);
    const order = view.node.children.map((c: unknown) => {
      const n = c as FakeElement;
      if (n.tag === "h1") return "title";
      if (n.props.class === "lede") return "text";
      const inside = [n, ...n.all()];
      if (inside.some((x) => x.props["data-fk"] === "add")) return "add";
      if (inside.some((x) => x.tag === "input" && x.props.type === "search")) return "find";
      if (n.props.class === "onlys") return "chips";
      if (n.props.class === "keys-table") return "list";
      if (n.props.class === "starter-below") return "starter";
      return null;
    }).filter(Boolean);
    expect(order).toEqual(["title", "text", "add", "find", "chips", "list", "starter"]);
  });

  test("with nothing picked the right column has the sentence and getting started, each title id once", async () => {
    const view = await keysView(null);
    expect(view.detail.querySelector(".pick-note")?.textContent).toBe(ko("keys.pick"));
    expect(view.detail.querySelector(".starter-side")?.querySelector(".getting-started")).not.toBeNull();
    const ids = [...view.node.all(), ...view.detail.all()].map((n) => n.props.id).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("a picked key replaces getting started in the right column", async () => {
    const view = await keysView("s1");
    expect(view.detail.querySelector(".getting-started")).toBeNull();
    expect(view.detail.querySelector("h2")?.textContent).toBe("keyref://mail/token?mcp=keyref");
  });

  test("CSS shows one of the two getting started copies", () => {
    const css = ui("columns.css");
    expect(css).toMatch(/\.starter-below \{\s*display: none;/);
    expect(css).toMatch(/@media \(max-width: 1199px\) \{\s*\.starter-side \{\s*display: none;/);
    expect(ko("start.add_body_top")).toContain("목록 위의");
  });
});

describe("the empty right column says what to pick", () => {
  test("each of the six menus has a full sentence, drawn at the body size", () => {
    for (const key of ["keys.pick", "approvals.pick", "projects.pick", "audit.pick", "settings.pick", "help.pick"]) {
      for (const t of [ko, en]) expect([key, t(key).split(" ").length >= 6 && /[.]$/.test(t(key))]).toEqual([key, true]);
    }
    for (const file of ["keys-view.js", "approvals-view.js", "projects-view.js", "audit-view.js", "settings-view.js", "app.js"]) {
      expect(ui(file)).not.toMatch(/class: "hint" \}, t\("[a-z]+\.pick"\)/);
    }
    expect(ui("columns.css")).toMatch(/\.pick-note \{[^}]*font-size: 1rem;[^}]*color: var\(--ink\);/);
  });
});
