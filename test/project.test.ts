import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyrefError } from "../src/errors";
import { findRoot, readToken } from "../src/project";

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, KEYREF_HOME: process.env.KEYREF_HOME };
let base = "";
let fakeHome = "";
let dataHome = "";

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "kr-proj-"));
  fakeHome = join(base, "home");
  dataHome = join(base, "data");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(dataHome, { recursive: true });
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.KEYREF_HOME = dataHome;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(base, { recursive: true, force: true });
});

const dir = (...parts: string[]): string => {
  const p = join(fakeHome, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};
const TOKEN = `krt_${"A".repeat(43)}`;

describe("findRoot", () => {
  test("finds the nearest folder with .env.refs", () => {
    const root = dir("work", "app");
    const sub = dir("work", "app", "src", "deep");
    writeFileSync(join(root, ".env.refs"), "");
    expect(findRoot(sub)).toBe(root);
    expect(findRoot(root)).toBe(root);
  });

  test("finds a folder whose .mcp.json has a keyref server", () => {
    const root = dir("work", "mcp");
    writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { keyref: { command: "keyref", args: ["mcp"] } } }));
    expect(findRoot(dir("work", "mcp", "pkg"))).toBe(root);
  });

  test("ignores .mcp.json files without keyref and broken ones", () => {
    const a = dir("work", "other");
    writeFileSync(join(a, ".mcp.json"), JSON.stringify({ mcpServers: { other: {} } }));
    const b = dir("work", "broken");
    writeFileSync(join(b, ".mcp.json"), "{nope");
    expect(findRoot(a)).toBeNull();
    expect(findRoot(b)).toBeNull();
  });

  test("never treats the home folder as a root and stops there", () => {
    writeFileSync(join(fakeHome, ".env.refs"), "");
    expect(findRoot(dir("work", "x"))).toBeNull();
    expect(findRoot(fakeHome)).toBeNull();
  });

  test("stopAt folders end the search and are not roots", () => {
    const claude = dir(".claude");
    writeFileSync(join(claude, ".env.refs"), "");
    expect(findRoot(join(claude, "sub"), [claude])).toBeNull();
    const outer = dir("outer");
    writeFileSync(join(outer, ".env.refs"), "");
    const inner = dir("outer", "inner");
    expect(findRoot(inner, [outer])).toBeNull();
  });

  test("returns null when nothing is found up to the file system root", () => {
    expect(findRoot(dir("empty", "tree"))).toBeNull();
  });
});

const markRoot = (path: string): string => {
  writeFileSync(join(path, ".env.refs"), "");
  return path;
};
const useFailure = (start: string): KeyrefError | null => {
  try {
    readToken(start, {}, "use");
    return null;
  } catch (err) {
    return err as KeyrefError;
  }
};

describe("readToken", () => {
  test("KEYREF_TOKEN from the environment wins, for both purposes", () => {
    const root = markRoot(dir("p1"));
    writeFileSync(join(root, ".env"), `KEYREF_TOKEN=${"krt_file"}\n`);
    expect(readToken(root, { KEYREF_TOKEN: "krt_env" }, "use")).toBe("krt_env");
    expect(readToken(root, { KEYREF_TOKEN: "krt_env" }, "register")).toBe("krt_env");
  });

  test("falls back to <root>/.env from a subfolder, with comments, quotes and CRLF", () => {
    const root = markRoot(dir("p2"));
    writeFileSync(join(root, ".env"), `# c\r\nOTHER=1\r\nKEYREF_TOKEN="${TOKEN}"\r\n`);
    expect(readToken(dir("p2", "sub"), {}, "use")).toBe(TOKEN);
  });

  test("S11, D44: a project root without a token refuses use and allows register with the global token", () => {
    writeFileSync(join(dataHome, "global-token"), TOKEN);
    const root = markRoot(dir("p3"));
    const failure = useFailure(root);
    expect(failure).toBeInstanceOf(KeyrefError);
    expect(failure?.code).toBe("unauthorized");
    expect(failure?.message).toContain("keyref init");
    expect(readToken(root, {}, "register")).toBe(TOKEN);
  });

  test("B1: a git folder without keyref markers refuses use and allows register (folder and worktree file)", () => {
    writeFileSync(join(dataHome, "global-token"), TOKEN);
    const repo = dir("evil");
    mkdirSync(join(repo, ".git"));
    const nested = dir("evil", "src", "deep");
    for (const start of [repo, nested]) {
      expect(useFailure(start)?.code).toBe("unauthorized");
      expect(useFailure(start)?.message).toContain("keyref init");
      expect(readToken(start, {}, "register")).toBe(TOKEN);
    }
    const worktree = dir("wt");
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere\n");
    expect(useFailure(worktree)?.code).toBe("unauthorized");
    expect(readToken(worktree, {}, "register")).toBe(TOKEN);
  });

  test("B1: a .git in the home folder itself does not count", () => {
    writeFileSync(join(dataHome, "global-token"), TOKEN);
    mkdirSync(join(fakeHome, ".git"));
    expect(readToken(dir("plain"), {}, "use")).toBe(TOKEN);
  });

  test("without any marker both purposes use the global token", () => {
    writeFileSync(join(dataHome, "global-token"), `${TOKEN}\n`);
    const start = dir("plain2");
    expect(readToken(start, {}, "use")).toBe(TOKEN);
    expect(readToken(start, {}, "register")).toBe(TOKEN);
  });

  test("without markers and without a global token the result is null", () => {
    expect(readToken(dir("plain3"), {}, "use")).toBeNull();
    expect(readToken(dir("plain3"), {}, "register")).toBeNull();
  });

  test("an environment token also works without markers", () => {
    expect(readToken(dir("plain4"), { KEYREF_TOKEN: "krt_env" }, "use")).toBe("krt_env");
  });
});
