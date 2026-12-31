// git and gh run by absolute path with an environment built from scratch (B8, S2, S15, plan "git는...").
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { OUTPUT_TOO_LARGE_CODE, classifyFailure, defaultToolDirs, findTool, gitArgs, toolEnv, createRunGit, createRunGh } from "../src/git-tools";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kr-gt-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const posixOnly = process.platform === "win32" ? test.skip : test;

function fakeTool(folder: string, name: string, script: string): string {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("findTool", () => {
  posixOnly("finds a tool on PATH and returns an absolute path", () => {
    const found = fakeTool(join(dir, "bin"), "git", "exit 0");
    expect(findTool("git", { env: { PATH: join(dir, "bin") }, extraDirs: [] })).toBe(found);
  });

  posixOnly("B8: finds a tool in a well-known folder that a LaunchAgent PATH lacks", () => {
    const found = fakeTool(join(dir, "homebrew", "bin"), "gh", "exit 0");
    const where = findTool("gh", { env: { PATH: "/usr/bin:/bin" }, extraDirs: [join(dir, "homebrew", "bin")] });
    expect(where).toBe(found);
    expect(isAbsolute(where as string)).toBe(true);
  });

  test("returns null when the tool is nowhere", () => {
    expect(findTool("gh", { env: { PATH: join(dir, "nothing") }, extraDirs: [join(dir, "none")] })).toBeNull();
  });

  test("the well-known folders: Homebrew on macOS, the Git and GitHub CLI installs on Windows", () => {
    expect(defaultToolDirs("darwin", {})).toEqual(expect.arrayContaining(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]));
    const win = defaultToolDirs("win32", { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" });
    expect(win).toContain("C:\\Program Files\\Git\\cmd");
    expect(win).toContain("C:\\Program Files\\GitHub CLI");
    expect(win).toContain("C:\\Users\\u\\AppData\\Local\\Programs\\Git\\cmd");
  });
});

describe("toolEnv (S15, B8)", () => {
  test("the time zone is fixed to UTC and the person's own is not handed on (F1)", () => {
    expect(toolEnv({ PATH: "/usr/bin", TZ: "Asia/Seoul" }, []).TZ).toBe("UTC");
  });

  const env = {
    HOME: "/h",
    USERPROFILE: "C:\\u",
    APPDATA: "C:\\u\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\l",
    PATH: "/usr/bin",
    SystemRoot: "C:\\Windows",
    TEMP: "/t",
    KEYREF_TOKEN: "krt_x",
    GIT_SSH_COMMAND: "evil",
    GIT_CONFIG_GLOBAL: "/evil",
    GIT_DIR: "/evil",
    NODE_OPTIONS: "--require /evil.js",
    GH_TOKEN: "x",
    GITHUB_TOKEN: "x",
  };

  test("keeps the allow-listed variables, including APPDATA where gh keeps its login on Windows", () => {
    const out = toolEnv(env, ["/opt/homebrew/bin"]);
    expect(out.HOME).toBe("/h");
    expect(out.APPDATA).toBe("C:\\u\\AppData\\Roaming");
    expect(out.SystemRoot).toBe("C:\\Windows");
  });

  test("drops GIT_*, tokens and loader options; git never asks the terminal", () => {
    const out = toolEnv(env, []);
    for (const key of ["KEYREF_TOKEN", "GIT_SSH_COMMAND", "GIT_DIR", "NODE_OPTIONS", "GH_TOKEN", "GITHUB_TOKEN"]) {
      expect(key in out).toBe(false);
    }
    expect(out.GIT_TERMINAL_PROMPT).toBe("0");
    expect(out.LC_ALL).toBe("C");
  });

  test("no global and no system settings of git, whatever the caller's environment says (ADR-013)", () => {
    expect(toolEnv(env, [], "darwin")).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    expect(toolEnv(env, [], "win32").GIT_CONFIG_GLOBAL).toBe("NUL");
  });

  test("PATH keeps the caller's folders and adds the well-known ones after them", () => {
    expect(toolEnv(env, ["/opt/homebrew/bin"]).PATH).toBe(["/usr/bin", "/opt/homebrew/bin"].join(delimiter));
  });
});

describe("gitArgs", () => {
  const args = gitArgs(["status"], { cwd: "/v", ghPath: "/opt/homebrew/bin/gh", platform: "darwin" });

  test("for the gate: one protocol, no redirect and no header; none of it for the others (design 5.1)", () => {
    const gate = gitArgs(["push"], { cwd: "/v", ghPath: null, platform: "darwin", protocol: "https" });
    for (const setting of ["protocol.allow=never", "protocol.https.allow=always", "http.followRedirects=false", "http.extraHeader="]) {
      expect(gate[gate.indexOf(setting) - 1]).toBe("-c");
      expect(args).not.toContain(setting);
    }
  });

  test("works in the given folder and ends with the command", () => {
    expect(args.slice(0, 2)).toEqual(["-C", "/v"]);
    expect(args.slice(-1)).toEqual(["status"]);
  });

  test("hooks, signing, symlinks and line-ending conversion are off (S2, plan)", () => {
    const text = args.join("\n");
    expect(text).toMatch(/core\.hooksPath=/);
    expect(text).toContain("commit.gpgsign=false");
    expect(text).toContain("tag.gpgsign=false");
    expect(text).toContain("core.symlinks=false");
    expect(text).toContain("core.autocrlf=false");
  });

  test("commits are written by keyref <keyref@localhost>", () => {
    expect(args).toContain("user.name=keyref");
    expect(args).toContain("user.email=keyref@localhost");
  });

  test("the credential helper is reset, then gh by absolute path; no GitHub token is ever stored", () => {
    const i = args.indexOf("credential.helper=");
    expect(i).toBeGreaterThan(0);
    const helper = args.find((a) => a.startsWith("credential.helper=!")) as string;
    expect(helper).toBe("credential.helper=!'/opt/homebrew/bin/gh' auth git-credential");
    expect(args.indexOf(helper)).toBeGreaterThan(i);
    expect(args.join(" ")).not.toContain("auth token");
  });

  test("without gh there is no helper: the push fails as an authentication problem instead of prompting", () => {
    const bare = gitArgs(["push"], { cwd: "/v", ghPath: null, platform: "darwin" });
    expect(bare).toContain("credential.helper=");
    expect(bare.some((a) => a.startsWith("credential.helper=!"))).toBe(false);
  });

  test("a Windows path for gh is written with forward slashes inside single quotes", () => {
    const win = gitArgs(["push"], { cwd: "C:\\v", ghPath: "C:\\Program Files\\GitHub CLI\\gh.exe", platform: "win32" });
    expect(win).toContain("credential.helper=!'C:/Program Files/GitHub CLI/gh.exe' auth git-credential");
  });

  test("a gh path with a quote is not trusted", () => {
    const odd = gitArgs(["push"], { cwd: "/v", ghPath: "/x/it's/gh", platform: "darwin" });
    expect(odd.some((a) => a.startsWith("credential.helper=!"))).toBe(false);
  });

  test("no force option is ever added", () => {
    expect(args.join(" ")).not.toMatch(/--force|\s-f\s|force-with-lease/);
  });
});

describe("classifyFailure", () => {
  test.each([
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "auth"],
    ["remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'", "auth"],
    ["To get started with GitHub CLI, please run:  gh auth login", "auth"],
    ["remote: Repository not found.", "auth"],
    ["gh: Could not resolve to a Repository with the name 'o/r'. (HTTP 404)", "auth"],
    ["remote: Permission to o/r.git denied to someone.", "auth"],
    ["fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com", "offline"],
    ["fatal: unable to access 'https://github.com/o/r.git/': Failed to connect to github.com port 443", "offline"],
    ["error connecting to api.github.com", "offline"],
    ["something nobody has seen", "offline"],
  ])("%p is %s", (stderr, expected) => {
    expect(classifyFailure(stderr)).toBe(expected as "auth" | "offline");
  });
});

describe("the runners", () => {
  posixOnly("run the tool at the found absolute path with the built environment and the hardened arguments", async () => {
    const log = join(dir, "argv.txt");
    const bin = join(dir, "bin");
    const git = fakeTool(
      bin,
      "git",
      `echo "$0" > "${log}"; for a in "$@"; do echo "$a" >> "${log}"; done; echo "TERMINAL=$GIT_TERMINAL_PROMPT SSH=$GIT_SSH_COMMAND TOKEN=$KEYREF_TOKEN" >> "${log}"; echo out; echo err >&2; exit 3`,
    );
    const run = createRunGit({ env: { PATH: join(dir, "empty"), GIT_SSH_COMMAND: "evil", KEYREF_TOKEN: "krt_x" }, extraDirs: [bin] });
    const result = await run(["status", "--porcelain"], { cwd: dir });
    expect(result).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
    const lines = readFileSync(log, "utf8").split("\n");
    expect(lines[0]).toBe(git);
    expect(lines).toContain("--porcelain");
    expect(lines).toContain("TERMINAL=0 SSH= TOKEN=");
  });

  posixOnly("a missing tool is a failed result, not an exception", async () => {
    const run = createRunGit({ env: { PATH: join(dir, "nothing") }, extraDirs: [] });
    const result = await run(["status"], { cwd: dir });
    expect(result.code).not.toBe(0);
    expect(classifyFailure(result.stderr)).toBe("auth");
  });

  posixOnly("a tool that runs too long is stopped and reported as a failed result", async () => {
    const bin = join(dir, "bin");
    fakeTool(bin, "gh", "sleep 5");
    const run = createRunGh({ env: { PATH: `${bin}:/usr/bin:/bin` }, extraDirs: [], timeoutMs: 200 });
    const started = Date.now();
    const result = await run(["repo", "view"]);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.code).not.toBe(0);
    expect(classifyFailure(result.stderr)).toBe("offline");
  });

  posixOnly("the time zone is UTC whatever the person's is, so a commit does not tell where they live (F1)", async () => {
    const bin = join(dir, "bin");
    fakeTool(bin, "git", 'echo "TZ=$TZ"');
    const run = createRunGit({ env: { PATH: join(dir, "empty"), TZ: "Asia/Seoul" }, extraDirs: [bin] });
    expect((await run(["log"], { cwd: dir })).stdout).toBe("TZ=UTC\n");
  });

  posixOnly("output over the limit stops the tool and says so instead of filling memory (F2)", async () => {
    const bin = join(dir, "bin");
    fakeTool(bin, "git", "yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -c 5000000");
    const run = createRunGit({ env: { PATH: `${bin}:/usr/bin:/bin` }, extraDirs: [] });
    const limited = await run(["ls-tree"], { cwd: dir, maxOutputBytes: 100_000 });
    expect(limited.code).toBe(OUTPUT_TOO_LARGE_CODE);
    expect(limited.stdout).toBe("");
    const unlimited = await run(["ls-tree"], { cwd: dir });
    expect(unlimited.code).toBe(0);
    expect(unlimited.stdout.length).toBe(5_000_000);
  });

  posixOnly("output under the limit comes back whole", async () => {
    const bin = join(dir, "bin");
    fakeTool(bin, "git", "echo small");
    const run = createRunGit({ env: { PATH: join(dir, "empty") }, extraDirs: [bin] });
    expect(await run(["x"], { cwd: dir, maxOutputBytes: 100 })).toEqual({ code: 0, stdout: "small\n", stderr: "" });
  });
});
