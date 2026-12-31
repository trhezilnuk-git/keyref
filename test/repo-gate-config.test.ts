// Git settings the person or somebody else wrote (design 5.1): the global ones are not read at all, and lines in the
// vault's own settings that could send the data elsewhere stop the gate.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalGit } from "../src/git-tools";
import { startGitHttp, type GitHttp } from "./helpers/git-http";
import { removeDir } from "./helpers/remove-dir";
import { fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
let srv: string;
let server: GitHttp;
let world: World;
beforeEach(async () => {
  srv = mkdtempSync(join(tmpdir(), "kr-config-"));
  server = await startGitHttp(srv);
});
afterEach(async () => {
  await world.dispose();
  await server.stop();
  await removeDir(srv);
});

async function deviceWith(gitconfig: string): Promise<Device> {
  world = await makeWorld({ http: server, gitconfig });
  const dev = await world.device("a");
  await dev.put(REF_A, fakeValue());
  server.requests.length = 0;
  return dev;
}

describe("TC-015 the global git settings change nothing", () => {
  test("redirects allowed for this address: a renamed repository gets nothing (C3)", async () => {
    const dev = await deviceWith(`[http "${server.base}"]\n\tfollowRedirects = true\n`);
    const elsewhere = await server.repo("me/elsewhere");
    server.renamed.set("me/vault", "me/elsewhere");
    expect((await dev.sync.syncNow()).status).toBe("pending");
    expect(server.pushes()).toEqual([]);
    expect(server.requests.every((r) => r.path.startsWith("/me/vault.git/"))).toBe(true);
    expect((await world.git(elsewhere, "for-each-ref")).trim()).toBe("");
  });

  test("a header for this address does not go along (B2)", async () => {
    const dev = await deviceWith(`[http "${server.base}"]\n\textraHeader = X-Fake-Auth: specific\n[http]\n\textraHeader = X-Fake-Auth: generic\n`);
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.filter((r) => r.fakeHeader !== null)).toEqual([]);
  });

  test("the protocol allowed: the runner everybody else uses still cannot push (A1)", async () => {
    const dev = await deviceWith("[protocol \"http\"]\n\tallow = always\n[protocol \"https\"]\n\tallow = always\n");
    const local = createLocalGit({ env: { HOME: join(world.root, "home"), PATH: process.env.PATH } });
    for (const url of [world.url, "https://github.com/me/vault.git", "ssh://git@github.com/me/vault.git", "git://github.com/me/vault.git"]) {
      const r = await local(["push", url, "HEAD:refs/heads/leak"], { cwd: dev.dir });
      expect([url, r.code === 0, /transport '\w+' not allowed/.test(r.stderr)]).toEqual([url, false, true]);
    }
    expect(server.requests).toEqual([]);
  });

  test("insteadOf and pushInsteadOf: the address stays the one that was checked (D1)", async () => {
    const elsewhere = await server.repo("me/elsewhere");
    const dev = await deviceWith(`[url "${server.base}me/elsewhere.git"]\n\tinsteadOf = ${server.base}me/vault.git\n\tpushInsteadOf = ${server.base}me/vault.git\n`);
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(server.requests.every((r) => r.path.startsWith("/me/vault.git/"))).toBe(true);
    expect((await world.git(elsewhere, "for-each-ref")).trim()).toBe("");
  });
});

describe("TC-016 lines in the vault's own settings", () => {
  const lines: [string, (dev: Device) => Promise<unknown>][] = [
    ["http.proxy", (dev) => dev.git("config", "http.proxy", "http://127.0.0.1:9")],
    ["http.<address>.extraHeader", (dev) => dev.git("config", `http.${server.base}.extraHeader`, "X-Fake-Auth: local")],
    ["remote.origin.proxy", (dev) => dev.git("config", "remote.origin.proxy", "http://127.0.0.1:9")],
    [
      "http.proxy in a file that include.path pulls in",
      async (dev) => {
        writeFileSync(join(dev.home, "more.config"), "[http]\n\tproxy = http://127.0.0.1:9\n");
        await dev.git("config", "include.path", join(dev.home, "more.config"));
      },
    ],
    [
      "http.proxy in the settings of the worktree",
      async (dev) => {
        await dev.git("config", "extensions.worktreeConfig", "true");
        await dev.git("config", "--worktree", "http.proxy", "http://127.0.0.1:9");
      },
    ],
    ["url.<base>.pushInsteadOf", (dev) => dev.git("config", `url.${server.base}me/elsewhere.git.pushInsteadOf`, world.url)],
  ];
  test.each(lines)("%s: stopped as address, and nothing goes out", async (_name, write) => {
    const dev = await deviceWith("");
    await write(dev);
    const file = readFileSync(join(dev.home, "remote.json"), "utf8");
    expect((await dev.sync.syncNow()).status).toBe("pending");
    expect(server.requests).toEqual([]);
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason: "address" });
    expect(readFileSync(join(dev.home, "remote.json"), "utf8")).toBe(file);
    expect(await dev.origin()).toBe(world.url);
  });
});

describe("TC-101 what gate.run refuses", () => {
  test("another command, a pass it did not give, a pass that is too old or of the other kind", async () => {
    const dev = await deviceWith("");
    const push = ["push", "origin", "HEAD:refs/heads/vault"];
    const fetchPass = await dev.gate.pass("fetch");
    const pushPass = await dev.gate.pass("push");
    server.requests.length = 0;
    const refused = async (work: Promise<unknown>): Promise<boolean> => work.then(() => false, () => true);

    expect(await refused(dev.gate.run(pushPass, dev.dir, ["clone", world.url]))).toBe(true);
    expect(await refused(dev.gate.run(pushPass, dev.dir, ["-c", "http.proxy=x", ...push]))).toBe(true);
    expect(await refused(dev.gate.run({ url: world.url, at: Date.now() }, dev.dir, push))).toBe(true);
    expect(await refused(dev.gate.run(fetchPass, dev.dir, push))).toBe(true);
    dev.later(10_001);
    expect(await refused(dev.gate.run(pushPass, dev.dir, push))).toBe(true);
    expect(await refused(dev.gate.run(pushPass, dev.dir, ["ls-remote", "origin"]))).toBe(false); // reading back after a long push
    dev.later(10 * 60_000);
    expect(await refused(dev.gate.run(fetchPass, dev.dir, ["fetch", "origin"]))).toBe(true);
    expect(server.pushes()).toEqual([]);
  });

  test.each([
    ["an address in place of the name", ["push", "ADDRESS", "HEAD:refs/heads/vault"]],
    ["another remote", ["push", "backup", "HEAD:refs/heads/vault"]],
    ["force by an option", ["push", "--force", "origin", "HEAD:refs/heads/vault"]],
    ["force by a plus", ["push", "origin", "+HEAD:refs/heads/vault"]],
    ["a delete", ["push", "origin", ":refs/heads/vault"]],
    ["an option after the name", ["push", "origin", "--mirror"]],
    ["a program for the other side", ["push", "--receive-pack=sh", "origin", "HEAD:refs/heads/vault"]],
    ["nothing but the command", ["push"]],
  ])("%s", async (_name, args) => {
    const dev = await deviceWith("");
    const other = await server.repo("me/elsewhere");
    await dev.git("remote", "add", "backup", `${server.base}me/elsewhere.git`);
    const pass = await dev.gate.pass("push");
    server.requests.length = 0;
    await expect(dev.gate.run(pass, dev.dir, args.map((a) => (a === "ADDRESS" ? `${server.base}me/elsewhere.git` : a)))).rejects.toMatchObject({ code: "internal" });
    expect(server.requests).toEqual([]);
    expect((await world.git(other, "for-each-ref")).trim()).toBe("");
  });

  test("a program for passwords in the vault's own settings is never started, also when the login is refused", async () => {
    const dev = await deviceWith("");
    expect((await dev.sync.syncNow()).status).toBe("synced");
    const ran = join(world.root, "askpass-ran");
    const program = join(world.root, "askpass.sh");
    writeFileSync(program, `#!/bin/sh\necho "$1" >> "${ran}"\necho nothing\n`, { mode: 0o755 });
    await dev.git("config", "core.askPass", program);
    await dev.put(REF_B, fakeValue());
    server.requests.length = 0;
    server.refuse = 401;
    expect((await dev.sync.syncNow()).status).toBe("pending");
    expect(server.requests.some((r) => r.status === 401)).toBe(true); // git did ask for a login
    expect(existsSync(ran)).toBe(false);
  });

  test("TC-102 the origin changes between the check and the push", async () => {
    const dev = await deviceWith("");
    await dev.sync.syncNow();
    server.requests.length = 0;
    await dev.put(REF_B, fakeValue());
    const pass = await dev.gate.pass("push");
    await dev.git("remote", "set-url", "origin", `${server.base}me/elsewhere.git`);
    await expect(dev.gate.run(pass, dev.dir, ["push", "origin", "HEAD:refs/heads/vault"])).rejects.toMatchObject({ reason: "address" });
    expect(server.requests).toEqual([]);
  });
});

test.each([
  ["no JSON", "{"],
  ["a field nobody knows", JSON.stringify({ format: 1, repo: "me/vault", extra: 1 })],
  ["a repository name that is none", JSON.stringify({ format: 1, repo: "../x", ownerId: 1, repoId: 1, confirmedAt: null, inherited: false, askOwner: false, stopped: null })],
])("TC-103 a damaged remote.json (%s): stopped as address, never written over by itself", async (_name, text) => {
  const dev = await deviceWith("");
  await dev.sync.close();
  writeFileSync(join(dev.home, "remote.json"), text);
  const again = await world.device("a");
  await again.gate.inherit();
  await again.sync.syncNow();
  expect(again.gate.status()).toMatchObject({ mode: "stopped", reason: "address" });
  expect(readFileSync(join(dev.home, "remote.json"), "utf8")).toBe(text);
  expect(server.requests).toEqual([]);
  expect(again.gh.calls).toEqual([]);
});
