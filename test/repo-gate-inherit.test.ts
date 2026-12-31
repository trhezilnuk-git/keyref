// A data folder of the version before (7b4d453): its vault has an origin and there is no remote.json (design 5.6).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failAll, healthy, httpError, ME, NO_NETWORK, OTHER, REPO_ID, SIGNED_OUT, type GateGh } from "./helpers/gate-gh";
import { startGitHttp, type GitHttp } from "./helpers/git-http";
import { removeDir } from "./helpers/remove-dir";
import { fakeValue, INHERITED, makeWorld, REF_A, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const SSH = "git@github.com:me/vault.git";
const TEN_MINUTES = 10 * 60_000;
let srv: string;
let server: GitHttp;
let world: World;
beforeEach(async () => {
  srv = mkdtempSync(join(tmpdir(), "kr-inherit-"));
  server = await startGitHttp(srv);
});
afterEach(async () => {
  await world.dispose();
  await server.stop();
  await removeDir(srv);
});

const sshMark = (): string => join(srv, "ssh-ran");

async function oldFolder(origin: string, opts: { gitconfig?: string } = {}): Promise<Device> {
  world = await makeWorld({ http: server, ...opts });
  const dev = await world.device("a", { remote: null });
  await dev.git("remote", "set-url", "origin", origin);
  await dev.git("config", "core.sshCommand", `touch '${sshMark()}'; false`); // anything that goes out over ssh leaves a file
  await dev.gate.inherit();
  await dev.put(REF_A, fakeValue());
  server.requests.length = 0;
  return dev;
}

describe("TC-011 my own repository, however its address was written: it goes on without a question", () => {
  test.each([
    ["ssh", SSH],
    ["ssh://", "ssh://git@github.com/me/vault.git"],
    ["https without .git", "https://github.com/me/vault"],
    ["https", "https://github.com/me/vault.git"],
  ])("%s", async (_name, origin) => {
    const dev = await oldFolder(origin);
    expect(dev.remoteFile()).toEqual(INHERITED); // no network yet
    expect(server.requests).toEqual([]);

    expect((await dev.sync.syncNow()).status).toBe("synced");

    expect(await dev.origin()).toBe(world.url);
    expect(dev.remoteFile()).toMatchObject({ repo: "me/vault", ownerId: ME, repoId: REPO_ID, inherited: true, askOwner: false, stopped: null });
    expect(server.pushes().length).toBe(1);
    expect(existsSync(sshMark())).toBe(false);
    expect((await world.git(world.bare, "for-each-ref", "--format=%(refname)")).trim()).toBe("refs/heads/vault"); // the trial left no branch
  });

  test("a push address of its own that is the same goes away with it", async () => {
    const dev = await oldFolder(SSH);
    await dev.git("config", "remote.origin.pushurl", SSH);
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(await dev.git("remote", "get-url", "--push", "--all", "origin")).toBe(`${world.url}\n`);
  });

  test("a global insteadOf that turns https into ssh changes nothing", async () => {
    const dev = await oldFolder(SSH, { gitconfig: `[url "git@github.com:"]\n\tinsteadOf = ${server.base}\n\tinsteadOf = https://github.com/\n` });
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(existsSync(sshMark())).toBe(false);
  });
});

describe("TC-012 the trial over https fails: the address stays as it was and nothing goes over ssh", () => {
  test.each([
    ["the network lets gh through but not git", 502, "git-blocked"],
    ["git is not signed in", 401, "no-access"],
  ] as const)("%s", async (_name, status, reason) => {
    const dev = await oldFolder(SSH);
    server.refuse = status;
    expect((await dev.sync.syncNow()).status).toBe("pending");
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason });
    expect(await dev.origin()).toBe(SSH);
    expect(dev.remoteFile()).toEqual(INHERITED);
    expect(existsSync(sshMark())).toBe(false);

    server.refuse = null;
    expect((await dev.sync.syncNow()).status).toBe("synced"); // tried again from the start
    expect(existsSync(sshMark())).toBe(false);
  });
});

describe("TC-013 refused while it was being taken over, then another account passes: ask", () => {
  const othersRepo = (gh: GateGh): void => void (gh.repo.owner = { id: OTHER, type: "User", login: "other" });
  const hidden = (gh: GateGh): void => {
    for (const q of ["repo", "collaborators", "invitations", "keys"] as const) gh.replaced[q] = httpError(404, "Not Found");
  };
  const otherSignsIn = (gh: GateGh): void => {
    healthy(gh);
    gh.user = { ...gh.user, id: OTHER, login: "other" };
    othersRepo(gh);
    gh.collaborators = [OTHER];
  };

  test.each([
    ["not-owner", othersRepo, null],
    ["no-access", hidden, SSH],
  ] as const)("%s first", async (first, refuse, originAfter) => {
    const dev = await oldFolder(SSH);
    refuse(dev.gh);
    await dev.sync.syncNow();
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason: first });
    expect(dev.remoteFile()).toMatchObject({ askOwner: true, ownerId: null });

    otherSignsIn(dev.gh);
    dev.later(TEN_MINUTES);
    await dev.sync.syncNow();
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason: "ask", account: "other" });
    expect(server.requests).toEqual([]);
    expect(await dev.origin()).toBe(originAfter);
    expect(dev.remoteFile()).toMatchObject({ askOwner: true, ownerId: null });

    await dev.gate.connect("https://github.com/me/vault", OTHER); // the person said yes
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(dev.remoteFile()).toMatchObject({ ownerId: OTHER, repoId: REPO_ID, askOwner: false, stopped: null });
    expect(await dev.origin()).toBe(world.url);
  });
});

test.each([
  ["offline", NO_NETWORK],
  ["signed-out", SIGNED_OUT],
] as const)("TC-014 %s first, then it passes: no question", async (first, result) => {
  const dev = await oldFolder(SSH);
  failAll(dev.gh, result);
  await dev.sync.syncNow();
  expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason: first });
  expect(dev.remoteFile()).toEqual(INHERITED);
  healthy(dev.gh);
  expect((await dev.sync.syncNow()).status).toBe("synced");
});

describe("what is not taken over", () => {
  test.each([
    ["another host", "https://git.example.com/me/vault.git"],
    ["a password in the address", "https://user:FAKE-pass@github.com/me/vault.git"],
  ])("%s: no remote.json, stopped as address, no question to GitHub, and the address is in no answer", async (_name, origin) => {
    const dev = await oldFolder(origin);
    await dev.sync.syncNow();
    expect(dev.remoteFile()).toBeNull();
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason: "address" });
    expect(JSON.stringify(dev.gate.status())).not.toContain("FAKE-pass");
    expect(dev.gh.calls).toEqual([]);
    expect(dev.network()).toEqual([]);
    expect(await dev.origin()).toBe(origin);
  });

  test("no origin: this computer only", async () => {
    world = await makeWorld({ http: server });
    const dev = await world.device("a", { remote: null });
    await dev.git("remote", "remove", "origin");
    await dev.gate.inherit();
    expect(dev.gate.status()).toEqual({ mode: "off" });
    expect(dev.remoteFile()).toBeNull();
  });
});
