// Plan task 10, fourth rework (D82): the five low findings of the security review on the sync recovery code. Links in .git and
// records/ are never followed or committed, stray files in sync-kept/ are left alone, system tools come from their
// fixed paths, and a vault without records still commits vault.json and .gitattributes.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRunGit, treeKillArgv } from "../src/git-tools";
import { runTool, systemToolPath } from "../src/platform";
import { VAULT_ATTRIBUTES } from "../src/sync";
import { clearStaleLocks, gitRunsIn } from "../src/sync-recover";
import { fakeValue, makeWorld, REF_A, REF_B, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes (D67)
const posixOnly = process.platform === "win32" ? test.skip : test; // links need extra rights on Windows
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

const STALE = (Date.now() - 10 * 60_000) / 1000; // ten minutes ago, in seconds for utimes
const values = (m: Map<string, { value: string }>): Record<string, string> => Object.fromEntries([...m].map(([k, v]) => [k, v.value]));
const commitCount = async (): Promise<number> => Number((await world.git(world.bare, "rev-list", "--count", "vault")).trim());
const remoteEntry = async (path: string): Promise<string> => (await world.git(world.bare, "ls-tree", "vault", "--", path)).trim();

function staleFile(path: string, text = ""): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, STALE, STALE);
}

describe("lock cleanup does not follow links (M1)", () => {
  posixOnly("a link under .git/refs to another folder: the stale lock out there stays", async () => {
    const dir = join(world.root, "m1");
    const victim = join(world.root, "outside", "victim.lock");
    staleFile(victim, "keep me");
    mkdirSync(join(dir, ".git", "refs"), { recursive: true });
    symlinkSync(join(world.root, "outside"), join(dir, ".git", "refs", "link"));
    staleFile(join(dir, ".git", "index.lock"));
    expect(await clearStaleLocks(dir)).toBe(true);
    expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });

  posixOnly(".git/refs itself a link: nothing outside .git is removed", async () => {
    const dir = join(world.root, "m1");
    const victim = join(world.root, "outside", "heads", "main.lock");
    staleFile(victim, "keep me");
    mkdirSync(join(dir, ".git"), { recursive: true });
    symlinkSync(join(world.root, "outside"), join(dir, ".git", "refs"));
    await clearStaleLocks(dir);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });

  posixOnly("a lock name that is a link is not a lock file: it is not removed", async () => {
    const dir = join(world.root, "m1");
    staleFile(join(world.root, "outside", "target"), "keep me");
    mkdirSync(join(dir, ".git"), { recursive: true });
    symlinkSync(join(world.root, "outside", "target"), join(dir, ".git", "HEAD.lock"));
    await clearStaleLocks(dir);
    expect(existsSync(join(dir, ".git", "HEAD.lock"))).toBe(true);
    expect(readFileSync(join(world.root, "outside", "target"), "utf8")).toBe("keep me");
  });
});

describe("files in sync-kept/ that are not kept folders (M2)", () => {
  test(".DS_Store, desktop.ini and Thumbs.db are skipped and stay", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, fakeValue());
    const kept = join(world.root, "d0", "sync-kept");
    const strays = [".DS_Store", "desktop.ini", "Thumbs.db"].map((n) => join(kept, n));
    for (const stray of strays) staleFile(stray, "x");
    for (let i = 0; i < 2; i++) expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    for (const stray of strays) expect(readFileSync(stray, "utf8")).toBe("x");
  });
});

describe("ps and PowerShell come from fixed paths, not PATH (M3)", () => {
  test("ps has a fixed path off Windows", () => {
    expect(systemToolPath("ps", "darwin")).toBe("/bin/ps");
    expect(systemToolPath("ps", "linux")).toBe("/bin/ps");
  });

  posixOnly("a ps planted early on PATH is not run", async () => {
    const dir = join(world.root, "m3");
    const bin = join(world.root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ps"), `#!/bin/sh\necho "git -C ${dir} status"\n`);
    chmodSync(join(bin, "ps"), 0o755);
    // A child process: Bun looks names up on the PATH it started with, so the planted one must be there from the start.
    const script = `import { gitRunsIn } from ${JSON.stringify(join(import.meta.dir, "..", "src", "sync-recover.ts"))}; console.log(await gitRunsIn(${JSON.stringify(dir)}));`;
    const child = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    expect(out.trim()).toBe("false"); // the planted one would say a git runs there
  });
});

describe("a known name that is not a plain file (M4)", () => {
  const recordName = async (d: Device): Promise<string> => (await d.git("ls-files", "records")).trim();

  posixOnly("a record that became a link: left out, the remote keeps the record, other records still go, corrupt shows", async () => {
    const a = await world.device("d0");
    const b = await world.device("d1");
    const [va, vb] = [fakeValue(), fakeValue()];
    await a.put(REF_A, va);
    await a.sync.syncNow();
    const name = await recordName(a);
    const before = await remoteEntry(name);
    const saved = readFileSync(join(a.dir, name));
    rmSync(join(a.dir, name));
    writeFileSync(join(world.root, "target.txt"), "outside");
    symlinkSync(join(world.root, "target.txt"), join(a.dir, name));
    await a.put(REF_B, vb);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: "corrupt" });
    expect(await remoteEntry(name)).toBe(before); // a 100644 blob as before: not a link, not deleted
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(values(await b.secrets())).toEqual({ [REF_A]: va, [REF_B]: vb });
    const count = await commitCount();
    expect(await a.sync.syncNow()).toMatchObject({ problem: "corrupt" });
    expect(await commitCount()).toBe(count); // left out quietly: no commit per run
    rmSync(join(a.dir, name));
    writeFileSync(join(a.dir, name), saved);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
  });

  test("a record that became a folder: not deleted on the remote, nothing inside it goes", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, fakeValue());
    await a.sync.syncNow();
    const name = await recordName(a);
    const before = await remoteEntry(name);
    rmSync(join(a.dir, name));
    mkdirSync(join(a.dir, name));
    writeFileSync(join(a.dir, name, "inside.txt"), "x");
    await a.put(REF_B, fakeValue());
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: "corrupt" });
    expect(await remoteEntry(name)).toBe(before);
    expect(await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault")).not.toContain("inside.txt");
    expect((await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault", "records")).trim().split("\n")).toHaveLength(2);
  });
});

describe("a vault without records (M5)", () => {
  test("a change of vault.json is committed and sent", async () => {
    const a = await world.device("d0");
    await a.sync.syncNow();
    const path = join(a.dir, "vault.json");
    writeFileSync(path, `${readFileSync(path, "utf8")}\n`);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await world.git(world.bare, "show", "vault:vault.json")).toBe(readFileSync(path, "utf8"));
  });

  test("an older .gitattributes on the branch is replaced, on a fresh clone and on a device that merges it", async () => {
    const a = await world.device("d0");
    const raw = join(world.root, "raw");
    await world.git(world.root, "clone", "--quiet", "--branch", "vault", world.bare, raw);
    writeFileSync(join(raw, ".gitattributes"), "* -text\n");
    await world.git(raw, "commit", "--quiet", "-am", "older");
    await world.git(raw, "push", "--quiet", "origin", "vault:refs/heads/vault");
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null }); // merges the older file
    expect(await world.git(world.bare, "show", "vault:.gitattributes")).toBe(VAULT_ATTRIBUTES);
    await world.git(raw, "pull", "--quiet", "origin", "vault");
    writeFileSync(join(raw, ".gitattributes"), "* -text\n");
    await world.git(raw, "commit", "--quiet", "-am", "older again");
    await world.git(raw, "push", "--quiet", "origin", "vault:refs/heads/vault");
    const b = await world.device("d1"); // clones the older file: its own commit has to replace it
    expect(await b.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(await world.git(world.bare, "show", "vault:.gitattributes")).toBe(VAULT_ATTRIBUTES);
  });
});

// Command lines of running processes that hold `text` (the test's own unique address): a check, nothing is ended.
async function processesWith(text: string): Promise<string[]> {
  const r =
    process.platform === "win32"
      ? await runTool("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"])
      : await runTool("ps", ["-A", "-ww", "-o", "args="]);
  expect(r.code).toBe(0);
  return r.stdout.split(/\r?\n/).filter((line) => line.includes(text));
}

describe("a git ended at its time limit ends with everything it started (D86)", () => {
  test("on Windows the tree of our pid is ended with System32's taskkill; elsewhere git ends its own children", () => {
    const root = process.env.SystemRoot && /^[A-Za-z]:\\[^\\]/.test(process.env.SystemRoot) ? process.env.SystemRoot : "C:\\Windows";
    expect(treeKillArgv(4242, "win32")).toEqual([`${root}\\System32\\taskkill.exe`, "/PID", "4242", "/T", "/F"]);
    expect(treeKillArgv(4242, "darwin")).toBeNull();
    expect(treeKillArgv(4242, "linux")).toBeNull();
  });

  test("a fetch from a server that never answers: no git is left, the folder is free, the next sync goes through", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, fakeValue());
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {} } }); // accepts, never answers
    const url = `http://127.0.0.1:${server.port}/d86-${fakeValue()}/vault.git`;
    const short = createRunGit({ env: { HOME: join(world.root, "home-d86"), PATH: process.env.PATH }, timeoutMs: 2_000 });
    try {
      // Only the fetch goes to the silent server; the address checks before it still see the real remote.
      a.hook.current = (args, cwd) => (args[0] === "fetch" ? short(args.map((arg) => (arg === "origin" ? url : arg)), { cwd }) : Promise.resolve(null));
      expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "offline" });
      expect(a.calls.filter((c) => c.args[0] === "fetch").at(-1)?.result.code).toBe(124); // ended at the limit, not refused
      expect(await processesWith(url)).toEqual([]); // git, git remote-http(s) and the launcher on Windows
      expect(await gitRunsIn(a.dir)).toBe(false);
    } finally {
      a.hook.current = null;
      server.stop(true);
    }
    await a.put(REF_B, fakeValue());
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
  });

  posixOnly("where taskkill cannot run, the time limit still ends the git with a kill", async () => {
    const dir = join(world.root, "d86");
    mkdirSync(dir, { recursive: true });
    await world.git(dir, "init", "--quiet");
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {} } });
    const url = `http://127.0.0.1:${server.port}/d86-${fakeValue()}/vault.git`;
    try {
      // Told it is Windows on a machine with no C:\Windows\System32\taskkill.exe: the tree kill cannot start.
      const git = createRunGit({ env: { HOME: join(world.root, "home-d86"), PATH: process.env.PATH }, timeoutMs: 1_500, platform: "win32" });
      const started = Date.now();
      expect((await git(["fetch", url], { cwd: dir })).code).toBe(124);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      server.stop(true);
    }
  });
});

describe("low findings of the second verification (D92)", () => {
  test("pushes the remote keeps refusing (a lock left on its side) show stuck from the second refused run, not before", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, fakeValue());
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    const lock = join(world.bare, "refs", "heads", "vault.lock");
    writeFileSync(lock, ""); // the server side's own lock: every push is refused
    try {
      await a.put(REF_B, fakeValue());
      expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: null }); // one refused run may be a race
      expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
    } finally {
      rmSync(lock, { force: true });
    }
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    writeFileSync(lock, ""); // a success starts the count again
    try {
      await a.put(REF_A, fakeValue());
      expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: null });
    } finally {
      rmSync(lock, { force: true });
    }
  });

  test("a push refused once, as in a race with another device, shows nothing", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, fakeValue());
    let refused = 0;
    a.hook.current = async (args) => (args[0] === "push" && refused++ === 0 ? { code: 1, stdout: "", stderr: " ! [rejected] vault -> vault (fetch first)" } : null);
    expect(await a.sync.syncNow()).toMatchObject({ status: "synced", problem: null });
    expect(refused).toBe(2);
  });

  test("an unexpected error inside a run is shown as stuck, not offline (M22)", async () => {
    const a = await world.device("d0");
    await a.put(REF_A, fakeValue());
    a.hook.current = async (args) => {
      if (args[0] === "status") throw new Error("not a git failure");
      return null;
    };
    expect(await a.sync.syncNow()).toMatchObject({ status: "pending", problem: "stuck" });
  });

  test("a process list that cannot be read says unknown, never no git (M30)", async () => {
    const dir = join(world.root, "m30");
    const listing = (code: number) => async () => ({ code, stdout: `git -C ${dir} fetch\n`, stderr: "" });
    expect(await gitRunsIn(dir, listing(1))).toBeNull();
    expect(await gitRunsIn(dir, listing(0))).toBe(true);
    expect(await gitRunsIn(dir, async () => ({ code: 0, stdout: "git -C /elsewhere fetch\n", stderr: "" }))).toBe(false);
  });
});
