// The compiled keyref program, end to end in a temporary HOME and a temporary keyref data folder: init (with the daemon started by
// the program itself and approved on the screen's routes), a second init, mcp over stdio, and both hooks. Nothing outside the
// temporary folders is read or written, no browser is opened (KEYREF_NO_BROWSER), and every secret value here is made at run time.
//
// Every step has its own short limit and a failure names the step and carries what the program printed (secrets masked), so a
// hang on a machine that is not ours shows its cause instead of a bare timeout (r6, D79).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { randomBytes } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExe } from "../src/install-build";
import { WEB_PORT } from "../src/protocol";
import { PASSWORD, fakeValue, makeFixture, type Fixture } from "./helpers/core-fixture";
import { removeDir } from "./helpers/remove-dir";
import { listenerPid, screenSource } from "./helpers/port-source";

const repoRoot = join(import.meta.dir, "..");
// D146: with the app already on this computer on the screen port, the program is built from a copy with another port.
const source = await screenSource(repoRoot);
const base = `http://127.0.0.1:${source.port}`;
const RUN_LIMIT_MS = 40_000; // one run of the program
const FETCH_LIMIT_MS = 10_000; // one request to the screen
const APPROVAL_WAIT_MS = 30_000;

let root = "";
let exe = "";
let data = "";
let fakeHome = "";
let project = "";
let fx: Fixture & { dispose(): void };
const running = new Set<Bun.Subprocess>();

const childEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: fakeHome,
  USERPROFILE: fakeHome,
  LOCALAPPDATA: join(fakeHome, "local"),
  APPDATA: join(fakeHome, "roaming"),
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  KEYREF_HOME: data,
  KEYREF_NO_BROWSER: "1", // the daemon would otherwise open a real browser on this computer
});

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "kr-exe-"));
  data = join(root, "data");
  fakeHome = join(root, "home");
  project = join(root, "project");
  for (const dir of [data, join(data, "vault"), fakeHome, join(fakeHome, "local"), join(fakeHome, "roaming"), project]) mkdirSync(dir, { recursive: true });
  fx = await makeFixture();
  copyFileSync(fx.deviceJson, join(data, "device.json"));
  exe = join(root, "bin", process.platform === "win32" ? "keyref.exe" : "keyref");
  await buildExe(source.root, exe); // src/install-build.ts: the compile runs in its own temp folder, so no *.bun-build lands in the repository
  if (process.platform === "darwin") {
    for (const args of [["--remove-signature"], ["--force", "--sign", "-"]]) {
      expect(await Bun.spawn(["codesign", ...args, exe], { stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
    }
  }
  expect(statSync(exe).size).toBeGreaterThan(1_000_000);
}, 180_000);

async function gone(pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(50);
  }
}

afterAll(async () => {
  for (const p of running) {
    p.kill("SIGKILL");
    await p.exited;
  }
  try {
    const pid = (JSON.parse(readFileSync(join(data, "daemon.lock"), "utf8")) as { pid: number }).pid;
    process.kill(pid, "SIGKILL"); // only the daemon this test's program started
    await gone(pid);
  } catch {
    // no daemon was started
  }
  try {
    await removeDir(root);
  } catch (err) {
    // CI log: what may still hold the folder (names only, no values)
    console.log(`[cli-exe] could not remove ${root}: ${(err as Error).message}\nleft: ${walk(root).slice(0, 60).join(", ")}\nstill running: ${[...running].map((p) => p.pid).join(", ") || "none"}`);
    throw err;
  } finally {
    await source.remove();
    fx?.dispose();
  }
});

// Every path under a folder, relative, with `/`; at most 500 (names only).
function walk(dir: string, rel = ""): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(join(dir, rel));
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    const path = rel === "" ? name : `${rel}/${name}`;
    out.push(path);
    if (out.length >= 500) break;
    if (lstatSync(join(dir, path)).isDirectory()) out.push(...walk(dir, path));
  }
  return out.slice(0, 500);
}

const SENSITIVE_NAME_RE = /keyref|\.claude|\.env|\.mcp|agents\.md|krt_|token/i;

// A project init must not touch HOME. On Windows the PowerShell the daemon runs for its folder check makes
// %USERPROFILE%\AppData there (it expands the profile folder from USERPROFILE): that folder is allowed, but nothing in it may
// be ours (by name) or hold a secret (by content).
function assertHomeClean(secrets: string[]): void {
  const entries = walk(fakeHome);
  if (process.platform === "win32") console.log(`[cli-exe] HOME entries: ${entries.join(", ")}`);
  const top = readdirSync(fakeHome).sort();
  if (process.platform !== "win32") {
    expect(entries).toEqual(["local", "roaming"]);
    return;
  }
  expect(top.filter((n) => !["AppData", "local", "roaming"].includes(n))).toEqual([]);
  expect(entries.filter((p) => SENSITIVE_NAME_RE.test(p))).toEqual([]);
  for (const path of entries) {
    const full = join(fakeHome, path);
    const st = lstatSync(full);
    if (!st.isFile() || st.size > 1024 * 1024) continue;
    const text = readFileSync(full).toString("latin1");
    for (const secret of secrets) expect({ path, holdsSecret: text.includes(secret) }).toEqual({ path, holdsSecret: false });
  }
}

// What a failure may show: no token, access key, password or key value.
function mask(text: string): string {
  let out = text.replaceAll(PASSWORD, "<password>").replace(/krt_[A-Za-z0-9_-]{8,}/g, "krt_<token>").replace(/gh[pousr]_[A-Za-z0-9]{8,}/g, "ghp_<key>");
  try {
    const key = readFileSync(join(data, "web-access.key"), "utf8").trim();
    if (key !== "") out = out.replaceAll(key, "<access key>");
  } catch {
    // no key yet
  }
  return out.slice(0, 1500);
}

type Ran = { code: number; out: string; err: string; timedOut: boolean };
type Live = { done: Promise<Ran>; settled(): boolean };

function startExe(args: string[], cwd: string, stdin?: string): Live {
  const p = Bun.spawn([exe, ...args], { cwd, env: childEnv(), stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  running.add(p);
  if (stdin !== undefined) {
    const sink = p.stdin as unknown as { write(text: string): number; end(): unknown };
    sink.write(stdin);
    void sink.end(); // the program reads until the end of its input
  }
  let timedOut = false;
  let finished = false;
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill("SIGKILL");
  }, RUN_LIMIT_MS);
  const done = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => {
    clearTimeout(timer);
    running.delete(p);
    finished = true;
    return { code, out, err, timedOut };
  });
  return { done, settled: () => finished };
}
const runExe = (args: string[], cwd: string, stdin?: string): Promise<Ran> => startExe(args, cwd, stdin).done;

async function report(): Promise<string> {
  const lines: string[] = [];
  try {
    const status = await runExe(["status"], project);
    lines.push(`status: exit ${status.code}${status.timedOut ? " (timed out)" : ""} out=${JSON.stringify(mask(status.out))} err=${JSON.stringify(mask(status.err))}`);
  } catch (err) {
    lines.push(`status: ${String(err)}`);
  }
  try {
    lines.push(`data folder: ${readdirSync(data).join(", ")}`);
    lines.push(`project folder: ${readdirSync(project).join(", ")}`);
    lines.push(`daemon.lock: ${mask(readFileSync(join(data, "daemon.lock"), "utf8"))}`);
  } catch {
    lines.push("(no daemon.lock)");
  }
  return lines.join("\n");
}

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw new Error(`step "${name}" failed: ${mask(err instanceof Error ? err.message : String(err))}\n${await report()}`);
  }
}

function ranText(name: string, r: Ran): string {
  return `${name}: exit ${r.code}${r.timedOut ? " (timed out)" : ""} out=${JSON.stringify(mask(r.out))} err=${JSON.stringify(mask(r.err))}`;
}

const screen = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(FETCH_LIMIT_MS) });

// The program must already have started the daemon (keyref status does that): a vault that is still locked refuses init at once.
async function unlockOnScreen(): Promise<Record<string, string>> {
  const key = readFileSync(join(data, "web-access.key"), "utf8");
  const headers = { "x-keyref-web-key": key, origin: base, "content-type": "application/json" };
  const login = await screen("/web/session", { method: "POST", headers, body: JSON.stringify({ password: PASSWORD }) });
  if (login.status !== 200) throw new Error(`login answered ${login.status}`);
  return { ...headers, authorization: `Bearer ${((await login.json()) as { session: string }).session}` };
}

// Approves the first pending init request; stops with the reason when the program ended before one appeared.
async function approveInit(auth: Record<string, string>, init: Live): Promise<void> {
  const deadline = Date.now() + APPROVAL_WAIT_MS;
  while (Date.now() < deadline) {
    if (init.settled()) throw new Error(ranText("init ended before an approval was asked", await init.done));
    const listed = await screen("/web/approvals", { headers: auth });
    if (!listed.ok) throw new Error(`the approval list answered ${listed.status}`);
    const list = (await listed.json()) as { items: { id: string; kind: string }[] };
    const pending = list.items.find((a) => a.kind === "init");
    if (pending) {
      const done = await screen(`/web/approvals/${pending.id}`, { method: "POST", headers: auth, body: JSON.stringify({ password: PASSWORD, decision: "approve" }) });
      if (done.status !== 200) throw new Error(`the approval answered ${done.status}`);
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(`no init approval appeared within ${APPROVAL_WAIT_MS} ms`);
}

describe("the compiled keyref program", () => {
  test("init (daemon started by the program) → init again → mcp → hooks", async () => {

    // ---- the program starts the daemon; it is unlocked on the screen before init asks anything of it ----
    const auth = await step("start the daemon and unlock it", async () => {
      const status = await runExe(["status"], project);
      if (status.code !== 0 || !status.out.includes(`web: ${base}`)) throw new Error(ranText("keyref status", status));
      return unlockOnScreen();
    });

    // ---- init: the approval is given on the screen's routes ----
    const first = await step("init", async () => {
      const init = startExe(["init"], project);
      await approveInit(auth, init);
      const ran = await init.done;
      if (ran.code !== 0) throw new Error(ranText("init", ran));
      return ran;
    });
    expect(first.out).toContain("keyref init:");
    expect(first.out).toContain("changed:");
    const token = /^KEYREF_TOKEN=(krt_\S+)$/m.exec(readFileSync(join(project, ".env"), "utf8"))?.[1] ?? "";
    expect(token).toMatch(/^krt_[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers.keyref).toEqual({ command: "keyref", args: ["mcp"] });
    expect(JSON.parse(readFileSync(join(project, ".claude", "settings.json"), "utf8")).hooks.Stop).toHaveLength(1);
    expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toContain("vault_store");
    const webKey = readFileSync(join(data, "web-access.key"), "utf8").trim();
    assertHomeClean([token, webKey, PASSWORD]);
    expect(first.err).not.toContain(token);

    await step("init again, usage", async () => {
      const again = await runExe(["init"], project); // nothing to approve this time
      if (again.code !== 0 || !again.out.includes("already connected: nothing changed")) throw new Error(ranText("second init", again));
      const usage = await runExe(["init", "--nope"], project);
      if (usage.code !== 2) throw new Error(ranText("init --nope", usage));
    });

    // ---- mcp: JSON-RPC and nothing else on stdout ----
    await step("mcp: stdout is JSON-RPC only", async () => {
      const rpc = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ];
      const raw = await runExe(["mcp"], project, `${rpc.map((m) => JSON.stringify(m)).join("\n")}\n`);
      if (raw.code !== 0) throw new Error(ranText("mcp", raw));
      const lines = raw.out.split(/\r?\n/).filter((l) => l !== "");
      if (lines.length < 2) throw new Error(ranText("mcp answered too little", raw));
      for (const line of lines) if (JSON.parse(line).jsonrpc !== "2.0") throw new Error(ranText("mcp wrote something that is not JSON-RPC", raw));
      if (!raw.out.includes("vault_store")) throw new Error(ranText("mcp listed no vault_store", raw));
    });

    let storedValue = "";
    await step("mcp: store and search through a client", async () => {
      const client = new Client({ name: "e2e", version: "0" });
      await client.connect(new StdioClientTransport({ command: exe, args: ["mcp"], cwd: project, env: childEnv(), stderr: "pipe" }));
      try {
        const names = (await client.listTools()).tools.map((t) => t.name).sort();
        expect(names).toEqual(["vault_register", "vault_request_input", "vault_scan_file", "vault_search", "vault_store", "vault_use"]);
        const value = fakeValue();
        storedValue = value;
        const stored = await client.callTool({ name: "vault_store", arguments: { value, service: "e2e", name: "exe-key", description: "compiled program test" } });
        const text = (stored.content as { text: string }[]).map((c) => c.text).join("\n");
        expect(stored.isError).not.toBe(true);
        expect(JSON.parse(text)).toMatchObject({ ref: "keyref://e2e/exe-key?mcp=keyref" });
        expect(text).not.toContain(value);
        const found = await client.callTool({ name: "vault_search", arguments: { query: "exe-key" } });
        expect(JSON.stringify(found)).toContain("keyref://e2e/exe-key?mcp=keyref");
        expect(JSON.stringify(found)).not.toContain(value);
      } finally {
        await client.close();
      }
    });

    // ---- hooks ----
    await step("hooks", async () => {
      const key = `ghp_${randomBytes(27).toString("base64url").replace(/[^A-Za-z0-9]/g, "a").slice(0, 36).padEnd(36, "q")}`;
      const write = (content: string): string => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(project, "config.ts"), content } });
      const denied = await runExe(["hook", "pre-write"], project, write(`export const t = "${key}";\n`));
      expect(denied.code).toBe(0);
      expect(JSON.parse(denied.out).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(denied.out + denied.err).not.toContain(key);
      const allowed = await runExe(["hook", "pre-write"], project, write("export const n = 1;\n"));
      expect({ code: allowed.code, out: allowed.out, err: allowed.err }).toEqual({ code: 0, out: "", err: "" });
      const stop = await runExe(["hook", "stop"], project, JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: "I can't store your API key.", transcript_path: null }));
      expect({ code: stop.code, out: stop.out, err: stop.err }).toEqual({ code: 0, out: "", err: "" });
      const bad = await runExe(["hook", "nonsense"], project, "{}");
      expect(bad.code).toBe(1);
      expect(bad.out).toBe("");
      expect(bad.err).toContain("usage");
    });

    assertHomeClean([token, webKey, PASSWORD, storedValue]); // after mcp and the hooks too
    // the app already on this computer (when it held the port) is the same process after the run
    if (source.holderPid !== "") expect(listenerPid(WEB_PORT)).toBe(source.holderPid);
  }, 150_000);
});
