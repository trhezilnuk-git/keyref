// R2, screen side: the "deny all" panel sends the ids of the requests that were on the screen when it opened, one call, and says
// how many came in since; those stay. Fake DOM, fake api; the existing panel tests are in test/ui-panels.test.ts.
import { describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";
const approvals = await import(`../ui/approvals-view.js?as-module`.toString());
const at = "2026-01-01T00:00:00.000Z";
const approval = (id: string) => ({
  id, kind: "use", global: false, replacesProject: false, similarProjects: [], oddChars: [], existingProjects: [],
  project: { id: "p1", name: "site", root: "/tmp/site" }, ref: "keyref://mail/token?mcp=keyref", createdAt: at, purpose: null, description: null, marks: null,
});
type Call = { method: string; path: string; body: Record<string, unknown> };
function setup(seen: string[], t = ko) {
  const calls: Call[] = [];
  const said: string[] = [];
  const model = { approvals: seen.map(approval), secrets: [], projects: [] };
  const hashes: string[] = [];
  Object.defineProperty(globalThis, "location", { configurable: true, value: { get hash() { return hashes.at(-1) ?? "#/approvals/deny-all"; }, set hash(v: string) { hashes.push(v); } } });
  const deps = {
    el, t, model, form: "deny-all", guide: () => null, field: (label: string, input: unknown) => el("div", {}, label, input),
    secretInput: () => el("textarea", {}), accountName: () => el("input", { hidden: true }), webdriverNotice: () => [], notify: (text: string) => void said.push(text),
    messageOf: (e: Error) => e.message, dropSessionOn: () => false, refresh: async () => {
      const gone = new Set(calls.flatMap((c) => (c.body.ids as string[] | undefined) ?? []));
      model.approvals = model.approvals.filter((a) => !gone.has(a.id));
    }, when: (iso: string) => iso, refLabel: (r: string) => r,
    nextFieldId: () => 1, bindListKeys: () => {}, aiText: (s: string) => el("p", {}, s), ApiError: Error,
    redraw: (node: FakeElement, build: () => unknown[]) => node.replaceChildren(...build()),
    api: async (method: string, path: string, body: Record<string, unknown>) => (calls.push({ method, path, body }), {}),
  };
  return { view: approvals.buildApprovalsView(deps), model, calls, said };
}
async function submit(view: { detail: FakeElement }, password: string): Promise<void> {
  const form = view.detail.querySelector("form") as FakeElement;
  const input = form.all().find((n) => n.tag === "input" && n.props.type === "password") as FakeElement;
  input.value = password;
  await form.fire("submit");
}
describe("deny all, as the person saw it", () => {
  test("one call with the ids seen when the panel opened; a request that came in after is not in it", async () => {
    const { view, model, calls } = setup(["a1", "b2"]);
    model.approvals.push(approval("late3")); // came in while the panel was open
    await submit(view, "pw");
    expect(calls.map((c) => [c.method, c.path])).toEqual([["POST", "/web/approvals/deny"]]);
    expect(calls[0]?.body.ids).toEqual(["a1", "b2"]);
    expect(calls[0]?.body.password).toBe("pw");
  });
  test("the panel says how many came in since, and the number it asks about stays the number it will deny", () => {
    const { view, model } = setup(["a1", "b2"]);
    expect(view.detail.querySelector("form")?.textContent).toContain(ko("denyall.intro", { n: ko.number(2) }));
    expect(view.detail.querySelector("form")?.textContent).not.toContain(ko("denyall.more", { n: ko.number(1) }));
    model.approvals.push(approval("late3"));
    view.update();
    const text = view.detail.querySelector("form")?.textContent ?? "";
    expect(text).toContain(ko("denyall.intro", { n: ko.number(2) }));
    expect(text).toContain(ko("denyall.more", { n: ko.number(1) }));
    expect(en("denyall.more", { n: "1" })).not.toBe(ko("denyall.more", { n: "1" }));
  });
  test("the answer says how many were denied, and how many that came in meanwhile are still waiting", async () => {
    const { view, model, calls, said } = setup(["a1", "b2"]);
    model.approvals.push(approval("late3"), approval("late4"));
    await submit(view, "pw");
    expect(calls[0]?.body.ids).toEqual(["a1", "b2"]);
    expect(said).toEqual([ko("denyall.done_more", { n: ko.number(2), m: ko.number(2) })]);
    expect(said[0]).toBe("2건을 거절했습니다. 그 사이 온 2건이 남아 있습니다.");
    expect(en("denyall.done_more", { n: "2", m: "1" })).toBe("Denied 2. Came in meanwhile and still waiting: 1.");
  });
  test("with nothing left the answer is the plain one", async () => {
    const { view, said } = setup(["a1", "b2"]);
    await submit(view, "pw");
    expect(said).toEqual([ko("denyall.done")]);
  });
});
