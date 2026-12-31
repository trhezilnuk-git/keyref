// N2: the address in the bar is typed or pasted by a person; one that does not decode opens the list of its menu (ui/shell.js parseRoute).
import { describe, expect, test } from "bun:test";
const { paneFor, parseRoute } = (await import("../ui/shell.js?as-module".toString())) as typeof import("../ui/shell.js");
describe("an address that does not decode", () => {
  test("opens the list of its menu instead of throwing URIError", () => {
    expect(parseRoute("#/keys/%E0%A4%A/delete")).toEqual({ name: "keys", id: null, form: null, query: "" });
    expect(parseRoute("#/projects/%E0%A4%A/revoke")).toEqual({ name: "projects", id: null, form: null, query: "" });
    expect(parseRoute("#/audit/%ZZ")).toEqual({ name: "audit", id: null, form: null, query: "" });
    expect(parseRoute("#/approvals/%")).toEqual({ name: "approvals", id: null, form: null, query: "" });
  });
  test("an address that decodes keeps its item and form", () => {
    expect(parseRoute("#/keys/a%20b/delete")).toEqual({ name: "keys", id: "a b", form: "delete", query: "" });
    expect(parseRoute("#/keys/s1")).toEqual({ name: "keys", id: "s1", form: null, query: "" });
  });
});
// S08-6: help without a topic is a list like the other menus. It named a topic that does not exist, so a narrow screen showed the
// empty detail and "back to the list" was the same address.
describe("the help address", () => {
  test("without a topic it opens the list, with one it opens that topic", () => {
    expect(parseRoute("#/help", ["sync"])).toEqual({ name: "help", id: null, form: null, query: "" });
    expect(paneFor(parseRoute("#/help", ["sync"]))).toBe("list");
    expect(parseRoute("#/help/sync", ["sync"])).toEqual({ name: "help", id: "sync", form: null, query: "" });
    expect(paneFor(parseRoute("#/help/sync", ["sync"]))).toBe("detail");
  });
});
