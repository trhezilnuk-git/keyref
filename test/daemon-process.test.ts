// Real processes: the cooperative lock, crash recovery and the compiled binary (R19).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "../src/client";
import { deriveKeys, generateInitialKey } from "../src/crypto";
import { buildExe } from "../src/install-build";
import { readAll, writeRecord } from "../src/store";
import type { Secret } from "../src/types";
import { fakeValue } from "./helpers/core-fixture";
import { writeFakeGh } from "./helpers/fake-gh-bin";
import { removeDir } from "./helpers/remove-dir";
import { WEB_PORT } from "../src/protocol";
import { listenerPid, screenSource } from "./helpers/port-source";

const repoRoot = join(import.meta.dir, "..");
const savedHome = process.env.KEYREF_HOME;
let home = "";
const spawned: Bun.Subprocess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kr-p-"));
  process.env.KEYREF_HOME = home;
});

function lockPid(): number | null {
  try {
    return (JSON.parse(readFileSync(join(home, "daemon.lock"), "utf8")) as { pid: number }).pid;
  } catch {
    return null;
  }
}

// process.kill(pid, 0) fails as soon as the exit code is set; Windows closes the dead process's handles
// (its cwd among them) up to ~150 ms later, so removeDir below also retries.
async function waitUntilGone(pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`process ${pid} did not exit`);
}

afterEach(async () => {
  const pid = lockPid();
  if (pid !== null && pid !== process.pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
    await waitUntilGone(pid);
  }
  for (const p of spawned.splice(0)) {
    p.kill("SIGKILL");
    await p.exited;
    await waitUntilGone(p.pid);
  }
  await removeDir(home);
  if (savedHome === undefined) delete process.env.KEYREF_HOME;
  else process.env.KEYREF_HOME = savedHome;
});

const childEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
  KEYREF_HOME: home,
});

function spawnKeyref(cmd: string[]): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  const p = Bun.spawn(cmd, { cwd: repoRoot, env: childEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  spawned.push(p);
  return p;
}

async function until<T>(fn: () => Promise<T | null | false> | T | null | false, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const statusOnce = () =>
  call("/v1/status", {}, undefined, { autostart: false }).catch(() => null);

const sampleSecret = (): Secret => ({
  ref: "keyref://svc/proc?mcp=keyref",
  value: fakeValue(),
  envName: null,
  service: "svc",
  description: "d",
  exposed: false,
  deleted: false,
  createdAt: "2026-12-25T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
  deviceId: "dev-test",
  conflicts: [],
});

describe("two real daemons started together", () => {
  test("only one listens, the other exits quietly, nobody crashes", async () => {
    const a = spawnKeyref([process.execPath, "src/cli.ts", "daemon"]);
    const b = spawnKeyref([process.execPath, "src/cli.ts", "daemon"]);
    const status = await until(statusOnce, 15_000);
    const exited = await Promise.race([a.exited.then((c) => ({ who: "a", code: c })), b.exited.then((c) => ({ who: "b", code: c }))]);
    expect(exited.code).toBe(0); // the loser: conflict is not an error
    const survivor = exited.who === "a" ? b : a;
    expect(survivor.killed).toBe(false);
    expect(lockPid()).toBe(survivor.pid);
    expect(JSON.parse(readFileSync(join(home, "daemon.lock"), "utf8")).nonce).toBe(status.instance);
    survivor.kill("SIGKILL");
    await survivor.exited;
    const text = (await new Response(a.stderr).text()) + (await new Response(b.stderr).text());
    expect(text.toLowerCase()).not.toContain("panic");
    expect(text).not.toContain("Segmentation");
  }, 40_000);
});

describe("crash recovery", () => {
  test("a killed daemon leaves its lock; the next start cleans it and the data is unchanged", async () => {
    const initial = generateInitialKey();
    const vaultId = "0123456789abcdef0123456789abcdef";
    const keys = deriveKeys(initial, vaultId);
    const vault = join(home, "vault");
    const { id } = await writeRecord(vault, sampleSecret(), keys);
    const recordPath = join(vault, "records", `${id}.json`);
    const before = readFileSync(recordPath, "utf8");

    const first = spawnKeyref([process.execPath, "src/cli.ts", "daemon"]);
    const status1 = await until(statusOnce, 15_000);
    first.kill("SIGKILL");
    await first.exited;
    expect(existsSync(join(home, "daemon.lock"))).toBe(true); // a crash leaves the lock behind

    const second = spawnKeyref([process.execPath, "src/cli.ts", "daemon"]);
    const status2 = await until(async () => {
      const s = await statusOnce();
      return s !== null && s.instance !== status1.instance ? s : null;
    }, 20_000);
    expect(status2.instance).not.toBe(status1.instance);
    expect(lockPid()).toBe(second.pid);
    expect(readFileSync(recordPath, "utf8")).toBe(before);
    const { secrets, errors } = await readAll(vault, keys);
    expect(errors).toEqual([]);
    expect(secrets.length).toBe(1);
    second.kill("SIGKILL");
    await second.exited;
  }, 60_000);

  test("SIGTERM shuts the daemon down cleanly and removes its lock", async () => {
    if (process.platform === "win32") return; // Windows has no graceful SIGTERM for child processes
    const d = spawnKeyref([process.execPath, "src/cli.ts", "daemon"]);
    await until(statusOnce, 15_000);
    d.kill("SIGTERM");
    expect(await d.exited).toBe(0);
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
  }, 30_000);
});

// D146: with the app already on this computer on the screen port, the executable is built from a copy with another port.
const source = await screenSource(repoRoot);
afterAll(() => source.remove());

describe("compiled executable (R19)", () => {
  let dir = "";
  let exe = "";
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "kr-bin-"));
    exe = join(dir, process.platform === "win32" ? "keyref.exe" : "keyref");
    await buildExe(source.root, exe); // the build that is installed
    if (process.platform === "darwin") {
      for (const args of [["--remove-signature"], ["--force", "--sign", "-"]]) {
        const sign = Bun.spawn(["codesign", ...args, exe], { stdout: "ignore", stderr: "ignore" });
        expect(await sign.exited).toBe(0);
      }
    }
    expect(statSync(exe).size).toBeGreaterThan(1_000_000);
  }, 120_000);
  afterAll(() => removeDir(dir));

  test("daemon and status round trip, then status autostarts a daemon", async () => {
    const d = spawnKeyref([exe, "daemon"]);
    await until(statusOnce, 20_000);
    const status = Bun.spawn([exe, "status"], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
    expect(await status.exited).toBe(0);
    expect(await new Response(status.stdout).text()).toContain("state: setup-required");
    d.kill("SIGKILL");
    await d.exited;
    rmSync(join(home, "daemon.lock"), { force: true });

    const again = Bun.spawn([exe, "status"], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
    expect(await again.exited).toBe(0); // no daemon was running: the client started one
    expect(await new Response(again.stdout).text()).toContain("state: setup-required");
    expect(lockPid()).not.toBeNull();
  }, 60_000);

  test("the compiled daemon serves the screen: the UI files are inside the executable", async () => {
    const base = `http://127.0.0.1:${source.port}`;
    const d = spawnKeyref([exe, "daemon"]);
    await until(statusOnce, 20_000);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>keyref</title>");
    for (const asset of ["/assets/app.js", "/assets/app.css"]) expect((await fetch(`${base}${asset}`)).status).toBe(200);
    expect((await fetch(`${base}/web/state`)).status).toBe(403); // D55: no access key, no screen API
    const key = readFileSync(join(home, "web-access.key"), "utf8");
    expect(await (await fetch(`${base}/web/state`, { headers: { "x-keyref-web-key": key } })).json()).toEqual({ state: "setup-required", setup: "new" });
    const status = Bun.spawn([exe, "status"], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
    expect(await status.exited).toBe(0);
    const printed = await new Response(status.stdout).text();
    expect(printed).toContain(`web: ${base}`);
    expect(printed).not.toContain(key);
    d.kill("SIGKILL");
    await d.exited;
    rmSync(join(home, "daemon.lock"), { force: true });
    if (source.holderPid !== "") expect(listenerPid(WEB_PORT)).toBe(source.holderPid); // the app already on this computer is untouched
  }, 60_000);

  test("the compiled daemon answers a Host that cannot be read with the plain refusal, and logs nothing of it", async () => {
    const d = spawnKeyref([exe, "daemon"]);
    await until(statusOnce, 20_000);
    const answer = await new Promise<string>((resolve, reject) => {
      let data = "";
      const socket = net.connect(source.port, "127.0.0.1", () => socket.write("GET /web/state?q=asked HTTP/1.1\r\nHost: [bad\r\nConnection: close\r\n\r\n"));
      socket.setTimeout(10_000, () => socket.destroy(new Error("no answer")));
      socket.on("data", (chunk) => {
        data += chunk.toString("utf8");
        if (/content-length: (\d+)/i.test(data) && data.length >= data.indexOf("\r\n\r\n") + 4 + Number(/content-length: (\d+)/i.exec(data)?.[1])) socket.end(() => resolve(data));
      });
      socket.on("error", reject);
    });
    d.kill("SIGKILL");
    await d.exited;
    rmSync(join(home, "daemon.lock"), { force: true });
    expect(answer).toStartWith("HTTP/1.1 403 ");
    expect(answer.slice(answer.indexOf("\r\n\r\n") + 4)).toBe('{"error":{"code":"forbidden","message":"request is not from this page"}}');
    expect(await new Response(d.stderr).text()).not.toMatch(/asked|\[bad|TypeError/);
  }, 60_000);

  test("lazy imports are bundled: run is reachable and usage errors exit 2", async () => {
    const p = Bun.spawn([exe, "nonsense"], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(2);
    expect(await new Response(p.stderr).text()).toContain("usage: keyref");
  });
});


describe("setup through a real daemon process", () => {
  // The daemon runs the real git. The folder of an app and a gh that says yes to everything are there, as an older installer left
  // them: a setup without an address uses neither. HOME is a temporary folder, so the person's git configuration is not read.
  // With an address, through the built program: test/e2e.test.ts.
  test("a new vault is made on this computer and unlocked from the screen's routes, nothing is sent, and the key is not in the daemon's output", async () => {
    const root = mkdtempSync(join(tmpdir(), "kr-setup-e2e-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      await writeFakeGh(bin); // a script on POSIX, a compiled gh.exe on Windows (this test is the only one that sets a device up there)
      const fakeHome = join(root, "home");
      mkdirSync(fakeHome);
      const run = async (cwd: string, ...args: string[]): Promise<string> => {
        const p = Bun.spawn(["git", ...args], { cwd, env: { PATH: process.env.PATH ?? "", HOME: fakeHome }, stdout: "pipe", stderr: "pipe" });
        const out = await new Response(p.stdout).text();
        if ((await p.exited) !== 0) throw new Error(`git ${args[0]} failed: ${await new Response(p.stderr).text()}`);
        return out;
      };
      const bare = join(root, "remote.git");
      await run(root, "init", "--bare", "--quiet", "-b", "vault", bare);
      const app = join(root, "app");
      mkdirSync(app);
      await run(app, "init", "--quiet", "-b", "main");
      await run(app, "remote", "add", "origin", bare);
      mkdirSync(join(home, "app"));
      writeFileSync(join(home, "app", "checkout"), app);

      const d = Bun.spawn([process.execPath, "src/cli.ts", "daemon"], {
        cwd: source.root,
        env: { ...childEnv(), PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`, HOME: fakeHome },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      spawned.push(d);
      await until(statusOnce, 20_000);
      const base = `http://127.0.0.1:${source.port}`;
      const key = readFileSync(join(home, "web-access.key"), "utf8");
      const send = async (path: string, body: unknown): Promise<{ status: number; json: any }> => {
        const res = await fetch(`${base}${path}`, { method: "POST", headers: { "x-keyref-web-key": key, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json() };
      };
      const state = await (await fetch(`${base}/web/state`, { headers: { "x-keyref-web-key": key } })).json();
      expect(state).toEqual({ state: "setup-required", setup: "new" });
      const made = await send("/web/setup/new", {});
      expect(made.status).toBe(200);
      const password = "correct horse battery staple";
      const done = await send("/web/setup/new/confirm", { pendingId: made.json.pendingId, initialKey: made.json.initialKey, password, places: ["paper", "safe"] });
      expect(done.status).toBe(200);
      expect(existsSync(join(home, "device.json"))).toBe(true);
      expect((await run(join(home, "vault"), "rev-parse", "refs/heads/vault")).trim()).toMatch(/^[0-9a-f]{40}$/);
      expect(done.json.remote).toBeNull();
      expect([(await run(join(home, "vault"), "remote")).trim(), existsSync(join(home, "remote.json")), await run(bare, "for-each-ref")]).toEqual(["", false, ""]);
      expect((await call("/v1/status", {}, undefined, { autostart: false })).state).toBe("unlocked");
      d.kill("SIGKILL");
      await d.exited;
      const seen = (await new Response(d.stdout).text()) + (await new Response(d.stderr).text());
      expect(seen).not.toContain(made.json.initialKey);
      expect(seen).not.toContain(password);
      rmSync(join(home, "daemon.lock"), { force: true });
      if (source.holderPid !== "") expect(listenerPid(WEB_PORT)).toBe(source.holderPid); // the app already on this computer is untouched
    } finally {
      await removeDir(root);
    }
  }, 90_000);
});
