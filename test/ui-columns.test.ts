// S08-1 step 1: the six menus live in their own files. app.js still owns the session, the request helper and the boot.
// The move changes no behaviour: the same builders, the same guide places, the same server paths.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";

const ui = (name: string): string => readFileSync(join(import.meta.dir, "..", "ui", name), "utf8");
const webTs = readFileSync(join(import.meta.dir, "..", "src", "web.ts"), "utf8");

const VIEWS = ["keys-view.js", "approvals-view.js", "projects-view.js", "audit-view.js", "settings-view.js"] as const;

describe("the views are their own files", () => {
  test("app.js loads each view and the server hands the file out like the other assets", () => {
    const app = ui("app.js");
    for (const file of VIEWS) {
      expect(app).toContain(`from "/assets/${file}"`);
      expect(webTs).toContain(`["/assets/${file}", { body:`);
      expect(webTs).toContain(`type: "text/javascript; charset=utf-8"`);
    }
  });

  test("the view builders left app.js", () => {
    const app = ui("app.js");
    for (const name of ["function keysView", "function approvalsView", "function projectsView", "function auditView", "function settingsView"]) {
      expect(app).not.toContain(name);
    }
    expect(ui("keys-view.js")).toContain("export function buildKeysView");
    expect(ui("approvals-view.js")).toContain("export function buildApprovalsView");
    expect(ui("projects-view.js")).toContain("export function buildProjectsView");
    expect(ui("audit-view.js")).toContain("export function buildAuditView");
    expect(ui("settings-view.js")).toContain("export function buildSettingsView");
  });
});

// Chapter 4 of the design: the shared header. The guide copies the same .kr-bar rules; this file is the contract.
const BAR_CONTRACT = `:root {
  --bar-h: 3.5rem;
  --radius: 6px;
  --font: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Segoe UI", "Malgun Gothic", system-ui, sans-serif;
}
.kr-bar {
  flex: none;
  height: var(--bar-h);
  display: flex;
  align-items: center;
  gap: 0.5rem 0.75rem;
  padding: 0 1rem;
  background: var(--bg);
  color: var(--ink);
  border-bottom: 1px solid var(--line);
  z-index: 30;
}
.kr-brand { font-weight: 800; font-size: 1.15rem; letter-spacing: -0.01em; color: var(--ink); text-decoration: none; white-space: nowrap; }
.kr-search { flex: 1 1 auto; min-width: 0; max-width: 26rem; margin-left: auto; position: relative; }
.kr-search input {
  width: 100%; font: inherit; font-size: 1rem; line-height: 1.4;
  height: 2.5rem; padding: 0 2.25rem 0 0.8rem;
  border: 1px solid var(--line-strong); border-radius: 6px;
  background: var(--raised, var(--surface)); color: var(--ink);
}
.kr-search kbd {
  position: absolute; right: 0.6rem; top: 50%; transform: translateY(-50%);
  font: 0.8rem/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  color: var(--muted); border: 1px solid var(--line-strong); border-radius: 4px; padding: 0 0.35rem;
}
.kr-seg { display: inline-flex; border: 1px solid var(--line-strong); border-radius: 6px; overflow: hidden; }
.kr-seg button {
  font: inherit; font-size: 0.9rem; line-height: 1.3;
  min-height: 2.25rem; min-width: 2.6rem; padding: 0.35rem 0.85rem;
  border: 0; background: var(--raised, var(--surface)); color: var(--ink); cursor: pointer;
}
.kr-seg button + button { border-left: 1px solid var(--line-strong); }
.kr-seg button[aria-pressed="true"] { background: var(--accent); color: var(--accent-ink); font-weight: 700; }
.kr-btn {
  font: inherit; font-size: 0.9rem; line-height: 1.3;
  min-height: 2.25rem; padding: 0.35rem 0.8rem;
  border: 1px solid var(--line-strong); border-radius: 6px;
  background: var(--raised, var(--surface)); color: var(--ink); text-decoration: none;
}`;

describe("the shared header", () => {
  test("ui/bar.css is the contract, and the page uses it", () => {
    expect(ui("bar.css").includes(BAR_CONTRACT)).toBe(true);
    expect(ui("index.html")).toContain('href="/assets/bar.css"');
    expect(ui("index.html")).toContain('class="kr-bar"');
    expect(webTs).toContain('["/assets/bar.css", { body: barCss, type: "text/css; charset=utf-8" }]');
  });

  // the heights themselves were measured in Chrome, not here
  test("the header keeps one 3.5rem row from 768 up, and the search is the contract's 2.5rem", () => {
    const bar = ui("bar.css");
    expect(bar).toMatch(/\.kr-search \.search input \{[^}]*min-height: 0;/);
    expect(bar).toMatch(/\.kr-bar > \* \{\s*flex: none;/);
    expect(bar).toMatch(/@media \(max-width: 1199px\) \{[\s\S]*\.kr-bar \.chip-text \{/);
    expect(ui("app.css")).not.toMatch(/\.search input \{[^}]*min-height/);
    expect(ui("app.js")).toContain('el("span", { class: "chip-text" }, text)');

    // the measured height of a narrow bar must not hold the wide bar at that height after a resize
    const app = ui("app.js");
    expect(app.indexOf('style.removeProperty("--bar-h")')).toBeGreaterThan(-1);
    expect(app.indexOf('style.removeProperty("--bar-h")')).toBeLessThan(app.indexOf('style.setProperty("--bar-h"'));
  });

  test("language and theme are segmented buttons, and the stored names stay", () => {
    const html = ui("index.html");
    expect(html).toMatch(/id="lang"[\s\S]*role="group"/);
    expect(html).toMatch(/id="theme"[\s\S]*role="group"/);
    expect(html).not.toMatch(/<select id="lang"/);
    expect(html).not.toMatch(/<select id="theme"/);
    const app = ui("app.js");
    expect(app).toContain('"keyref.lang"');
    expect(app).toContain('"keyref.theme"');
    expect(app).toMatch(/aria-pressed/);
  });
});

describe("three columns and addresses", () => {
  test("the page has a menu, a list and a detail, and the columns stylesheet is served", () => {
    const html = ui("index.html");
    expect(html).toMatch(/<nav[^>]*class="[^"]*menu/);
    expect(html).toMatch(/<main[^>]*class="[^"]*listpane/);
    expect(html).toMatch(/<section[^>]*class="[^"]*detail/);
    expect(html).toContain('href="/assets/columns.css"');
    expect(webTs).toContain('["/assets/columns.css", { body: columnsCss, type: "text/css; charset=utf-8" }]');
    expect(ui("columns.css")).toContain("grid-template-columns: 14rem 22rem minmax(29rem, 1fr)");
  });

  test("an address names the selected item for every menu", () => {
    const shell = ui("shell.js");
    for (const shape of ["#/keys/", "#/approvals/", "#/projects/", "#/audit/", "#/settings/", "#/help/"]) {
      expect(shell).toContain(shape.slice(1));
    }
    expect(shell).toContain("#/approve/");
    expect(shell).toContain("legacy");
  });

  test("the list is a row to pick, and the actions of that item live in the detail the view returns", () => {
    const keys = ui("keys-view.js");
    expect(keys).toContain('role: "option"');
    expect(keys).toContain("detail:");
    expect(keys).toMatch(/const row = \(s\) =>[\s\S]*?return el\("li"[\s\S]*?\);/);
    const row = /const row = \(s\) =>[\s\S]*?return el\("li"[\s\S]*?\);/.exec(keys)?.[0] ?? "";
    expect(row).not.toContain("copyDialog");
    expect(row).not.toContain("class: \"actions\"");
    expect(keys).toMatch(/picked[\s\S]*"copy"/);
    const projects = ui("projects-view.js");
    const projectRow = /const row = \(p\) =>[\s\S]*?\);/.exec(projects)?.[0] ?? "";
    expect(projectRow).not.toContain("/revoke");
    expect(projects).toMatch(/detail[\s\S]*\/revoke/);
    const approvals = ui("approvals-view.js");
    expect(approvals).toContain("detail:");
    expect(approvals).toMatch(/role: "option"/);
    expect(ui("audit-view.js")).toContain("detail:");
    expect(ui("settings-view.js")).toContain("detail:");
    expect(ui("app.js")).toContain("buildHelpView");
    expect(ui("app.js")).toMatch(/help:[\s\S]*detail/);
  });

  test("picking a row writes that item's address, and the detail holds the actions", async () => {
    const keys = (await import(`../ui/keys-view.js?as-module`.toString())) as typeof import("../ui/keys-view.js");
    const hashes: string[] = [];
    const location = { get hash() { return hashes.at(-1) ?? "#/keys"; }, set hash(value: string) { hashes.push(value); } };
    const previous = globalThis.location;
    Object.defineProperty(globalThis, "location", { configurable: true, value: location });
    try {
      const secret = { id: "s1", ref: "keyref://mail/token?mcp=keyref", service: "mail", name: "token", description: "the token", envName: null, exposed: false, conflicts: [], updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "d" };
      const view = keys.buildKeysView({
        el, t: ko, model: { secrets: [secret], projects: [] }, guide: () => null, field: (_l: string, input: unknown) => input,
        badge: (text: string) => el("span", {}, text), webdriverNotice: () => [], notify: () => {}, messageOf: (e: Error) => e.message,
        dropSessionOn: () => false, api: async () => ({}), refresh: async () => {}, redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
        when: (iso: string) => iso, refLabel: (ref: string) => ref, copyValue: async () => {}, nextFieldId: () => 1, startAdd: () => {},
        gettingStarted: () => null, ApiError: Error, selectedId: null,
      });
      const row = view.node.querySelector("li") as FakeElement;
      expect(row.props.role).toBe("option");
      expect(row.querySelector(".actions")).toBeNull();
      await row.fire("click");
      expect(hashes.at(-1)).toBe("#/keys/s1");
      const open = keys.buildKeysView({
        el, t: ko, model: { secrets: [secret], projects: [] }, guide: () => null, field: (_l: string, input: unknown) => input,
        badge: (text: string) => el("span", {}, text), webdriverNotice: () => [], notify: () => {}, messageOf: (e: Error) => e.message,
        dropSessionOn: () => false, api: async () => ({}), refresh: async () => {}, redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
        when: (iso: string) => iso, refLabel: (ref: string) => ref, copyValue: async () => {}, nextFieldId: () => 1, startAdd: () => {},
        gettingStarted: () => null, ApiError: Error, selectedId: "s1",
      });
      expect(open.detail.textContent).toContain(ko("key.copy")); // the words of g6/words: "클립보드에 복사"
      expect(open.node.querySelector(".actions")).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
    }
  });
});

describe("list rows are one card each", () => {
  test("the key and project lists use only the row cards, and the old boxed list style is gone", () => {
    for (const file of ["keys-view.js", "projects-view.js"]) expect(ui(file)).not.toContain('class: "list rows"');
    expect(ui("app.css")).not.toMatch(/^\.list\b/m);
    expect(ui("app.css")).not.toContain(".list > li");
    expect(ui("columns.css")).toMatch(/\.rowbtn \.ref \{[^}]*justify-self: start;/);
  });
});
