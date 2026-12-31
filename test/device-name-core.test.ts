// Computer names through the real first setup and the screen's routes (S08-2 A): the first name is the computer's own name,
// sealed (nothing readable in the file), the records and conflicts the screen gets carry the name and the flag next to the id,
// an unknown id gives a null name, and changing the name needs a session, the access key and the password again.
// Same harness as test/web-password.test.ts: real core, real setup, real web server on another port, a bare repository in a
// temporary folder. The computer's own name is injected, so no program runs. Fake values only.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCore, type Core } from "../src/core";
import { deviceNamePath, sealDeviceName } from "../src/device-name";
import { createSetup, forwardingSetup } from "../src/setup";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { MINE, setupGate } from "./helpers/setup-gate";
import { makeWorld, type World } from "./helpers/sync-world";
import { timedFetch } from "./helpers/timed-fetch";
import { writeRecord } from "../src/store";
setDefaultTimeout(60_000);
const PASSWORD = "correct horse battery staple";
const KEY_HEADER = "x-keyref-web-key";
const PLACES = ["paper", "password-manager"];
const OTHER_ID = "bbbbbbbb-1111-4222-8333-444444444444";
const UNNAMED_ID = "cccccccc-1111-4222-8333-444444444444";
let world: World;
const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await world.dispose();
});
type Screen = { core: Core; home: string; url: string; key: string };
let screens = 0;
async function screen(computerName: string): Promise<Screen> {
  const home = makeHome(null);
  cleanups.push(home.dispose);
  const forwarding = forwardingSetup();
  const idle = { status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null } as const;
  const core = await createCore({ home: home.home, sync: { state: () => idle, syncNow: async () => idle, startPolling: () => () => {} }, setup: forwarding.port, remote: () => g.gate, log: () => {} });
  const g = setupGate(world, home.home, core);
  forwarding.use(createSetup({ home: home.home, git: g.git, core, now: () => Date.parse("2026-12-25T05:00:00.000Z"), computerName: async () => computerName }));
  const web = await startWeb(core, { port: 0, home: home.home });
  cleanups.push(web.close);
  return { core, home: home.home, url: web.url, key: readFileSync(join(home.home, "web-access.key"), "utf8") };
}
async function call(s: Screen, method: string, path: string, body?: unknown, over: { key?: string | null; session?: string } = {}): Promise<{ status: number; json: () => any }> {
  const headers: Record<string, string> = { origin: s.url };
  const key = over.key === undefined ? s.key : over.key;
  if (key !== null) headers[KEY_HEADER] = key;
  if (over.session) headers.authorization = `Bearer ${over.session}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return timedFetch(`${s.url}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, async (res) => {
    const text = await res.text();
    return { status: res.status, json: () => JSON.parse(text) };
  });
}
async function firstSetup(s: Screen): Promise<{ session: string; initialKey: string }> {
  const { pendingId, initialKey } = (await call(s, "POST", "/web/setup/new", {})).json();
  const done = await call(s, "POST", "/web/setup/new/confirm", { pendingId, initialKey, password: PASSWORD, places: PLACES, remote: MINE });
  expect([done.status, done.json().remote]).toEqual([200, { ok: true }]);
  await world.git(join(s.home, "vault"), "push", "--quiet", "origin", "HEAD:refs/heads/vault"); // the first sync (here a stand-in)
  return { session: done.json().session, initialKey };
}
const nameFiles = (s: Screen): string[] => readdirSync(join(s.home, "vault", "devices"));
test("the first setup makes the computer's own name, sealed, and the screen can read it", async () => {
  const marker = "Studio-Mac-7";
  const s = await screen(marker);
  const { session } = await firstSetup(s);
  const deviceId = JSON.parse(readFileSync(join(s.home, "device.json"), "utf8")).deviceId as string;
  expect(nameFiles(s)).toEqual([`${deviceId}.json`]);
  expect(readFileSync(join(s.home, "vault", "devices", `${deviceId}.json`), "utf8")).not.toContain(marker); // sealed: nothing readable
  expect((await call(s, "GET", "/web/device-name", undefined, { session })).json()).toEqual({ name: marker, mark: null });
});
test("a name that is too long or has bad characters is cut and cleaned at first, refused when a person types it", async () => {
  const s = await screen(`${"x".repeat(60)}/<b>`);
  const { session } = await firstSetup(s);
  const name = (await call(s, "GET", "/web/device-name", undefined, { session })).json().name as string;
  expect([...name].length).toBe(40);
  expect(name).toMatch(/^x+$/);
  const bad = await call(s, "POST", "/web/device-name", { password: PASSWORD, name: "a/b" }, { session });
  expect(bad.status).toBe(400);
  expect((await call(s, "GET", "/web/device-name", undefined, { session })).json().name).toBe(name);
});
test("a computer without a readable name is called Computer plus the first 4 of its id", async () => {
  const s = await screen("///");
  const { session } = await firstSetup(s);
  const deviceId = JSON.parse(readFileSync(join(s.home, "device.json"), "utf8")).deviceId as string;
  expect((await call(s, "GET", "/web/device-name", undefined, { session })).json().name).toBe(`Computer ${deviceId.slice(0, 4)}`);
});
test("changing the name needs a session, the access key and the password again", async () => {
  const s = await screen("Desk");
  const { session } = await firstSetup(s);
  const body = { password: PASSWORD, name: "Kitchen" };
  expect((await call(s, "POST", "/web/device-name", body)).status).toBe(401); // no session
  expect((await call(s, "POST", "/web/device-name", body, { session, key: null })).status).toBe(403); // no access key
  expect((await call(s, "POST", "/web/device-name", { ...body, password: "not the password" }, { session })).status).toBe(401);
  expect((await call(s, "GET", "/web/device-name", undefined, { session })).json().name).toBe("Desk");
  const ok = await call(s, "POST", "/web/device-name", body, { session });
  expect(ok.status).toBe(200);
  expect(ok.json()).toEqual({ name: "Kitchen", mark: null });
  expect((await call(s, "GET", "/web/device-name", undefined, { session })).json().name).toBe("Kitchen");
});
test("N1: a name that says this computer comes back with the first 8 characters of the id for the settings row", async () => {
  const s = await screen("Desk");
  const { session } = await firstSetup(s);
  const deviceId = JSON.parse(readFileSync(join(s.home, "device.json"), "utf8")).deviceId as string;
  const ok = await call(s, "POST", "/web/device-name", { password: PASSWORD, name: "Office (this computer)" }, { session });
  expect(ok.json()).toEqual({ name: "Office (this computer)", mark: deviceId.slice(0, 8) });
  expect((await call(s, "GET", "/web/device-name", undefined, { session })).json()).toEqual({ name: "Office (this computer)", mark: deviceId.slice(0, 8) });
});
test("a record and a conflict carry the name and the flag next to the id; an unknown id has a null name", async () => {
  const s = await screen("Desk");
  const { session, initialKey } = await firstSetup(s);
  const deviceId = JSON.parse(readFileSync(join(s.home, "device.json"), "utf8")).deviceId as string;
  const { deriveKeys, parseInitialKey } = await import("../src/crypto");
  const vaultId = JSON.parse(readFileSync(join(s.home, "vault", "vault.json"), "utf8")).vaultId as string;
  const keys = deriveKeys(parseInitialKey(initialKey), vaultId);
  const at = "2026-12-25T00:00:00.000Z";
  // a second computer's sealed name arrives with the vault folder, and a record of it has a conflict with an id nobody named
  writeFileSync(join(s.home, "vault", "devices", `${OTHER_ID}.json`), sealDeviceName({ format: 1, deviceId: OTHER_ID, name: "Desk", updatedAt: at }, keys, deviceNamePath(OTHER_ID)));
  await s.core.enqueue(async () => {
    await writeRecord(join(s.home, "vault"), { ref: "keyref://svc/mine?mcp=keyref", value: "FAKE-1", envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: at, updatedAt: at, deviceId, conflicts: [{ value: "FAKE-2", updatedAt: at, deviceId: OTHER_ID }, { value: "FAKE-3", updatedAt: at, deviceId: UNNAMED_ID }] }, keys);
  });
  const items = (await call(s, "GET", "/web/secrets", undefined, { session })).json().items as any[];
  const mine = items.find((i) => i.ref === "keyref://svc/mine?mcp=keyref");
  expect(mine).toMatchObject({ deviceId, deviceName: "Desk", thisDevice: true, deviceMark: deviceId.slice(0, 8) }); // the name is used twice: the id helps
  expect(mine.conflicts).toEqual([
    { updatedAt: at, deviceId: OTHER_ID, deviceName: "Desk", thisDevice: false, deviceMark: OTHER_ID.slice(0, 8) },
    { updatedAt: at, deviceId: UNNAMED_ID, deviceName: null, thisDevice: false, deviceMark: null },
  ]);
  expect(JSON.stringify(items)).not.toContain("FAKE-"); // no value on the wire
  // the record (audit) lines carry the same three fields: the screen finds the name by the id of the line
  const log = (await call(s, "GET", "/web/audit?limit=50", undefined, { session })).json().items as any[];
  expect(log.length).toBeGreaterThan(0);
  for (const line of log) expect(Object.keys(line).sort()).toEqual(["action", "at", "deviceId", "deviceMark", "deviceName", "projectId", "ref", "thisDevice"]);
  expect(log.find((l) => l.deviceId === deviceId)).toMatchObject({ deviceName: "Desk", thisDevice: true, deviceMark: deviceId.slice(0, 8) });
});
test("a computer that joins the vault gets its own name too, and still reads the others'", async () => {
  const first = await screen("Desk");
  const { initialKey } = await firstSetup(first);
  const second = await screen("Laptop");
  const joined = await call(second, "POST", "/web/setup/remote", { ...MINE, initialKey, password: PASSWORD });
  expect(joined.status).toBe(200);
  const session = joined.json().session as string;
  const ownId = JSON.parse(readFileSync(join(second.home, "device.json"), "utf8")).deviceId as string;
  expect(nameFiles(second)).toContain(`${ownId}.json`);
  expect((await call(second, "GET", "/web/device-name", undefined, { session })).json().name).toBe("Laptop");
});
