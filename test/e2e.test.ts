// End to end (plan, task 15): the compiled program, a real daemon, real git against a temporary bare repository, a second device, a
// new device, a reinstall and a leak search over everything that was said, written or committed. Nothing leaves this computer:
// the remote is a folder, `gh` is a stand-in program, HOME and every keyref folder are temporary, no browser is opened
// (KEYREF_NO_BROWSER), the autostart and PATH functions of the installer are replaced by recorders, and every secret is made here.
//
// The screen can only be served by one daemon of a computer (port 47653, design N2), so the devices take turns on it:
//   device A  the compiled program with its own daemon (screen on 47653), a project, hooks, the MCP server, `keyref run`
//   device B  a second daemon inside this test process (screen on a free port), same git remote, own data folder
//   device C  a new computer: starts from the clone and the initial key only, after A has ended
// The tests below run in this order and share the world; each one needs the one before it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { startDaemon, type DaemonHandle } from "../src/daemon";
import { formatInitialKey, parseInitialKey } from "../src/crypto";
import { install } from "../src/install";
import { buildExe } from "../src/install-build";
import { pidAliveNow, readLockInfo } from "../src/lock";
import { restrictAccess, secureDir } from "../src/platform";
import { WEB_PORT } from "../src/protocol";
import { createGateGit, createLocalGit, createRunGh } from "../src/git-tools";
import { createRepoGate } from "../src/repo-gate";
import { createDaemonSetup } from "../src/setup";
import { createDaemonSync } from "../src/sync";
import { startWeb } from "../src/web";
import { fakeValue } from "./helpers/core-fixture";
import { writeFakeGh } from "./helpers/fake-gh-bin";
import { describeHits, needlesOf, scanFolder, scanRepoHistory, findLeaks, watchProcessArgs, type Hit, type SecretInput } from "./helpers/leak-scan";
import { removeDir } from "./helpers/remove-dir";
import { timedFetch } from "./helpers/timed-fetch";
import { listenerPid, REPOS_ENV, screenSource } from "./helpers/port-source";
import { webPortBusy } from "./helpers/web-port";

const repoRoot = join(import.meta.dir, "..");
// D146: when the app already on this computer holds the screen port, the program under test is built from a temporary copy of
// the source in which only the port number differs (test/helpers/port-source.ts), and every check runs the same. The copy is always
// made here, because the repository of this test is in a folder and not on github.com.
const source = await screenSource(repoRoot, { folderRepos: true });
const busyPort = source.port !== WEB_PORT;
const realScreenPid = source.holderPid;
const screenPort = source.port;
const base = `http://127.0.0.1:${screenPort}`;
const RUN_LIMIT_MS = 60_000; // one run of the program
const REQUEST_LIMIT_MS = 30_000; // one request to a screen (a setup runs scrypt and git)
const APPROVAL_WAIT_MS = 30_000;
// Made at each run: test 5 looks for them in the arguments of every program on this computer.
const [PASSWORD, PASSWORD_B, PASSWORD_C] = ["first", "second", "third"].map((name) => `${name} ${randomBytes(12).toString("hex")}`) as [string, string, string];

// ---- the world ----
type Device = { name: string; data: string; home: string; app: string; tmp: string };
type Auth = Record<string, string>;

let root = "";
let exe = "";
let exeTwo = "";
let bin = "";
let bare = "";
const dataRepo = () => ({ address: bare, ownerId: 1001 }); // what the person types and says yes to; this build keeps its repositories in a folder
let projectBare = "";
let gitHome = "";
const devices = {} as Record<"A" | "B" | "C", Device>;
const running = new Set<Bun.Subprocess>();
const daemons = new Map<string, { proc: Bun.Subprocess<"ignore", "pipe", "pipe">; output: Promise<string> }>();
const saved: Record<string, string | undefined> = {};
const logs: Record<string, string> = {}; // the latest words of each daemon, for the message of a failed step
const secretValues: SecretInput[] = []; // everything that must never show up anywhere
const captured: { where: string; data: Buffer }[] = []; // everything the programs said
let argWatch: ReturnType<typeof watchProcessArgs> | null = null; // the command line of every program on the machine, from the start to the leak search
let inProcess: DaemonHandle | null = null;
let webB = "";
const originalStderrWrite = process.stderr.write.bind(process.stderr);

const record = (where: string, data: string | Uint8Array): void => void captured.push({ where, data: Buffer.from(data) });
const addSecret = (label: string, value: string | Buffer): string | Buffer => (secretValues.push({ label, value }), value);

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const fakeKey = (): string => `ghp_${randomBytes(30).toString("base64url").replace(/[^A-Za-z0-9]/g, "q").slice(0, 36).padEnd(36, "q")}`;

function envOf(dev: Device): Record<string, string> {
  return {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: dev.home,
    USERPROFILE: dev.home,
    LOCALAPPDATA: join(dev.home, "local"),
    APPDATA: join(dev.home, "roaming"),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    TEMP: dev.tmp, // the temp folder of each device is inside the test folder, so the leak search reads it
    TMP: dev.tmp,
    TMPDIR: dev.tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    KEYREF_HOME: dev.data,
    KEYREF_NO_BROWSER: "1",
    [REPOS_ENV]: `${root}/`,
  };
}

function makeDevice(name: Device["name"]): Device {
  const dir = join(root, name);
  const dev = { name, data: join(dir, "data"), home: join(dir, "home"), app: join(dir, "app"), tmp: join(dir, "tmp") };
  for (const d of [dev.data, join(dev.data, "app"), dev.home, dev.tmp, join(dev.home, "local"), join(dev.home, "roaming")]) mkdirSync(d, { recursive: true });
  return dev;
}

// Plain git for the world itself (the repositories the person would have): own HOME, own author.
async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "user.name=e2e", "-c", "user.email=e2e@example.test", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: gitHome, USERPROFILE: gitHome, GIT_CONFIG_NOSYSTEM: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${mask(err)}`);
  return out;
}

const gitBytes = async (args: readonly string[], cwd: string): Promise<Buffer> => {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: gitHome, USERPROFILE: gitHome, GIT_CONFIG_NOSYSTEM: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${mask(err)}`);
  return Buffer.from(out);
};

// What a failure may show: no value, password or key.
function mask(text: string): string {
  let out = text;
  for (const { label, value } of secretValues) {
    const plain = typeof value === "string" ? value : value.toString("hex");
    if (plain.length >= 6) out = out.replaceAll(plain, `<${label}>`);
  }
  return out.replace(/krt_[A-Za-z0-9_-]{8,}/g, "krt_<token>").slice(0, 1500);
}

async function until<T>(what: string, ms: number, probe: () => Promise<T | null | false | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const found = await probe();
      if (found) return found;
    } catch (err) {
      last = mask(err instanceof Error ? err.message : String(err));
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out after ${ms} ms waiting for ${what}${last === "" ? "" : `: ${last}`}`);
}

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const tails = Object.entries(logs).map(([dev, text]) => `daemon ${dev} said: ${JSON.stringify(mask(text).slice(-500))}`);
    throw new Error(`step "${name}" failed: ${mask(err instanceof Error ? err.message : String(err))}${tails.length === 0 ? "" : `\n${tails.join("\n")}`}`);
  }
}

// ---- running the program ----
type Ran = { code: number; out: string; err: string; timedOut: boolean };

async function runExe(dev: Device, args: string[], cwd: string, opts: { stdin?: string; program?: string } = {}): Promise<Ran> {
  const proc = Bun.spawn([opts.program ?? exe, ...args], { cwd, env: envOf(dev), stdin: opts.stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  running.add(proc);
  if (opts.stdin !== undefined) {
    const sink = proc.stdin as unknown as { write(text: string): number; end(): unknown };
    sink.write(opts.stdin);
    void sink.end();
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, RUN_LIMIT_MS);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  running.delete(proc);
  record(`exe ${dev.name} ${args[0] ?? ""} stdout`, out);
  record(`exe ${dev.name} ${args[0] ?? ""} stderr`, err);
  return { code, out, err, timedOut };
}

const said = (name: string, r: Ran): string => `${name}: exit ${r.code}${r.timedOut ? " (timed out)" : ""} out=${JSON.stringify(mask(r.out))} err=${JSON.stringify(mask(r.err))}`;

// A new computer clones the app when it starts, so its `main` is the remote's `main` of that day.
async function cloneApp(dev: Device): Promise<void> {
  await git(root, "clone", "--quiet", "--branch", "main", bare, dev.app);
  writeFileSync(join(dev.data, "app", "checkout"), dev.app);
}

async function startExeDaemon(dev: Device, program = exe): Promise<number> {
  const proc = Bun.spawn([program, "daemon"], { cwd: root, env: envOf(dev), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  running.add(proc);
  const collect = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    let text = "";
    for await (const chunk of stream) {
      const piece = Buffer.from(chunk).toString("utf8");
      text += piece;
      logs[dev.name] = `${logs[dev.name] ?? ""}${piece}`.slice(-4000);
    }
    return text;
  };
  const output = Promise.all([collect(proc.stdout), collect(proc.stderr)]).then(([out, err]) => {
    record(`daemon ${dev.name} stdout`, out);
    record(`daemon ${dev.name} stderr`, err);
    return err;
  });
  daemons.set(dev.name, { proc, output });
  // No `keyref` call before this daemon holds the folder: a call that finds no daemon starts one of its own, detached from this
  // test, and if that one wins the lock it keeps running (and keeps the web port) after the test is over.
  await until(`the daemon of device ${dev.name} to hold its folder`, 40_000, async () => {
    if (proc.exitCode !== null) throw new Error(`the daemon of device ${dev.name} ended with exit ${proc.exitCode} before it held its folder: ${JSON.stringify(mask(logs[dev.name] ?? ""))}`);
    return (await readLockInfo(dev.data))?.pid === proc.pid;
  });
  await until(`the daemon of device ${dev.name}`, 40_000, async () => {
    const status = await runExe(dev, ["status"], root, { program });
    return status.code === 0 && status.out.includes(`web: ${base}`);
  });
  return proc.pid;
}

async function stopExeDaemon(dev: Device): Promise<void> {
  const d = daemons.get(dev.name);
  if (!d) return;
  d.proc.kill(); // the polite end: the daemon lets its last writes and its sync finish
  const ended = await Promise.race([d.proc.exited.then(() => true), Bun.sleep(25_000).then(() => false)]);
  if (!ended) {
    d.proc.kill("SIGKILL");
    await d.proc.exited;
  }
  await d.output;
  running.delete(d.proc);
  daemons.delete(dev.name);
}

// ---- the screens ----
type Screen = { url: string; dev: Device; password: string; auth: Auth | null };
const screenA = (): Screen => ({ url: base, dev: devices.A, password: PASSWORD, auth: null });

async function request(s: Screen, method: string, path: string, body?: unknown, over: { auth?: Auth | null } = {}): Promise<{ status: number; json: any; text: string }> {
  const key = readFileSync(join(s.dev.data, "web-access.key"), "utf8").trim();
  const headers: Record<string, string> = { "x-keyref-web-key": key, origin: s.url, ...(over.auth ?? s.auth ?? {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  return timedFetch(
    `${s.url}${path}`,
    { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
    async (res) => {
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON
      }
      return { status: res.status, json, text };
    },
    REQUEST_LIMIT_MS,
  );
}

async function ok(s: Screen, method: string, path: string, body?: unknown): Promise<any> {
  const r = await request(s, method, path, body);
  if (r.status !== 200) throw new Error(`${method} ${path.replace(/[0-9a-f]{16,}/g, ":id")} answered ${r.status}: ${mask(r.text).slice(0, 200)}`);
  return r.json;
}

async function login(s: Screen): Promise<Screen> {
  const r = await ok({ ...s, auth: null }, "POST", "/web/session", { password: s.password });
  return { ...s, auth: { authorization: `Bearer ${r.session as string}` } };
}

type Item = { id: string; ref: string; conflicts: { updatedAt: string }[] };
const items = async (s: Screen): Promise<Item[]> => (await ok(s, "GET", "/web/secrets")).items as Item[];
const itemOf = async (s: Screen, ref: string): Promise<Item> => {
  const found = (await items(s)).find((i) => i.ref === ref);
  if (!found) throw new Error(`no item for ${ref}`);
  return found;
};
const refOf = (name: string): string => `keyref://e2e/${name}?mcp=keyref`;
const create = async (s: Screen, name: string, value: string): Promise<void> =>
  void (await ok(s, "POST", "/web/secrets", { value, service: "e2e", name, description: `e2e ${name}`, envName: null }));
const patchValue = async (s: Screen, name: string, value: string): Promise<void> =>
  void (await ok(s, "PATCH", `/web/secrets/${(await itemOf(s, refOf(name))).id}`, { password: s.password, value }));
const remove = async (s: Screen, name: string): Promise<void> => void (await ok(s, "DELETE", `/web/secrets/${(await itemOf(s, refOf(name))).id}`, { password: s.password }));

// Every secret the screen lists with its value and the values kept as conflicts, read through the reveal route.
async function view(s: Screen): Promise<Record<string, { value: string; conflicts: string[] }>> {
  const out: Record<string, { value: string; conflicts: string[] }> = {};
  for (const item of await items(s)) {
    const value = (await ok(s, "POST", `/web/secrets/${item.id}/reveal`, { password: s.password })).value as string;
    const conflicts: string[] = [];
    for (let i = 0; i < item.conflicts.length; i++) conflicts.push((await ok(s, "POST", `/web/secrets/${item.id}/reveal`, { password: s.password, conflict: i })).value as string);
    out[item.ref] = { value, conflicts: conflicts.sort() };
  }
  return out;
}

async function approve(s: Screen, kind: "init" | "use"): Promise<void> {
  await until(`a ${kind} approval on device ${s.dev.name}`, APPROVAL_WAIT_MS, async () => {
    const list = (await ok(s, "GET", "/web/approvals")).items as { id: string; kind: string }[];
    const pending = list.find((a) => a.kind === kind);
    if (!pending) return false;
    await ok(s, "POST", `/web/approvals/${pending.id}`, { password: s.password, decision: "approve" });
    return true;
  });
}

// ---- a project and the program in it ----
const HASH_SCRIPT = 'import { createHash } from "node:crypto";\nconsole.log(createHash("sha256").update(process.env[process.argv[2] ?? ""] ?? "").digest("hex"));\n';

async function makeProject(dev: Device, name: string, remote?: string): Promise<string> {
  const dir = join(dev.home, "projects", name);
  mkdirSync(dir, { recursive: true });
  await git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".env\n");
  writeFileSync(join(dir, "hash-env.ts"), HASH_SCRIPT);
  if (remote) await git(dir, "remote", "add", "origin", remote);
  return dir;
}

async function initProject(s: Screen, dir: string): Promise<string> {
  const proc = runExe(s.dev, ["init"], dir);
  await approve(s, "init");
  const ran = await proc;
  if (ran.code !== 0) throw new Error(said("init", ran));
  const token = /^KEYREF_TOKEN=(krt_\S+)$/m.exec(readFileSync(join(dir, ".env"), "utf8"))?.[1] ?? "";
  expect(token).toMatch(/^krt_[A-Za-z0-9_-]{43}$/);
  addSecret(`app token of ${dir.split(/[\\/]/).pop()}`, token);
  return token;
}

type McpSession = { call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; json: any }>; close(): Promise<void> };

// A new MCP connection of the program in a project folder. Everything it answers is kept for the leak search.
async function openMcp(dev: Device, cwd: string, label: string): Promise<McpSession> {
  const client = new Client({ name: "e2e", version: "0" });
  const transport = new StdioClientTransport({ command: exe, args: ["mcp"], cwd, env: envOf(dev), stderr: "pipe" });
  const errs: Buffer[] = [];
  await client.connect(transport);
  transport.stderr?.on("data", (d: Buffer) => errs.push(Buffer.from(d)));
  record(`mcp ${label} tools`, JSON.stringify(await client.listTools()));
  return {
    async call(name, args) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text: string }[]).map((c) => c.text).join("\n");
      record(`mcp ${label} ${name} response`, text);
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        // an error text
      }
      return { isError: res.isError === true, text, json };
    },
    async close() {
      await client.close();
      record(`mcp ${label} stderr`, Buffer.concat(errs));
    },
  };
}

const hookWrite = (cwd: string, file: string, content: string): string =>
  JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(cwd, file), content } });

// The program started by `keyref run` sees the value; all this test reads is the hash it printed.
async function hashSeenByRun(dev: Device, cwd: string, runArgs: string[], envName = "E2E_KEY"): Promise<string> {
  const ran = await runExe(dev, ["run", ...runArgs, "--", process.execPath, "hash-env.ts", envName], cwd);
  if (ran.code !== 0) throw new Error(said("keyref run", ran));
  return ran.out.trim();
}

// ---- set up and take down ----
// Every daemon that holds one of this test's data folders ends, whoever started it: the lock file of the folder names it. The test
// process itself holds the folder of device B (the in-process daemon) and is not ended.
async function endDaemonsOfTheFolders(): Promise<void> {
  for (const dev of Object.values(devices)) {
    const lock = await readLockInfo(dev.data).catch(() => null);
    if (lock === null || lock.pid === process.pid || !pidAliveNow(lock.pid)) continue;
    try {
      process.kill(lock.pid); // the polite end first: the daemon lets its last writes finish
      for (let i = 0; i < 100 && pidAliveNow(lock.pid); i++) await Bun.sleep(100);
      if (pidAliveNow(lock.pid)) process.kill(lock.pid, "SIGKILL");
    } catch {
      // gone between the check and the signal
    }
  }
}

async function endEverythingStarted(): Promise<void> {
  for (const p of running) p.kill("SIGKILL"); // only the programs this test started
  await endDaemonsOfTheFolders();
  if (root !== "") await removeDir(root).catch(() => {}); // the two builds of the program are large
  await source.remove();
}

// A run that is interrupted (Ctrl-C, a kill of `bun test`, a limit of the caller) leaves no daemon behind either.
const interrupted = (signal: NodeJS.Signals) => (): void => {
  void endEverythingStarted().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
};
const onSigint = interrupted("SIGINT");
const onSigterm = interrupted("SIGTERM");

beforeAll(async () => {
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  root = mkdtempSync(join(tmpdir(), "kr-e2e-"));
  bin = join(root, "bin");
  gitHome = join(root, "git-home");
  mkdirSync(bin);
  mkdirSync(gitHome);
  argWatch = watchProcessArgs(); // from here on every command line is written down (a value given as an argument shows in ps)
  for (const name of ["A", "B", "C"] as const) devices[name] = makeDevice(name);
  await writeFakeGh(bin); // a private repository of the signed-in account, shared with nobody; no network
  exe = join(bin, process.platform === "win32" ? "keyref.exe" : "keyref");
  exeTwo = join(root, "second", process.platform === "win32" ? "keyref.exe" : "keyref");
  mkdirSync(join(root, "second"));

  for (const [file, label] of [[exe, "first"], [exeTwo, "second"]] as const) {
    await buildExe(source.root, file); // src/install-build.ts: compiles in its own temp folder
    if (process.platform === "darwin") {
      for (const args of [["--remove-signature"], ["--force", "--sign", "-"]]) expect(await Bun.spawn(["codesign", ...args, file], { stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
    }
    if (statSync(file).size <= 1_000_000) throw new Error(`the ${label} build is too small to be the program`);
  }
  // the remote the devices share: a bare repository with `main` (the app) and later `vault`
  bare = `${root}/me/keyref.git`;
  projectBare = join(root, "project.git");
  await git(root, "init", "--bare", "--quiet", "-b", "vault", bare);
  await git(root, "init", "--bare", "--quiet", "-b", "main", projectBare);
  const a = devices.A.app;
  mkdirSync(a);
  await git(a, "init", "--quiet", "-b", "main");
  await git(a, "remote", "add", "origin", bare);
  writeFileSync(join(a, "README.md"), "the app, first commit\n");
  await git(a, "add", "-A");
  await git(a, "commit", "--quiet", "-m", "app: first commit");
  await git(a, "push", "--quiet", "origin", "main");
  writeFileSync(join(devices.A.data, "app", "checkout"), a);
  addSecret("password A", PASSWORD);
  addSecret("password B", PASSWORD_B);
  addSecret("password C", PASSWORD_C);
  // what the in-process daemon logs is part of "everything the programs said"
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    record("daemon B log", chunk);
    logs.B = `${logs.B ?? ""}${Buffer.from(chunk).toString("utf8")}`.slice(-4000);
    return (originalStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
}, 300_000);

afterAll(async () => {
  process.stderr.write = originalStderrWrite;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await argWatch?.stop().catch(() => {}); // when the leak search did not get to it
  await inProcess?.close().catch(() => {});
  for (const dev of [devices.A, devices.B, devices.C].filter(Boolean)) await stopExeDaemon(dev).catch(() => {});
  for (const p of running) {
    p.kill("SIGKILL"); // only the programs this test started
    await p.exited;
  }
  await endDaemonsOfTheFolders();
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  try {
    await removeDir(root);
  } catch (err) {
    console.log(`[e2e] could not remove ${root}: ${(err as Error).message}`);
    throw err;
  } finally {
    await source.remove(); // the copy of the source (D146), when one was made
  }
});

// ---- the run ----
const world: { screenA?: Screen; screenB?: Screen; screenC?: Screen; key?: string; ref?: string; project1?: string; initialKey?: string } = {};

const exeInstalled = (dev: Device): string => join(dev.data, "app", process.platform === "win32" ? "keyref.exe" : "keyref");

describe("end to end", () => {
  test("1 register and use: the hook refuses a key in a file, the key is registered, a new MCP connection uses its reference", async () => {
    const A = devices.A;
    await step("start the daemon of device A", () => startExeDaemon(A));

    const sa = await step("set up device A on its screen", async () => {
      const first = screenA();
      expect((await request(first, "GET", "/web/state")).json).toEqual({ state: "setup-required", setup: "new" });
      const made = await ok(first, "POST", "/web/setup/new", {});
      addSecret("initial key", made.initialKey as string);
      addSecret("initial key bytes", parseInitialKey(made.initialKey as string));
      const done = await ok(first, "POST", "/web/setup/new/confirm", { pendingId: made.pendingId, initialKey: made.initialKey, password: PASSWORD, places: ["paper", "safe"], remote: dataRepo() });
      expect(done.remote).toEqual({ ok: true });
      world.initialKey = made.initialKey as string;
      return { ...first, auth: { authorization: `Bearer ${done.session as string}` } };
    });
    world.screenA = sa;
    await until("the first sync sends the vault", 20_000, async () => /^[0-9a-f]{40}$/.test((await git(bare, "for-each-ref", "--format=%(objectname)", "refs/heads/vault")).trim()));

    // A5 (D135): the initial key typed into the check is opened against the vault and said back nowhere; the leak search at the end covers logs and files
    await step("the initial key check takes a wrong key and then the right one, and no answer holds the key", async () => {
      const initial = world.initialKey as string;
      const before = await ok(sa, "GET", "/web/keycheck");
      expect(before.check.stage).toBe("ok");
      const wrongKey = initial.replace(/^./, (c) => (c === "A" ? "B" : "A"));
      const wrong = await request(sa, "POST", "/web/keycheck", { initialKey: wrongKey });
      expect({ status: wrong.status === 200, code: wrong.json?.error?.code }).toEqual({ status: false, code: "wrong_initial_key" });
      const passed = await request(sa, "POST", "/web/keycheck", { initialKey: initial });
      expect({ status: passed.status, stage: passed.json?.check?.stage }).toEqual({ status: 200, stage: "ok" });
      for (const said of [JSON.stringify(before), wrong.text, passed.text]) {
        expect(said).not.toContain(initial);
        expect(said).not.toContain(wrongKey);
      }
    });

    const p1 = await makeProject(A, "p1", projectBare);
    const p2 = await makeProject(A, "p2");
    world.project1 = p1;
    await step("init project 1", () => initProject(sa, p1));
    await step("init project 2", () => initProject(sa, p2));

    // an app commit that is not pushed yet: it must travel with the next sync (design 3, "same time")
    writeFileSync(join(A.app, "README.md"), "the app, second commit\n");
    await git(A.app, "commit", "--quiet", "-am", "app: second commit");

    // the key is written into a file: the hook refuses and says nothing of the value
    const key = addSecret("fake key", fakeKey()) as string;
    world.key = key;
    await step("the write hook refuses a file with the key", async () => {
      const denied = await runExe(A, ["hook", "pre-write"], p1, { stdin: hookWrite(p1, "config.ts", `export const apiKey = "${key}";\n`) });
      expect(denied.code).toBe(0);
      expect(JSON.parse(denied.out).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(denied.out + denied.err).not.toContain(key);
    });

    // the AI ends its turn by refusing to keep the key: the Stop hook sends it back once to vault_store (no value in anything it says)
    await step("the Stop hook answers a refusal with the way to vault_store, once, and not after a vault call", async () => {
      const refusal = "I can't store this API key for you.";
      const line = (value: unknown): string => JSON.stringify(value);
      const user = { type: "user", message: { role: "user", content: "remember this key for me" } };
      const said = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: refusal }] } };
      const called = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__keyref__vault_store", input: {} }] } };
      const stopInput = (transcript: string, active = false): string =>
        JSON.stringify({ hook_event_name: "Stop", stop_hook_active: active, last_assistant_message: refusal, transcript_path: transcript });
      const plain = join(A.tmp, "turn-plain.jsonl");
      const withCall = join(A.tmp, "turn-call.jsonl");
      writeFileSync(plain, `${line(user)}\n${line(said)}\n`);
      writeFileSync(withCall, `${line(user)}\n${line(called)}\n${line(said)}\n`);
      const blocked = await runExe(A, ["hook", "stop"], p1, { stdin: stopInput(plain) });
      expect(blocked.code).toBe(0);
      const answer = JSON.parse(blocked.out) as { decision: string; reason: string };
      expect(answer.decision).toBe("block");
      expect(answer.reason).toContain("vault_store");
      expect(answer.reason).toContain("vault_request_input");
      expect(blocked.out + blocked.err).not.toContain(key);
      for (const stdin of [stopInput(plain, true), stopInput(withCall)]) {
        const ended = await runExe(A, ["hook", "stop"], p1, { stdin });
        expect({ code: ended.code, out: ended.out, err: ended.err }).toEqual({ code: 0, out: "", err: "" }); // asked once; or it did call
      }
    });
    // registered from the chat, then the file holds the reference only
    const ref = await step("register the key", async () => {
      const mcp = await openMcp(A, p1, "register");
      try {
        const stored = await mcp.call("vault_store", { value: key, service: "e2e", name: "main-key", description: "the key of the end-to-end run" });
        expect({ error: stored.isError, ref: stored.json?.ref, sync: stored.json?.sync }).toEqual({ error: false, ref: refOf("main-key"), sync: "synced" });
        expect(stored.text).not.toContain(key);
        return stored.json.ref as string;
      } finally {
        await mcp.close();
      }
    });
    world.ref = ref;
    await step("the unpushed app commit stayed on this computer: keyref sends its data and never code", async () => {
      expect((await git(bare, "rev-parse", "refs/heads/main")).trim()).toBe((await git(A.app, "rev-parse", "HEAD~1")).trim());
    });

    await step("the file with the reference is let through, and the project is committed", async () => {
      const content = `export const apiKeyRef = "${ref}";\n`;
      writeFileSync(join(p1, "config.ts"), content);
      const allowed = await runExe(A, ["hook", "pre-write"], p1, { stdin: hookWrite(p1, "config.ts", content) });
      expect({ code: allowed.code, out: allowed.out, err: allowed.err }).toEqual({ code: 0, out: "", err: "" });
      const refs = existsSync(join(p1, ".env.refs")) ? readFileSync(join(p1, ".env.refs"), "utf8") : "";
      writeFileSync(join(p1, ".env.refs"), `${refs}${refs === "" || refs.endsWith("\n") ? "" : "\n"}E2E_KEY=${ref}\n`);
      await git(p1, "add", "-A");
      expect(await git(p1, "ls-files", "--", ".env")).toBe(""); // the token never goes into git
      await git(p1, "commit", "--quiet", "-m", "project: the key by its reference");
      await git(p1, "push", "--quiet", "origin", "main");
    });

    // a new MCP connection from the other project: not granted yet, approved on the screen, then used
    await step("a new MCP connection uses the reference after the approval", async () => {
      const mcp = await openMcp(A, p2, "use");
      try {
        const found = await mcp.call("vault_search", { query: "main-key" });
        expect(found.json.items).toHaveLength(1);
        expect(found.json.items[0]).toMatchObject({ ref, granted: false });
        const args = { ref, purpose: "check the key in the end-to-end run" };
        const pending = await mcp.call("vault_use", args);
        expect(pending.json.status).toBe("pending");
        await approve(sa, "use");
        const granted = await mcp.call("vault_use", args);
        expect(granted.json.status).toBe("granted");
        const given = /--ref "([A-Z0-9_]+)=(keyref:\/\/[^"]+)"/.exec(granted.json.command as string);
        expect(given?.[2]).toBe(ref);
        const envName = given?.[1] ?? "";
        expect(await hashSeenByRun(A, p2, ["--ref", `${envName}=${ref}`], envName)).toBe(sha256(key)); // the program got the value, only its hash comes back
        const shown = await runExe(A, ["run", "--ref", `${envName}=${ref}`, "--", process.execPath, "-e", `console.log(process.env[${JSON.stringify(envName)}])`], p2);
        expect(shown.code).toBe(0);
        expect(shown.out).not.toContain(key); // printed on purpose, and hidden
      } finally {
        await mcp.close();
      }
    });
  }, 300_000);

  test("2 two devices: a registration travels by itself, and changes made at the same time lose no value", async () => {
    const A = devices.A;
    const B = devices.B;
    const sa = world.screenA as Screen;
    const key = world.key as string;

    // device B is a second daemon inside this process: its screen has a free port, its data folder and password are its own
    await step("start the daemon of device B", async () => {
      await cloneApp(B);
      for (const [name, value] of Object.entries({ ...envOf(B), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` })) {
        if (!(name in saved)) saved[name] = process.env[name];
        process.env[name] = value;
      }
      inProcess = await startDaemon({
        web: async (core, home) => {
          const web = await startWeb(core, { port: 0, home });
          webB = web.url;
          return web;
        },
        sync: (core) => createDaemonSync(core, B.data),
        setup: (core) => createDaemonSetup(core, B.data),
        remote: (core, forgetSeen) =>
          createRepoGate({ home: B.data, gh: createRunGh(), core, now: () => Date.now(), git: createLocalGit(), networkGit: (protocol) => createGateGit(protocol), forgetSeen, target: { base: `${root}/`, protocol: "file" } }),
      });
    });
    let sb: Screen = { url: webB, dev: B, password: PASSWORD_B, auth: null };
    world.screenB = sb;

    await step("set up device B from the remote with the initial key", async () => {
      expect((await request(sb, "GET", "/web/state")).json).toEqual({ state: "setup-required", setup: "new" });
      const wrong = await request(sb, "POST", "/web/setup/remote", { ...dataRepo(), initialKey: formatInitialKey(randomBytes(32)), password: PASSWORD_B });
      expect(wrong.status).toBeGreaterThanOrEqual(400);
      expect((await request(sb, "GET", "/web/state")).json).toMatchObject({ state: "setup-required" });
      const done = await ok(sb, "POST", "/web/setup/remote", { ...dataRepo(), initialKey: world.initialKey, password: PASSWORD_B });
      sb = { ...sb, auth: { authorization: `Bearer ${done.session as string}` } };
      world.screenB = sb;
      expect((await view(sb))[refOf("main-key")]?.value).toBe(key); // what A registered is on B
    });

    const SYNC = 45_000;
    // when it does not come, the sync state of both devices says why
    const syncInfo = async (): Promise<string> => {
      const states: string[] = [];
      for (const s of [world.screenA, world.screenB]) if (s) states.push(`${s.dev.name} ${JSON.stringify(await request(s, "GET", "/web/sync").then((r) => r.json))}`);
      return states.join("; ");
    };
    // pull: ask for a sync before each look, since the other device pushes in the background after its answer
    const visibleOn = async (s: Screen, name: string, wanted = true, pull = false): Promise<void> => {
      try {
        await until(`${name} ${wanted ? "on" : "off"} device ${s.dev.name}`, SYNC, async () => {
          if (pull) await ok(s, "POST", "/web/sync");
          return (await items(s)).some((i) => i.ref === refOf(name)) === wanted;
        });
      } catch (err) {
        throw new Error(`${(err as Error).message}; sync ${await syncInfo()}`);
      }
    };
    // a registration is pushed in the background after the answer: wait until the remote has a new vault commit
    const vaultHead = async (): Promise<string> => (await git(bare, "rev-parse", "vault")).trim();
    const createAndWaitPush = async (s: Screen, name: string, value: string): Promise<void> => {
      const before = await vaultHead();
      await create(s, name, value);
      await until(`${name} pushed to the remote`, SYNC, async () => (await vaultHead()) !== before);
    };
    const relock = async (s: Screen): Promise<Screen> => {
      await ok(s, "POST", "/web/lock", {});
      return login({ ...s, auth: null });
    };

    // by itself: unlocking pulls what the other device registered
    const live = addSecret("value live", fakeValue()) as string;
    const fromB = addSecret("value from-b", fakeValue()) as string;
    await step("a registration on A shows on B after B unlocks", async () => {
      // B sends its own name after the answer of its setup: that push must not be taken for the one of A
      await until("B's own first push is over", SYNC, async () => {
        const b = (await request(sb, "GET", "/web/sync")).json;
        return b.status === "synced" && b.lastSeenRemote === (await vaultHead());
      });
      await createAndWaitPush(sa, "live", live);
      sb = await relock(sb);
      world.screenB = sb;
      await visibleOn(sb, "live");
      expect((await view(sb))[refOf("live")]?.value).toBe(live);
    });
    let saLive = sa;
    await step("a registration on B shows on A after A unlocks", async () => {
      await createAndWaitPush(sb, "from-b", fromB);
      saLive = await relock(saLive);
      world.screenA = saLive;
      await visibleOn(saLive, "from-b");
    });

    const syncBoth = async (rounds = 2): Promise<void> => {
      for (let i = 0; i < rounds; i++) {
        await ok(saLive, "POST", "/web/sync");
        await ok(sb, "POST", "/web/sync");
      }
    };

    // the same key changed on both devices while neither can reach the remote: the later one wins, the other is kept as a conflict
    const v0 = addSecret("value shared 0", fakeValue()) as string;
    const g0 = addSecret("value gone 0", fakeValue()) as string;
    await step("seed two keys on both devices", async () => {
      await createAndWaitPush(saLive, "shared", v0);
      await createAndWaitPush(saLive, "gone", g0);
      try {
        await visibleOn(sb, "shared", true, true);
        await visibleOn(sb, "gone", true, true);
      } catch (err) {
        throw new Error(`${(err as Error).message}; sync A ${JSON.stringify(await ok(saLive, "GET", "/web/sync"))}; sync B ${JSON.stringify(await ok(sb, "GET", "/web/sync"))}`);
      }
    });
    const vA = addSecret("value shared on A", fakeValue()) as string;
    const vB = addSecret("value shared on B", fakeValue()) as string;
    await step("both devices change one key while the remote is away", async () => {
      renameSync(bare, `${bare}.away`);
      try {
        await patchValue(saLive, "shared", vA);
        await patchValue(sb, "shared", vB);
      } finally {
        renameSync(`${bare}.away`, bare);
      }
      await syncBoth(3);
    });

    // at the same moment on the open remote: one device deletes a key the other changes, and each adds its own
    const g1 = addSecret("value gone changed on B", fakeValue()) as string;
    const onlyA = addSecret("value only-a", fakeValue()) as string;
    const onlyB = addSecret("value only-b", fakeValue()) as string;
    await step("changes at the same time", async () => {
      await Promise.all([
        (async () => {
          await remove(saLive, "gone");
          await create(saLive, "only-a", onlyA);
        })(),
        (async () => {
          await patchValue(sb, "gone", g1);
          await create(sb, "only-b", onlyB);
        })(),
      ]);
      await syncBoth(3);
    });

    await step("both devices end with the same keys and no value is lost", async () => {
      const [onA, onB] = [await view(saLive), await view(sb)];
      expect(onB).toEqual(onA);
      expect(Object.keys(onA).sort()).toEqual(["main-key", "live", "from-b", "shared", "gone", "only-a", "only-b"].map(refOf).sort());
      expect(onA[refOf("main-key")]).toEqual({ value: key, conflicts: [] });
      expect(onA[refOf("live")]?.value).toBe(live);
      expect(onA[refOf("from-b")]?.value).toBe(fromB);
      expect(onA[refOf("only-a")]?.value).toBe(onlyA);
      expect(onA[refOf("only-b")]?.value).toBe(onlyB);
      expect(onA[refOf("gone")]?.value).toBe(g1); // deleted on one side, changed on the other: the change stays
      const shared = onA[refOf("shared")];
      expect([shared?.value, ...(shared?.conflicts ?? [])].sort()).toEqual([vA, vB].sort()); // the loser is kept as a conflict
    });
    A.name satisfies string;
  }, 360_000);

  test("3 a new device: the clone and the initial key are enough, and the same app runs", async () => {
    const A = devices.A;
    const C = devices.C;
    const key = world.key as string;
    const ref = world.ref as string;

    await step("device A ends and gives the screen port back", async () => {
      await stopExeDaemon(A);
      await until("the screen port to be free", 20_000, async () => !(await webPortBusy(screenPort)));
    });
    await step("start the daemon of device C", async () => {
      await cloneApp(C);
      await startExeDaemon(C);
    });
    const sc = await step("set up device C from the remote with the initial key only", async () => {
      const first: Screen = { url: base, dev: C, password: PASSWORD_C, auth: null };
      expect((await request(first, "GET", "/web/state")).json).toEqual({ state: "setup-required", setup: "new" });
      const done = await ok(first, "POST", "/web/setup/remote", { ...dataRepo(), initialKey: world.initialKey, password: PASSWORD_C });
      return { ...first, auth: { authorization: `Bearer ${done.session as string}` } } as Screen;
    });
    world.screenC = sc;

    const pc = join(C.home, "projects", "p1");
    await step("clone the project and connect it", async () => {
      mkdirSync(join(C.home, "projects"), { recursive: true });
      await git(root, "clone", "--quiet", projectBare, pc);
      expect(existsSync(join(pc, ".env"))).toBe(false); // the token of the other computer never came with the clone
      expect(readFileSync(join(pc, ".env.refs"), "utf8")).toContain(`E2E_KEY=${ref}`);
      await initProject(sc, pc);
    });
    await step("the same app runs with the key from the vault", async () => {
      const mcp = await openMcp(C, pc, "new device");
      try {
        const args = { ref, purpose: "run the same app on the new device" };
        expect((await mcp.call("vault_use", args)).json.status).toBe("pending"); // permissions belong to a device
        await approve(sc, "use");
        expect((await mcp.call("vault_use", args)).json.status).toBe("granted");
      } finally {
        await mcp.close();
      }
      expect(await hashSeenByRun(C, pc, [])).toBe(sha256(key)); // `.env.refs` names the key, the token is this device's
    });
  }, 300_000);

  test("4 reinstall: another build replaces the app, the data stays and the key can be used again", async () => {
    const C = devices.C;
    const key = world.key as string;
    const pc = join(C.home, "projects", "p1");

    // the data files that must not change; volatile files (lock, state, audit, the web key) are not data
    const snapshot = (): Record<string, string> => {
      const out: Record<string, string> = {};
      const add = (rel: string): void => void (out[rel] = createHash("sha256").update(readFileSync(join(C.data, rel))).digest("hex"));
      for (const rel of ["device.json", "local.json", join("vault", "vault.json")]) if (existsSync(join(C.data, rel))) add(rel);
      const records = join(C.data, "vault", "records");
      for (const name of readdirSync(records).sort()) add(join("vault", "records", name));
      return out;
    };
    const before = snapshot();
    expect(Object.keys(before).length).toBeGreaterThan(3);

    const calls: string[] = [];
    let current = daemons.get("C")?.proc.pid ?? 0;
    const installWith = (program: string) =>
      install({
        repoRoot: C.app,
        dataDir: C.data,
        home: C.home,
        platform: process.platform,
        build: async (outfile) => void copyFileSync(program, outfile),
        sign: async () => {}, // a copy of a signed program keeps its signature
        probeInstance: async () => {
          const lock = await readLockInfo(C.data);
          return lock !== null && pidAliveNow(lock.pid) ? lock.nonce : null;
        },
        readLock: () => readLockInfo(C.data),
        killPid: (pid) => {
          if (pid === current) return void daemons.get("C")?.proc.kill();
          // Another one in this test's own folder: `keyref status` starts it when it comes before the daemon listens, and it takes over.
          process.kill(pid);
        },
        pidAlive: pidAliveNow,
        // the real login settings are never touched; turning autostart on is what brings the daemon back, as at a login
        setAutostart: async (on) => {
          calls.push(`autostart ${on}`);
          if (!on) return;
          await daemons.get("C")?.output;
          current = await startExeDaemon(C, join(C.data, "app", process.platform === "win32" ? "keyref.exe" : "keyref"));
        },
        autostartOn: async () => true,
        secureDataDir: () => restrictAccess(C.data), // for real, while the old program still runs
        secureDir,
        restrict: restrictAccess,
        startDaemon: async () => {
          throw new Error("the test brings the daemon back through autostart");
        },
        run: async (tool) => (calls.push(`run ${tool}`), { code: 0, stdout: "", stderr: "" }), // the user PATH is never touched
        sleep: (ms) => Bun.sleep(ms),
      });

    const first = await step("install the first build over the running daemon", () => installWith(exe));
    expect(readFileSync(first.exe).equals(readFileSync(exe))).toBe(true);
    const second = await step("install the second build over the running daemon", () => installWith(exeTwo));
    expect(second.exe).toBe(first.exe);
    expect(readFileSync(second.exe).equals(readFileSync(exeTwo))).toBe(true);
    expect(calls.filter((c) => c.startsWith("autostart"))).toEqual(["autostart false", "autostart true", "autostart false", "autostart true"]);
    if (process.platform === "win32") expect(calls).toContain("run powershell");
    else expect(lstatSync(join(C.home, ".local", "bin", "keyref")).isSymbolicLink()).toBe(true);

    expect(snapshot()).toEqual(before); // device.json, local.json and every record are byte for byte the same
    const sc = await step("unlock the restarted daemon", () => login({ url: base, dev: C, password: PASSWORD_C, auth: null }));
    world.screenC = sc;
    expect(await step("the key is used again", () => hashSeenByRun(C, pc, [], "E2E_KEY"))).toBe(sha256(key));
    expect((await view(sc))[refOf("main-key")]?.value).toBe(key);
    expect(exeInstalled(C)).toBe(first.exe);
  }, 300_000);

  test("5 leak search: no value, password or initial key anywhere, and a planted value is caught", async () => {
    const { A, B, C } = devices;
    const needles = needlesOf(secretValues);
    expect(needles.length).toBeGreaterThan(secretValues.length * 8); // every secret in every form

    // the search itself works: a value planted in a repository, in one of the forms, is caught in its history
    const planted = join(root, "planted");
    mkdirSync(planted);
    await git(planted, "init", "--quiet", "-b", "main");
    writeFileSync(join(planted, "notes.txt"), `deploy token ${Buffer.from(`x${world.key}`).toString("base64")}\n`);
    await git(planted, "add", "-A");
    await git(planted, "commit", "--quiet", "-m", "plant");
    writeFileSync(join(planted, "notes.txt"), "removed again\n");
    await git(planted, "commit", "--quiet", "-am", "unplant");
    const caught = await scanRepoHistory("planted", planted, needles, gitBytes);
    expect(caught.map((h) => h.label)).toContain("fake key");

    // the same for the new places and forms: the temp folder and the home folder of a device, a value cut in two, its first 12 characters
    const key = world.key as string;
    const plantedFiles = [join(A.tmp, "plant-split.txt"), join(B.home, "plant-first.txt")];
    writeFileSync(plantedFiles[0] as string, `a = "${key.slice(0, 20)}" +\n  "${key.slice(20)}"\n`);
    writeFileSync(plantedFiles[1] as string, `${key.slice(0, 12)}\n`);
    const foundPlanted = scanFolder(root, needles, (rel) => /^(bin|second)(\/|$)/.test(rel) || /\.git$/.test(rel)).filter((h) => h.label === "fake key");
    for (const file of plantedFiles) unlinkSync(file); // the files this test just wrote
    expect(foundPlanted.map((h) => `${h.where} ${h.form}`).sort()).toEqual([
      "file A/tmp/plant-split.txt cut into pieces",
      "file A/tmp/plant-split.txt first 12 characters", // the two halves keep the first and the last 12 characters whole
      "file A/tmp/plant-split.txt last 12 characters",
      "file B/home/plant-first.txt first 12 characters",
    ]);
    const hits: Hit[] = [];
    // everything the programs said: standard output and error, MCP answers, daemon logs
    for (const { where, data } of captured) hits.push(...findLeaks(where, data, needles));
    expect(captured.length).toBeGreaterThan(30);

    // the files of each project that would be committed
    const projects = [world.project1 as string, join(A.home, "projects", "p2"), join(C.home, "projects", "p1")];
    for (const dir of projects) {
      // a project nobody committed yet is committed as it stands, so its history is looked at too
      if ((await git(dir, "status", "--porcelain")) !== "" || (await git(dir, "rev-list", "--all", "--count")).trim() === "0") {
        await git(dir, "add", "-A");
        await git(dir, "commit", "--quiet", "-m", "project as it stands");
      }
      const listed = (await git(dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard")).split("\0").filter((f) => f !== "");
      expect(listed).not.toContain(".env");
      for (const file of listed) hits.push(...findLeaks(`project file ${dir.split(/[\\/]/).pop()}/${file}`, readFileSync(join(dir, file)), needles));
    }

    // every object of every repository: the remote with its app branch and vault branch, the clones of each device, the projects
    const repos: [string, string][] = [
      ["remote", bare], ["project remote", projectBare], ["app A", A.app], ["app B", B.app], ["app C", C.app],
      ["vault A", join(A.data, "vault")], ["vault B", join(B.data, "vault")], ["vault C", join(C.data, "vault")],
      ...projects.map((dir, i): [string, string] => [`project ${i + 1}`, dir]),
    ];
    for (const [name, dir] of repos) hits.push(...(await scanRepoHistory(name, dir, needles, gitBytes)));

    // the data folders as files (the program itself and the git folders of the vaults are covered above)
    for (const dev of [A, B, C]) hits.push(...scanFolder(dev.data, needles, (rel) => rel === "app" || rel === "vault/.git").map((h) => ({ ...h, where: `data ${dev.name} ${h.where}` })));
    // the whole test folder: the home folder and the temp folder of each device, the data folders, the project folders; left out are the
    // programs, the installed copies, and git folders and bare repositories (their objects are packed: the history search above reads them)
    const apart = (rel: string): boolean => /^(bin|second)(\/|$)/.test(rel) || /^[ABC]\/data\/app$/.test(rel) || /(^|\/)\.git$/.test(rel) || /\.git$/.test(rel);
    // the one place a project keeps its app token on purpose is its .env (it is git-ignored, checked above): the token may be there, nothing else
    const tokenFile = /^[ABC]\/home\/projects\/[^/]+\/\.env$/;
    hits.push(...scanFolder(root, needles, apart)
      .filter((h) => !(tokenFile.test(h.where.replace("file ", "")) && h.label.startsWith("app token of")))
      .map((h) => ({ ...h, where: `test folder ${h.where}` })));
    // the command lines: no value, password or key was ever handed to a program as an argument
    const lines = await (argWatch as NonNullable<typeof argWatch>).stop();
    argWatch = null;
    expect(lines.includes("kr-e2e-")).toBe(true); // the list works: the programs of this test are in it
    hits.push(...findLeaks("process arguments", lines, needles));

    expect(describeHits(hits)).toBe("");

    // keyref never sent a commit of the app: its branch holds the one this test pushed. The vault branch is only `sync` commits by keyref
    expect((await git(bare, "rev-list", "--count", "main")).trim()).toBe("1");
    const vault = (await git(bare, "log", "--format=%an|%ae|%s", "vault")).split("\n").filter((l) => l !== "");
    expect(vault.length).toBeGreaterThan(5);
    expect([...new Set(vault)]).toEqual(["keyref|keyref@localhost|sync"]);
  }, 300_000);

  test("6 the app already on this computer: the screen port it holds is the same process before and after this run (D146)", () => {
    if (!busyPort) {
      expect([screenPort, realScreenPid]).toEqual([WEB_PORT, ""]);
      return;
    }
    expect(screenPort).not.toBe(WEB_PORT);
    expect(realScreenPid).toMatch(/^\d+$/);
    expect(listenerPid(WEB_PORT)).toBe(realScreenPid);
  });
});
