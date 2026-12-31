// S08-1 step 4: the eight password and value forms are panels in the right column, picked by the address.
// A dialog is gone. An address opens one panel; cancel returns to the item and clears what was typed.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";

const ui = (name: string): string => readFileSync(join(import.meta.dir, "..", "ui", name), "utf8");

describe("the eight forms are panels, not dialogs", () => {
  test("no view builds a dialog, and the dialog rules are gone from the stylesheet", () => {
    for (const file of ["app.js", "keys-view.js", "approvals-view.js", "projects-view.js", "shell.js"]) {
      expect(ui(file)).not.toContain('el("dialog"');
      expect(ui(file)).not.toContain("showModal");
      expect(ui(file)).not.toContain("openDialog");
    }
    expect(ui("app.css")).not.toContain("dialog {");
    expect(ui("app.css")).not.toContain("dialog::backdrop");
    expect(ui("app.css")).not.toContain("dialog[open]");
    const columns = ui("columns.css");
    expect(columns).toContain("@media (max-width: 1199px)");
    expect(columns).toContain("grid-template-columns: 14rem minmax(0, 1fr)");
    expect(columns).toContain("@media (max-width: 767px)");
    expect(columns).toContain('body[data-pane="menu"] .menu');
    // the header's narrow rows live with the header in bar.css
    expect(ui("bar.css")).toMatch(/@media \(max-width: 767px\) \{\s*\.kr-bar \{\s*height: auto;/);
    expect(columns).not.toContain(".kr-bar");
  });

  test("each form has its own address, and add is the button at the top of the list", () => {
    const shell = ui("shell.js");
    for (const shape of ["#/keys/new", "copy", "edit", "delete", "conflict", "approve", "deny", "deny-all", "revoke"]) {
      expect(shell).toContain(shape);
    }
    expect(ui("keys-view.js")).toContain("#/keys/new");
    expect(ui("keys-view.js")).not.toContain("startAdd(addDialog)");
  });
});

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

function withHash(hash: string, run: () => void): void {
  const previous = globalThis.location;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { hash } });
  try {
    run();
  } finally {
    Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
  }
}

function deps(extra: Record<string, unknown> = {}) {
  const withConflict = { ...secret, conflicts: [{ updatedAt: secret.updatedAt, deviceId: "other" }] };
  return {
    el, t: ko, model: { secrets: [withConflict], approvals: [approval], projects: [project], keyCheck: { stage: "ok" } },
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

describe("a panel fills the right column and cancel clears it", () => {
  test("adding a key is #/keys/new, and cancel goes back to the list with the value gone", async () => {
    const keys = await import(`../ui/keys-view.js?as-module`.toString());
    const hashes: string[] = [];
    const previous = globalThis.location;
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { get hash() { return hashes.at(-1) ?? "#/keys/new"; }, set hash(value: string) { hashes.push(value); } },
    });
    try {
      const view = keys.buildKeysView(deps({ form: "new" }));
      const panel = view.detail.querySelector("form") as FakeElement;
      expect(panel.props.class).toContain("panel");
      expect(panel.querySelector("dialog")).toBeNull();
      const value = panel.all().find((node) => node.tag === "textarea") as FakeElement;
      value.value = "not-a-real-secret";
      const cancel = panel.all().find((node) => node.tag === "button" && node.textContent === "취소") as FakeElement;
      await cancel.fire("click");
      expect(value.value).toBe("");
      expect(hashes.at(-1)).toBe("#/keys");
    } finally {
      Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
    }
  });

  test("copy, edit, delete and conflict are one panel each, and only the addressed one is open", async () => {
    const keys = await import(`../ui/keys-view.js?as-module`.toString());
    for (const form of ["copy", "edit", "delete", "conflict"] as const) {
      withHash(`#/keys/s1/${form}`, () => {
        const view = keys.buildKeysView(deps({ selectedId: "s1", form }));
        const panels = view.detail.all().filter((node: FakeElement) => node.tag === "form" && String(node.props.class).includes("panel"));
        expect(panels).toHaveLength(1);
        expect(view.detail.querySelector("dialog")).toBeNull();
      });
    }
  });

  test("approve, deny, deny-all and revoke are panels, and the detail button does not submit", async () => {
    const approvals = await import(`../ui/approvals-view.js?as-module`.toString());
    const projects = await import(`../ui/projects-view.js?as-module`.toString());
    withHash("#/approvals/appr-12345678/approve", () => {
      const view = approvals.buildApprovalsView(deps({ pick: "appr-12345678", form: "approve" }));
      expect(view.detail.all().filter((node: FakeElement) => node.tag === "form")).toHaveLength(1);
      expect(view.node.querySelector("form")).toBeNull();
    });
    withHash("#/approvals/deny-all", () => {
      const view = approvals.buildApprovalsView(deps({ form: "deny-all" }));
      expect(view.detail.querySelector("form")?.textContent).toContain("모두 거절");
    });
    withHash("#/projects/p1/revoke", () => {
      const view = projects.buildProjectsView(deps({ selectedId: "p1", form: "revoke" }));
      const forms = view.detail.all().filter((node: FakeElement) => node.tag === "form");
      expect(forms).toHaveLength(1);
      expect(forms[0]?.props.class).toContain("panel");
    });
  });
});

describe("typed input is asked about only when it would be lost", () => {
  const panelWith = async (fields: FakeElement[], onSubmit: (pw: string) => unknown = async () => {}) => {
    const shell = await import(`../ui/shell.js?as-module`.toString());
    let n = 0;
    const built = shell.buildPanel({
      el, t: ko, title: "t", fields: fields as never[], confirm: "ok", field: (label: string, input: unknown) => el("div", {}, label, input),
      accountName: () => null, nextFieldId: () => ++n, onCancel: () => {}, onSubmit, onError: () => false, messageOf: (e: Error) => e.message,
    });
    return { shell, form: built.form as FakeElement };
  };

  test("a field that starts filled (edit) is not unsaved; a change is; discard puts the start value back", async () => {
    const description = el("input", { type: "text", value: "the description" });
    const { shell, form } = await panelWith([description]);
    expect(shell.dirtyFields(form)).toHaveLength(0);
    description.value = "changed";
    expect(shell.dirtyFields(form)).toEqual([description]);
    let went = false;
    shell.confirmLeave({ el, t: ko, form, go: () => { went = true; } });
    const discard = form.all().find((n) => n.tag === "button" && n.textContent === ko("panel.discard")) as FakeElement;
    await discard.fire("click");
    expect(went).toBe(true);
    expect(description.value).toBe("the description");
  });

  test("after a submit that worked the password is empty and the panel moves on without a question", async () => {
    const { shell, form } = await panelWith([el("input", { type: "text" })]);
    const password = form.all().find((n) => n.type === "password") as FakeElement;
    password.value = "not-a-real-password";
    await form.fire("submit");
    await Bun.sleep(0);
    expect(password.value).toBe("");
    expect(form.dataset.sent).toBe("true");
    expect(shell.dirtyFields(form)).toHaveLength(0);
  });

  test("a row, the back button or a typed address ask first: the address stays with the panel until answered", () => {
    const app = ui("app.js");
    const handler = app.slice(app.indexOf('window.addEventListener("hashchange"'), app.indexOf('window.addEventListener("resize"'));
    expect(handler).toContain("dirtyFields(form).length > 0");
    expect(handler).toContain("history.replaceState(null, \"\", shownHash)");
    expect(handler).toContain("confirmLeave(");
    expect(app).toContain("shownHash = location.hash;");
  });

  test("copy goes back to the key when the value is on the clipboard", async () => {
    const keys = await import(`../ui/keys-view.js?as-module`.toString());
    const hashes: string[] = [];
    const previous = globalThis.location;
    Object.defineProperty(globalThis, "location", { configurable: true, value: { get hash() { return hashes.at(-1) ?? "#/keys/s1/copy"; }, set hash(v: string) { hashes.push(v); } } });
    try {
      let copied = 0;
      const view = keys.buildKeysView(deps({ selectedId: "s1", form: "copy", copyValue: async () => { copied++; } }));
      const form = view.detail.querySelector("form") as FakeElement;
      (form.all().find((n) => n.type === "password") as FakeElement).value = "not-a-real-password";
      await form.fire("submit");
      await Bun.sleep(0);
      expect(copied).toBe(1);
      expect(hashes.at(-1)).toBe("#/keys/s1");
    } finally {
      Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
    }
  });
});

// Item 7 (D-final): app.js puts a new model object in place on every five-second update. A view that kept the object it was
// built with drew the old list again: a new approval never showed until the page was reloaded (18bfacf read the live model).
describe("the five-second update draws the model as it is now", () => {
  const empty = { secrets: [], approvals: [], projects: [], keyCheck: { stage: "ok" } };
  const full = { secrets: [secret], approvals: [approval], projects: [project], keyCheck: { stage: "ok" } };
  const live = (extra: Record<string, unknown>) => {
    let current: Record<string, unknown> = empty;
    const d = deps(extra);
    Object.defineProperty(d, "model", { get: () => current, enumerable: true });
    return { d, swap: () => { current = full; } };
  };
  test("approvals, keys and projects show what arrived after they were drawn", async () => {
    const views = [
      ["approvals", "#/approvals", (d: any) => import(`../ui/approvals-view.js?as-module`.toString()).then((m) => m.buildApprovalsView(d)), "site"],
      ["keys", "#/keys", (d: any) => import(`../ui/keys-view.js?as-module`.toString()).then((m) => m.buildKeysView(d)), "the token"],
      ["projects", "#/projects", (d: any) => import(`../ui/projects-view.js?as-module`.toString()).then((m) => m.buildProjectsView(d)), "/tmp/site"],
    ] as const;
    for (const [name, hash, build, shows] of views) {
      const previous = globalThis.location;
      Object.defineProperty(globalThis, "location", { configurable: true, value: { hash } });
      try {
        const { d, swap } = live({});
        const view = await build(d);
        expect([name, view.node.textContent.includes(shows)]).toEqual([name, false]);
        swap();
        view.update();
        expect([name, view.node.textContent.includes(shows)]).toEqual([name, true]);
      } finally {
        Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
      }
    }
  });
  test("app.js hands the views the live model, and a tab that comes back is brought up to date at once", () => {
    const app = ui("app.js");
    expect(app).toMatch(/function currentDeps\(extra = \{\}\) \{\s*return \{\s*get model\(\) \{\s*return model;\s*\},/);
    expect(app).toMatch(/addEventListener\("visibilitychange"/);
  });
  // A5-1: the approvals menu said "no requests" for up to five seconds after one was made. A press on a menu item reads the
  // state once, at once; refresh() draws only what changed, so a field being typed in is not cleared.
  test("pressing a menu item reads the state once at once", () => {
    const app = ui("app.js");
    expect(app).toMatch(/tabs\.addEventListener\("click", \(event\) => \{[^}]*closest\("a"\)[^}]*refresh\(\)/);
  });
});

// Item 10.7: after a key was saved, the add panel stays open with "saved" while the list in the middle still said there
// were no keys. app.js skipped every view update while a panel was open; each view already keeps its own open panel.
describe("an open panel does not stop the list from being drawn", () => {
  test("the key list shows a new key while the add panel stays as it is", async () => {
    const previous = globalThis.location;
    Object.defineProperty(globalThis, "location", { configurable: true, value: { hash: "#/keys/new" } });
    try {
      let current: Record<string, unknown> = { secrets: [], approvals: [], projects: [], keyCheck: { stage: "ok" } };
      const d = deps({ form: "new" });
      Object.defineProperty(d, "model", { get: () => current, enumerable: true });
      const view = (await import(`../ui/keys-view.js?as-module`.toString())).buildKeysView(d);
      const panel = view.detail.all().find((n: FakeElement) => n.tag === "form")!;
      const typed = panel.all().find((n: FakeElement) => n.tag === "input")!;
      typed.value = "typed";
      current = { ...current, secrets: [secret] };
      view.update();
      expect(view.node.textContent.includes("the token")).toBe(true);
      expect(view.detail.all().find((n: FakeElement) => n.tag === "form")).toBe(panel);
      expect(typed.value).toBe("typed");
    } finally {
      Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
    }
  });
  test("app.js lets the view draw on every update, open panel or not", () => {
    const app = ui("app.js");
    expect(app).not.toContain("if (!openPanel()) view?.update();");
    expect(app).toMatch(/\n  view\?\.update\(\);\n  if \(more\) notify/);
  });
});

// Item 8: an address the person came with (an approval opened by keyref init or an AI request) survives the unlock. Only an
// address of the app itself (#/...) is put back; the key check that opens by itself never takes an approval's place.
describe("the address survives the unlock", () => {
  test("an approval address in either form skips the key check, and another app address comes back after it", () => {
    const app = ui("app.js");
    expect(app).toMatch(/const APPROVAL_HASH_RE = \/\^#\\\/approv\(\?:e\|als\)\\\/\[\^\/\]\+/);
    expect(app).toContain("!APPROVAL_HASH_RE.test(wanted)");
    expect(app).toMatch(/afterCheck = APP_HASH_RE\.test\(wanted\)/);
    expect(app).toMatch(/function keyCheckView\(\{ then = \(\) => \{\s*const back = afterCheck \?\? "#\/keys";/);
    expect(app).not.toContain('!location.hash.startsWith("#/approve/")');
  });
});

// Item 13: after a panel closes, the focus goes back to what opened it (the pressed button, else the link to the panel's
// address, else the chosen row), not to the list heading. Checked in Chrome too (report).
describe("closing a panel gives the focus back to its opener", () => {
  test("route() hands the panel address it leaves to focusOpener", () => {
    const app = ui("app.js");
    expect(app).toContain("function focusOpener(panelHash)");
    expect(app).toContain("if (before && before !== location.hash && parseRoute(before, HELP_TOPIC_IDS).form && !r.form) focusOpener(before);");
    expect(app).toMatch(/document\.addEventListener\("click", \(event\) => \{\s*const pressed = event\.target\.closest\?\.\("\[data-fk\]"\);/);
  });
});
