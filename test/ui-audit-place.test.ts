// R3 item 1: the record list is drawn from what the last visit loaded the moment the view is built again, so a press on a row keeps the
// place in it (the list was empty until the answer came: the scroll went to 0 and the focus to BODY); the answer redraws only when it
// differs. The right column keeps what app.js put there (the back button of a narrow screen) and has a title the focus can go to.
import { describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";
const entry = (n: number) => ({ at: `2026-12-27T07:56:${String(n).padStart(2, "0")}.000Z`, action: "use", ref: "keyref://mail/token?mcp=keyref", projectId: "p1", deviceId: "mac-a" });
const items = [entry(9), entry(8), entry(7)];
const audit = await import(`../ui/audit-view.js?as-module`.toString());
type Api = () => Promise<{ items: unknown[] }>;
function build(api: Api, selectedId: string | null = null) {
  return audit.buildAuditView({
    el, t: ko, model: { projects: [{ id: "p1", name: "site" }] }, api, dropSessionOn: () => false,
    notify: () => {}, messageOf: (e: Error) => e.message, when: ko.date, refLabel: (ref: string) => ref, reachTarget: () => {},
    selectedId, bindListKeys: () => {},
  }) as { node: FakeElement; detail: FakeElement };
}
const rowsOf = (node: FakeElement) => node.all().filter((n) => n.tag === "li");
describe("the record list keeps its place", () => {
  test("built again, it has its rows at once, before the answer comes", async () => {
    audit.forgetAudit();
    const first = build(async () => ({ items }));
    expect(rowsOf(first.node).length).toBe(0); // the very first visit has nothing to show yet
    await Bun.sleep(0);
    expect(rowsOf(first.node).length).toBe(3);
    const never = new Promise<{ items: unknown[] }>(() => {});
    const again = build(() => never);
    expect(rowsOf(again.node).length).toBe(3); // synchronously
  });
  test("the selected row is marked in the list drawn from the last visit, and the detail is there too", async () => {
    audit.forgetAudit();
    build(async () => ({ items }));
    await Bun.sleep(0);
    const key = audit.auditKeys(items)[1];
    const again = build(() => new Promise(() => {}), key);
    expect(rowsOf(again.node).map((r) => r.props["aria-selected"])).toEqual(["false", "true", "false"]);
    expect(again.detail.textContent).toContain(ko("audit.col_at"));
  });
  test("the answer changes nothing when it is the same, and redraws when it is not", async () => {
    audit.forgetAudit();
    build(async () => ({ items }));
    await Bun.sleep(0);
    const same = build(async () => ({ items }));
    const before = rowsOf(same.node);
    await Bun.sleep(0);
    expect(rowsOf(same.node)[0]).toBe(before[0]); // not drawn again: a focused row stays focused
    const more = build(async () => ({ items: [entry(10), ...items] }));
    await Bun.sleep(0);
    expect(rowsOf(more.node).length).toBe(4);
  });
  test("the locked screen forgets the record", async () => {
    build(async () => ({ items }));
    await Bun.sleep(0);
    audit.forgetAudit();
    expect(rowsOf(build(() => new Promise(() => {})).node).length).toBe(0);
  });
});
describe("the record read again while it is open", () => {
  test("an answer that comes after the screen was locked or left is not kept", async () => {
    audit.forgetAudit();
    let answer = (_: { items: unknown[] }): void => {};
    const left = build(() => new Promise((resolve) => (answer = resolve)));
    Object.assign(left.node, { isConnected: false }); // another screen took its place
    audit.forgetAudit();
    answer({ items });
    await Bun.sleep(0);
    expect(rowsOf(build(() => new Promise(() => {})).node).length).toBe(0);
  });
  test("update() reads it again: the new row is there, the open entry stays open and its detail is not drawn again", async () => {
    audit.forgetAudit();
    let now = items;
    const key = audit.auditKeys(items)[1];
    const built = build(async () => ({ items: now }), key) as ReturnType<typeof build> & { update: () => unknown };
    await Bun.sleep(0);
    const title = built.detail.querySelector("h2");
    now = [entry(10), ...items];
    await built.update();
    expect(rowsOf(built.node).map((r) => r.props["aria-selected"])).toEqual(["false", "false", "true", "false"]);
    expect(built.detail.querySelector("h2")).toBe(title);
    now = [entry(10)]; // the list has a limit: the open entry may drop off its end while it is read
    await built.update();
    expect(built.detail.querySelector("h2")).toBe(title);
  });
});
describe("the right column of the record", () => {
  test("what app.js puts there (the back button) is still there after the answer, and the detail has a title", async () => {
    audit.forgetAudit();
    const key = audit.auditKeys(items)[0];
    const built = build(async () => ({ items }), key);
    built.detail.append(el("a", { class: "back", href: "#/audit" }, "back")); // as route() does, before the answer
    await Bun.sleep(0);
    expect(built.detail.all().some((n) => n.tag === "a" && n.props.class === "back")).toBe(true);
    const title = built.detail.all().find((n) => n.tag === "h2");
    expect(title?.textContent).toContain(ko("action.use"));
  });
});
