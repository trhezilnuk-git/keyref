// The password change route of the screen (D74): POST /web/password. Same harness as test/web-setup.test.ts.
// The port behind it: test/setup.test.ts. The password gate: test/setup-core.test.ts.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCore, type Core } from "../src/core";
import { createSetup, forwardingSetup } from "../src/setup";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { makeWorld, type World } from "./helpers/sync-world";
import { timedFetch } from "./helpers/timed-fetch";

setDefaultTimeout(60_000);

const PASSWORD = "correct horse battery staple";
const KEY_HEADER = "x-keyref-web-key";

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

let screens = 0;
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


const NEW_PASSWORD = "a brand new password";
const PLACES = ["paper", "password-manager"]; // B (D135): the setup now needs two different kinds of place

// A device set up through the screen itself, logged in.
async function loggedIn(): Promise<{ s: Screen; session: string }> {
  const s = await screen();
  const { pendingId, initialKey } = (await call(s, "POST", "/web/setup/new", {})).json();
  const done = await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, places: PLACES });
  expect(done.status).toBe(200);
  return { s, session: done.json().session };
}

const login = (s: Screen, password: string) => call(s, "POST", "/web/session", { password });

test("a new password replaces the old one for this device; the open session keeps working", async () => {
  const { s, session } = await loggedIn();
  const before = readFileSync(join(s.home, "device.json"), "utf8");
  const r = await call(s, "POST", "/web/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { session });
  expect(r.status).toBe(200);
  expect(r.json()).toEqual({});
  expect(readFileSync(join(s.home, "device.json"), "utf8")).not.toBe(before);
  expect((await call(s, "GET", "/web/secrets", undefined, { session })).status).toBe(200);
  await call(s, "POST", "/web/lock", {}, { session });
  expect((await login(s, PASSWORD)).status).toBe(401);
  expect((await login(s, NEW_PASSWORD)).status).toBe(200);
});

test("a wrong current password is refused and nothing changes", async () => {
  const { s, session } = await loggedIn();
  const before = readFileSync(join(s.home, "device.json"), "utf8");
  const r = await call(s, "POST", "/web/password", { password: "not the password", newPassword: NEW_PASSWORD }, { session });
  expect(r.status).toBe(401);
  expect(r.json().error.code).toBe("wrong_password");
  expect(readFileSync(join(s.home, "device.json"), "utf8")).toBe(before);
  expect((await login(s, PASSWORD)).status).toBe(200);
});

test("a new password under 12 characters is refused and nothing changes", async () => {
  const { s, session } = await loggedIn();
  const before = readFileSync(join(s.home, "device.json"), "utf8");
  const r = await call(s, "POST", "/web/password", { password: PASSWORD, newPassword: "short" }, { session });
  expect(r.status).toBe(400);
  expect(r.json().error.code).toBe("bad_request");
  expect(readFileSync(join(s.home, "device.json"), "utf8")).toBe(before);
});

test("it needs a session and the access key, and only the two fields", async () => {
  const { s, session } = await loggedIn();
  const body = { password: PASSWORD, newPassword: NEW_PASSWORD };
  expect((await call(s, "POST", "/web/password", body)).status).toBe(401);
  expect((await call(s, "POST", "/web/password", body, { session, key: null })).status).toBe(403);
  expect((await call(s, "POST", "/web/password", { ...body, extra: 1 }, { session })).status).toBe(400);
  expect((await call(s, "POST", "/web/password", { password: PASSWORD }, { session })).status).toBe(400);
  expect((await login(s, PASSWORD)).status).toBe(200); // none of those changed it
});

test("neither password appears in any answer", async () => {
  const { s, session } = await loggedIn();
  const ok = await call(s, "POST", "/web/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { session });
  const bad = await call(s, "POST", "/web/password", { password: "wrong wrong wrong", newPassword: "x".repeat(20) }, { session });
  for (const text of [ok.text, bad.text]) for (const secret of [PASSWORD, NEW_PASSWORD, "wrong wrong wrong"]) expect(text).not.toContain(secret);
});

// D77: a changed password ends every other web session; only the one that changed it goes on.
const second = async (s: Screen): Promise<string> => {
  const r = await login(s, PASSWORD);
  expect(r.status).toBe(200);
  return r.json().session;
};
const secrets = (s: Screen, session: string) => call(s, "GET", "/web/secrets", undefined, { session });

test("D77: after a successful change the session that made it works and every other session is ended", async () => {
  const { s, session } = await loggedIn();
  const other = await second(s);
  const third = await second(s);
  expect((await secrets(s, other)).status).toBe(200);
  const r = await call(s, "POST", "/web/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { session });
  expect(r.status).toBe(200);
  expect((await secrets(s, session)).status).toBe(200);
  expect((await secrets(s, other)).status).toBe(401);
  expect((await secrets(s, third)).status).toBe(401);
  expect((await call(s, "POST", "/web/password", { password: NEW_PASSWORD, newPassword: PASSWORD }, { session: other })).status).toBe(401);
});

test("D77: a failed change (wrong password, short password, bad body) ends no session", async () => {
  const { s, session } = await loggedIn();
  const other = await second(s);
  const attempts: unknown[] = [
    { password: "not the password", newPassword: NEW_PASSWORD },
    { password: PASSWORD, newPassword: "short" },
    { password: PASSWORD },
  ];
  for (const body of attempts) expect((await call(s, "POST", "/web/password", body, { session })).status).toBeGreaterThanOrEqual(400);
  expect((await secrets(s, session)).status).toBe(200);
  expect((await secrets(s, other)).status).toBe(200);
});

test("D77: a session made after the change is not touched by it", async () => {
  const { s, session } = await loggedIn();
  await call(s, "POST", "/web/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { session });
  const later = (await login(s, NEW_PASSWORD)).json().session as string;
  expect((await secrets(s, later)).status).toBe(200);
});
