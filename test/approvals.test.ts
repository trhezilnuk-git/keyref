// What the approval screen is told about projects that already exist (D56, D58, D60). D63: two cases had no test.
import { describe, expect, test } from "bun:test";
import { toApprovalView, type ApprovalEntry } from "../src/approvals";
import type { Project } from "../src/types";

const project = (id: string, name: string, root: string | null): Project => ({ id, name, root, tokenHash: "0".repeat(64), grants: [] });

const initFor = (name: string, root: string | null): ApprovalEntry => ({
  id: "a1",
  kind: "init",
  createdAt: 0,
  status: "pending",
  projectId: null,
  projectName: name,
  projectRoot: root,
  global: root === null,
  ref: null,
  purpose: null,
  description: null,
  envName: null,
  service: null,
  name: null,
  result: null,
});

describe("toApprovalView similar projects", () => {
  test("the same name in another folder is a different project: neither replaced nor similar", () => {
    const view = toApprovalView(initFor("my-app", "/work/b/my-app"), [project("p1", "my-app", "/work/a/my-app")]);
    expect([view.replacesProject, view.existingProjects, view.similarProjects]).toEqual([false, [], []]);
  });

  test("the odd characters of an existing project in the same folder are named too", () => {
    const view = toApprovalView(initFor("my-app", "/work/app"), [project("p1", "my-\u0430pp", "/work/app")]);
    expect(view.replacesProject).toBe(true);
    expect(view.oddChars).toEqual(["U+0430 \u0430"]);
  });

  test("the odd characters of a similar project are named, with the request's own", () => {
    const view = toApprovalView(initFor("my-app", "/work/app"), [project("p1", "my-\u0430pp", "/work/other")]);
    expect(view.replacesProject).toBe(false);
    expect(view.similarProjects.map((p) => p.id)).toEqual(["p1"]);
    expect(view.oddChars).toEqual(["U+0430 \u0430"]);
  });

  test("the project that is already named as the same folder is not listed again as similar", () => {
    const view = toApprovalView(initFor("my-\u0430pp", "/work/app"), [project("p1", "my-app", "/work/app")]);
    expect([view.existingProjects.map((p) => p.id), view.similarProjects]).toEqual([["p1"], []]);
  });
});
