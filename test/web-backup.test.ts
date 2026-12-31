// The screen's routes of the file backup and the restore (design 4.3), on whole computers with a real web server on a free
// port. Neighbours: test/backup.test.ts and test/restore.test.ts (what the ports behind these routes do).
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IPC_SCHEMAS } from "../src/protocol";
import { restorePendingPath } from "../src/state-files";
import { startWeb } from "../src/web";
import { BACKUP_ROUTES } from "../src/web-backup";
import { makeBackupWorld, ref, type BackupWorld, type Computer } from "./helpers/backup-world";
import { fakeValue, makeFixture, PASSWORD, type Fixture } from "./helpers/core-fixture";
import { timedFetch } from "./helpers/timed-fetch";

setDefaultTimeout(60_000);

let fx: Fixture & { dispose(): void };
let world: BackupWorld;
let folder: string;
const cleanups: (() => Promise<void> | void)[] = [];
beforeAll(async () => void (fx = await makeFixture()));
afterAll(() => fx.dispose());
beforeEach(async () => {
  world = await makeBackupWorld(fx);
  folder = join(world.root, "disk");
  mkdirSync(folder);
  world.places.push({ name: "disk", path: folder, freeBytes: 1e12 });
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await world.dispose();
});

type Reply = { status: number; text: string; json: any };
type Screen = { get(path: string): Promise<Reply>; post(path: string, body?: unknown): Promise<Reply>; session: string | null };

async function screen(c: Computer, login = true): Promise<Screen> {
  const web = await startWeb(c.core, { port: 0, home: c.home });
  cleanups.push(web.close);
  const key = readFileSync(join(c.home, "web-access.key"), "utf8");
  const s: Screen = { session: null, get: (path) => call("GET", path), post: (path, body = {}) => call("POST", path, body) };
  async function call(method: string, path: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = { origin: web.url, "x-keyref-web-key": key };
    if (s.session) headers.authorization = `Bearer ${s.session}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return timedFetch(`${web.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, async (res) => {
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) };
    });
  }
  if (login) s.session = (await s.post("/web/session", { password: PASSWORD })).json.session;
  return s;
}
const backups = (): string[] => readdirSync(folder, { recursive: true }).map(String).filter((n) => n.endsWith(".krbak"));

test("the folder is set, a backup is made, and switching off keeps the files", async () => {
  const s = await screen(await world.computer("a"));
  expect((await s.get("/web/backup")).json).toMatchObject({ folder: null, places: [{ name: "disk", path: folder }], restorePending: false, recovered: null });

  const set = await s.post("/web/backup/folder", { password: PASSWORD, path: folder, acceptCloud: false });
  expect([set.status, set.json.folder.dir]).toEqual([200, join(folder, "keyref-backup")]);
  const before = backups().length;
  const now = await s.post("/web/backup/now");
  expect(now.status).toBe(200);
  expect(backups()).toContain(join("keyref-backup", now.json.file));
  expect((await s.get("/web/backup")).json.folder.lastFile).toBe(now.json.file);

  const off = await s.post("/web/backup/folder/off", { password: PASSWORD });
  expect([off.status, off.json.folder]).toEqual([200, null]);
  expect(backups().length).toBeGreaterThan(before);
});

test("a backup is found, looked at and applied; the keys that were asked for come back", async () => {
  const a = await world.computer("a");
  const value = fakeValue();
  await a.put(ref("one"), value);
  await a.put(ref("two"), fakeValue());
  const s = await screen(a);
  await s.post("/web/backup/folder", { password: PASSWORD, path: folder, acceptCloud: false });
  await s.post("/web/backup/now");
  await a.change(ref("one"), { deleted: true, value: "" });

  const files = await s.get("/web/restore/files");
  expect(files.status).toBe(200);
  const preview = await s.post("/web/restore/preview", { path: files.json.items[0].path });
  expect(preview.json).toMatchObject({ relation: "older", deletedHere: [{ ref: ref("one") }], same: 1 });
  expect(preview.text).not.toContain(value);

  const done = await s.post("/web/restore/apply", { password: PASSWORD, token: preview.json.token, revive: [ref("one")] });
  expect([done.status, done.json.revived]).toEqual([200, 1]);
  expect((await a.secrets()).get(ref("one"))).toMatchObject({ value, deleted: false });
});

test("a restore that is running is not shown as one that was cut, and the same preview is not applied twice", async () => {
  const a = await world.computer("a");
  await a.put(ref("one"), fakeValue());
  const s = await screen(a);
  await s.post("/web/backup/folder", { password: PASSWORD, path: folder, acceptCloud: false });
  await s.post("/web/backup/now");
  await a.change(ref("one"), { deleted: true, value: "" });
  const preview = await s.post("/web/restore/preview", { path: (await s.get("/web/restore/files")).json.items[0].path });
  const marked = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  a.hook.current = async () => {
    if (!existsSync(restorePendingPath(a.home))) return null;
    marked.resolve();
    await goOn.promise;
    return null;
  };
  const body = { password: PASSWORD, token: preview.json.token, revive: [ref("one")] };
  const first = s.post("/web/restore/apply", body);
  await marked.promise;

  const during = (await s.get("/web/backup")).json;
  const second = s.post("/web/restore/apply", body);
  goOn.resolve();

  expect(during.restorePending).toBe(false);
  expect((await first).status).toBe(200);
  expect((await second).json.error.reason).toBe("preview-over");
  expect((await s.get("/web/backup")).json.restorePending).toBe(false);
});

test("very many keys can be asked back: 1 MiB for the restore, and 64 KiB for every other request", async () => {
  const a = await world.computer("a");
  await a.put(ref("one"), fakeValue());
  const s = await screen(a);
  await s.post("/web/backup/folder", { password: PASSWORD, path: folder, acceptCloud: false });
  await s.post("/web/backup/now");
  await a.change(ref("one"), { deleted: true, value: "" });
  const path = (await s.get("/web/restore/files")).json.items[0].path;
  const { token } = (await s.post("/web/restore/preview", { path })).json;
  const others = (bytes: number): string[] => Array.from({ length: Math.ceil(bytes / 100) }, (_, i) => ref(`other-${i}`.padEnd(73, "x"))); // 100 bytes each with its quotes and comma
  const asking = (revive: string[]) => ({ password: PASSWORD, token, revive });

  const over = asking(others(1024 * 1024));
  expect(JSON.stringify(over).length).toBeGreaterThan(1024 * 1024);
  const refused = await s.post("/web/restore/apply", over);
  expect([refused.status, refused.json.error]).toEqual([413, { code: "payload_too_large", message: "request body is larger than 1024 KiB" }]);
  const under = asking([...others(1_040_000), ref("one")]);
  expect(JSON.stringify(under).length).toBeGreaterThan(1_000_000);
  const done = await s.post("/web/restore/apply", under);
  expect([done.status, done.json.revived]).toEqual([200, 1]);

  const long = "x".repeat(70 * 1024);
  for (const other of ["/web/restore/preview", "/web/backup/folder", "/web/restore/recover", "/web/secrets"]) {
    expect([other, (await s.post(other, { path: long })).status]).toEqual([other, 413]);
  }
});

test("TC-051 without the right password nothing is set, switched off or applied", async () => {
  const a = await world.computer("a");
  await a.put(ref("one"), fakeValue());
  const s = await screen(a);
  const asked: [string, object][] = [
    ["/web/backup/folder", { path: folder, acceptCloud: false }],
    ["/web/backup/folder/off", {}],
    ["/web/restore/apply", { token: "t", revive: [] }],
  ];
  for (const [path, body] of asked) {
    expect([path, (await s.post(path, body)).status]).toEqual([path, 403]);
    const wrong = await s.post(path, { ...body, password: "not the password at all" });
    expect([path, wrong.status, wrong.json.error.code]).toEqual([path, 401, "wrong_password"]);
  }
  expect(backups()).toEqual([]);
  expect((await s.get("/web/backup")).json.folder).toBeNull();
});

// The six tools of the AI are counted in test/mcp.test.ts.
test("TC-051 the terminal and the AI get no way to a backup or a restore", () => {
  expect(Object.keys(IPC_SCHEMAS)).toHaveLength(8);
  expect(Object.keys(IPC_SCHEMAS).filter((p) => /backup|restore/.test(p))).toEqual([]);
});

test("every route but the three of the setup needs a session", async () => {
  const s = await screen(await world.computer("a"), false);
  expect(BACKUP_ROUTES).toHaveLength(11);
  const open = BACKUP_ROUTES.filter((r) => r.session !== true).map((r) => r.pattern.source);
  expect(open).toHaveLength(3);
  for (const source of open) expect(source).toStartWith("^\\/web\\/setup\\/restore");
  for (const path of ["/web/backup", "/web/restore/files"]) expect((await s.get(path)).status).toBe(401);
  for (const path of ["/web/backup/folder", "/web/backup/folder/off", "/web/backup/now", "/web/restore/preview", "/web/restore/apply", "/web/restore/recover"]) {
    expect([path, (await s.post(path)).status]).toEqual([path, 401]);
  }
});

test("a body with another field, or without one that is needed, is refused", async () => {
  const s = await screen(await world.computer("a"));
  const asked: [string, object][] = [
    ["/web/backup/folder", { password: PASSWORD, path: folder }],
    ["/web/backup/folder", { password: PASSWORD, path: folder, acceptCloud: false, more: 1 }],
    ["/web/backup/now", { path: folder }],
    ["/web/restore/preview", {}],
    ["/web/restore/apply", { password: PASSWORD, token: "t" }],
    ["/web/restore/recover", { force: true }],
  ];
  for (const [path, body] of asked) expect([path, (await s.post(path, body)).status]).toEqual([path, 400]);
  expect(backups()).toEqual([]);
});

test("a cut restore shows, and trying again answers what came of it", async () => {
  const a = await world.computer("a");
  const s = await screen(a);
  expect((await s.post("/web/restore/recover")).json).toEqual({ result: "none" });
  writeFileSync(restorePendingPath(a.home), "{}");
  expect((await s.get("/web/backup")).json.restorePending).toBe(true);
  expect((await s.post("/web/restore/recover")).json).toEqual({ result: "undone" });
  expect(existsSync(restorePendingPath(a.home))).toBe(false);
  expect((await s.get("/web/backup")).json).toMatchObject({ restorePending: false, recovered: "undone" });
});

test("a new computer is set up from a backup file with the initial key, and is logged in", async () => {
  const a = await world.computer("a");
  const value = fakeValue();
  await a.put(ref("one"), value);
  await a.backup.setFolder(folder, false);
  await a.backup.now();

  const empty = await world.computer("new", { empty: true });
  const s = await screen(empty, false);
  const files = (await s.get("/web/setup/restore/files")).json.items;
  const path = files[0].path;
  const wrong = await s.post("/web/setup/restore/preview", { path, initialKey: "not an initial key" });
  expect(wrong.json.error.code).toBe("wrong_initial_key");
  expect(wrong.text).not.toContain("not an initial key");
  const preview = await s.post("/web/setup/restore/preview", { path, initialKey: fx.initialKey });
  expect(preview.json).toMatchObject({ keys: 1, unreadable: 0 });
  const given = { token: preview.json.token, initialKey: fx.initialKey };
  expect((await s.post("/web/setup/restore", given)).status).toBe(403); // a password for this computer is needed
  const done = await s.post("/web/setup/restore", { ...given, password: "a password of the new computer" });
  expect(done.status).toBe(200);
  s.session = done.json.session;
  expect((await s.get("/web/backup")).status).toBe(200);
  expect((await empty.secrets()).get(ref("one"))?.value).toBe(value);
});

test("the setup routes end once the computer is set up", async () => {
  const s = await screen(await world.computer("a"), false);
  expect((await s.get("/web/setup/restore/files")).status).toBe(409);
  expect((await s.post("/web/setup/restore/preview", { path: folder, initialKey: fx.initialKey })).status).toBe(409);
  expect((await s.post("/web/setup/restore", { token: "t", initialKey: fx.initialKey, password: PASSWORD })).status).toBe(409);
});
