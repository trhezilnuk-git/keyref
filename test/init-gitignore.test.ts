// `keyref init --add-gitignore` (D148): one `.env` line is added to .gitignore, then init goes on.
// Module under test: src/init.ts (runInit, main). The git runner is a fake that reads the folder's real .gitignore.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyrefError } from "../src/errors";
import { main, runInit, type InitDeps } from "../src/init";
import { removeDir } from "./helpers/remove-dir";

const FAKE_TOKEN = `krt_FAKE${"a1b2c3d4".repeat(5)}`;
let dir = "";
let home = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kr-igit-"));
  home = mkdtempSync(join(tmpdir(), "kr-igit-home-"));
});
afterEach(async () => {
  await removeDir(dir);
  await removeDir(home);
});

const daemon = (): { deps: InitDeps; calls: string[] } => {
  const calls: string[] = [];
  const fake = (async (path: string, body: Record<string, unknown>) => {
    calls.push(path);
    if (!("approvalId" in body)) return { status: "pending", approvalId: "11111111-1111-4111-8111-111111111111", url: "http://127.0.0.1:47653/a" };
    return { status: "approved", token: FAKE_TOKEN, projectId: "pid-1" };
  }) as unknown as InitDeps["call"];
  return { calls, deps: { call: fake, home, sleep: async () => {}, pollMs: 1, timeoutMs: 50, log: () => {} } };
};

// Reads .gitignore the way git does for one file: the last matching line wins, `!` un-ignores.
function ignoredBy(text: string): boolean {
  let ignored = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd(); // git reads a leading blank as a letter of the pattern
    if (line === ".env" || line === "/.env") ignored = true;
    if (line === "!.env" || line === "!/.env") ignored = false;
  }
  return ignored;
}
const gitIn = (tracked = false): InitDeps["git"] => async (args) => {
  if (args[0] === "ls-files") return { code: tracked ? 0 : 1 };
  const file = join(dir, ".gitignore");
  return { code: existsSync(file) && ignoredBy(readFileSync(file, "utf8")) ? 0 : 1 };
};
const ignorePath = (): string => join(dir, ".gitignore");
const files = (): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1));

async function stopped(p: Promise<unknown>): Promise<KeyrefError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(KeyrefError);
  return err as KeyrefError;
}
const run = (d: { deps: InitDeps }, extra: { addGitignore?: boolean; global?: boolean } = {}, git = gitIn()) =>
  runInit({ cwd: dir, global: extra.global ?? false, addGitignore: extra.addGitignore }, { ...d.deps, git });

describe("--add-gitignore adds one .env line, then init goes on", () => {
  test("a missing .gitignore is created with `.env` and init finishes", async () => {
    const d = daemon();
    const result = await run(d, { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe(".env\n");
    expect(result.changed).toContain(".gitignore");
    expect(existsSync(join(dir, ".env"))).toBe(true);
  });
  test("a last line with no newline gets one before the new line; other lines stay", async () => {
    writeFileSync(ignorePath(), "node_modules\ndist");
    await run(daemon(), { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe("node_modules\ndist\n.env\n");
  });
  test("a CRLF file stays CRLF", async () => {
    writeFileSync(ignorePath(), "node_modules\r\ndist");
    await run(daemon(), { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe("node_modules\r\ndist\r\n.env\r\n");
  });
  test("a file that already ends in a newline gets no blank line", async () => {
    writeFileSync(ignorePath(), "dist\n");
    await run(daemon(), { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe("dist\n.env\n");
  });
  test("a .gitignore that already has the line is left byte for byte; init still goes on", async () => {
    const text = "dist\r\n.env";
    writeFileSync(ignorePath(), text);
    const result = await run(daemon(), { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe(text);
    expect(result.changed).not.toContain(".gitignore");
    expect(existsSync(join(dir, ".env"))).toBe(true);
  });
  test("running twice adds the line once", async () => {
    const d = daemon();
    await run(d, { addGitignore: true });
    await run(d, { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe(".env\n");
  });
  test("without the flag nothing is added", async () => {
    const err = await stopped(run(daemon()));
    expect(err.code).toBe("forbidden");
    expect(existsSync(ignorePath())).toBe(false);
  });
});

describe("--add-gitignore never follows a link and never hides a problem", () => {
  test("a .gitignore that is a link stops init and the target stays as it was", async () => {
    const target = join(home, "elsewhere");
    writeFileSync(target, "keep\n");
    symlinkSync(target, ignorePath());
    const d = daemon();
    const err = await stopped(run(d, { addGitignore: true }));
    expect(err.code).toBe("forbidden");
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(lstatSync(ignorePath()).isSymbolicLink()).toBe(true);
    expect(d.calls).toEqual([]);
    // Verification: the stop says what to do next, not only what init refuses
    expect(err.message).toMatch(/\.gitignore is a link/);
    expect(err.message).toMatch(/plain file.*run keyref init again/);
  });
  test("a later `!.env` keeps .env visible to git: init says so and stops", async () => {
    writeFileSync(ignorePath(), ".env\n!.env\n");
    const d = daemon();
    const err = await stopped(run(d, { addGitignore: true }));
    expect(readFileSync(ignorePath(), "utf8")).toBe(".env\n!.env\n");
    expect(err.message).toMatch(/still not ignored/);
    expect(err.message).toMatch(/!\.env/);
    expect(d.calls).toEqual([]);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });
  test("a tracked .env: init does not add the line, does not run git rm, and tells what to do", async () => {
    writeFileSync(join(dir, ".env"), "A=1\n");
    const d = daemon();
    const err = await stopped(run(d, { addGitignore: true }, gitIn(true)));
    expect(err.message).toContain("git rm --cached .env");
    expect(err.message).toMatch(/already uploaded|change the values/i);
    expect(d.calls).toEqual([]);
    expect(existsSync(ignorePath())).toBe(false);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=1\n");
  });
  test("a .gitignore that is not UTF-8 is not touched", async () => {
    writeFileSync(ignorePath(), Buffer.from([0xff, 0xfe, 0x41]));
    const d = daemon();
    await stopped(run(d, { addGitignore: true }));
    expect([...readFileSync(ignorePath())]).toEqual([0xff, 0xfe, 0x41]);
    expect(d.calls).toEqual([]);
  });
});

describe("G4: git counts a leading blank as part of the pattern", () => {
  test("`  .env` does not ignore .env, so the line is added and init goes on", async () => {
    writeFileSync(ignorePath(), "  .env\n");
    const result = await run(daemon(), { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe("  .env\n.env\n");
    expect(result.changed).toContain(".gitignore");
  });
  test("a trailing blank does not matter: `.env  ` counts as there", async () => {
    writeFileSync(ignorePath(), ".env  \n");
    await run(daemon(), { addGitignore: true });
    expect(readFileSync(ignorePath(), "utf8")).toBe(".env  \n");
  });
});

describe("G3: when init stops after the line was added, the stop says so", () => {
  const NOTE = /\.gitignore.*(was|were) (already )?(added|changed)|added.*\.gitignore/i;
  const denying = (): { deps: InitDeps } => {
    const fake = (async (_p: string, body: Record<string, unknown>) =>
      "approvalId" in body ? { status: "denied" } : { status: "pending", approvalId: "11111111-1111-4111-8111-111111111111", url: "http://127.0.0.1:47653/a" }) as unknown as InitDeps["call"];
    return { deps: { call: fake, home, sleep: async () => {}, pollMs: 1, timeoutMs: 50, log: () => {} } };
  };
  test("a denied approval after the line was added says the line was added", async () => {
    const err = await stopped(run(denying(), { addGitignore: true }));
    expect(readFileSync(ignorePath(), "utf8")).toBe(".env\n");
    expect(err.message).toMatch(NOTE);
    expect(err.code).toBe("forbidden");
  });
  test("a line that was already there is not reported as added", async () => {
    writeFileSync(ignorePath(), ".env\n!.env\n"); // present: nothing is added, so no note
    const none = await stopped(run(daemon(), { addGitignore: true }));
    expect(none.message).not.toMatch(NOTE);
  });
  test("no note when nothing was added", async () => {
    writeFileSync(ignorePath(), ".env\n");
    const err = await stopped(run(denying(), { addGitignore: true }));
    expect(err.message).not.toMatch(NOTE);
  });
});

describe("the stop message gives one reason line and a command to copy", () => {
  test("project folder", async () => {
    const err = await stopped(run(daemon()));
    const lines = err.message.split("\n");
    expect(lines[0]).toMatch(/`\.env` is not ignored by git/);
    expect(lines).toContain("keyref init --add-gitignore");
    expect(err.message).toMatch(/keyref open/);
  });
  test("the tracked message also points at the guide", async () => {
    writeFileSync(join(dir, ".env"), "A=1\n");
    const err = await stopped(run(daemon(), {}, gitIn(true)));
    expect(err.message).toMatch(/keyref open/);
  });
});

describe("main parses the flags", () => {
  const out = (): { lines: string[]; write: (t: string) => void } => {
    const lines: string[] = [];
    return { lines, write: (t) => void lines.push(t) };
  };
  test("--add-gitignore is accepted and reported as changed", async () => {
    const o = out();
    mkdirSync(join(dir, ".git"));
    expect(await main(["--add-gitignore"], { ...daemon().deps, git: gitIn(), cwd: dir, write: o.write })).toBe(0);
    expect(o.lines.join("")).toContain(".gitignore");
    expect(files()).toContain(".gitignore");
  });
  test.each([
    ["en", "warning: this folder is not in a git repository, so .gitignore was left alone. If you start git here later, run keyref init --add-gitignore again."],
    ["ko", "warning: 이 폴더는 git 저장소가 아니라서 .gitignore를 건너뛰었습니다. 나중에 여기서 git을 시작하면 keyref init --add-gitignore를 다시 실행하세요."],
  ] as const)("outside a git repository: one line says why .gitignore was left alone and what to do later (%s)", async (language, line) => {
    const outside: InitDeps["git"] = async () => ({ code: 128 });
    const o = out();
    expect(await main(["--add-gitignore"], { ...daemon().deps, git: outside, cwd: dir, write: o.write, language: async () => language })).toBe(0);
    const said = o.lines.join("").split("\n").filter((line) => line.includes(".gitignore"));
    expect(said).toEqual([line]);
    expect(files()).not.toContain(".gitignore");
    const quiet = out(); // nobody asked for the line
    await main([], { ...daemon().deps, git: outside, cwd: dir, write: quiet.write });
    expect(quiet.lines.join("")).not.toContain(".gitignore");
    mkdirSync(join(dir, ".git")); // git was started: the same command adds the line
    const later = out();
    await main(["--add-gitignore"], { ...daemon().deps, git: gitIn(), cwd: dir, write: later.write });
    expect(readFileSync(ignorePath(), "utf8")).toBe(".env\n");
    expect(later.lines.join("")).not.toContain("warning:");
  });
  test("both flags together in either order are accepted", async () => {
    for (const argv of [["--global", "--add-gitignore"], ["--add-gitignore", "--global"]]) {
      const o = out();
      expect(await main(argv, { ...daemon().deps, git: gitIn(), cwd: dir, write: o.write })).toBe(0);
    }
    expect(existsSync(ignorePath())).toBe(false); // --global has no project .env, so no .gitignore either
  });
  test("an unknown or repeated flag prints the usage with both flags", async () => {
    for (const argv of [["--nope"], ["--global", "--global"], ["--add-gitignore", "--add-gitignore"], ["x"]]) {
      const o = out();
      expect(await main(argv, { ...daemon().deps, git: gitIn(), cwd: dir, write: o.write })).toBe(2);
      expect(o.lines.join("")).toBe("usage: keyref init [--global] [--add-gitignore]\n");
    }
  });
  test("the command in the stop message keeps the options that were used", async () => {
    // `--global` never reaches the .env check, so the project case is the one with a command; it carries no extra option.
    const err = await stopped(run(daemon()));
    expect(err.message).toContain("\nkeyref init --add-gitignore");
    expect(err.message).not.toContain("--global");
  });
});
