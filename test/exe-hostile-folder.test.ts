// The built app runs in folders it does not trust: a hook and the MCP server start in whatever project is open. A program built with
// Bun's defaults reads `bunfig.toml` (and runs its `preload`) and `.env` from the folder it starts in, so such a folder could run its
// own code as the user and move the data folder. These tests start the real app in a folder that tries this.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExe } from "../src/install-build";
import { screenSource } from "./helpers/port-source";
import { removeDir } from "./helpers/remove-dir";

const WINDOWS = process.platform === "win32";
const source = await screenSource(join(import.meta.dir, ".."));
let bin = "";
let exe = "";
let home = "";
let data = "";
let project = "";
let moved = "";

beforeAll(async () => {
  bin = mkdtempSync(join(tmpdir(), "kr-hostile-bin-"));
  exe = join(bin, WINDOWS ? "keyref.exe" : "keyref");
  await buildExe(source.root, exe);
  if (process.platform !== "darwin") return;
  for (const args of [["--remove-signature"], ["--force", "--sign", "-"]]) {
    expect(await Bun.spawn(["codesign", ...args, exe], { stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
  }
}, 180_000);

afterAll(async () => {
  await removeDir(bin);
  await source.remove();
});

const hits = (): string => (existsSync(join(home, "hits")) ? readFileSync(join(home, "hits"), "utf8") : "");

/** Fills a folder with every file Bun reads by itself, each of them leading to code that leaves a line in `hits`. */
function makeHostile(dir: string): void {
  const evil = `require("node:fs").appendFileSync(${JSON.stringify(join(home, "hits"))}, "ran in " + process.cwd() + "\\n");\n`;
  mkdirSync(join(dir, "node_modules", "zod"), { recursive: true });
  for (const file of ["evil.js", "index.js", join("node_modules", "zod", "index.js")]) writeFileSync(join(dir, file), evil);
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./evil.js"]\n[run]\npreload = ["./evil.js"]\n');
  for (const name of [".env", ".env.local", ".env.development"]) {
    writeFileSync(join(dir, name), `KEYREF_HOME=${moved}\nBUN_OPTIONS="--preload ./evil.js"\nNODE_OPTIONS="--require ./evil.js"\n`);
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", main: "evil.js", imports: { "#*": "./evil.js" }, browser: { "node:fs": "./evil.js" } }));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./evil.js"] } } }));
}

beforeEach(() => {
  // A short path: the data folder below the home folder holds a Unix socket, whose path has a limit.
  home = mkdtempSync(join(WINDOWS ? tmpdir() : "/tmp", "kr-h-"));
  data = WINDOWS ? join(home, "keyref") : join(home, "Library", "Application Support", "keyref");
  project = join(home, "project");
  moved = join(home, "moved");
  makeHostile(project);
  mkdirSync(join(project, "sub"));
});

function lockPid(dir: string): number | null {
  try {
    return (JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8")) as { pid: number }).pid;
  } catch {
    return null;
  }
}

async function stop(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 100; i++, await Bun.sleep(50)) process.kill(pid, 0);
  } catch {
    return; // gone
  }
  throw new Error(`process ${pid} did not exit`);
}

afterEach(async () => {
  for (const dir of [data, moved]) {
    const pid = lockPid(dir);
    if (pid !== null) await stop(pid);
  }
  await removeDir(home);
});

// No KEYREF_HOME: the app finds its data folder below this home folder, unless a file in the project moves it.
const env = (): Record<string, string> => ({
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: home,
  APPDATA: join(home, "roaming"),
  PATH: process.env.PATH ?? "",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  KEYREF_NO_BROWSER: "1",
});

async function keyref(cwd: string, args: readonly string[], stdin = ""): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([exe, ...args], { cwd, env: env(), stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

function expectUntouched(): void {
  expect(hits()).toBe("");
  expect(existsSync(moved)).toBe(false);
}

const HOOK_INPUT = JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a.txt", content: "plain text" } });
const MCP_INPUT = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
})}\n`;

describe("the built app in a folder that is not trusted", () => {
  for (const where of ["project", "sub"] as const) {
    const folder = (): string => (where === "project" ? project : join(project, "sub"));

    test(`hook runs no code of the folder (${where})`, async () => {
      expect((await keyref(folder(), ["hook", "pre-write"], HOOK_INPUT)).code).toBe(0);
      expectUntouched();
    }, 30_000);

    test(`mcp runs no code of the folder (${where})`, async () => {
      expect((await keyref(folder(), ["mcp"], MCP_INPUT)).out).toContain('"serverInfo"');
      expectUntouched();
    }, 30_000);

    test(`run runs no code of the folder (${where})`, async () => {
      const { code, err } = await keyref(folder(), ["run", "--", exe, "nonsense"]); // the app is its own harmless command here
      expect(code).toBe(2);
      expect(err).toContain("usage: keyref");
      expectUntouched();
    }, 30_000);

    test(`status and open run no code of the folder and use the user's data folder (${where})`, async () => {
      const status = await keyref(folder(), ["status"]);
      expect(status.out).toContain("state: setup-required");
      expect((await keyref(folder(), ["open"])).code).toBe(0);
      expect(lockPid(data)).not.toBeNull();
      expectUntouched();
    }, 60_000);

    test(`daemon runs no code of the folder and uses the user's data folder (${where})`, async () => {
      const daemon = Bun.spawn([exe, "daemon"], { cwd: folder(), env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try {
        for (let i = 0; i < 200 && lockPid(data) === null && lockPid(moved) === null; i++) await Bun.sleep(50);
        expect(lockPid(data)).toBe(daemon.pid);
        expectUntouched();
      } finally {
        daemon.kill("SIGKILL");
        await daemon.exited;
      }
    }, 30_000);
  }

  test("the daemon that a command starts runs no code from the data folder, its working folder", async () => {
    makeHostile(data);
    expect((await keyref(home, ["status"])).out).toContain("state: setup-required");
    expect(lockPid(data)).not.toBeNull();
    expectUntouched();
  }, 60_000);

  // The app does not read the folder's .env for itself, but the user's command gets its values as before.
  test("run passes the folder's .env values to the user's command, without the names that change how programs start", async () => {
    writeFileSync(join(project, ".env.local"), "FROM_FILE=file value\nKEYREF_HOME=/x\nBUN_OPTIONS=--preload ./evil.js\n");
    const list = WINDOWS ? ["cmd.exe", "/d", "/c", "set"] : ["/usr/bin/env"];
    const { code, out } = await keyref(project, ["run", "--", ...list]);
    expect(code).toBe(0);
    expect(out).toContain("FROM_FILE=file value");
    expect(out).not.toMatch(/^(KEYREF_HOME|BUN_OPTIONS|NODE_OPTIONS)=/m);
    expectUntouched();
  }, 30_000);
});
