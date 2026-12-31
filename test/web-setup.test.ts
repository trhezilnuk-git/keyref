// The setup routes of the screen (design §4.4, S12, D55): /web/setup/new, /web/setup/new/confirm, /web/setup/remote.
// Taking a vault over and an address in the setup: test/web-remote.test.ts. Neighbours: test/web.test.ts (the other routes, the same harness idea), test/setup.test.ts (the port behind them).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCore, type Core } from "../src/core";
import { createSetup, forwardingSetup, PENDING_TTL_MS } from "../src/setup";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { makeWorld, type World } from "./helpers/sync-world";
import { timedFetch } from "./helpers/timed-fetch";

setDefaultTimeout(60_000);

const PASSWORD = "correct horse battery staple";
const KEY_HEADER = "x-keyref-web-key";
const PLACES = ["paper", "password-manager"]; // B (D135): the setup now needs two different kinds of place

let world: World;
const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await world.dispose();
});

type Screen = { core: Core; home: string; url: string; origin: string; key: string; clock: { now: number } };

async function screen(): Promise<Screen> {
  const home = makeHome(null);
  cleanups.push(home.dispose);
  const clock = { now: Date.parse("2026-12-25T05:00:00.000Z") };
  const forwarding = forwardingSetup();
  const core = await createCore({ home: home.home, sync: { state: () => ({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null }), syncNow: async () => ({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null }), startPolling: () => () => {} }, setup: forwarding.port, log: () => {} });
  forwarding.use(createSetup({ home: home.home, git: world.gitRaw, core, now: () => clock.now }));
  const web = await startWeb(core, { port: 0, home: home.home });
  cleanups.push(web.close);
  return { core, home: home.home, url: web.url, origin: web.url, key: readFileSync(join(home.home, "web-access.key"), "utf8"), clock };
}

async function call(s: Screen, method: string, path: string, body?: unknown, over: { key?: string | null; session?: string } = {}): Promise<{ status: number; text: string; json: () => any }> {
  const headers: Record<string, string> = { origin: s.origin };
  const key = over.key === undefined ? s.key : over.key;
  if (key !== null) headers[KEY_HEADER] = key;
  if (over.session) headers.authorization = `Bearer ${over.session}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return timedFetch(`${s.url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, async (res) => {
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) };
  });
}

const begin = async (s: Screen): Promise<{ pendingId: string; initialKey: string }> => {
  const r = await call(s, "POST", "/web/setup/new", {});
  expect(r.status).toBe(200);
  return r.json();
};

test("the screen learns from /web/state that a new device can start fresh", async () => {
  const s = await screen();
  expect((await call(s, "GET", "/web/state")).json()).toEqual({ state: "setup-required", setup: "new" });
});

test("D55: every setup path needs the web access key, before the body or anything else is looked at", async () => {
  const s = await screen();
  for (const [method, path] of [["POST", "/web/setup/new"], ["POST", "/web/setup/new/confirm"], ["POST", "/web/setup/remote"]] as const) {
    for (const key of [null, "x".repeat(43)]) {
      const r = await call(s, method, path, {}, { key });
      expect([path, r.status]).toEqual([path, 403]);
      expect(r.json().error.reason).toBe("web_access_key");
    }
  }
  expect(await world.git(world.bare, "for-each-ref")).toBe(""); // nothing was started anywhere
});

test("new: the key and the pending id come in the answer that made them; a second call replaces the first (D81) and shows the old ones nowhere", async () => {
  const s = await screen();
  const first = await begin(s);
  expect(Object.keys(first).sort()).toEqual(["initialKey", "pendingId"]); // the key is given once, in one place
  expect(first.pendingId).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const second = await call(s, "POST", "/web/setup/new", {});
  expect(second.status).toBe(200);
  expect(second.text).not.toContain(first.initialKey);
  expect(second.text).not.toContain(first.pendingId);
  const next = second.json();
  expect(next.pendingId).not.toBe(first.pendingId);
  // the first slot is gone: its id is refused, the new pair finishes the setup
  const stale = await call(s, "POST", "/web/setup/new/confirm", { pendingId: first.pendingId, initialKey: first.initialKey, password: PASSWORD, places: PLACES });
  expect(stale.status).toBe(403);
  expect(stale.json().error.reason).toBe("setup_replaced"); // the screen can say why: another screen made a new initial key
  expect(existsSync(join(s.home, "device.json"))).toBe(false);
  const done = await call(s, "POST", "/web/setup/new/confirm", { pendingId: next.pendingId, initialKey: next.initialKey, password: PASSWORD, places: PLACES });
  expect(done.status).toBe(200);
  expect((await call(s, "GET", "/web/state")).text).not.toContain(next.initialKey);
});

test("new: a restart needs the access key", async () => {
  const s = await screen();
  const first = await begin(s);
  const without = await call(s, "POST", "/web/setup/new", {}, { key: null });
  expect(without.status).toBe(403);
  const wrong = await call(s, "POST", "/web/setup/new", {}, { key: "x".repeat(s.key.length) });
  expect(wrong.status).toBe(403);
  // the open setup is still the first one
  const ok = await call(s, "POST", "/web/setup/new/confirm", { pendingId: first.pendingId, initialKey: first.initialKey, password: PASSWORD, places: PLACES });
  expect(ok.status).toBe(200);
});

test("new: nothing is written until confirm; a wrong pending id or a wrong retyped key changes nothing", async () => {
  const s = await screen();
  const { pendingId, initialKey } = await begin(s);
  expect(existsSync(join(s.home, "device.json"))).toBe(false);
  const wrongId = await call(s, "POST", "/web/setup/new/confirm", { pendingId: "A".repeat(43), initialKey, password: PASSWORD, places: PLACES });
  expect(wrongId.status).toBe(403);
  expect(wrongId.text).not.toContain(initialKey);
  const wrongKey = await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey: "AAAAA-AAAAA", password: PASSWORD, places: PLACES });
  expect(wrongKey.status).toBe(400);
  expect(wrongKey.json().error.code).toBe("wrong_initial_key");
  expect(existsSync(join(s.home, "device.json"))).toBe(false);
  expect(await world.git(world.bare, "for-each-ref")).toBe("");
});

test("new: a body without a password is refused; a short password is a bad request and the setup stays open", async () => {
  const s = await screen();
  const { pendingId, initialKey } = await begin(s);
  expect((await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, places: PLACES })).status).toBe(403);
  expect((await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: "short", places: PLACES })).status).toBe(400);
  expect((await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, extra: 1, places: PLACES })).status).toBe(400);
  expect(existsSync(join(s.home, "device.json"))).toBe(false);
  const done = await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, places: PLACES });
  expect(done.status).toBe(200);
});

test("new: confirm sets the device up and logs in: the session works and the setup paths close (409)", async () => {
  const s = await screen();
  const { pendingId, initialKey } = await begin(s);
  const done = await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, places: PLACES });
  expect(done.status).toBe(200);
  const { session, expiresAt } = done.json();
  expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(Number.isNaN(Date.parse(expiresAt))).toBe(false);
  expect(existsSync(join(s.home, "device.json"))).toBe(true);
  expect((await call(s, "GET", "/web/secrets", undefined, { session })).json()).toEqual({ items: [] });
  expect((await call(s, "GET", "/web/state")).json()).toEqual({ state: "unlocked", setup: "done" });
  for (const path of ["/web/setup/new", "/web/setup/new/confirm", "/web/setup/remote"]) {
    expect([path, (await call(s, "POST", path, { pendingId, initialKey, password: PASSWORD })).status]).toEqual([path, 409]);
  }
  expect((await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, places: PLACES })).text).not.toContain(initialKey);
});

test("S12: after ten minutes the pending setup is gone (404) and a new one can be made", async () => {
  const s = await screen();
  const { pendingId, initialKey } = await begin(s);
  s.clock.now += PENDING_TTL_MS + 1;
  const late = await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, places: PLACES });
  expect(late.status).toBe(404);
  expect(existsSync(join(s.home, "device.json"))).toBe(false);
  const next = await begin(s);
  expect(next.initialKey).not.toBe(initialKey);
});

test("confirm without any pending setup is 404, never a way to learn about one", async () => {
  const s = await screen();
  expect((await call(s, "POST", "/web/setup/new/confirm", { pendingId: "A".repeat(43), initialKey: "x", password: PASSWORD, places: PLACES })).status).toBe(404);
});

test("an error without a reason has no reason field", async () => {
  const s = await screen();
  const r = await call(s, "POST", "/web/setup/new/confirm", { pendingId: "x".repeat(10), initialKey: "y", password: PASSWORD, places: PLACES });
  expect(Object.keys(r.json().error).sort()).toEqual(["code", "message"]);
});

// Two screens: the second made a new initial key, so the first one's key is no longer one that can set anything up. The first one
// is told why (a reason word), and no way opens for the old key: with the new id it is a wrong key, with the old id it is refused.
test("two screens: the screen that was replaced is told so, and the old key sets nothing up", async () => {
  const s = await screen();
  const one = await begin(s);
  const two = await begin(s);
  const old = await call(s, "POST", "/web/setup/new/confirm", { pendingId: one.pendingId, initialKey: one.initialKey, password: PASSWORD, places: PLACES });
  expect([old.status, old.json().error.code, old.json().error.reason]).toEqual([403, "forbidden", "setup_replaced"]);
  const mixed = await call(s, "POST", "/web/setup/new/confirm", { pendingId: two.pendingId, initialKey: one.initialKey, password: PASSWORD, places: PLACES });
  expect([mixed.status, mixed.json().error.code]).toEqual([400, "wrong_initial_key"]);
  expect(mixed.json().error.reason).toBeUndefined();
  expect(existsSync(join(s.home, "device.json"))).toBe(false);
  expect(await world.git(world.bare, "for-each-ref")).toBe("");
});
