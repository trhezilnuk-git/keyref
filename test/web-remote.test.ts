// The routes of the repository of the data (design 4.3; TC-031, TC-032): what each needs, what it answers, and that nothing goes to
// GitHub before the person has said "this is my account" with the password. Real core, setup, sync, gate and git; a fake gh.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCore, type Core } from "../src/core";
import { createSetup, forwardingSetup } from "../src/setup";
import { readRemote } from "../src/state-files";
import { createSync, stateFile, type Sync } from "../src/sync";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { gateGh, ME, OTHER, REASON_CASES, REPO_ID } from "./helpers/gate-gh";
import { ADDRESS, MINE, setupGate, type SetupGate } from "./helpers/setup-gate";
import { makeWorld, type World } from "./helpers/sync-world";
import { timedFetch } from "./helpers/timed-fetch";

setDefaultTimeout(60_000);
const PASSWORD = "correct horse battery staple";
const PLACES = ["paper", "password-manager"];
let world: World;
const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(async () => void (world = await makeWorld()));
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await world.dispose();
});

type Answer = { status: number; body: any };
type Screen = SetupGate & { core: Core; home: string; url: string; key: string; sync: Sync; session: string; call(method: string, path: string, body?: unknown, session?: string | null): Promise<Answer> };

async function screen(ghInstalled: () => Promise<boolean> = async () => true): Promise<Screen> {
  const { home, dispose } = makeHome(null);
  cleanups.push(dispose);
  const forwarding = forwardingSetup();
  let parts: (SetupGate & { sync: Sync }) | null = null;
  const live = (): SetupGate & { sync: Sync } => parts!;
  const core = await createCore({
    home,
    sync: { state: () => live().sync.state(), syncNow: () => live().sync.syncNow(), startPolling: () => () => {} },
    setup: forwarding.port,
    remote: () => live().gate,
    computerName: async () => "Test Computer",
  });
  const g = setupGate(world, home, core, { gh: gateGh(), forgetSeen: () => live().sync.forgetSeen() });
  const sync = createSync({ vaultDir: join(home, "vault"), git: g.git, gate: g.gate, core, keys: () => core.keys(), ...stateFile(home), now: () => Date.now() });
  parts = { ...g, sync };
  forwarding.use(createSetup({ home, git: g.git, core, computerName: async () => "Test Computer" }));
  const web = await startWeb(core, { port: 0, home, ghInstalled });
  cleanups.push(async () => {
    await web.close();
    await sync.close();
  });
  const key = readFileSync(join(home, "web-access.key"), "utf8");
  const s: Screen = {
    ...g,
    core,
    home,
    url: web.url,
    key,
    sync,
    session: "",
    async call(method, path, body, session = s.session) {
      const headers: Record<string, string> = { origin: web.url, "x-keyref-web-key": key, ...(session ? { authorization: `Bearer ${session}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
      return timedFetch(`${web.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, async (res) => ({ status: res.status, body: await res.json() }));
    },
  };
  return s;
}

async function setUp(s: Screen, remote?: unknown): Promise<Answer> {
  const begun = (await s.call("POST", "/web/setup/new", {})).body;
  const done = await s.call("POST", "/web/setup/new/confirm", { pendingId: begun.pendingId, initialKey: begun.initialKey, password: PASSWORD, places: PLACES, ...(remote === undefined ? {} : { remote }) });
  s.session = done.body.session ?? "";
  return done;
}
const refs = (): Promise<string> => world.git(world.bare, "for-each-ref", "--format=%(refname)");
async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("it did not happen in 15 seconds");
    await Bun.sleep(25);
  }
}
const sent = (): Promise<void> => until(async () => (await refs()).includes("refs/heads/vault"));

describe("before the setup", () => {
  test("the state says off and whether gh is here; no session is needed, and GitHub is asked nothing", async () => {
    const s = await screen(async () => false);
    expect(await s.call("GET", "/web/remote")).toEqual({ status: 200, body: { mode: "off", gh: false } });
    expect(s.gh.calls).toEqual([]);
  });

  test("TC-031 a look at an address says whose it is and what it holds, and keeps and sends nothing", async () => {
    const s = await screen();
    const probe = await s.call("POST", "/web/remote/probe", { address: ADDRESS });
    expect(probe).toEqual({ status: 200, body: { ok: true, repo: "me/vault", account: "me", ownerId: ME, vault: "none" } });
    expect([s.network(), await refs(), readRemote(s.home), s.gate.status().mode]).toEqual([["ls-remote"], "", null, "off"]);
    // the person says no: the setup goes on without an address
    expect((await setUp(s, null)).body.remote).toBeNull();
    await s.call("POST", "/web/sync");
    expect([s.network(), await refs(), readRemote(s.home)]).toEqual([["ls-remote"], "", null]);
  });

  test("a refused address: the reason is a word, and the address and the output of gh are not in the answer", async () => {
    const s = await screen();
    s.gh.repo.fork = true;
    expect((await s.call("POST", "/web/remote/probe", { address: ADDRESS })).body).toEqual({ ok: false, reason: "fork", repo: "me/vault", account: "me" });
    expect((await s.call("POST", "/web/remote/probe", { address: "https://user:fake-secret@github.com/me/vault" })).body).toEqual({ ok: false, reason: "not-github", repo: null, account: null });
    for (const body of [{}, { address: 1 }, { address: "x".repeat(600) }, { address: ADDRESS, extra: 1 }]) expect((await s.call("POST", "/web/remote/probe", body)).status).toBe(400);
  });

  test("connect, recheck and off are not open before the setup", async () => {
    const s = await screen();
    for (const [path, body] of [["connect", { password: PASSWORD, ...MINE }], ["recheck", {}], ["off", { password: PASSWORD }]] as const) {
      expect((await s.call("POST", `/web/remote/${path}`, body)).status).toBe(401);
    }
    expect([s.gh.calls, s.network()]).toEqual([[], []]);
  });
});

describe("the setup with an address", () => {
  test("yes: the setup answers ok, and the first sync sends the vault", async () => {
    const s = await screen();
    const done = await setUp(s, MINE);
    expect([done.status, done.body.remote]).toEqual([200, { ok: true }]);
    await sent();
    expect((await s.call("GET", "/web/remote")).body).toMatchObject({ mode: "on", repo: "me/vault", account: "me", reason: null, inherited: false, gh: true });
  });

  test("a refusal still sets the computer up and says why", async () => {
    const s = await screen();
    s.gh.collaborators = [ME, OTHER];
    const done = await setUp(s, MINE);
    expect([done.status, done.body.remote]).toEqual([200, { ok: false, reason: "shared" }]);
    expect([s.core.state(), readRemote(s.home), await refs()]).toEqual(["unlocked", null, ""]);
  });

  test("another computer takes the vault over: the address and the account are needed", async () => {
    const one = await screen();
    const begun = (await one.call("POST", "/web/setup/new", {})).body;
    await one.call("POST", "/web/setup/new/confirm", { pendingId: begun.pendingId, initialKey: begun.initialKey, password: PASSWORD, places: PLACES, remote: MINE });
    await sent();
    const two = await screen();
    expect((await two.call("POST", "/web/setup/remote", { initialKey: begun.initialKey, password: PASSWORD })).status).toBe(400);
    two.gh.repo.private = false;
    const refused = await two.call("POST", "/web/setup/remote", { ...MINE, initialKey: begun.initialKey, password: PASSWORD });
    expect([refused.status, refused.body.error.reason]).toEqual([409, "public"]);
    expect(two.network()).toEqual([]);
    two.gh.repo.private = true;
    const wrong = await two.call("POST", "/web/setup/remote", { ...MINE, initialKey: "AAAAA-AAAAA-AAAAA", password: PASSWORD });
    expect([wrong.status, two.network(), existsSync(join(two.home, "device.json"))]).toEqual([400, [], false]);
    const done = await two.call("POST", "/web/setup/remote", { ...MINE, initialKey: begun.initialKey, password: PASSWORD });
    expect(done.status).toBe(200);
    expect(two.core.state()).toBe("unlocked");
    expect(readRemote(two.home)).toMatchObject({ repo: "me/vault", ownerId: ME });
    expect((await two.call("POST", "/web/setup/remote", { ...MINE, initialKey: begun.initialKey, password: PASSWORD })).status).toBe(409);
  });
});

describe("after the setup", () => {
  async function ready(): Promise<Screen> {
    const s = await screen();
    await setUp(s);
    return s;
  }

  test("TC-032 without the password connect and off are 403, with a wrong one they are refused, without a session 401; nothing changes", async () => {
    const s = await ready();
    expect((await s.call("POST", "/web/remote/connect", MINE)).status).toBe(403);
    expect((await s.call("POST", "/web/remote/off", {})).status).toBe(403);
    expect((await s.call("POST", "/web/remote/connect", { ...MINE, password: "wrong password here" })).body.error.code).toBe("wrong_password");
    for (const [method, path, body] of [["GET", "", undefined], ["POST", "/probe", { address: ADDRESS }], ["POST", "/connect", { ...MINE, password: PASSWORD }], ["POST", "/recheck", {}], ["POST", "/off", { password: PASSWORD }]] as const) {
      expect((await s.call(method, `/web/remote${path}`, body, null)).status).toBe(401);
    }
    expect([s.gh.calls, s.network(), readRemote(s.home)]).toEqual([[], [], null]);

    await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD });
    await sent();
    const file = readFileSync(join(s.home, "remote.json"), "utf8");
    expect((await s.call("POST", "/web/remote/off", { password: "wrong password here" })).body.error.code).toBe("wrong_password");
    expect(readFileSync(join(s.home, "remote.json"), "utf8")).toBe(file);
  });

  test("connect sends the vault, off stops it and the keys stay", async () => {
    const s = await ready();
    const on = await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD });
    expect(on).toMatchObject({ status: 200, body: { mode: "on", repo: "me/vault", account: "me" } });
    await sent();
    await until(() => s.sync.state().status === "synced");
    const head = await world.remoteHead();
    expect((await s.call("POST", "/web/remote/off", { password: PASSWORD })).body).toEqual({ mode: "off" });
    const before = s.network().length;
    await s.core.create({ service: "svc", name: "key-a", description: "", envName: null, value: "FAKE-after-off" });
    await s.call("POST", "/web/sync");
    expect([s.network().length, await world.remoteHead(), existsSync(join(s.home, "remote.json")), s.core.list().length]).toEqual([before, head, false, 1]);
  });

  test("a new address takes the place of the old one: the whole vault goes to the new repository and the old one keeps what it has", async () => {
    const s = await ready();
    await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD });
    await sent();
    await until(() => s.sync.state().status === "synced");
    const old = await world.remoteHead();
    const next = join(world.root, "me", "new-data.git");
    await world.git(world.root, "init", "--bare", "--quiet", "-b", "vault", next);
    Object.assign(s.gh.repo, { full_name: "me/new-data", id: REPO_ID + 1 });
    const changed = await s.call("POST", "/web/remote/connect", { address: "https://github.com/me/new-data", ownerId: ME, password: PASSWORD });
    expect(changed.body).toMatchObject({ mode: "on", repo: "me/new-data" });
    await s.core.create({ service: "svc", name: "key-a", description: "", envName: null, value: "FAKE-after-change" });
    await until(async () => (await world.git(next, "for-each-ref")).includes("refs/heads/vault") && (await s.sync.syncNow()).status === "synced");
    expect((await world.git(next, "rev-parse", "refs/heads/vault")).trim()).toBe((await world.git(join(s.home, "vault"), "rev-parse", "HEAD")).trim());
    expect(await world.remoteHead()).toBe(old);
  });

  test.each(REASON_CASES.filter((r) => r.setup === undefined).map((r) => [r.reason, r] as const))("connect refused with %s: 409 with the reason, nothing sent, no address kept", async (reason, r) => {
    const s = await ready();
    r.gh(s.gh);
    const answer = await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD });
    expect([answer.status, answer.body.error.reason]).toEqual([409, reason]);
    expect(answer.body.error.message).not.toContain("me/vault");
    expect([s.network(), readRemote(s.home)]).toEqual([[], null]);
  });

  test("recheck asks GitHub now, and a repository that is mine alone again is used again without a question", async () => {
    const s = await ready();
    await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD });
    await sent();
    await until(() => s.sync.state().status === "synced");
    s.gh.collaborators = [ME, OTHER];
    expect((await s.call("POST", "/web/remote/recheck", {})).body).toMatchObject({ mode: "stopped", reason: "shared" });
    const before = s.network().length;
    await s.core.create({ service: "svc", name: "key-a", description: "", envName: null, value: "FAKE-while-shared" });
    await s.call("POST", "/web/sync");
    expect(s.network().slice(before)).toEqual([]);
    s.gh.collaborators = [ME];
    expect((await s.call("POST", "/web/remote/recheck", {})).body).toMatchObject({ mode: "on", reason: null });
    await until(async () => (await world.remoteHead()) === (await world.git(join(s.home, "vault"), "rev-parse", "HEAD")).trim());
  });

  test("the sync button asks GitHub first: a repository made public is stopped at once, and pressing on asks no more", async () => {
    const s = await ready();
    await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD });
    await sent();
    await until(() => s.sync.state().status === "synced");
    let before = s.gh.calls.length;
    const presses = await Promise.all(Array.from({ length: 6 }, () => s.call("POST", "/web/sync", {})));
    expect(presses.map((p) => p.body.status)).toEqual(Array(6).fill("synced"));
    expect(s.gh.calls.length - before).toBe(5); // one check for all of them

    Object.assign(s.gh.repo, { private: false, visibility: "public" });
    before = s.gh.calls.length;
    expect((await s.call("POST", "/web/sync", {})).body.status).toBe("pending");
    expect(s.gh.calls.length - before).toBe(5);
    expect((await s.call("GET", "/web/remote")).body).toMatchObject({ mode: "stopped", reason: "public" });
  });

  test("the sync button without a repository asks GitHub nothing", async () => {
    const s = await ready();
    expect((await s.call("POST", "/web/sync", {})).body).toMatchObject({ status: "pending", problem: null });
    expect(s.gh.calls).toEqual([]);
  });

  test("AC-006-4 an address taken over that once was not mine: it asks, sends nothing without the password, and goes on after the answer", async () => {
    const s = await ready();
    await world.git(join(s.home, "vault"), "remote", "add", "origin", world.url);
    await s.gate.inherit();
    s.gh.repo.owner = { id: OTHER, type: "User", login: "other" };
    expect((await s.call("POST", "/web/remote/recheck", {})).body).toMatchObject({ mode: "stopped", reason: "not-owner" });
    s.gh.repo.owner = { id: ME, type: "User", login: "me" }; // the owner signs in to gh on this computer
    expect((await s.call("POST", "/web/remote/recheck", {})).body).toMatchObject({ mode: "stopped", reason: "ask", account: "me", repo: "me/vault" });
    await s.call("POST", "/web/sync");
    expect((await s.call("POST", "/web/remote/connect", MINE)).status).toBe(403);
    expect([s.network(), await refs(), (readRemote(s.home) as { ownerId: number | null }).ownerId]).toEqual([[], "", null]);
    expect((await s.call("POST", "/web/remote/connect", { ...MINE, password: PASSWORD })).body).toMatchObject({ mode: "on", inherited: false });
    await sent();
    expect(readRemote(s.home)).toMatchObject({ ownerId: ME, askOwner: false, stopped: null });
  });

  test("a look at the repository that takes longer than ten seconds is still answered", async () => {
    const s = await screen(async () => {
      await Bun.sleep(13_000);
      return true;
    });
    const res = await fetch(`${s.url}/web/remote`, { headers: { "x-keyref-web-key": s.key } }); // timedFetch gives up after ten seconds itself
    expect(res.status).toBe(200);
  });
});
