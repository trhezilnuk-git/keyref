// The CI shards (D89, scripts/ci-shards.ts): together they hold every test file once, and a new file lands in one by itself.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEIGHT, TEST_TIMEOUT_MS, WEIGHTS, listTestFiles, shardOf, splitIntoShards, testCommand } from "../scripts/ci-shards";
import { EXE_CHECK_COMMANDS, TYPECHECK_COMMAND, testGroupCommand } from "../scripts/check-mac-plan";
import pkg from "../package.json" with { type: "json" };
import { removeDir } from "./helpers/remove-dir";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await removeDir(r);
});

// The matrix of the test job in .github/workflows/ci.yml: CI runs on Windows only (D112), every machine one shard of the same count.
const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
const matrix = [...workflow.matchAll(/- \{ os: ([\w-]+), shard: (\d+), shards: (\d+) \}/g)].map((m) => ({ os: m[1], shard: Number(m[2]), shards: Number(m[3]) }));
// The sync kill files (D119, D177) take minutes each with Windows git: a job of their own runs one file on each machine.
const killFiles = [...workflow.matchAll(/- \{ file: ([\w./-]+) \}/g)].map((m) => m[1] as string);
const CI_COUNTS = [...new Set(matrix.map((m) => m.shards))];

test("CI runs on Windows only, one machine for each shard of one count, and a draft pull request or a run on main is handled", () => {
  expect(workflow).not.toContain("macos-latest");
  expect(matrix.length).toBeGreaterThan(0);
  expect(matrix.every((m) => m.os === "windows-latest")).toBe(true);
  expect(CI_COUNTS).toHaveLength(1);
  expect(matrix.map((m) => m.shard).sort()).toEqual(Array.from({ length: CI_COUNTS[0] as number }, (_, i) => i + 1)); // every shard once
  expect(workflow).toContain("types: [opened, synchronize, reopened, ready_for_review]");
  expect(workflow.match(/if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft/g)).toHaveLength(4); // check, test, sync-kill, install-check
  expect(workflow).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}");
});

// The macOS check is one command the developer runs; it must not change the real autostart (D112). What it runs at the same
// time is in test/check-mac-plan.test.ts.
test("`bun run check:mac` runs the typecheck, the whole suite and the compiled exe, and no install check", () => {
  expect(pkg.scripts["check:mac"]).toBe("bun scripts/check-mac.ts");
  const commands = [TYPECHECK_COMMAND, ...EXE_CHECK_COMMANDS].map((c) => c.join(" "));
  expect(commands).toContain("bunx tsc --noEmit");
  expect(commands).toContain("bun run build:risk");
  expect(commands).toContain("./dist/keyref-risk");
  expect(commands.join("\n")).not.toContain("install");
  expect(testGroupCommand("bun", ["test/a.test.ts"])).toEqual(["bun", "test", "--timeout", String(TEST_TIMEOUT_MS), "test/a.test.ts"]);
});

// What CI runs is asked from the same command the test job runs, so a file that is in no job, or in two, fails here.
test("the shards and the sync-kill job of ci.yml together run every test file once", () => {
  const root = join(import.meta.dir, "..");
  const inShards = matrix.flatMap((m) => {
    const res = Bun.spawnSync([process.execPath, "scripts/ci-shards.ts", "list", String(m.shard), String(m.shards)], { cwd: root });
    expect(res.exitCode).toBe(0);
    return res.stdout.toString().trim().split("\n");
  });
  expect([...inShards, ...killFiles].sort()).toEqual(listTestFiles(root));
  expect(inShards.filter((f) => f.includes("sync-kill-points"))).toEqual([]); // they do not fit in a shard's 15 minutes
  expect(workflow).toContain(`run: bun test --timeout ${TEST_TIMEOUT_MS} ./\${{ matrix.file }}`);
});

test("the real test list is split with no file missing and none twice, for every shard count", () => {
  const all = listTestFiles(join(import.meta.dir, ".."));
  expect(all).toContain("test/ci-shards.test.ts");
  expect(all).toContain("test/risk/types.test.ts"); // a folder below test/ counts too
  for (const count of CI_COUNTS) {
    const merged = splitIntoShards(all, count).flat();
    expect(merged.sort()).toEqual(all);
    expect(new Set(merged).size).toBe(all.length);
  }
});

test("a file the table has never seen is placed by itself, with the default weight", () => {
  const root = mkdtempSync(join(tmpdir(), "kr-shards-"));
  roots.push(root);
  mkdirSync(join(root, "test", "deep"), { recursive: true });
  for (const name of ["a.test.ts", "b.test.ts", "deep/c.test.ts", "helper.ts", "notes.md"]) writeFileSync(join(root, "test", name), "");
  const files = listTestFiles(root);
  expect(files).toEqual(["test/a.test.ts", "test/b.test.ts", "test/deep/c.test.ts"]);
  expect(splitIntoShards(files, 2).flat().sort()).toEqual(files);
});

test("shards are balanced: none holds more than an even share plus the heaviest file", () => {
  const all = listTestFiles(join(import.meta.dir, ".."));
  const weight = (f: string): number => WEIGHTS[f] ?? DEFAULT_WEIGHT;
  const total = all.reduce((sum, f) => sum + weight(f), 0);
  const heaviest = Math.max(...all.map(weight));
  for (const count of [2, 3, 4]) {
    for (const shard of splitIntoShards(all, count)) {
      expect(shard.reduce((sum, f) => sum + weight(f), 0)).toBeLessThanOrEqual(total / count + heaviest);
    }
  }
});

test("the split is the same every time and does not depend on the order of the list", () => {
  const all = listTestFiles(join(import.meta.dir, ".."));
  expect(splitIntoShards([...all].reverse(), 3)).toEqual(splitIntoShards(all, 3));
});

test("a bad index or count, or a shard with no file, stops instead of running every test", () => {
  const some = ["test/a.test.ts", "test/b.test.ts"];
  expect(() => shardOf(some, 0, 2)).toThrow("shard index");
  expect(() => shardOf(some, 3, 2)).toThrow("shard index");
  expect(() => shardOf(some, 1, 1.5)).toThrow("shard index");
  expect(() => splitIntoShards(some, 0)).toThrow("shard count");
  expect(() => shardOf(some, 3, 3)).toThrow("has no test file");
  expect(shardOf(some, 1, 1)).toEqual(some);
});

// D99: one default limit per test for the whole suite. Bun reads no default from bunfig, so the value lives in
// scripts/ci-shards.ts and `bun run test` must pass the same one. Tests that set their own limit keep it.
test("the CI shards and `bun run test` give every test the same default limit of 30 s", () => {
  expect(TEST_TIMEOUT_MS).toBe(30_000);
  expect(testCommand("bun", ["./test/a.test.ts"])).toEqual(["bun", "test", "--coverage", "--timeout", "30000", "./test/a.test.ts"]);
  expect(pkg.scripts.test).toBe(`bun test --timeout ${TEST_TIMEOUT_MS}`);
});
