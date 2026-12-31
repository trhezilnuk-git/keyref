// S08-2 on the three-column screen: the settings row and form that show and change the name of this computer, and the places
// that show another computer's name (the record, a conflict). The route behind it: test/device-name-core.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";
const { buildComputerForm, LOCK_EVENT } = (await import(`../ui/computer-name.js?as-module`.toString())) as typeof import("../ui/computer-name.js");
type Node = { tag: string; props: Record<string, any>; kids: any[]; value: string; hidden: boolean; disabled: boolean; textContent: string; isConnected: boolean; focus(): void; replaceChildren(...next: any[]): void };
let focused: Node | null;
let fields: { label: string; input: Node }[];
let calls: { method: string; path: string; body: unknown }[];
let notices: string[];
let told: string[];
let replies: Record<string, () => Promise<unknown>>;
const listeners = new Set<() => void>();
// the page's document, only while this file runs (other files read globalThis.document too)
const realDocument = (globalThis as any).document;
beforeAll(() => {
  (globalThis as any).document = { addEventListener: (_: string, fn: () => void) => void listeners.add(fn), removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn) };
});
afterAll(() => {
  (globalThis as any).document = realDocument;
});
const fakeEl = (tag: string, props: Record<string, any> = {}, ...kids: any[]): Node => {
  const node: Node = { tag, props, kids: kids.flat().filter((k) => k !== null && k !== undefined && k !== false), value: "", hidden: props.hidden === true, disabled: false, textContent: "", isConnected: true, focus: () => void (focused = node), replaceChildren: (...next: any[]) => void (node.kids = next) };
  return node;
};
const find = (root: any, tag: string): Node[] => [root, ...(root.kids ?? []).flatMap((k: any) => (typeof k === "object" ? find(k, tag) : []))].filter((n) => n.tag === tag);
async function open() {
  const view = buildComputerForm({
    el: fakeEl, t: ko, field: (label: string, input: Node) => { fields.push({ label, input }); return fakeEl("div", {}, input); },
    api: async (method: string, path: string, body: unknown) => { calls.push({ method, path, body }); return replies[`${method} ${path}`]!(); },
    messageOf: (err: { code?: string }) => `msg:${err.code}`, dropSessionOn: (err: any) => err?.code === "unauthorized",
    notify: (text: string) => void notices.push(text), onName: (name: string) => void told.push(name),
  });
  await Bun.sleep(0);
  const [name, password] = fields.map((f) => f.input);
  const form = find(view.node, "form")[0]!;
  const error = find(form, "p").find((p) => p.props.role === "alert")!;
  const send = () => form.props.on.submit({ preventDefault: () => {} });
  const cancel = find(form, "button").find((b) => b.props.type === "button")!;
  return { view, name: name!, password: password!, error, send, cancel };
}
beforeEach(() => {
  focused = null;
  fields = [];
  calls = [];
  notices = [];
  told = [];
  listeners.clear();
  replies = { "GET /web/device-name": async () => ({ name: "Office" }), "POST /web/device-name": async () => ({ name: "Office" }) };
});
describe("the name of this computer in the settings", () => {
  test("shows the stored name, asks for the password, and tells the row", async () => {
    const { name, password } = await open();
    expect(calls).toEqual([{ method: "GET", path: "/web/device-name", body: undefined }]);
    expect([name.value, told]).toEqual(["Office", ["Office"]]);
    expect(fields.map((f) => f.label)).toEqual([ko("settings.computer"), ko("common.password")]);
    expect([name.props.type, password.props.type, password.props.required]).toEqual(["text", "password", true]);
  });
  test("a save sends the name and the password to POST /web/device-name, then empties the password box", async () => {
    const { name, password, send, error } = await open();
    name.value = "Desk at home";
    password.value = "a fake password for the test";
    replies["POST /web/device-name"] = async () => ({ name: "Desk at home" });
    await send();
    expect(calls.at(-1)).toEqual({ method: "POST", path: "/web/device-name", body: { password: "a fake password for the test", name: "Desk at home" } });
    expect([password.value, name.value, error.hidden, notices, told.at(-1)]).toEqual(["", "Desk at home", true, [ko("settings.computer_saved")], "Desk at home"]);
  });
  test("a name with markup and a very long one stay text: the box and the row hold the characters, nothing is built from them", async () => {
    const odd = `<b>bold</b>${"x".repeat(5000)}`;
    const { name, password, send } = await open();
    name.value = odd;
    password.value = "fake";
    replies["POST /web/device-name"] = async () => ({ name: odd });
    await send();
    expect(told.at(-1)).toBe(odd);
    const { buildSettingsView } = await import(`../ui/settings-view.js?as-module`.toString());
    replies["GET /web/device-name"] = async () => ({ name: odd });
    const row = buildSettingsView({ el, t: ko, model: { keyCheck: null }, guide: () => null, field: () => el("div"), api: async () => ({ name: odd }), messageOf: String, dropSessionOn: () => false, notify: () => {}, webdriverNotice: () => [], buildGithubPanel: () => ({ node: el("div") }), buildPasswordForm: () => ({ node: el("div") }), buildKeyCheckSettings: () => el("div"), buildComputerForm, selectedId: null, bindListKeys: () => {} });
    await Bun.sleep(0);
    const status = (row.node as FakeElement).all().find((n) => n.tag === "li" && String(n.props.id) === "settings-computer")!.all().filter((n) => n.props.class === "s")[0]!;
    expect(status.textContent).toBe(odd);
    expect(status.all().filter((n) => n !== status)).toEqual([]); // no element came out of the name
  });
  test("N1: a name that says this computer shows the first 8 characters of the id in the settings row", async () => {
    const { buildSettingsView } = await import(`../ui/settings-view.js?as-module`.toString());
    const said = { name: "Office (이 컴퓨터)", mark: "aaaaaaaa" };
    const row = buildSettingsView({ el, t: ko, model: { keyCheck: null }, guide: () => null, field: () => el("div"), api: async () => said, messageOf: String, dropSessionOn: () => false, notify: () => {}, webdriverNotice: () => null, buildGithubPanel: () => ({ node: el("div") }), buildPasswordForm: () => ({ node: el("div") }), buildKeyCheckSettings: () => el("div"), buildComputerForm, selectedId: "computer" });
    await Bun.sleep(0);
    const status = (row.node as FakeElement).all().find((n) => n.tag === "li" && String(n.props.id) === "settings-computer")!.all().filter((n) => n.props.class === "s")[0]!;
    expect(status.textContent).toBe("Office (이 컴퓨터) · aaaaaaaa");
  });
  test("a wrong password empties the password box, keeps the name and says why; a bad name says so; both leave the form usable", async () => {
    const { name, password, send, error } = await open();
    name.value = "Laptop";
    password.value = "wrong";
    replies["POST /web/device-name"] = async () => { throw { code: "wrong_password" }; };
    await send();
    expect([password.value, name.value, error.hidden, error.textContent, focused]).toEqual(["", "Laptop", false, "msg:wrong_password", password]);
    name.value = "a/b";
    password.value = "right";
    replies["POST /web/device-name"] = async () => { throw { code: "bad_request" }; };
    await send();
    expect([password.value, error.textContent, focused]).toEqual(["", ko("settings.computer_bad"), name]);
    expect(notices).toEqual([]);
  });
  test("cancel restores the stored name and empties the password box", async () => {
    const { name, password, cancel, error } = await open();
    name.value = "Typed but not saved";
    password.value = "typed";
    cancel.props.on.click();
    expect([name.value, password.value, error.hidden]).toEqual(["Office", "", true]);
  });
  test("when keyref locks the password box is emptied", async () => {
    const { password, name } = await open();
    name.value = "x";
    password.value = "typed";
    expect(listeners.size).toBe(1);
    expect(LOCK_EVENT).toBe("keyref-lock");
    for (const fn of [...listeners]) fn();
    expect([password.value, name.value]).toEqual(["", "Office"]);
  });
  test("a lost session is handled by the page, with no message here", async () => {
    const { name, password, send, error } = await open();
    name.value = "Laptop";
    password.value = "fake";
    replies["POST /web/device-name"] = async () => { throw { code: "unauthorized" }; };
    await send();
    expect([error.hidden, password.value]).toEqual([true, ""]);
  });
});
describe("another computer's name next to its id", () => {
  const AT = "2026-12-27T07:56:05.123Z";
  const base = { at: AT, action: "resolve", ref: "keyref://mail/token?mcp=keyref", projectId: "p1" };
  test("the record shows the name, this computer is marked, an unknown one shows the first 8 characters of its id", async () => {
    const audit = await import(`../ui/audit-view.js?as-module`.toString());
    audit.forgetAudit(); // another test file may have drawn a list in the same process
    const items = [
      { ...base, deviceId: "11111111-aaaa", deviceName: "Office", thisDevice: true, deviceMark: null },
      { ...base, deviceId: "22222222-bbbb-4ccc", deviceName: "Office", thisDevice: false, deviceMark: "22222222" },
      { ...base, deviceId: "33333333-cccc-4ddd", deviceName: null, thisDevice: false, deviceMark: null },
    ];
    const built = audit.buildAuditView({
      el, t: ko, model: { projects: [{ id: "p1", name: "site" }] }, api: async () => ({ items }), dropSessionOn: () => false, notify: () => {},
      messageOf: String, when: ko.date, refLabel: (r: string) => r, reachTarget: () => {}, selectedId: `${AT}-resolve-1`, bindListKeys: () => {},
    });
    await Bun.sleep(0);
    const lines = built.node.all().filter((n: FakeElement) => n.tag === "li");
    const rows = lines.map((n: FakeElement) => n.textContent);
    expect(rows[0]).toContain("Office");
    // N1: this computer is a badge, an element of its own, never words added to the name
    expect(lines[0].all().filter((n: FakeElement) => n.props.class === "badge").map((n: FakeElement) => n.textContent)).toEqual([ko("device.this")]);
    expect(lines[1].all().filter((n: FakeElement) => n.props.class === "badge")).toEqual([]);
    expect(rows[1]).toContain("Office · 22222222");
    expect(rows[2]).toContain(`${ko("device.unknown")} · 33333333`);
    expect(built.detail.textContent).toContain("Office · 22222222");
  });
});
describe("the conflict screen names the computers", () => {
  test("each side reads 'Office' with the this-computer badge, 'Laptop · a1b2c3d4' or 'unknown computer · 8 characters of the id'", async () => {
    const keys = await import(`../ui/keys-view.js?as-module`.toString());
    const secret = {
      id: "s1", ref: "keyref://mail/token?mcp=keyref", service: "mail", name: "token", description: "the token", envName: null, exposed: false,
      updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "11111111-aaaa", deviceName: "Office", thisDevice: true, deviceMark: null,
      conflicts: [
        { updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "a1b2c3d4-0000", deviceName: "Laptop", thisDevice: false, deviceMark: "a1b2c3d4" },
        { updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "99999999-ffff", deviceName: null, thisDevice: false, deviceMark: null },
      ],
    };
    const previous = globalThis.location;
    Object.defineProperty(globalThis, "location", { configurable: true, value: { hash: "#/keys/s1/conflict" } });
    try {
      const view = keys.buildKeysView({
        el, t: ko, model: { secrets: [secret], approvals: [], projects: [], keyCheck: { stage: "ok" } }, guide: () => null,
        field: (label: string, input: unknown) => el("div", {}, label, input), secretInput: () => el("textarea", {}), accountName: () => el("input", { hidden: true }),
        badge: (text: string) => el("span", {}, text), webdriverNotice: () => [], notify: () => {}, messageOf: String, dropSessionOn: () => false,
        api: async () => ({}), refresh: async () => {}, redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
        when: (iso: string) => iso, refLabel: (ref: string) => ref, copyValue: async () => {}, nextFieldId: () => 1, startAdd: (open: () => void) => open(),
        bindListKeys: () => {}, gettingStarted: () => null, ApiError: Error, aiText: (text: string) => el("p", {}, text), selectedId: "s1", form: "conflict",
      });
      const text = view.detail.textContent;
      expect(text).toContain("Office");
      expect(view.detail.all().filter((n: FakeElement) => n.props.class === "badge").map((n: FakeElement) => n.textContent)).toEqual([ko("device.this")]);
      expect(text).toContain("Laptop · a1b2c3d4");
      expect(text).toContain(`${ko("device.unknown")} · 99999999`);
    } finally {
      Object.defineProperty(globalThis, "location", { configurable: true, value: previous });
    }
  });
  test("nothing can be saved while a cut restore is not undone: the box says so, the typed name stays, and a next try takes the box away", async () => {
    fields = [];
    const box = fakeEl("div", { class: "save-blocked" });
    const view = buildComputerForm({
      el: fakeEl, t: ko, field: (label: string, input: Node) => { fields.push({ label, input }); return fakeEl("div", {}, input); },
      api: async (method: string, path: string) => replies[`${method} ${path}`]!(), messageOf: () => "other words", dropSessionOn: () => false, notify: () => {},
      saveBlocked: (err: { reason?: string }) => (err.reason === "restore-pending" ? box : null),
    });
    await Bun.sleep(0);
    const [name, password] = fields.map((f) => f.input);
    const form = find(view.node, "form")[0]!;
    replies["POST /web/device-name"] = async () => Promise.reject({ code: "unavailable", reason: "restore-pending" });
    name!.value = "Kitchen";
    password!.value = "a password";
    await form.props.on.submit({ preventDefault: () => {} });
    expect(find(view.node, "div").includes(box)).toBe(true);
    expect([name!.value, focused === box]).toEqual(["Kitchen", true]);
    replies["POST /web/device-name"] = async () => ({ name: "Kitchen" });
    password!.value = "a password";
    await form.props.on.submit({ preventDefault: () => {} });
    expect(find(view.node, "div").includes(box)).toBe(false);
  });
});
