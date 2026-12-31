// removeStaleTemps (src/sync-recover.ts) removes every temporary file in the data folder that the daemon is not writing now. That is
// right only while no other program writes there with atomicWrite. This test names every file that may use it: read the rule at
// removeStaleTemps before you add one.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "src");
const source = new Map(readdirSync(SRC).filter((n) => n.endsWith(".ts")).map((n) => [n.slice(0, -3), readFileSync(join(SRC, n), "utf8").replace(/(?:^|\s)\/\/ .*$/gm, "")]));

// Run in the daemon, which holds the lock.
const DAEMON_WRITERS = ["core-own-name", "core-web", "keycheck", "restore-undo", "setup", "state-files", "store", "sync", "web-access"];
// Run in other programs too. The number is how often each uses atomicWrite, and none of these is in the data folder or its vault.
const OTHER_WRITERS = {
  init: 2, // files of the person's project
  install: 1, // the app folder, which is not cleaned
  mcp: 1, // .env.refs of the person's project
  platform: 2, // createIpcPath (daemon only) and the start-at-login file
  scan: 1, // the file that is scanned
};
const PROGRAMS = ["cli", "client", "hook", "init", "install", "mcp", "project", "run", "scan"];

type Import = { from: string; names: string[] };
const importsOf = (name: string): Import[] =>
  [...(source.get(name) ?? "").matchAll(/^(?:import|export) (?!type\b)([^;]*?) from "\.\/([\w-]+)";/gm)].map((m) => ({
    from: m[2]!,
    names: m[1]!.replace(/[{}]/g, "").split(",").map((n) => n.trim()).filter((n) => n !== "" && !n.startsWith("type ")),
  }));

// The files a program loads by itself. cli.ts loads those of the daemon with import() in its `daemon` command.
function loaded(names: readonly string[], seen: ReadonlySet<string> = new Set()): ReadonlySet<string> {
  return names.reduce<ReadonlySet<string>>((all, name) => {
    if (all.has(name) || DAEMON_WRITERS.includes(name)) return all;
    return loaded(importsOf(name).map((i) => i.from), new Set([...all, name]));
  }, seen);
}

test("atomicWrite is used by the files of the daemon, and elsewhere only for files outside the data folder", () => {
  const uses = (text: string): number => (text.match(/(?<!function )\batomicWrite\b(?!,| \}| })/g) ?? []).length;
  const others = [...source].filter(([name, text]) => !DAEMON_WRITERS.includes(name) && uses(text) > 0).map(([name, text]) => [name, uses(text)]);
  expect(Object.fromEntries(others)).toEqual(OTHER_WRITERS);
});

test("the other programs take no writing function from the files of the daemon", () => {
  const taken = [...loaded(PROGRAMS)].flatMap((name) => importsOf(name).filter((i) => DAEMON_WRITERS.includes(i.from)).flatMap((i) => i.names.map((n) => `${name}: ${n} of ${i.from}`)));
  expect(taken.sort()).toEqual(["cli: HERE_ONLY of state-files", "cli: isHereOnly of state-files", "install: CHECKOUT_FILE of sync", "mcp: HERE_ONLY of state-files", "mcp: isHereOnly of state-files"]);
});

test("only the daemon command of cli.ts loads files of the daemon later", () => {
  const later = [...loaded(PROGRAMS)].flatMap((name) => [...source.get(name)!.matchAll(/import\("\.\/([\w-]+)"\)/g)].map((m) => ({ name, file: m[1]! })));
  const ofDaemon = later.filter(({ file }) => !PROGRAMS.includes(file));
  expect(ofDaemon.map(({ name, file }) => `${name}: ${file}`).sort()).toEqual(["backup", "daemon", "repo-gate", "restore", "setup", "sync", "web"].map((file) => `cli: ${file}`));
  const command = /\n  daemon: async \(\) => \{\n[\s\S]*?\n  \},\n/.exec(source.get("cli")!)?.[0] ?? "";
  expect(ofDaemon.filter(({ file }) => !command.includes(`import("./${file}")`))).toEqual([]);
});
