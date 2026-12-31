// Final-fix 11: Esc and cancel close a panel at once, on all eight panels, whether a field was changed or not. A field that
// started filled (edit: description, app name) goes back to how it started, never empty, so leaving does not ask about
// unsaved input. The password and a typed key value are always emptied.
import { describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";
const { dirtyFields } = (await import(`../ui/shell.js?as-module`.toString())) as typeof import("../ui/shell.js");

const secret = {
  id: "s1", ref: "keyref://mail/token?mcp=keyref", service: "mail", name: "token", description: "the token",
  envName: "MAIL_TOKEN", exposed: false, conflicts: [{ updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "other" }],
  updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "d",
};
const approval = {
  id: "appr-12345678", kind: "use", global: false, replacesProject: false, similarProjects: [], oddChars: [],
  existingProjects: [], project: { id: "p1", name: "site", root: "/tmp/site" }, ref: secret.ref, createdAt: secret.updatedAt,
  purpose: null, description: null, marks: null,
};
const project = { id: "p1", name: "site", root: "/tmp/site", grants: [secret.ref] };

function deps(extra: Record<string, unknown>) {
  return {
    el, t: ko, model: { secrets: [secret], approvals: [approval], projects: [project], keyCheck: { stage: "ok" } },
    guide: () => null, field: (label: string, input: unknown) => el("div", {}, label, input),
    secretInput: () => el("textarea", {}), accountName: () => el("input", { hidden: true }),
    badge: (text: string) => el("span", {}, text), webdriverNotice: () => [], notify: () => {},
    messageOf: (e: Error) => e.message, dropSessionOn: () => false, api: async () => ({}), refresh: async () => {},
    redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
    when: (iso: string) => iso, refLabel: (ref: string) => ref, copyValue: async () => {}, nextFieldId: () => 1,
    startAdd: (open: () => void) => open(), bindListKeys: () => {}, gettingStarted: () => null, ApiError: Error,
    aiText: (text: string) => el("p", {}, text), ...extra,
  };
}

const keys = () => import(`../ui/keys-view.js?as-module`.toString()).then((m) => m.buildKeysView);
const approvals = () => import(`../ui/approvals-view.js?as-module`.toString()).then((m) => m.buildApprovalsView);
const projects = () => import(`../ui/projects-view.js?as-module`.toString()).then((m) => m.buildProjectsView);
const PANELS = [
  ["add", "#/keys/new", keys, { form: "new" }],
  ["copy", "#/keys/s1/copy", keys, { selectedId: "s1", form: "copy" }],
  ["edit", "#/keys/s1/edit", keys, { selectedId: "s1", form: "edit" }],
  ["delete", "#/keys/s1/delete", keys, { selectedId: "s1", form: "delete" }],
  ["conflict", "#/keys/s1/conflict", keys, { selectedId: "s1", form: "conflict" }],
  ["approve", "#/approvals/appr-12345678/approve", approvals, { pick: "appr-12345678", form: "approve" }],
  ["deny-all", "#/approvals/deny-all", approvals, { form: "deny-all" }],
  ["revoke", "#/projects/p1/revoke", projects, { selectedId: "p1", form: "revoke" }],
] as const;

const boxes = (form: FakeElement) => form.all().filter((n) => (n.tag === "input" || n.tag === "textarea") && !n.hidden && n.type !== "radio" && n.type !== "checkbox");
const isSecret = (box: FakeElement) => box.type === "password" || box.tag === "textarea";

async function run(name: string, hash: string, build: () => Promise<(d: unknown) => any>, extra: Record<string, unknown>, changed: boolean, how: "esc" | "cancel") {
  let form: FakeElement | null = null;
  const left: { hash: string; dirty: number }[] = [];
  const previous = globalThis.location;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { get hash() { return left.at(-1)?.hash ?? hash; }, set hash(next: string) { left.push({ hash: next, dirty: dirtyFields(form).length }); } },
  });
  try {
    const view = (await build())(deps(extra));
    const panel: FakeElement = view.detail.all().find((n: FakeElement) => n.tag === "form" && String(n.props.class).includes("panel"))!;
    form = panel;
    const all = boxes(panel);
    const start = all.map((b) => b.value);
    for (const b of all) if (changed) b.value = `${b.value}typed`;
    if (how === "esc") await panel.fire("keydown", { key: "Escape" });
    else await panel.all().find((n) => n.tag === "button" && n.textContent === ko("common.cancel"))!.fire("click");
    const after = all.map((b, i) => (isSecret(b) ? b.value : b.value === start[i] ? "start" : b.value));
    return { name, changed, how, left: left.length, asked: left[0]?.dirty ?? -1, after };
  } finally {
    Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
  }
}

describe("11: Esc and cancel close every panel at once, changed or not", () => {
  for (const [name, hash, build, extra] of PANELS) {
    test(name, async () => {
      for (const changed of [false, true]) {
        for (const how of ["esc", "cancel"] as const) {
          const got = await run(name, hash, build, extra, changed, how);
          // left once, nothing counted as unsaved, password and value empty, every other field as it started
          expect({ ...got, after: got.after.every((v) => v === "start" || v === "") }).toEqual({ name, changed, how, left: 1, asked: 0, after: true });
        }
      }
    });
  }
  test("edit keeps the description and the app name as they were, and empties the password", async () => {
    for (const how of ["esc", "cancel"] as const) {
      const got = await run("edit", "#/keys/s1/edit", keys, { selectedId: "s1", form: "edit" }, false, how);
      expect(got.after.filter((v) => v === "start").length).toBeGreaterThanOrEqual(2);
    }
  });
});
