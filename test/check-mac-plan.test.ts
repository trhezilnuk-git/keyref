// `bun run check:mac` (D114, scripts/check-mac-plan.ts and scripts/check-mac.ts): test files that share the web port, a daemon, the
// dist folder or a fixed folder never run at the same time, every file runs once, and one failed group fails the whole run.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WEIGHTS, listTestFiles } from "../scripts/ci-shards";
import { type TaskResult, countsOf, summarize, totalOf } from "../scripts/check-mac";
import { newBuildLeftovers, parallelLimit, planFor, planGroups, resourcesUsedBy, sharedResources } from "../scripts/check-mac-plan";
import { removeDir } from "./helpers/remove-dir";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await removeDir(r);
});

// A folder with test files made of the given text, as the real repository has under test/.
function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kr-plan-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const REAL_ROOT = join(import.meta.dir, "..");

test("the real test files are split with none missing and none twice, for every number of processes", () => {
  const all = listTestFiles(REAL_ROOT);
  for (let parallel = 1; parallel <= 18; parallel++) {
    const { groups } = planFor(REAL_ROOT, parallel);
    const merged = groups.flatMap((g) => g.files);
    expect([...merged].sort()).toEqual(all);
    expect(new Set(merged).size).toBe(all.length);
    expect(groups.length + 2).toBeLessThanOrEqual(Math.max(parallel, 4)); // with the typecheck and the exe check
  }
});

test("every real file that uses the web port, a real daemon, dist or a fixed folder is in the one shared group", () => {
  const { groups, shared } = planFor(REAL_ROOT, 6);
  const sharedGroup = groups.find((g) => g.name === "shared");
  expect(sharedGroup).toBeDefined();
  expect([...(sharedGroup?.files ?? [])].sort()).toEqual([...shared.keys()].sort());
  for (const group of groups.filter((g) => g.name !== "shared")) for (const f of group.files) expect(shared.has(f)).toBe(false);
  // the files known to start a real daemon or to need the port are found by their code
  for (const file of ["test/e2e.test.ts", "test/daemon-process.test.ts", "test/cli-exe.test.ts", "test/web.test.ts", "test/daemon.test.ts", "test/init.test.ts", "test/mcp.test.ts", "test/run.test.ts"]) {
    expect(shared.has(file)).toBe(true);
  }
  // and none that only uses its own port or its own folders
  for (const file of ["test/web-password.test.ts", "test/web-setup.test.ts", "test/merge.test.ts"]) expect(shared.has(file)).toBe(false);
});

test("a new test file that takes the web port, a daemon, dist or a fixed folder goes to the shared group by itself", () => {
  const root = plant({
    "test/free.test.ts": 'import { startWeb } from "../src/web";\nawait startWeb(core, { port: 0, home });\n',
    "test/own-folder.test.ts": 'import { mkdtempSync } from "node:fs";\nconst d = mkdtempSync(join(tmpdir(), "kr-x-"));\n',
    "test/port.test.ts": 'import { webPortBusy } from "./helpers/web-port";\n',
    "test/number.test.ts": 'const base = "http://127.0.0.1:47653";\n',
    "test/in-process.test.ts": "const d = await startDaemon({ openBrowser: async () => {} });\n",
    "test/program.test.ts": 'const p = Bun.spawn([exe, "daemon"]);\n',
    "test/fixed-web.test.ts": "const web = await startWeb(core, { home });\n",
    "test/build.test.ts": 'const out = join(repoRoot, "dist", "keyref");\n',
    "test/fixed-folder.test.ts": 'const dir = join(tmpdir(), "keyref-test");\n',
    "test/helpers/starts.ts": "export const up = () => startDaemon({});\n",
    "test/through-helper.test.ts": 'import { up } from "./helpers/starts";\n',
    "test/risk/deep.test.ts": 'import { up } from "../helpers/starts";\n',
  });
  const files = listTestFiles(root);
  const used = sharedResources(root, files);
  expect([...used.keys()].sort()).toEqual(
    ["test/build.test.ts", "test/fixed-folder.test.ts", "test/fixed-web.test.ts", "test/in-process.test.ts", "test/number.test.ts", "test/port.test.ts", "test/program.test.ts", "test/risk/deep.test.ts", "test/through-helper.test.ts"].sort(),
  );
  const groups = planGroups(files, new Set(used.keys()), 4);
  expect(groups.find((g) => g.name === "shared")?.files).toContain("test/through-helper.test.ts");
  expect(groups.filter((g) => g.name !== "shared").flatMap((g) => g.files).sort()).toEqual(["test/free.test.ts", "test/own-folder.test.ts"]);
});

test("a call that names its port, or a check on the name of the folder, is no use of the shared things", () => {
  expect(resourcesUsedBy("await startWeb(core, {\n  port: 0,\n  home,\n});")).toEqual([]);
  expect(resourcesUsedBy("expect(dirname(dir)).toBe(tmpdir());")).toEqual([]);
  expect(resourcesUsedBy("const web = await startWeb(core, { home });")).toEqual(["a web screen on the fixed port"]);
});

test("the shared group runs in order and the others are balanced, at most as many as the limit", () => {
  const files = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "test/e.test.ts", "test/f.test.ts"];
  const weights = { "test/a.test.ts": 100, "test/b.test.ts": 30, "test/c.test.ts": 30, "test/d.test.ts": 30, "test/e.test.ts": 30, "test/f.test.ts": 30 };
  const plan = planGroups(files, new Set(["test/a.test.ts"]), 3, weights);
  expect(plan[0]).toEqual({ name: "shared", files: ["test/a.test.ts"] });
  expect(plan).toHaveLength(3); // 150 of work for the others against 100 in the shared group: two groups
  expect(planGroups(files, new Set(["test/a.test.ts"]), 1, weights)).toHaveLength(2);
  expect(planGroups(files, new Set(["test/a.test.ts"]), 3, weights)).toEqual(plan); // same input, same answer
  expect(planGroups(files, new Set(), 2, weights).map((g) => g.name)).toEqual(["free 1/2", "free 2/2"]);
  expect(planGroups(["test/a.test.ts"], new Set(["test/a.test.ts"]), 3, weights)).toEqual([{ name: "shared", files: ["test/a.test.ts"] }]);
  expect(() => planGroups(files, new Set(), 0, WEIGHTS)).toThrow("whole number");
});

test("the processes at the same time never pass the cores of the machine, the ceiling, or what was asked", () => {
  expect(parallelLimit(18, 6)).toBe(6);
  expect(parallelLimit(4, 6)).toBe(4);
  expect(parallelLimit(18, 6, "2")).toBe(2);
  expect(parallelLimit(4, 6, "12")).toBe(4);
  expect(parallelLimit(18, 6, "")).toBe(6);
  expect(() => parallelLimit(18, 6, "0")).toThrow("KEYREF_CHECK_PARALLEL");
  expect(() => parallelLimit(18, 6, "many")).toThrow("KEYREF_CHECK_PARALLEL");
});

const result = (name: string, ok: boolean, output: string): TaskResult => ({ name, ok, seconds: 1.5, output, counts: countsOf(output), note: "" });

test("the counts come from the summary lines of bun test, and a run without them has none", () => {
  expect(countsOf("x\n\n 1422 pass\n 12 skip\n 0 fail\n 48575 expect() calls\n")).toEqual({ pass: 1422, skip: 12, fail: 0 });
  expect(countsOf(" 5 pass\n 1 fail\n")).toEqual({ pass: 5, skip: 0, fail: 1 });
  expect(countsOf("error: Cannot find module\n")).toBeNull();
  expect(countsOf("a line says 7 pass in the middle\n")).toBeNull();
});

test("the run ends with code 0 only when every group passed, and the totals add up the groups", () => {
  const good = [result("typecheck", true, ""), result("tests a", true, " 10 pass\n 2 skip\n 0 fail\n"), result("tests b", true, " 5 pass\n 1 skip\n 0 fail\n")];
  expect(totalOf(good)).toEqual({ pass: 15, skip: 3, fail: 0 });
  const ok = summarize(good, 12.34);
  expect(ok.code).toBe(0);
  expect(ok.lines.at(-1)).toBe("total tests: 15 pass, 3 skip, 0 fail, 12.3 s");

  const bad = [...good, result("tests c", false, " 3 pass\n 0 skip\n 2 fail\n")];
  const out = summarize(bad, 1);
  expect(out.code).toBe(1);
  expect(out.failed.map((r) => r.name)).toEqual(["tests c"]);
  expect(out.lines.filter((l) => l.startsWith("FAIL"))).toHaveLength(1);
  expect(out.lines.at(-1)).toContain("18 pass, 3 skip, 2 fail");
  // a group that ended before it counted (a crash) fails the run too
  expect(summarize([...good, result("exe", false, "boom")], 1).code).toBe(1);
});

// D146 (in place of D114's stop): a taken web port neither stops the check nor skips a test. Each test that starts the program
// on the screen port runs it from a copy of the source with another port, so a green check means every test ran.
test("no test can skip or stop because the web port is taken, and the tests that start the screen use the port-source copy", () => {
  const files = [...new Bun.Glob("test/**/*.test.ts").scanSync(REAL_ROOT)].map((f) => f.replaceAll("\\", "/")).filter((f) => f !== "test/check-mac-plan.test.ts"); // not this file's own words
  const skipping = files.filter((f) => /MAY_SKIP_ON_BUSY_PORT|busyPortFailure|skipIf\([^)]*busy/i.test(readFileSync(join(REAL_ROOT, f), "utf8")));
  expect(skipping).toEqual([]);
  for (const f of ["test/e2e.test.ts", "test/cli-exe.test.ts", "test/daemon-process.test.ts", "test/web.test.ts"]) {
    expect([f, readFileSync(join(REAL_ROOT, f), "utf8").includes('from "./helpers/port-source"')]).toEqual([f, true]);
  }
  const script = readFileSync(join(REAL_ROOT, "scripts", "check-mac.ts"), "utf8");
  expect(script).not.toContain("FAILED before it started");
  expect(script).toContain("never ends a program it did not start");
});

test("only the .bun-build files that appeared during the build are the build's to remove", () => {
  const old = ".18f47bbeeddfedbe-00000000.bun-build";
  const made = ".18f487f6fdecd1da-00000000.bun-build";
  expect(newBuildLeftovers(["a.ts", old], ["a.ts", old, made, "dist", "x.bun-build"])).toEqual([made]); // not the old one, not a name that is no leftover
  expect(newBuildLeftovers([old], [old])).toEqual([]);
});
