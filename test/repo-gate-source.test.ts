// The rules of the gate that only the source can show (design 5.1): which files know the network commands of git, and that
// the daemon never tells the gate about another place than github.com.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeValue, makeWorld, REF_A, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const SRC = join(import.meta.dir, "..", "src");
const sources = new Map(readdirSync(SRC).filter((n) => n.endsWith(".ts")).map((n) => [n, readFileSync(join(SRC, n), "utf8")]));
const filesWith = (re: RegExp): string[] => [...sources].filter(([, text]) => re.test(text)).map(([name]) => name).sort();

// TC-017
test("only the gate and the sync, which goes through it, name a git command that uses the network", () => {
  expect(filesWith(/"(?:push|fetch|ls-remote|clone|pull)"/)).toEqual(["repo-gate-vault.ts", "repo-gate.ts", "restore.ts", "sync.ts"]);
});
test("the restore fetches from the checked backup file only, with the git runner that has no network", () => {
  const text = sources.get("restore.ts") ?? "";
  const lines = text.split("\n").filter((l) => /"(?:push|fetch|ls-remote|clone|pull)"/.test(l));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/"fetch", (?:"--[a-z-]+", )*[a-z.]*bundle, /);
  expect(text.match(/git: create\w+\(/g)).toEqual(["git: createLocalGit("]);
});
test("a git runner with a network protocol is made in the gate alone", () => {
  expect(filesWith(/createGateGit\(/)).toEqual(["repo-gate.ts"]);
  expect(filesWith(/\b(?:createRunGit|runGit)\b/)).toEqual(["git-tools.ts"]);
});
test("the sync runs no network command by itself: every one is an argument of the gate", () => {
  const lines = (sources.get("sync.ts") ?? "").split("\n").filter((l) => /"(?:push|fetch|ls-remote)"/.test(l) && !/gate\.pass\("(?:fetch|push)"\);/.test(l));
  expect(lines.length).toBe(3);
  for (const line of lines) expect(line).toContain("deps.gate.run(");
});
test("the first setup names no network command and gets a git without a network", () => {
  const text = sources.get("setup.ts") ?? "";
  expect(text).not.toMatch(/["'`](?:push|fetch|ls-remote|clone|pull)["'`]/);
  expect(text).toContain("return createSetup({ home, git: createLocalGit(), core });");
});
test("the daemon gives the gate no other place and no protocol (low 4 of the second check)", () => {
  const text = sources.get("repo-gate.ts") ?? "";
  const daemon = text.slice(text.indexOf("export function createDaemonGate"));
  expect(daemon).toContain("createRepoGate({");
  expect(daemon).not.toMatch(/target|"https?"|"file"|base:/);
  expect(filesWith(/createRepoGate\(/)).toEqual(["repo-gate.ts"]);
  expect(filesWith(/GateTarget/)).toEqual(["repo-gate.ts"]);
});

let world: World;
beforeEach(async () => void (world = await makeWorld()));
afterEach(() => world.dispose());

test("TC-018 the folder of the app is never touched: its commits stay here", async () => {
  const dev = await world.device("a");
  const app = join(world.root, "app-clone");
  mkdirSync(app);
  await world.git(app, "init", "--quiet", "-b", "main");
  writeFileSync(join(app, "code.txt"), "not pushed");
  await world.git(app, "add", "code.txt");
  await world.git(app, "commit", "--quiet", "-m", "local work");
  await world.git(app, "remote", "add", "origin", world.url);
  mkdirSync(join(dev.home, "app"));
  writeFileSync(join(dev.home, "app", "checkout"), app); // what the installer of the version before wrote
  await dev.put(REF_A, fakeValue());
  expect((await dev.sync.syncNow()).status).toBe("synced");
  expect(dev.calls.filter((c) => c.cwd !== dev.dir)).toEqual([]);
  expect((await world.git(world.bare, "for-each-ref", "--format=%(refname)")).trim()).toBe("refs/heads/vault");
});
