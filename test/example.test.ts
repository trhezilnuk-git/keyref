// The hello-keyref example, end to end, in a temporary HOME. The weather key is made at run time and must not appear
// in any output this test keeps.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { deriveKeys, generateInitialKey, sealCheck, wrapKey } from "../src/crypto";
import { screenSource } from "./helpers/port-source";

const ROOT = join(import.meta.dir, "..");
const EXAMPLE = join(ROOT, "examples", "hello-keyref");
const PASSWORD = "example-password";

const lineCount = (name: string): number => readFileSync(join(EXAMPLE, name), "utf8").split("\n").length;

test("the example is two small Bun files with no dependency, together under 120 lines", () => {
  const service = readFileSync(join(EXAMPLE, "service.ts"), "utf8");
  const app = readFileSync(join(EXAMPLE, "app.ts"), "utf8");
  expect(service).not.toMatch(/from ["']/);
  expect(app).not.toMatch(/from ["']/);
  expect(lineCount("service.ts") + lineCount("app.ts")).toBeLessThan(120);
  expect(service).not.toMatch(/console\.log\(key\)/);
  expect(app).not.toMatch(/console\.log\(key\)/);
});

test("starting the service again keeps the key, and the key file is private", async () => {
  const base = mkdtempSync(join(tmpdir(), "kr-example-key-"));
  const keyFile = join(base, "sub", "weather.key");
  const start = async () => {
    const portFile = join(base, `port-${Date.now()}`);
    const proc = Bun.spawn(["bun", join(EXAMPLE, "service.ts")], {
      env: { ...process.env, HELLO_KEY_FILE: keyFile, HELLO_PORT: "0", HELLO_PORT_FILE: portFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    const port = await readReady(portFile, proc);
    return { proc, port };
  };
  const ask = async (port: string, key: string) =>
    (await fetch(`http://127.0.0.1:${port}/weather?city=Seoul`, { headers: { "x-api-key": key } })).status;
  try {
    const first = await start();
    const key = readFileSync(keyFile, "utf8").trim();
    expect(await ask(first.port, key)).toBe(200);
    expect(await ask(first.port, "wrong")).toBe(401);
    if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    first.proc.kill();
    await first.proc.exited;
    const second = await start();
    expect(readFileSync(keyFile, "utf8").trim()).toBe(key);
    expect(await ask(second.port, key)).toBe(200);
    second.proc.kill();
    await second.proc.exited;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);
test("a reader can follow the example from a random key to a masked weather answer", async () => {
  const source = await screenSource(ROOT);
  const base = mkdtempSync(join(tmpdir(), "kr-example-"));
  const home = join(base, "home");
  const data = join(base, "data");
  const project = join(base, "hello-keyref");
  mkdirSync(project);
  Bun.spawnSync(["git", "init", "--quiet", "-b", "main"], { cwd: project });
  const keyFile = join(base, "weather.key");
  const portFile = join(base, "weather.port");
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    KEYREF_HOME: data,
    KEYREF_NO_BROWSER: "1",
    HELLO_KEY_FILE: keyFile,
    HELLO_PORT_FILE: portFile,
    HELLO_PORT: "0",
  };
  delete env.KEYREF_TOKEN;
  delete env.CLAUDE_PROJECT_DIR; // inside Claude Code it names another project, and the example would write there
  const cli = join(source.root, "src", "cli.ts");
  const service = Bun.spawn(["bun", join(EXAMPLE, "service.ts")], { env, stdout: "pipe", stderr: "pipe" });
  let keyref: Bun.Subprocess | undefined;
  const kept: string[] = [];
  try {
    const port = await readReady(portFile, service);
    const key = readFileSync(keyFile, "utf8").trim();
    expect(key.length).toBeGreaterThanOrEqual(16);
    keyref = Bun.spawn(["bun", cli, "daemon"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const url = await waitForScreen(env, cli);
    await readyVault(data, PASSWORD); // a local vault: a real first setup also needs a private GitHub repository
    const screen = await connect(url, env, cli);
    await screen.unlock(PASSWORD);
    await screen.createSecret(key);
    const init = Bun.spawn(["bun", cli, "init", "--add-gitignore"], {
      cwd: project,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    await screen.approve("init");
    const initDone = await finished(init);
    kept.push(initDone.out, initDone.err);
    expect(initDone.code).toBe(0);

    const session = await openMcp(project, env, cli);
    const asked = await session.call("vault_use", {
      ref: "keyref://weather/demo?mcp=keyref",
      purpose: "ask the local weather",
      envName: "WEATHER_API_KEY",
    });
    kept.push(asked.text);
    expect(asked.json.status).toBe("pending");
    await screen.approve("use");
    const granted = await session.call("vault_use", {
      ref: "keyref://weather/demo?mcp=keyref",
      purpose: "ask the local weather",
      envName: "WEATHER_API_KEY",
      addToProject: true,
    });
    kept.push(granted.text);
    expect(granted.json.status).toBe("granted");
    await session.close();
    expect(readFileSync(join(project, ".env.refs"), "utf8")).toContain("WEATHER_API_KEY=");
    expect(readFileSync(join(project, ".env.refs"), "utf8")).not.toContain(key);

    const run = ["bun", cli, "run", "--", "bun", join(EXAMPLE, "app.ts")];
    const runEnv = { ...env, WEATHER_URL: `http://127.0.0.1:${port}` };
    const first = Bun.spawn(run, { cwd: project, env: runEnv, stdout: "pipe", stderr: "pipe" });
    const firstDone = await finished(first);
    kept.push(firstDone.out, firstDone.err);
    expect(firstDone.code).toBe(0);
    expect(firstDone.out).toContain("Seoul: clear, 18 C");
    expect(kept.join("\n")).not.toContain(key);
    expect(source.port).toBeGreaterThan(0);

    const audit = await screen.audit();
    expect(audit.map((e) => e.action)).toContain("resolve");
    await screen.removeSecret();
  } finally {
    service.kill();
    await service.exited;
    if (keyref) {
      keyref.kill();
      await keyref.exited;
    }
    rmSync(base, { recursive: true, force: true });
    await source.remove();
  }
}, 60_000);

async function readyVault(data: string, password: string): Promise<void> {
  const initial = generateInitialKey();
  const vaultId = randomBytes(16).toString("hex");
  const keys = deriveKeys(initial, vaultId);
  const vault = join(data, "vault");
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(vault, "vault.json"), `${JSON.stringify({ format: 1, vaultId, check: sealCheck(keys) })}\n`);
  writeFileSync(
    join(data, "device.json"),
    JSON.stringify({ format: 1, deviceId: randomUUID(), vaultId, wrapped: await wrapKey(initial, password) }),
  );
  initial.fill(0);
  keys.record.fill(0);
  keys.id.fill(0);
}

async function readReady(path: string, proc: Bun.Subprocess): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < 10_000) {
    if (proc.exitCode !== null) throw new Error(`service exited ${proc.exitCode}`);
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text !== "") return text;
    } catch {
      // not written yet
    }
    await Bun.sleep(50);
  }
  throw new Error("service did not write its port");
}

async function waitForScreen(env: Record<string, string | undefined>, cli: string): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    const proc = Bun.spawn(["bun", cli, "status"], { env, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const web = /^web: (http:\/\/\S+)/m.exec(out)?.[1];
    if (web) return web;
    await Bun.sleep(100);
  }
  throw new Error("screen did not start");
}

type Approval = { id: string; kind: string };
type Audit = { action: string; ref: string | null };

async function connect(url: string, env: Record<string, string | undefined>, cli: string) {
  const opened = Bun.spawn(["bun", cli, "open"], { env, stdout: "pipe", stderr: "pipe" });
  const address = (await new Response(opened.stdout).text()).trim();
  expect(await opened.exited).toBe(0);
  expect(address.startsWith(url)).toBe(true);
  const key = readFileSync(join(env.KEYREF_HOME ?? "", "web-access.key"), "utf8").trim();
  const origin = new URL(url).origin;
  let session = "";
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const headers: Record<string, string> = { origin, "x-keyref-web-key": key };
    if (session) headers.authorization = `Bearer ${session}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} ${res.status}: ${text.slice(0, 180)}`);
    return text === "" ? {} : JSON.parse(text);
  };
  return {
    async unlock(password: string) {
      const logged = (await call("POST", "/web/session", { password })) as { session: string };
      session = logged.session;
    },
    async createSecret(value: string) {
      await call("POST", "/web/secrets", {
        value,
        service: "weather",
        name: "demo",
        description: "local weather example",
        envName: "WEATHER_API_KEY",
      });
    },
    async approve(kind: string) {
      const start = Date.now();
      while (Date.now() - start < 15_000) {
        const list = ((await call("GET", "/web/approvals")) as { items: Approval[] }).items;
        const found = list.find((item) => item.kind === kind);
        if (found) {
          await call("POST", `/web/approvals/${found.id}`, { password: PASSWORD, decision: "approve" });
          return;
        }
        await Bun.sleep(100);
      }
      throw new Error(`no ${kind} approval`);
    },
    async audit(): Promise<Audit[]> {
      return ((await call("GET", "/web/audit?limit=20")) as { items: Audit[] }).items;
    },
    async removeSecret() {
      const items = ((await call("GET", "/web/secrets")) as { items: { id: string }[] }).items;
      await call("DELETE", `/web/secrets/${items[0]?.id}`, { password: PASSWORD });
    },
  };
}

async function openMcp(cwd: string, env: Record<string, string | undefined>, cli: string) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "example-test", version: "0" });
  const transport = new StdioClientTransport({
    command: "bun",
    args: [cli, "mcp"],
    cwd,
    env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
    stderr: "pipe",
  });
  await client.connect(transport);
  return {
    async call(name: string, args: Record<string, unknown>) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text: string }[]).map((part) => part.text).join("\n");
      return { text, json: JSON.parse(text) as { status?: string } };
    },
    close: () => client.close(),
  };
}

async function finished(proc: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<{ code: number; out: string; err: string }> {
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}
