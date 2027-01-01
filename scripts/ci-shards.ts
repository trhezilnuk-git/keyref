// CI only: splits the test files into shards that run at the same time on separate machines (D89).
//   bun scripts/ci-shards.ts run <index> <count>    run shard <index> (1-based) of <count> with `bun test --coverage`
//   bun scripts/ci-shards.ts list <index> <count>   print the files of that shard, one per line
// The files come from the list under test/, so a new test file is in a shard without a change here. Files run one after the
// other on one machine (the daemon port 47653 is shared); shards do not share a machine.
// The sync kill files are in no shard: ci.yml's sync-kill job runs each on its own machine (D177).
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { OWNER_QUERY_TIMEOUT_MS, TOOL_TIMEOUT_MS, runTool } from "../src/platform";

// The default limit of every test that sets none (D99). Bun reads no default from bunfig, so package.json's test script passes
// the same value (test/ci-shards.test.ts checks it). Bun's own 5 s was cut by a first PowerShell run on a fresh Windows runner.
export const TEST_TIMEOUT_MS = 30_000;
const FIRST_POWERSHELL_LIMIT_MS = 60_000;

export function testCommand(bun: string, files: readonly string[]): string[] {
  return [bun, "test", "--coverage", "--timeout", String(TEST_TIMEOUT_MS), ...files];
}

// Windows: one line per shard with how long the machine's first PowerShell run took (the product's folder check runs one,
// limited to OWNER_QUERY_TIMEOUT_MS). It also means the tests after it do not pay for that first run.
async function logFirstPowerShell(): Promise<void> {
  if (process.platform !== "win32") return;
  const t0 = Date.now();
  const res = await runTool("powershell", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write(1)"], process.env, undefined, FIRST_POWERSHELL_LIMIT_MS).catch(() => null);
  const outcome = res === null ? "did not end" : `exit ${res.code}`;
  console.log(`first PowerShell run on this machine: ${Date.now() - t0} ms, ${outcome} (owner query limit ${OWNER_QUERY_TIMEOUT_MS} ms, tool limit ${TOOL_TIMEOUT_MS} ms)`);
}

// Seconds one file took on the Windows runner (CI 51757624862, from the log's per-file start times; cli-exe and init from an
// earlier run, they live on another branch). A file that is not here counts DEFAULT_WEIGHT.
// Only a guide for balancing: a wrong number makes a shard slower, never makes a test miss.
export const WEIGHTS: Readonly<Record<string, number>> = {
  "test/e2e.test.ts": 110, // no Windows log yet: 43 s on macOS, the daemon, git and exe starts cost about 2.5 times more there
  "test/sync.test.ts": 85,
  "test/cli-exe-pipe.test.ts": 83,
  "test/sync-recovery.test.ts": 82,
  // The screen tests in Chrome: no Windows log yet, about twice their seconds on macOS.
  "test/ui-keys-page.test.ts": 120,
  "test/ui-leftovers.test.ts": 80,
  "test/ui-live-state.test.ts": 60,
  "test/ui-narrow.test.ts": 14,
  "test/guide-window.test.ts": 12,
  "test/setup.test.ts": 64,
  "test/web.test.ts": 49,
  "test/daemon.test.ts": 47,
  "test/sync-hostile.test.ts": 43,
  "test/core.test.ts": 33,
  "test/sync-hardening.test.ts": 25,
  "test/sync-core.test.ts": 21,
  "test/cli-exe.test.ts": 20,
  "test/init.test.ts": 7,
  "test/daemon-process.test.ts": 17,
  "test/sync-remote-address.test.ts": 17,
  "test/sync-kept.test.ts": 17, // no Windows log yet: macOS 6.5 s against sync-hardening's 9.4 s (25 here)
  "test/web-password.test.ts": 16,
  "test/web-setup.test.ts": 10,
  "test/run.test.ts": 9,
  "test/sync-app.test.ts": 8,
  "test/autostart.test.ts": 7,
  "test/setup-core.test.ts": 7,
  "test/cli.test.ts": 6,
  "test/platform.test.ts": 6,
};
export const DEFAULT_WEIGHT = 3;

// Every *.test.ts under `dir`, as `test/...` with `/`, sorted.
export function listTestFiles(root: string, dir = "test"): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listTestFiles(root, path));
    else if (entry.isFile() && entry.name.endsWith(".test.ts")) found.push(path);
  }
  return found.sort();
}

// The files the shards run. A new kill file must be added to the sync-kill job: test/ci-shards.test.ts fails until it is there.
export function shardFiles(root: string): string[] {
  return listTestFiles(root).filter((file) => !file.startsWith("test/sync-kill-points"));
}

// Heaviest file first, each to the shard with the least work so far; ties go to the lower shard. Same input, same answer.
export function splitIntoShards(files: readonly string[], count: number, weights: Readonly<Record<string, number>> = WEIGHTS): string[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a whole number of 1 or more, got ${count}`);
  const weightOf = (file: string): number => weights[file] ?? DEFAULT_WEIGHT;
  const shards: string[][] = Array.from({ length: count }, () => []);
  const load = new Array<number>(count).fill(0);
  const byWeight = [...files].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : 1));
  for (const file of byWeight) {
    const target = load.indexOf(Math.min(...load));
    shards[target]!.push(file);
    load[target] = load[target]! + weightOf(file);
  }
  return shards.map((shard) => shard.sort());
}

export function shardOf(files: readonly string[], index: number, count: number): string[] {
  if (!Number.isInteger(count) || !Number.isInteger(index) || index < 1 || index > count) throw new Error(`shard index must be 1..${count}, got ${index}`);
  const shard = splitIntoShards(files, count)[index - 1]!;
  // `bun test` with no file runs every test: an empty shard must stop, not run it all
  if (shard.length === 0) throw new Error(`shard ${index} of ${count} has no test file`);
  return shard;
}

async function main(argv: string[]): Promise<number> {
  const [mode, indexText, countText] = argv;
  const files = shardOf(shardFiles(process.cwd()), Number(indexText), Number(countText));
  if (mode === "list") {
    console.log(files.join("\n"));
    return 0;
  }
  if (mode !== "run") throw new Error("usage: bun scripts/ci-shards.ts run|list <index> <count>");
  console.log(`shard ${indexText}/${countText}: ${files.length} files`);
  await logFirstPowerShell();
  // `./` makes bun take each argument as one file, not as a name filter
  const child = Bun.spawn(testCommand(process.execPath, files.map((f) => `./${f}`)), { stdio: ["inherit", "inherit", "inherit"] });
  return await child.exited;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: Error) => {
      console.error(err.message);
      process.exit(2);
    },
  );
}
