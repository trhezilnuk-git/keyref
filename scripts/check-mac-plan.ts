// `bun run check:mac` (D112, D114): the typecheck, the test files and the compiled-exe check that do not share anything run at the
// same time. This file only decides what runs together; scripts/check-mac.ts runs it.
//
// A test file that uses something only one process may use at a time (the fixed web port 47653, a real daemon, the repository's
// dist folder, a fixed folder in the temp folder) goes to the one "shared" group, whose files run one after the other. It is
// found from the code of the file and of the helpers it imports, so a new file is placed without a change here.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_WEIGHT, TEST_TIMEOUT_MS, WEIGHTS, listTestFiles, splitIntoShards } from "./ci-shards";

// Seconds one file takes on this Mac when it is far from the default (Windows seconds in WEIGHTS do not fit: these skip there).
// The files that kill a sync run at every step; their cases are split over these files so that no one file ends the whole check.
export const MAC_WEIGHTS: Readonly<Record<string, number>> = {
  ...WEIGHTS,
  "test/ui-keys-page.test.ts": 60,
  "test/ui-leftovers.test.ts": 44,
  "test/ui-live-state.test.ts": 31,
  "test/ui-narrow.test.ts": 7,
  "test/guide-window.test.ts": 6,
  "test/sync-kill-points.test.ts": 25,
  "test/sync-kill-points-orphan.test.ts": 60,
  "test/sync-kill-points-orphan-write.test.ts": 60,
  "test/sync-kill-points-orphan-edit.test.ts": 60,
  "test/sync-kill-points-orphan-delete.test.ts": 60,
  "test/sync-kill-points-twice.test.ts": 60,
  "test/sync-kill-points-twice-edit.test.ts": 60,
};

// `bun build --compile` (Bun 1.3.12) leaves a `.<hash>-00000000.bun-build` file of about 60 MB in the folder it runs in. The exe
// check removes the ones its own build made, found by comparing the folder before and after; older ones are not touched.
export const newBuildLeftovers = (before: readonly string[], after: readonly string[]): string[] =>
  after.filter((name) => /^\..+\.bun-build$/.test(name) && !before.includes(name));

export const TYPECHECK_COMMAND: readonly string[] = ["bunx", "tsc", "--noEmit"];
// Not the install check (scripts/ci-install-check.ts): it changes the real autostart.
export const EXE_CHECK_COMMANDS: readonly (readonly string[])[] = [
  ["bun", "run", "build:risk"],
  ["codesign", "--remove-signature", "dist/keyref-risk"],
  ["codesign", "--force", "--sign", "-", "dist/keyref-risk"],
  ["./dist/keyref-risk"],
];

export interface SharedMarker {
  readonly resource: string;
  readonly pattern: RegExp;
}

// Over-broad on purpose: a file wrongly put in the shared group only runs later, a file wrongly left out can fail another one.
export const SHARED_MARKERS: readonly SharedMarker[] = [
  { resource: "the fixed web port", pattern: /\b47653\b|\bWEB_PORT\b|web-port/ },
  { resource: "a daemon started in this process", pattern: /\bstartDaemon\(/ },
  { resource: "a daemon program started", pattern: /["']daemon["']\s*\]/ },
  { resource: "the repository's dist folder", pattern: /\bdist\b/ },
  // a line that names the temp folder itself instead of making a folder of its own in it (mkdtemp); a check on its name is no use
  { resource: "a fixed folder in the temp folder", pattern: /^(?!.*(?:mkdtemp|expect\(|process\.pid|randomUUID)).*\btmpdir\(\)/m },
];

// startWeb(core, { port: 0 }) is free; a call that does not name a port takes the fixed one.
function startsWebOnFixedPort(text: string): boolean {
  for (const hit of text.matchAll(/\bstartWeb\(/g)) {
    if (!/\bport\b/.test(text.slice(hit.index, hit.index + 240))) return true;
  }
  return false;
}

export function resourcesUsedBy(text: string): string[] {
  const used = SHARED_MARKERS.filter((m) => m.pattern.test(text)).map((m) => m.resource);
  if (startsWebOnFixedPort(text)) used.push("a web screen on the fixed port");
  return used;
}

// The helpers under test/ that a file imports, directly or through other helpers.
function importedHelpers(root: string, file: string, seen = new Set<string>()): string[] {
  const text = readFileSync(join(root, file), "utf8");
  for (const m of text.matchAll(/(?:from|import\()\s*["'](\.[^"']+)["']/g)) {
    const base = join(dirname(file), m[1] as string).replaceAll("\\", "/");
    const found = [`${base}.ts`, `${base}/index.ts`, base].find((c) => c.startsWith("test/") && c.endsWith(".ts") && existsSync(join(root, c)));
    if (found === undefined || seen.has(found)) continue;
    seen.add(found);
    importedHelpers(root, found, seen);
  }
  return [...seen];
}

/** The shared resources each test file uses (its own code and its helpers'); files that use none are not in the map. */
export function sharedResources(root: string, files: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of files) {
    const sources = [file, ...importedHelpers(root, file)];
    const used = [...new Set(sources.flatMap((f) => resourcesUsedBy(readFileSync(join(root, f), "utf8"))))];
    if (used.length > 0) out.set(file, used);
  }
  return out;
}

export interface TestGroup {
  readonly name: string;
  readonly files: readonly string[];
}

const weightOf = (file: string, weights: Readonly<Record<string, number>>): number => weights[file] ?? DEFAULT_WEIGHT;

/**
 * Every file once: one group of the files that share something, run in order, and as many groups of the others as it takes to end
 * about when the shared group ends, with at most `freeGroupLimit`. Same input, same answer.
 */
export function planGroups(files: readonly string[], shared: ReadonlySet<string>, freeGroupLimit: number, weights: Readonly<Record<string, number>> = MAC_WEIGHTS): TestGroup[] {
  if (!Number.isInteger(freeGroupLimit) || freeGroupLimit < 1) throw new Error(`the limit of groups must be a whole number of 1 or more, got ${freeGroupLimit}`);
  const sharedFiles = files.filter((f) => shared.has(f));
  const freeFiles = files.filter((f) => !shared.has(f));
  const sum = (list: readonly string[]): number => list.reduce((total, f) => total + weightOf(f, weights), 0);
  const groups: TestGroup[] = [];
  if (sharedFiles.length > 0) groups.push({ name: "shared", files: sharedFiles });
  if (freeFiles.length > 0) {
    const wanted = sharedFiles.length === 0 ? freeGroupLimit : Math.ceil(sum(freeFiles) / Math.max(sum(sharedFiles), 1));
    const count = Math.min(freeGroupLimit, Math.max(1, wanted), freeFiles.length);
    splitIntoShards(freeFiles, count, weights).forEach((list, i) => groups.push({ name: `free ${i + 1}/${count}`, files: list }));
  }
  return groups;
}

/** Processes at the same time: never more than the cores of this machine, and at most `ceiling` (the tests keep their 30 s limits). */
export function parallelLimit(cores: number, ceiling: number, requested?: string): number {
  const asked = requested === undefined || requested === "" ? ceiling : Number(requested);
  if (!Number.isInteger(asked) || asked < 1) throw new Error(`KEYREF_CHECK_PARALLEL must be a whole number of 1 or more, got ${requested}`);
  return Math.max(1, Math.min(asked, cores));
}

export const testGroupCommand = (bun: string, files: readonly string[]): string[] => [bun, "test", "--timeout", String(TEST_TIMEOUT_MS), ...files];

export function planFor(root: string, parallel: number): { groups: TestGroup[]; shared: Map<string, string[]> } {
  const files = listTestFiles(root);
  const shared = sharedResources(root, files);
  // the typecheck, the exe check and the shared group always run; the rest of the places go to the other groups
  return { groups: planGroups(files, new Set(shared.keys()), Math.max(1, parallel - 3)), shared };
}
