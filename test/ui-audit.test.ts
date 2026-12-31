// S08-1b: two uses in the same minute must not look like one written twice. The record shows seconds, and two entries
// with the same time and action are two rows with their own address.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { ko } from "./helpers/ui-text";

const AT = "2026-12-27T07:56:05.123Z";
const entry = { at: AT, action: "resolve", ref: "keyref://mail/token?mcp=keyref", projectId: "p1", deviceId: "mac-a" };
const items = [entry, { ...entry, deviceId: "mac-b" }, { ...entry, at: "2026-12-27T07:56:25.000Z" }];

async function view(selectedId: string | null): Promise<{ node: FakeElement; detail: FakeElement }> {
  const audit = await import(`../ui/audit-view.js?as-module`.toString());
  const built = audit.buildAuditView({
    el, t: ko, model: { projects: [{ id: "p1", name: "site" }] }, api: async () => ({ items }), dropSessionOn: () => false,
    notify: () => {}, messageOf: (e: Error) => e.message, when: ko.date, refLabel: (ref: string) => ref, reachTarget: () => {},
    selectedId, bindListKeys: () => {},
  });
  await Bun.sleep(0);
  return built;
}

describe("the record tells two uses apart", () => {
  test("the list and the detail show seconds", async () => {
    const { node, detail } = await view(`${AT}-resolve-0`);
    const rows = node.all().filter((n) => n.tag === "li");
    expect(rows[0]!.textContent).toContain(ko.second(AT));
    expect(ko.second(AT)).not.toBe(ko.date(AT));
    expect(detail.textContent).toContain(ko.second(AT));
    expect(detail.textContent).toContain(ko("audit.resolve_note"));
  });

  test("two entries with the same time and action are two rows, each with its own address", async () => {
    const { node, detail } = await view(`${AT}-resolve-1`);
    const rows = node.all().filter((n) => n.tag === "li");
    const ids = rows.map((r) => String(r.props.id));
    expect(new Set(ids).size).toBe(3);
    expect(rows.map((r) => r.props["aria-selected"])).toEqual(["false", "true", "false"]);
    expect(detail.textContent).toContain("mac-b");
  });

  test("an address does not move when newer entries come in", async () => {
    const audit = await import(`../ui/audit-view.js?as-module`.toString());
    const newer = { ...entry, at: "2026-12-27T08:00:00.000Z" };
    expect(audit.auditKeys(items)).toEqual(audit.auditKeys([newer, ...items]).slice(1));
  });

  test("search reaches the same row as the list", () => {
    const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
    expect(app).toContain("auditKeys(");
    expect(app).not.toContain("-${e.action}-0`");
  });
});
