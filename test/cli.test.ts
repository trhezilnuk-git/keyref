// The command table of src/cli.ts against an in-process daemon: `keyref setup`, and what `keyref status` says when the
// screen could not be started. Neighbours: test/daemon.test.ts (the daemon), test/client.test.ts (the IPC client).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli";
import { startDaemon } from "../src/daemon";
import { DAY_MS, startState, writeKeyCheck } from "../src/keycheck";
import { WEB_PORT } from "../src/protocol";
import { writeRemote } from "../src/state-files";
import { en } from "./helpers/ui-text";
import { makeFixture } from "./helpers/core-fixture";

const savedHome = process.env.KEYREF_HOME;
let home = "";
const daemons: Awaited<ReturnType<typeof startDaemon>>[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kr-cli-"));
  process.env.KEYREF_HOME = home;
});
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close();
  rmSync(home, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.KEYREF_HOME;
  else process.env.KEYREF_HOME = savedHome;
});

// Runs a command and returns what it printed. Only stdout and stderr are replaced, and only for the run.
async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const writeOut = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => ((out += String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => ((err += String(chunk)), true)) as typeof process.stderr.write;
  try {
    return { code: await main(argv), out, err };
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
  }
}

async function start(opts: Parameters<typeof startDaemon>[0] = {}): Promise<{ opened: string[] }> {
  const opened: string[] = [];
  daemons.push(await startDaemon({ openBrowser: async (url) => void opened.push(url), ...opts }));
  return { opened };
}

const screen = { web: async () => ({ url: "http://127.0.0.1:47999", close: async () => {} }) };

test("keyref setup opens the setup page of the screen and prints its address, nothing else", async () => {
  const { opened } = await start(screen);
  const r = await run("setup");
  expect(r.code).toBe(0);
  expect(opened).toEqual(["http://127.0.0.1:47999/#/setup"]);
  expect(r.out).toContain("http://127.0.0.1:47999/#/setup");
});

test("keyref setup without a screen says so and exits 1", async () => {
  await start();
  const r = await run("setup");
  expect(r.code).toBe(1);
  expect(r.err).toContain("web interface is not running");
});

test("keyref status names the port and the way out when the screen could not be started", async () => {
  await start();
  const r = await run("status");
  expect(r.code).toBe(0);
  expect(r.out).toContain("web: not running");
  expect(r.out).toContain(String(WEB_PORT));
  expect(r.out).toContain("another program");
});

test("keyref status with a running screen prints its address and no warning", async () => {
  await start(screen);
  const r = await run("status");
  expect(r.out).toContain("web: http://127.0.0.1:47999");
  expect(r.out).not.toContain("another program");
});

// D135 (A7): one line for the initial key check. The day is the computer's own (local) date, the way the person reads it.
describe("keyref status and a computer that keeps its data to itself", () => {
  let fx: Awaited<ReturnType<typeof makeFixture>>;
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.dispose());
  const REMOTE = { format: 1, repo: "me/vault", ownerId: 1, repoId: 2, confirmedAt: null, inherited: false, askOwner: false, stopped: null } as const;
  const syncLine = async (): Promise<string | undefined> => (await run("status")).out.split("\n").find((line) => line.startsWith("sync:"));

  test("no repository: it says so, in the words of the screen, and not that something waits", async () => {
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    await start();
    expect(await syncLine()).toBe(`sync: ${en("chip.off").toLowerCase()}`);
  });
  test("with a repository it is still synced or pending", async () => {
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    await writeRemote(home, REMOTE);
    await start();
    expect(await syncLine()).toBe("sync: pending");
  });
  test("a problem is never hidden", async () => {
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    const state = { status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: "corrupt" } as const;
    await start({ sync: () => ({ state: () => state, syncNow: async () => state, startPolling: () => () => {} }) });
    expect(await syncLine()).toBe("sync: pending (corrupt)");
  });
  test("before the first setup nothing is kept yet", async () => {
    await start();
    expect(await syncLine()).toBe("sync: pending");
  });
});

describe("keyref status and the initial key check", () => {
  let fx: Awaited<ReturnType<typeof makeFixture>>;
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.dispose());
  const device = (): void => copyFileSync(fx.deviceJson, join(home, "device.json"));

  test("A1: a device set up before this version gets its state when the daemon starts: due in seven days", async () => {
    device();
    await start();
    const saved = JSON.parse(readFileSync(join(home, "keycheck.json"), "utf8"));
    expect(Date.parse(saved.dueAt) - Date.parse(saved.createdAt)).toBe(7 * DAY_MS);
  });

  test("before the setup: no line about it", async () => {
    await start();
    expect((await run("status")).out).not.toContain("key check");
  });

  test("not due yet: the next date", async () => {
    device();
    const state = startState("joined", Date.now(), null);
    await writeKeyCheck(home, state);
    await start();
    const due = new Date(state.dueAt);
    const day = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`;
    expect((await run("status")).out).toContain(`key check: next on ${day}`);
  });

  test("due or overdue: says it is needed and where to do it", async () => {
    device();
    await writeKeyCheck(home, startState("new", Date.now() - 8 * DAY_MS, null));
    await start();
    expect((await run("status")).out).toContain("key check: needed: type the initial key on the keyref screen (keyref open)");
  });
});

test("keyref open --reset-access replaces the key before opening, prints the address only, and says so on stderr (D72)", async () => {
  const events: string[] = [];
  const { opened } = await start({
    web: async () => ({
      url: "http://127.0.0.1:47999",
      resetAccess: async () => void events.push("reset"),
      close: async () => {},
    }),
  });
  const result = await run("open", "--reset-access");
  expect(result.code).toBe(0);
  expect(result.out).toBe("http://127.0.0.1:47999/\n");
  expect(result.err).toContain("replaced");
  expect(events).toEqual(["reset"]);
  expect(opened).toEqual(["http://127.0.0.1:47999/"]);
});

test("the flag works before or after the target; a plain open never replaces the key", async () => {
  const events: string[] = [];
  const { opened } = await start({
    web: async () => ({ url: "http://127.0.0.1:47999", resetAccess: async () => void events.push("reset"), close: async () => {} }),
  });
  expect((await run("open", "--reset-access", "unlock")).out).toBe("http://127.0.0.1:47999/#/unlock\n");
  expect(events).toEqual(["reset"]);
  await run("open", "unlock");
  expect(events).toEqual(["reset"]);
  expect(opened).toHaveLength(2);
});

test("keyref open rejects unknown arguments", async () => {
  const result = await run("open", "home", "extra");
  expect(result.code).toBe(2);
  expect(result.err).toContain("--reset-access");
});
