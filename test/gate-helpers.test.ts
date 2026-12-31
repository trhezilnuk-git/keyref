// The stand-ins the gate and backup tests rest on (X01): each one does what the real thing would.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeDisk } from "./helpers/fake-disk";
import { gateGh, questionOf, REASON_CASES } from "./helpers/gate-gh";
import { startGitHttp, type GitHttp } from "./helpers/git-http";
import { removeDir } from "./helpers/remove-dir";

setDefaultTimeout(60_000);
let root: string;
let server: GitHttp;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "kr-helpers-"));
  server = await startGitHttp(join(root, "srv"));
});
afterEach(async () => {
  await server.stop();
  await removeDir(root);
});

const git = async (...args: string[]): Promise<{ code: number; out: string }> => {
  const env = { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  const child = Bun.spawn(["git", "-c", "user.name=k", "-c", "user.email=k@l", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out + err };
};

async function commit(): Promise<string> {
  const work = join(root, "work");
  await git("init", "--quiet", "-b", "vault", work);
  writeFileSync(join(work, "a.txt"), "one");
  await git("-C", work, "add", "a.txt");
  await git("-C", work, "commit", "--quiet", "-m", "first");
  return work;
}

test("the http server takes a push, gives it back, and counts it; a dry run sends nothing", async () => {
  await server.repo("me/vault");
  const work = await commit();
  const url = `${server.base}me/vault.git`;
  expect((await git("-C", work, "push", "--dry-run", url, "HEAD:refs/heads/x")).code).toBe(0);
  expect(server.pushes()).toEqual([]);
  expect((await git("-C", work, "push", url, "HEAD:refs/heads/vault")).code).toBe(0);
  expect(server.pushes().map((r) => r.status)).toEqual([200]);
  expect((await git("clone", "--quiet", url, join(root, "copy"))).code).toBe(0);
  expect(existsSync(join(root, "copy", "a.txt"))).toBe(true);
  expect(server.fetches().length).toBeGreaterThan(0);
});

test("a renamed repository answers 301 and a git that follows it lands in the new one", async () => {
  const to = await server.repo("me/new");
  server.renamed.set("me/old", "me/new");
  const work = await commit();
  expect((await git("-C", work, "-c", "http.followRedirects=true", "push", `${server.base}me/old.git`, "HEAD:refs/heads/a")).code).toBe(0);
  expect(readdirSync(join(to, "refs", "heads"))).toEqual(["a"]);
  expect(server.requests[0]?.status).toBe(301);
});

test("the server writes down a header that came along, and refuses everything when told to", async () => {
  await server.repo("me/vault");
  await git("-c", "http.extraHeader=X-Fake-Auth: specific", "ls-remote", `${server.base}me/vault.git`);
  expect(server.requests.at(-1)?.fakeHeader).toBe("specific");
  server.refuse = 502;
  expect((await git("ls-remote", `${server.base}me/vault.git`)).code).not.toBe(0);
});

test("the fake gh has the 16 reasons of the design, once each, and knows the five questions", async () => {
  expect(REASON_CASES.length).toBe(16);
  expect(new Set(REASON_CASES.map((c) => c.reason)).size).toBe(16);
  expect(REASON_CASES.filter((c) => c.kind === "definite").length).toBe(9);
  expect(REASON_CASES.filter((c) => c.kind === "temporary").length).toBe(5);
  expect(questionOf(["api", "repos/me/vault/collaborators?affiliation=all&per_page=100"])).toBe("collaborators");
  expect(questionOf(["repo", "view", "me/vault"])).toBeNull();
  expect((await gateGh().run(["repo", "view", "me/vault"])).code).toBe(1);
});

test("a disk that is pulled out is gone, comes back with its files, and may be another one", () => {
  const disk = fakeDisk(root);
  writeFileSync(join(disk.path, "f"), "x");
  disk.unplug();
  expect(existsSync(disk.path)).toBe(false);
  disk.plug();
  expect(existsSync(join(disk.path, "f"))).toBe(true);
  disk.replace();
  expect(readdirSync(disk.path)).toEqual([]);
});
