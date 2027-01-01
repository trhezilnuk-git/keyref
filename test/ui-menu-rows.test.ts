// R3 item 1: item 7 (the place in a list after a press on a row) has to hold in every one of the six menus. What it relies on, per
// menu: the list is there the moment the view is built (no waiting for an answer), each row has its own id and something to focus,
// and the open row is the one marked selected. The real scroll and focus are seen in Chrome (report); help is built in app.js.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";
const secret = {
  id: "s1", ref: "keyref://mail/token?mcp=keyref", service: "mail", name: "token", description: "the token",
  envName: null, exposed: false, conflicts: [], updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "d",
};
const approval = {
  id: "appr-12345678", kind: "use", global: false, replacesProject: false, similarProjects: [], oddChars: [],
  existingProjects: [], project: { id: "p1", name: "site", root: "/tmp/site" }, ref: secret.ref, createdAt: secret.updatedAt,
  purpose: null, description: null, marks: null,
};
const project = { id: "p1", name: "site", root: "/tmp/site", grants: [secret.ref] };
const entry = { at: "2026-12-27T07:56:05.123Z", action: "use", ref: secret.ref, projectId: "p1", deviceId: "mac-a" };
function deps(extra: Record<string, unknown> = {}) {
  return {
    el, t: ko, model: { secrets: [secret, { ...secret, id: "s2", name: "other", ref: "keyref://mail/other?mcp=keyref" }], approvals: [approval, { ...approval, id: "appr-2" }], projects: [project, { ...project, id: "p2", name: "shop" }], keyCheck: { stage: "ok" } },
    guide: () => null, field: (label: string, input: unknown) => el("div", {}, label, input),
    secretInput: () => el("textarea", {}), accountName: () => el("input", { hidden: true }),
    badge: (text: string) => el("span", {}, text), webdriverNotice: () => [], notify: () => {},
    messageOf: (e: Error) => e.message, dropSessionOn: () => false, api: async () => ({ items: [entry, { ...entry, at: "2026-12-27T07:56:06.000Z" }] }), refresh: async () => {},
    redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
    when: (iso: string) => iso, refLabel: (ref: string) => ref, copyValue: async () => {}, nextFieldId: () => 1,
    startAdd: (open: () => void) => open(), bindListKeys: () => {}, gettingStarted: () => null, ApiError: Error, reachTarget: () => {},
    aiText: (text: string) => el("p", {}, text), buildGithubPanel: () => ({ node: el("div"), onChange: () => {}, doneCount: () => 0, focus: () => {} }),
    buildPasswordForm: () => ({ node: el("div") }), buildKeyCheckSettings: () => el("div"), buildComputerForm: () => ({ node: el("div") }),
    ...extra,
  };
}
function checkRows(menu: string, node: FakeElement, selected: string): void {
  const rows = node.all().filter((n) => (n.tag === "li" && n.props.role === "option") || (n.tag === "tr" && n.props.role === "row" && n.props.id));
  expect([menu, rows.length > 1]).toEqual([menu, true]); // there at once, not after an answer
  expect([menu, new Set(rows.map((r) => r.props.id)).size]).toEqual([menu, rows.length]);
  for (const r of rows) expect([menu, r.all().some((n) => n.tag === "button" || n.tag === "a")]).toEqual([menu, true]); // something to focus
  expect([menu, rows.filter((r) => r.props["aria-selected"] === "true").map((r) => r.props.id)]).toEqual([menu, [selected]]);
}
describe("every menu gives its rows at once, each with an id and something to focus, and marks the open one", () => {
  test("keys", async () => {
    const view = (await import(`../ui/keys-view.js?as-module`.toString())).buildKeysView(deps({ selectedId: "s2" }));
    checkRows("keys", view.node, "key-s2");
  });
  test("approvals", async () => {
    const view = (await import(`../ui/approvals-view.js?as-module`.toString())).buildApprovalsView(deps({ pick: "appr-2" }));
    checkRows("approvals", view.node, "approval-appr-2");
  });
  test("projects", async () => {
    const view = (await import(`../ui/projects-view.js?as-module`.toString())).buildProjectsView(deps({ selectedId: "p2" }));
    view.update?.();
    checkRows("projects", view.node, "project-p2");
  });
  test("audit: from the second visit on", async () => {
    const audit = await import(`../ui/audit-view.js?as-module`.toString());
    audit.forgetAudit();
    audit.buildAuditView(deps());
    await Bun.sleep(0);
    const key = audit.auditKeys([entry, { ...entry, at: "2026-12-27T07:56:06.000Z" }])[1];
    const view = audit.buildAuditView(deps({ selectedId: key }));
    checkRows("audit", view.node, audit.auditId(key));
  });
  test("settings", async () => {
    const view = (await import(`../ui/settings-view.js?as-module`.toString())).buildSettingsView(deps({ selectedId: "password" }));
    checkRows("settings", view.node, "settings-password");
  });
  test("help: app.js builds the rows with an id, a link and the open one marked", () => {
    const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
    expect(app).toContain('el("li", { id: `help-${topic.id}`, role: "option", "aria-selected": topic.id === open ? "true" : "false", tabIndex: -1 },');
    expect(app).toContain('el("a", { href: `#/help/${topic.id}`, class: "rowbtn" }');
  });
});
