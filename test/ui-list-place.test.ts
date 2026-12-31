// Item 7: pressing a row builds the list again. The place in the list is kept: how far it was scrolled, and the focus stays on the
// row (the pressed one, or the one that was open before when the person goes back), not on the heading. Stub elements: no DOM.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const shell = await import(`../ui/shell.js?as-module`.toString());
type Row = { id: string; open: boolean; focusedWith: unknown[]; button: { focus: (o?: unknown) => void; tag: string }; querySelector: (s: string) => unknown; closest: (s: string) => unknown };
function row(id: string, open = false): Row {
  const r: Row = {
    id, open, focusedWith: [], button: { tag: "button", focus: (o) => void r.focusedWith.push(o) },
    querySelector: (s) => (s === "button, a" ? r.button : null),
    closest: (s) => (s === '[role="option"]' ? r : null),
  };
  return r;
}
function list(rows: Row[]) {
  const main = {
    scrollTop: 0,
    querySelector: (s: string) => (s === '[role="option"][aria-selected="true"]' ? (rows.find((r) => r.open) ?? null) : null),
  };
  const doc = { getElementById: (id: string) => rows.find((r) => r.id === id) ?? null };
  return { main, doc };
}
describe("the place in a list", () => {
  test("a press on a row keeps how far the list was scrolled and gives the focus back to that row", () => {
    const old = list([row("key-a"), row("key-b"), row("key-c")]);
    const place = shell.listPlace(old.main, { closest: (s: string) => (s === '[role="option"]' ? { id: "key-c" } : null) }, 480);
    expect(place).toEqual({ top: 480, rowId: "key-c" });
    const rows = [row("key-a"), row("key-b"), row("key-c", true)]; // the list built again, key-c open
    const fresh = list(rows);
    expect(shell.restorePlace(fresh.main, place, fresh.doc)).toBe(true);
    expect(fresh.main.scrollTop).toBe(480);
    expect(rows[2]?.focusedWith).toEqual([{ preventScroll: true }]);
  });
  test("going back from an open item puts the focus on the row that was open, nothing is open now", () => {
    const old = list([row("key-a"), row("key-b", true)]);
    const place = shell.listPlace(old.main, null, 260);
    expect(place).toEqual({ top: 260, rowId: "key-b" });
    const rows = [row("key-a"), row("key-b")];
    const fresh = list(rows);
    expect(shell.restorePlace(fresh.main, place, fresh.doc)).toBe(true);
    expect(fresh.main.scrollTop).toBe(260);
    expect(rows[1]?.focusedWith).toEqual([{ preventScroll: true }]);
    expect(rows[0]?.focusedWith).toEqual([]);
  });
  test("a list with no such row keeps the scroll and leaves the focus to the caller", () => {
    const place = { top: 90, rowId: "key-gone" };
    const fresh = list([row("key-a")]);
    expect(shell.restorePlace(fresh.main, place, fresh.doc)).toBe(false);
    expect(fresh.main.scrollTop).toBe(90);
    expect(shell.restorePlace(fresh.main, { top: 0, rowId: null }, fresh.doc)).toBe(false);
  });
});
// R3 item 1: on a narrow screen a press on a row opens the item over the list: the focus goes to its title, and back to the row.
describe("the focus on a narrow screen", () => {
  test("show() puts the focus on the title of the open item when the list is covered, else gives the place back", () => {
    const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
    expect(app).toContain("else if (!detail.hidden && main.offsetParent === null) focusDetailTitle();");
    expect(app).toContain('detail.querySelector("h2, h3")');
    expect(app.indexOf("focusDetailTitle();")).toBeLessThan(app.indexOf("restorePlace(main, place, document)"));
  });
});
