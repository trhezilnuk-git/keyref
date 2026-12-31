// K1, K2, K3 (security review): what the vault repository may be told about its remote. A URL with a password or token never reaches
// a git command that talks to the network and never shows in a log or an error; the remote must be exactly one address,
// the same for fetch and push; the remote's own git attributes cannot turn on conversions.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasCredentials, repoArg, sameRepo, VAULT_ATTRIBUTES } from "../src/sync";
import { fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const SECRET = "tok3n-s3cret-value";
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

const NETWORK = new Set(["fetch", "push", "ls-remote", "clone", "pull"]);
const networkCalls = (dev: Device, since: number): string[] => dev.calls.slice(since).map((c) => String(c.args[0])).filter((a) => NETWORK.has(a));

async function ready(): Promise<{ dev: Device; logs: string[] }> {
  const logs: string[] = [];
  const dev = await world.device("a", { log: (line) => void logs.push(line) });
  await dev.put(REF_A, fakeValue());
  await dev.sync.syncNow();
  return { dev, logs };
}

describe("K1: an address with a password or token", () => {
  test.each([
    ["user and password", `https://user:${SECRET}@github.com/o/r.git`],
    ["a token as the user", `https://${SECRET}@github.com/o/r.git`],
    ["ssh with a password", `ssh://user:${SECRET}@github.com/o/r.git`],
    ["a non-git ssh user", `ssh://${SECRET}@github.com/o/r.git`],
  ])("%s: nothing runs against the network, the sync stops as auth, and the address is in no log or saved state", async (_name, url) => {
    const { dev, logs } = await ready();
    await dev.git("config", "remote.origin.url", url);
    await dev.put(REF_B, fakeValue());
    const since = dev.calls.length;
    const ghBefore = dev.gh.calls.length;
    const state = await dev.sync.syncNow();
    expect(state.problem).toBe("auth");
    expect(networkCalls(dev, since)).toEqual([]);
    expect(dev.gh.calls.length).toBe(ghBefore);
    const everything = JSON.stringify([logs, dev.saved, state, dev.calls.slice(since).map((c) => c.args)]);
    expect(everything.replaceAll(`remote.origin.url`, "")).not.toContain(SECRET);
    expect(logs.join("\n")).toContain("password or token");
    expect(logs.join("\n")).toContain("git remote set-url");
  });

  test("hasCredentials and repoArg: only a clean address passes", () => {
    for (const ok of ["https://github.com/o/r", "https://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@github.com/o/r.git", "/tmp/some/bare.git"]) {
      expect([ok, hasCredentials(ok)]).toEqual([ok, false]);
    }
    for (const bad of [`https://u:${SECRET}@github.com/o/r`, `https://${SECRET}@github.com/o/r`, `http://u@host/o/r`, `ssh://u:p@host/o/r`, `ssh://other@host/o/r`]) {
      expect([bad, hasCredentials(bad), repoArg(bad)]).toEqual([bad, true, null]);
    }
  });
});

describe("K3: exactly one address, the same for fetch and push", () => {
  test("two fetch addresses stop the sync before any network command", async () => {
    const { dev } = await ready();
    await dev.git("config", "--add", "remote.origin.url", world.bare);
    await dev.put(REF_B, fakeValue());
    const since = dev.calls.length;
    const state = await dev.sync.syncNow();
    expect(state.problem).toBe("auth");
    expect(networkCalls(dev, since)).toEqual([]);
  });

  test("two push addresses stop the sync, even when the first one equals the fetch address", async () => {
    const { dev } = await ready();
    await dev.git("config", "--add", "remote.origin.pushurl", world.bare);
    await dev.git("config", "--add", "remote.origin.pushurl", join(world.root, "elsewhere.git"));
    await dev.put(REF_B, fakeValue());
    const since = dev.calls.length;
    const state = await dev.sync.syncNow();
    expect(state.problem).toBe("auth");
    expect(networkCalls(dev, since)).toEqual([]);
  });

  test("two fetch addresses with one push address equal to the first: still stopped", async () => {
    const { dev } = await ready();
    await dev.git("config", "--add", "remote.origin.url", join(world.root, "elsewhere.git"));
    await dev.git("config", "remote.origin.pushurl", world.bare);
    await dev.put(REF_B, fakeValue());
    const since = dev.calls.length;
    expect((await dev.sync.syncNow()).problem).toBe("auth");
    expect(networkCalls(dev, since)).toEqual([]);
  });

  test("a push address that differs from the fetch address stops the sync", async () => {
    const { dev, logs } = await ready();
    await dev.git("config", "remote.origin.pushurl", join(world.root, "elsewhere.git"));
    await dev.put(REF_B, fakeValue());
    const since = dev.calls.length;
    expect((await dev.sync.syncNow()).problem).toBe("auth");
    expect(networkCalls(dev, since)).toEqual([]);
    expect(logs.join("\n")).toContain("one address, the same for fetch and push");
  });

  test("a refusal is over when the check passes again: its problem is not shown until the next sync, and nothing is sent by that", async () => {
    const { dev } = await ready();
    await dev.git("config", "remote.origin.pushurl", join(world.root, "elsewhere.git"));
    await dev.put(REF_B, fakeValue());
    await dev.sync.syncNow();
    expect((await dev.gate.recheck()).mode).toBe("stopped");
    expect(dev.sync.state()).toMatchObject({ status: "pending", problem: "auth" });

    await dev.git("config", "--unset", "remote.origin.pushurl");
    const since = dev.calls.length;
    expect((await dev.gate.recheck()).mode).toBe("on");
    expect(dev.sync.state()).toMatchObject({ status: "pending", problem: null });
    expect(networkCalls(dev, since)).toEqual([]);

    await dev.git("config", "remote.origin.pushurl", join(world.root, "elsewhere.git"));
    expect((await dev.sync.syncNow()).problem).toBe("auth"); // the look before a push is as strict as before
    expect(dev.sync.state().problem).toBe("auth");
    expect(networkCalls(dev, since)).toEqual([]);
  });

  test("one address for each, equal: the sync goes on", async () => {
    const { dev } = await ready();
    await dev.git("config", "remote.origin.pushurl", world.bare);
    expect((await dev.sync.syncNow()).problem).toBeNull();
  });
});

describe("K2: the remote cannot turn on conversions", () => {
  test("a hostile .gitattributes from the remote changes nothing: text, ident, filter, eol and working-tree-encoding stay unset", async () => {
    const { dev } = await ready();
    const evil = await world.device("evil");
    await world.git(evil.dir, "pull", "--quiet", "origin", "vault");
    // *.json, not *: with * the attacker's own git would convert the attributes file itself
    writeFileSync(join(evil.dir, ".gitattributes"), "*.json text eol=crlf ident filter=evil working-tree-encoding=UTF-16\n");
    await world.git(evil.dir, "add", "--force", ".gitattributes"); // only this file: the records stay as they are
    await world.git(evil.dir, "commit", "--quiet", "-m", "attributes");
    await world.git(evil.dir, "push", "--quiet", "origin", "vault:refs/heads/vault");
    await dev.sync.syncNow();
    const out = await dev.git("check-attr", "text", "ident", "filter", "eol", "working-tree-encoding", "--", `records/${"a".repeat(64)}.json`);
    for (const attr of ["text", "ident", "filter", "eol", "working-tree-encoding"]) expect(out).toContain(`${attr}: unset`);
  });

  test("every run puts the attributes in .git/info/attributes too, which outranks any file from the remote", async () => {
    const { dev } = await ready();
    const info = join(dev.dir, ".git", "info", "attributes");
    expect(await Bun.file(info).text()).toBe(VAULT_ATTRIBUTES);
    writeFileSync(info, "* text eol=crlf\n");
    await dev.put(REF_B, fakeValue());
    await dev.sync.syncNow();
    expect(await Bun.file(info).text()).toBe(VAULT_ATTRIBUTES);
  });

  test("the attributes the product writes switch all four off", () => {
    for (const attr of ["text", "ident", "filter", "eol", "working-tree-encoding"]) expect(VAULT_ATTRIBUTES).toContain(`-${attr}`);
  });
});

// Moved from test/sync-app.test.ts: src/setup.ts still uses both until S08-2.
describe("sameRepo", () => {
  test("one repository written in the usual ways is the same", () => {
    const urls = ["https://github.com/Me/keyref.git", "https://github.com/me/keyref", "git@github.com:me/keyref.git", "ssh://git@github.com/me/keyref.git", "https://github.com/me/keyref/"];
    for (const a of urls) for (const b of urls) expect(sameRepo(a, b)).toBe(true);
  });

  test("another owner, another name, another host, or a form nobody can name is not the same", () => {
    expect(sameRepo("https://github.com/me/keyref.git", "https://github.com/me/other.git")).toBe(false);
    expect(sameRepo("https://github.com/me/keyref.git", "https://github.com/you/keyref.git")).toBe(false);
    expect(sameRepo("https://github.com/me/keyref.git", "https://git.example.com/me/keyref.git")).toBe(false);
    expect(sameRepo("https://user:pw@host/x", "https://user:pw@host/x")).toBe(false); // credentials in a URL: never trusted
    expect(sameRepo("", "")).toBe(false);
    expect(sameRepo("https://tok@github.com/me/keyref/", "https://github.com/me/keyref")).toBe(false); // K1: a token in the address, either side
    expect(sameRepo("https://github.com/me/keyref", "https://tok@github.com/me/keyref/")).toBe(false);
  });
});
