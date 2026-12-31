// The leak finder of the end-to-end test (test/helpers/leak-scan.ts): a value that is planted must be found in every form, in a
// folder and deep in the history of a repository; a clean place must give no hit. The values are made here at run time.
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeHits, findLeaks, needlesOf, readWindowsArgs, readProcessArgs, scanFolder, scanRepoHistory, watchProcessArgs, type GitRun, type Needle } from "./helpers/leak-scan";
import { removeDir } from "./helpers/remove-dir";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await removeDir(r);
});
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "kr-leak-"));
  roots.push(dir);
  return dir;
};

const fakeKey = (): string => `ghp_${randomBytes(30).toString("base64url").replace(/[^A-Za-z0-9]/g, "q").slice(0, 36)}`;
const SYMBOLS = "p@ss word/+=&?%é"; // a text whose URL form differs from itself

describe("every form a value is copied in is found", () => {
  const value = `${fakeKey()}${SYMBOLS}`;
  const needles = needlesOf([{ label: "key", value }]);
  const seenIn = (text: string | Buffer): string[] => findLeaks("x", Buffer.isBuffer(text) ? text : Buffer.from(text), needles).map((h) => h.form);

  test("as written", () => expect(seenIn(`before ${value} after`)).toContain("as written"));

  test.each([0, 1, 2])("base64 and base64url when %i byte(s) come before it and any number after", (front) => {
    for (const back of [0, 1, 2]) {
      const text = Buffer.from(`${"-".repeat(front)}${value}${"=".repeat(back)}`);
      expect(seenIn(text.toString("base64"))).toContain(`base64 offset ${front}`);
      expect(seenIn(text.toString("base64url"))).toContain(`base64url offset ${front}`);
    }
  });

  test("hex in both cases and the two URL forms", () => {
    expect(seenIn(Buffer.from(value).toString("hex"))).toContain("hex");
    expect(seenIn(Buffer.from(value).toString("hex").toUpperCase())).toContain("hex upper case");
    expect(seenIn(`?k=${encodeURIComponent(value)}`)).toContain("url encoded");
    expect(seenIn(`k=${encodeURIComponent(value).replaceAll("%20", "+")}`)).toContain("url encoded with +");
  });

  test("a secret that is bytes is found as bytes, base64 and hex", () => {
    const key = randomBytes(32);
    const forKey = needlesOf([{ label: "bytes", value: key }]);
    for (const data of [key, Buffer.from(key.toString("base64")), Buffer.from(key.toString("hex"))]) expect(findLeaks("x", data, forKey).length).toBeGreaterThan(0);
  });

  test("another value, a clean text and a too-short secret give no hit", () => {
    expect(seenIn(`${fakeKey()} and ${Buffer.from(fakeKey()).toString("base64")}`)).toEqual([]);
    expect(seenIn("")).toEqual([]);
    expect(needlesOf([{ label: "short", value: "abc" }])).toEqual([]);
  });

  test("a hit names the label, the form and the place, never the value", () => {
    const text = describeHits(findLeaks("file a.txt", Buffer.from(value), needles));
    expect(text).toContain("key (as written) in file a.txt");
    expect(text).not.toContain(value);
  });
});

describe("a folder", () => {
  test("a planted value is found in a nested file, a left-out place is not looked at, and a link is not followed", () => {
    const dir = temp();
    const value = fakeKey();
    const needles = needlesOf([{ label: "key", value }]);
    mkdirSync(join(dir, "deep", "er"), { recursive: true });
    mkdirSync(join(dir, "skipped"));
    writeFileSync(join(dir, "deep", "er", "notes.txt"), `x ${Buffer.from(value).toString("base64")} y`);
    writeFileSync(join(dir, "skipped", "keep.txt"), value);
    if (process.platform !== "win32") symlinkSync(join(dir, "skipped", "keep.txt"), join(dir, "link.txt"));
    const hits = scanFolder(dir, needles, (rel) => rel === "skipped");
    expect(hits.map((h) => `${h.where}|${h.form}`)).toEqual(["file deep/er/notes.txt|base64 offset 0", "file deep/er/notes.txt|base64url offset 0"]); // no + or / in the value: the two forms read the same
    expect(scanFolder(dir, needles, (rel) => rel === "skipped" || rel === "deep")).toEqual([]);
  });
});

describe("the whole history of a repository", () => {
  const git: GitRun = async (args, cwd) => {
    const home = join(cwd, "..", "git-home");
    mkdirSync(home, { recursive: true });
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err}`);
    return Buffer.from(out);
  };
  const repo = async (): Promise<string> => {
    const dir = join(temp(), "r");
    mkdirSync(dir);
    await git(["init", "--quiet", "-b", "main"], dir);
    return dir;
  };

  test("a value deleted in a later commit, one only in a commit message, and a clean repository", async () => {
    const value = fakeKey();
    const message = fakeKey();
    const needles = needlesOf([
      { label: "file key", value },
      { label: "message key", value: message },
    ]);

    const planted = await repo();
    writeFileSync(join(planted, "a.txt"), `token ${Buffer.from(value).toString("base64")}\n`);
    await git(["add", "-A"], planted);
    await git(["commit", "--quiet", "-m", "first"], planted);
    writeFileSync(join(planted, "a.txt"), "clean now\n");
    await git(["commit", "--quiet", "-am", `second, with ${message}`], planted);
    const hits = await scanRepoHistory("planted", planted, needles, git);
    expect(hits.map((h) => `${h.label}|${h.form}|${h.where.split(" ")[1]}`).sort()).toEqual(["file key|base64 offset 0|blob", "file key|base64url offset 0|blob", "message key|as written|commit"]);

    const clean = await repo();
    writeFileSync(join(clean, "a.txt"), "nothing here\n");
    await git(["add", "-A"], clean);
    await git(["commit", "--quiet", "-m", "only words"], clean);
    expect(await scanRepoHistory("clean", clean, needles, git)).toEqual([]);
  });

  test("a repository with no object cannot pass as clean", async () => {
    await expect(scanRepoHistory("empty", await repo(), needlesOf([{ label: "k", value: fakeKey() }]), git)).rejects.toThrow("no object");
  });
});

// D125: the net is wider. A value that is cut in pieces, only its first or last 12 characters, JSON escaped, or base64 cut into lines is
// found in every place the end-to-end test looks at: output, a folder of the project, the temp folder, the home folder, the history of a
// repository (a file and a commit message) and the arguments of a running program.
// What Windows makes of an argument (the rules of CommandLineToArgvW), so this Mac checks the reading of it too.
test("a value with quotes and backslashes is found whole in a command line of Windows", () => {
  const asWindows = (arg: string): string => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  const secret = 'p"a\\ss\\\\"wörd-0123456789\\';
  const needles = needlesOf([{ label: "s", value: secret }]);
  const text = `{"k":${JSON.stringify(secret)}}`;
  const line = `C:\\bun.exe -e "x" ${asWindows(text)}`;
  const formsIn = (at: string): string[] => findLeaks("args", Buffer.from(at), needles).map((h) => h.form);
  expect(formsIn(line)).not.toContain("JSON escaped");
  expect(formsIn(readWindowsArgs(line))).toContain("JSON escaped");
  expect(readWindowsArgs(asWindows(secret))).toBe(secret);
});

describe("the wider forms are found in every place", () => {
  const long = `${fakeKey()}${fakeKey()}${fakeKey()}`; // 120 characters: base64 of it is longer than a line of 76
  const special = `${fakeKey()}é"\\ x`; // a quote, a backslash and a letter outside ASCII: its JSON form differs from it
  const b64 = Buffer.from(long).toString("base64");
  const wrap = (text: string, width: number, eol: string): string => text.match(new RegExp(`.{1,${width}}`, "g"))?.join(eol) ?? text;
  const forms: { name: string; secret: string; expect: string; text: (v: string) => string }[] = [
    { name: "first 12 characters", secret: long, expect: "first 12 characters", text: (v) => `partial ${v.slice(0, 12)} ...` },
    { name: "last 12 characters", secret: long, expect: "last 12 characters", text: (v) => `... ${v.slice(-12)}` },
    { name: "two pieces with a plus", secret: long, expect: "cut into pieces", text: (v) => `const t = "${v.slice(0, 50)}" + "${v.slice(50)}";` },
    { name: "two pieces on two indented lines", secret: long, expect: "cut into pieces", text: (v) => `const t = "${v.slice(0, 50)}" +\n    "${v.slice(50)}";` },
    { name: "two pieces with a line break", secret: long, expect: "cut into pieces", text: (v) => `${v.slice(0, 70)}\n${v.slice(70)}` },
    { name: "three pieces with commas", secret: long, expect: "cut into pieces", text: (v) => `${v.slice(0, 40)}, ${v.slice(40, 80)},${v.slice(80)}` },
    { name: "JSON escaped", secret: special, expect: "JSON escaped", text: (v) => `{"k":${JSON.stringify(v)}}` },
    { name: "JSON escaped with \\u", secret: special, expect: "JSON escaped with \\u", text: (v) => JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) },
    { name: "base64 cut into lines of 76", secret: long, expect: "cut into lines", text: () => wrap(b64, 76, "\n") },
    { name: "base64 cut into lines of 64 with CRLF", secret: long, expect: "cut into lines", text: () => wrap(b64, 64, "\r\n") },
    { name: "base64url cut into lines", secret: long, expect: "cut into lines", text: () => wrap(Buffer.from(long).toString("base64url"), 40, "\n") },
  ];
  const git: GitRun = async (args, cwd) => {
    const home = join(cwd, "..", "git-home");
    mkdirSync(home, { recursive: true });
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err}`);
    return Buffer.from(out);
  };
  async function placesThatFind(secret: string, text: string, needles: Needle[]): Promise<string[]> {
    const found: string[] = [];
    const sees = (hits: { label: string; form: string }[]): string[] => hits.filter((h) => h.label === "s").map((h) => h.form);
    const forms: Record<string, string[]> = {};
    forms.output = sees(findLeaks("output", Buffer.from(text), needles));
    for (const place of ["project", "temp folder", "home folder"]) {
      const dir = temp();
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "f.txt"), text);
      forms[place] = sees(scanFolder(dir, needles));
    }
    const repo = join(temp(), "r");
    mkdirSync(repo);
    await git(["init", "--quiet", "-b", "main"], repo);
    writeFileSync(join(repo, "a.txt"), text);
    await git(["add", "-A"], repo);
    await git(["commit", "--quiet", "-m", "first"], repo);
    writeFileSync(join(repo, "a.txt"), "clean now\n");
    await git(["commit", "--quiet", "-am", `second\n\n${text}`], repo);
    const history = await scanRepoHistory("r", repo, needles, git);
    forms["git file"] = sees(history.filter((h) => h.where.includes(" blob ")));
    forms["git commit message"] = sees(history.filter((h) => h.where.includes(" commit ")));
    const watch = watchProcessArgs(40);
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 3000)", text], { stdout: "ignore", stderr: "ignore" });
    try {
      await Bun.sleep(300); // the program is in the list now
      forms["program argument"] = sees(findLeaks("args", await watch.stop(), needles));
    } finally {
      child.kill("SIGKILL"); // the program this test started
      await child.exited;
    }
    for (const [place, list] of Object.entries(forms)) if (list.length > 0) found.push(`${place}:${list.join("|")}`);
    return found;
  }
  test.each(forms)("$name", async ({ secret, expect: want, text }) => {
    const needles = needlesOf([{ label: "s", value: secret }]);
    const found = await placesThatFind(secret, text(secret), needles);
    const all = ["output", "project", "temp folder", "home folder", "git file", "git commit message", "program argument"];
    expect(found.map((f) => f.split(":")[0])).toEqual(all);
    for (const f of found) expect(f.split(":")[1]).toContain(want);
  });

  test("a value that is there whole is named by its whole form, not by a part of it", () => {
    const needles = needlesOf([{ label: "s", value: long }]);
    expect(findLeaks("x", Buffer.from(`a ${long} b`), needles).map((h) => h.form)).toEqual(["as written"]);
  });

  test("clean places give no hit: another value with the same start, a masked display, a few characters, ciphertext-like bytes", () => {
    const needles = needlesOf([{ label: "s", value: long }]);
    const other = `ghp_${randomBytes(30).toString("base64url").replace(/[^A-Za-z0-9]/g, "q").slice(0, 36)}`;
    for (const text of [other, `ghp_***`, `token: ${long.slice(0, 11)}`, `${long.slice(0, 6)}***${long.slice(-4)}`, randomBytes(4096), Buffer.from(long.slice(0, 11) + "!" + long.slice(11, 40))]) {
      expect(findLeaks("clean", Buffer.isBuffer(text) ? text : Buffer.from(text), needles)).toEqual([]);
    }
    const bytes = needlesOf([{ label: "bytes", value: randomBytes(32) }]);
    expect(findLeaks("clean", randomBytes(4096), bytes)).toEqual([]); // a secret that is bytes has no pieces
    expect(needlesOf([{ label: "short", value: "abcdefghij" }]).some((n) => n.kind === "partial" || n.kind === "split")).toBe(false); // under 16: whole forms only
  });

  test("the list of running programs works: it names this very program, and a failure is not an empty answer", async () => {
    expect(await readProcessArgs()).toContain(process.execPath);
  });
});
