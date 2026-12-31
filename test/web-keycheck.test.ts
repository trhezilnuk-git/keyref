// The initial key check on the screen's routes (D135, D137) and the two kinds of place the setup now asks for (B). A real
// setup through the routes gives a real initial key and vault file. Neighbours: test/web-setup.test.ts (the same harness),
// test/core-keycheck.test.ts (the core behind these routes).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCore, type Core } from "../src/core";
import { formatInitialKey, generateInitialKey } from "../src/crypto";
import { IPC_SCHEMAS } from "../src/protocol";
import { createSetup, forwardingSetup } from "../src/setup";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { makeWorld, type World } from "./helpers/sync-world";
import { timedFetch } from "./helpers/timed-fetch";

setDefaultTimeout(60_000);

const PASSWORD = "correct horse battery staple";
const KEY_HEADER = "x-keyref-web-key";
const PLACES = ["paper", "password-manager"];

let world: World;
const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await world.dispose();
});

type Screen = { core: Core; home: string; url: string; key: string; logs: string[] };

async function screen(): Promise<Screen> {
  const home = makeHome(null);
  cleanups.push(home.dispose);
  const logs: string[] = [];
  const forwarding = forwardingSetup();
  const pending = { status: "pending" as const, lastSyncedAt: null, lastSeenRemote: null, problem: null };
  const core = await createCore({ home: home.home, sync: { state: () => pending, syncNow: async () => pending, startPolling: () => () => {} }, setup: forwarding.port, log: (l) => void logs.push(l) });
  forwarding.use(createSetup({ home: home.home, git: world.gitRaw, core }));
  const web = await startWeb(core, { port: 0, home: home.home });
  cleanups.push(web.close);
  return { core, home: home.home, url: web.url, key: readFileSync(join(home.home, "web-access.key"), "utf8"), logs };
}

type Reply = { status: number; text: string; json: () => any };
async function call(s: Screen, method: string, path: string, body?: unknown, session?: string): Promise<Reply> {
  const headers: Record<string, string> = { origin: s.url, [KEY_HEADER]: s.key };
  if (session) headers.authorization = `Bearer ${session}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return timedFetch(`${s.url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, async (res) => {
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) };
  });
}

// A new vault set up through the screen: its initial key and the session the setup logs in with.
async function setUp(s: Screen): Promise<{ initialKey: string; session: string }> {
  const made = (await call(s, "POST", "/web/setup/new", {})).json();
  const done = await call(s, "POST", "/web/setup/new/confirm", { pendingId: made.pendingId, initialKey: made.initialKey, password: PASSWORD, places: PLACES });
  expect(done.status).toBe(200);
  return { initialKey: made.initialKey, session: done.json().session };
}

test("B: the setup confirm needs two different kinds of place, and keeps only the kinds", async () => {
  const s = await screen();
  const made = (await call(s, "POST", "/web/setup/new", {})).json();
  const send = (places: unknown) => call(s, "POST", "/web/setup/new/confirm", { pendingId: made.pendingId, initialKey: made.initialKey, password: PASSWORD, ...(places === undefined ? {} : { places }) });
  for (const bad of [undefined, [], ["paper"], ["paper", "paper"], ["paper", "drawer"], ["paper", "safe", "other"], "paper"]) {
    expect((await send(bad)).status).toBe(400);
  }
  expect((await send(PLACES)).status).toBe(200);
  expect(JSON.parse(readFileSync(join(s.home, "keycheck.json"), "utf8")).places).toEqual(PLACES);
});

test("the view needs a session; it shows the stage, the dates and the kinds of place", async () => {
  const s = await screen();
  const { session } = await setUp(s);
  expect((await call(s, "GET", "/web/keycheck")).status).toBe(401);
  const r = await call(s, "GET", "/web/keycheck", undefined, session);
  expect(r.status).toBe(200);
  expect(r.json().check).toMatchObject({ stage: "ok", places: PLACES, lastCheckAt: null, snoozedUntil: null });
});

test("the right key passes; the reply and the log hold nothing of it", async () => {
  const s = await screen();
  const { initialKey, session } = await setUp(s);
  expect((await call(s, "POST", "/web/keycheck", { initialKey })).status).toBe(401);
  const r = await call(s, "POST", "/web/keycheck", { initialKey: initialKey.toLowerCase() }, session);
  expect(r.status).toBe(200);
  expect(r.json().check.stage).toBe("ok");
  expect(r.json().check.lastCheckAt).not.toBeNull();
  const plain = initialKey.replaceAll("-", "");
  expect(r.text.toUpperCase().replaceAll("-", "")).not.toContain(plain.slice(0, 12));
  expect(s.logs.join("\n").toUpperCase()).not.toContain(plain.slice(0, 12));
});

test("K3: a wrong key, a wrong shape or a wrong body: fixed texts, never the input or the rule that failed", async () => {
  const s = await screen();
  const { session } = await setUp(s);
  const other = formatInitialKey(generateInitialKey());
  const marker = "MARKER-ZQXJ-1234";
  for (const body of [{ initialKey: other }, { initialKey: marker }, { initialKey: marker, extra: 1 }, { initialKey: 42 }, { key: marker }, { initialKey: "x".repeat(300) }]) {
    const r = await call(s, "POST", "/web/keycheck", body, session);
    expect([400]).toContain(r.status);
    expect(r.text).not.toContain(marker);
    expect(r.text).not.toContain(other.slice(0, 11));
    expect(r.text).not.toContain("initialKey"); // no field path or rule name either
  }
  expect(s.logs.join("\n")).not.toContain(marker);
});

test("putting it off while ok is refused (409); the routes do not exist for IPC", async () => {
  const s = await screen();
  const { session } = await setUp(s);
  expect((await call(s, "POST", "/web/keycheck/snooze", {}, session)).status).toBe(409);
  expect(Object.keys(IPC_SCHEMAS).filter((p) => /check|initial/i.test(p))).toEqual([]);
});
