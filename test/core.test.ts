import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeyrefError } from "../src/errors";
import { MAX_VALUE_BYTES, makeRef } from "../src/protocol";
import { readAll, recordId, writeRecord } from "../src/store";
import type { Secret } from "../src/types";
import {
  PASSWORD,
  WRONG_PASSWORD,
  countingSync,
  fakeValue,
  makeFixture,
  makeHome,
  openCore,
  registerProject,
  unlockedCore,
  type Fixture,
  type Harness,
} from "./helpers/core-fixture";

let fx: Fixture & { dispose(): void };
beforeAll(async () => {
  fx = await makeFixture();
});
afterAll(() => fx.dispose());

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err instanceof KeyrefError ? err.code : `other:${String(err)}`;
  }
}

const storeReq = (name: string, over: Record<string, unknown> = {}) => ({
  value: fakeValue(),
  service: "svc",
  name,
  description: `desc ${name}`,
  envName: null,
  source: "chat" as const,
  ...over,
});

describe("state and unlock", () => {
  test("setup-required without device.json, then every IPC method refuses", async () => {
    const h = makeHome(null);
    const { core } = await openCore(h.home);
    expect(core.state()).toBe("setup-required");
    expect(await codeOf(core.unlock(PASSWORD))).toBe("setup_required");
    expect(await codeOf(core.search({} as never, { query: "" }))).toBe("setup_required");
    expect(await codeOf(core.setup.availability())).toBe("setup_required");
    h.dispose();
  });

  test("locked with a device file; wrong password keeps it locked; right password unlocks", async () => {
    const h = makeHome(fx);
    const { core } = await openCore(h.home);
    expect(core.state()).toBe("locked");
    expect(await codeOf(core.unlock(WRONG_PASSWORD))).toBe("wrong_password");
    expect(core.state()).toBe("locked");
    await core.unlock(PASSWORD);
    expect(core.state()).toBe("unlocked");
    expect(core.keys()).not.toBeNull();
    h.dispose();
  });

  test("lock() drops the keys, zeroes them after in-flight jobs and notifies listeners", async () => {
    const h = makeHome(fx);
    const { core } = await unlockedCore(h.home);
    const keys = core.keys();
    let notified = 0;
    core.onLock(() => void (notified += 1));
    core.lock();
    expect(core.state()).toBe("locked");
    expect(core.keys()).toBeNull();
    await core.enqueue(async () => {});
    expect(keys?.record.every((b) => b === 0)).toBe(true);
    expect(notified).toBe(1);
    h.dispose();
  });

  test("locks 24 hours after unlock by the wall clock, even if no timer ran (sleep)", async () => {
    const h = makeHome(fx);
    const { core, clock } = await unlockedCore(h.home);
    clock.advance(24 * 3600_000 - 1);
    expect(core.state()).toBe("unlocked");
    clock.advance(1);
    expect(core.state()).toBe("locked");
    expect(core.keys()).toBeNull();
    h.dispose();
  });

  test("locks 24 hours after unlock by the steady clock too, when the wall clock was set back", async () => {
    const h = makeHome(fx);
    let steady = 0;
    const { core, clock } = await unlockedCore(h.home, { monotonic: () => steady });
    clock.advance(20 * 3600_000);
    steady += 20 * 3600_000;
    clock.advance(-12 * 3600_000); // somebody (or a time sync) turned the wall clock back
    expect(core.state()).toBe("unlocked");
    steady += 4 * 3600_000 - 1;
    expect(core.state()).toBe("unlocked");
    steady += 1;
    expect(core.state()).toBe("locked");
    h.dispose();
  });

  test("a locked core answers 423 for IPC calls", async () => {
    const h = makeHome(fx);
    const { core } = await openCore(h.home);
    expect(await codeOf(core.search({ id: "x", name: "p", root: null, tokenHash: "0".repeat(64), grants: [] }, { query: "" }))).toBe("locked");
    expect(await codeOf(core.init({ name: "p", root: null, global: true }))).toBe("locked");
    h.dispose();
  });

  test("an unreadable local.json stops the core instead of starting empty", async () => {
    const h = makeHome(fx);
    writeFileSync(join(h.home, "local.json"), "{broken");
    expect(await codeOf(openCore(h.home))).toBe("integrity");
    h.dispose();
  });
});

describe("password gate in the core (S4)", () => {
  test("5 wrong passwords, then even the right one is 429 until 60 s pass", async () => {
    const h = makeHome(fx);
    const { core, clock } = await openCore(h.home);
    for (let i = 0; i < 5; i++) expect(await codeOf(core.unlock(WRONG_PASSWORD))).toBe("wrong_password");
    expect(await codeOf(core.unlock(PASSWORD))).toBe("rate_limited");
    clock.advance(59_000);
    expect(await codeOf(core.unlock(PASSWORD))).toBe("rate_limited");
    clock.advance(1_001);
    expect(await codeOf(core.unlock(PASSWORD))).toBe("ok");
    h.dispose();
  }, 30_000);

  test("20 parallel attempts: one is checked, the other 19 get 429", async () => {
    const h = makeHome(fx);
    const { core } = await openCore(h.home);
    const codes = await Promise.all(Array.from({ length: 20 }, () => codeOf(core.unlock(WRONG_PASSWORD))));
    expect(codes.filter((c) => c === "wrong_password").length).toBe(1);
    expect(codes.filter((c) => c === "rate_limited").length).toBe(19);
    h.dispose();
  });

  test("a password over 1024 bytes is rejected before the hash and does not count as a guess", async () => {
    const h = makeHome(fx);
    const { core } = await openCore(h.home);
    for (let i = 0; i < 6; i++) expect(await codeOf(core.unlock("x".repeat(1025)))).toBe("bad_request");
    await core.unlock(PASSWORD);
    h.dispose();
  });
});

describe("init approval flow", () => {
  let h: ReturnType<typeof makeHome>;
  let c: Harness;
  beforeAll(async () => {
    h = makeHome(fx);
    c = await unlockedCore(h.home);
  });
  afterAll(() => h.dispose());

  test("init → pending approval with the browser opened on a fragment link", async () => {
    const r = await c.core.init({ name: "alpha", root: "/tmp/alpha", global: false });
    expect(r.status).toBe("pending");
    if (r.status !== "pending") return;
    expect(r.url).toBe(`http://127.0.0.1:47653/#/approve/${r.approvalId}`);
    expect(c.opened).toContain(r.url);
    const view = c.core.approvals().find((a) => a.id === r.approvalId);
    expect(view).toMatchObject({ kind: "init", project: { id: null, name: "alpha", root: "/tmp/alpha" } });
    // D45: a repeated init never hands out the first request's id (an unauthenticated caller could collect its token).
    const again = await c.core.init({ name: "alpha", root: "/tmp/alpha", global: false });
    expect(again.status === "pending" && again.approvalId).not.toBe(r.approvalId);
  });

  test("r6: a browser opener that never answers does not hold init back: it is pending with the address within a few seconds", async () => {
    const stuck = await unlockedCore(h.home, { openBrowser: () => new Promise<void>(() => {}), log: () => {} });
    const t0 = Date.now();
    const r = await stuck.core.init({ name: "stuck", root: "/tmp/stuck", global: false });
    expect(r.status).toBe("pending");
    expect(Date.now() - t0).toBeLessThan(6000);
  }, 15_000);

  test("a wrong password leaves the approval pending and issues no token", async () => {
    const r = await c.core.init({ name: "beta", root: "/tmp/beta", global: false });
    if (r.status !== "pending") throw new Error("pending expected");
    expect(await codeOf(c.core.decide(r.approvalId, "approve", WRONG_PASSWORD))).toBe("wrong_password");
    const poll = await c.core.init({ approvalId: r.approvalId });
    expect(poll.status).toBe("pending");
    c.clock.advance(61_000);
  });

  test("approve → token once, then 404; the token finds the project", async () => {
    c.clock.advance(61_000);
    const { token, project } = await registerProject(c.core, "gamma", "/tmp/gamma");
    expect(token).toMatch(/^krt_/);
    expect(project.name).toBe("gamma");
    expect(project.grants).toEqual([]);
    expect(JSON.stringify(c.core.projects())).not.toContain(project.tokenHash);
    expect(JSON.stringify(readFileSync(join(h.home, "local.json"), "utf8"))).not.toContain(token);
  });

  test("deny → denied once, then 404", async () => {
    const r = await c.core.init({ name: "delta", root: "/tmp/delta", global: false });
    if (r.status !== "pending") throw new Error("pending expected");
    await c.core.decide(r.approvalId, "deny", PASSWORD);
    expect((await c.core.init({ approvalId: r.approvalId })).status).toBe("denied");
    expect(await codeOf(c.core.init({ approvalId: r.approvalId }))).toBe("not_found");
  });

  test("unknown approval id is 404 and approvals expire after 10 minutes", async () => {
    expect(await codeOf(c.core.init({ approvalId: crypto.randomUUID() }))).toBe("not_found");
    const r = await c.core.init({ name: "eps", root: "/tmp/eps", global: false });
    if (r.status !== "pending") throw new Error("pending expected");
    c.clock.advance(10 * 60_000 + 1);
    expect(await codeOf(c.core.init({ approvalId: r.approvalId }))).toBe("not_found");
    expect(c.core.approvals().find((a) => a.id === r.approvalId)).toBeUndefined();
  });

  test("init again with the same name and root: new id, no inherited grants, old token dead", async () => {
    c.clock.advance(61_000);
    const first = await registerProject(c.core, "zeta", "/tmp/zeta");
    await c.core.store(first.project, storeReq("zeta-key"));
    const granted = c.core.findProject(first.token);
    expect(granted?.grants.length).toBe(1);
    const second = await registerProject(c.core, "zeta", "/tmp/zeta");
    expect(second.project.id).not.toBe(first.project.id);
    expect(second.project.grants).toEqual([]);
    expect(c.core.findProject(first.token)).toBeNull();
  }, 20_000);

  test("global init writes global-token, revoking removes it", async () => {
    c.clock.advance(61_000);
    const r = await c.core.init({ name: "global", root: null, global: true });
    if (r.status !== "pending") throw new Error("pending expected");
    await c.core.decide(r.approvalId, "approve", PASSWORD);
    const done = await c.core.init({ approvalId: r.approvalId });
    if (done.status !== "approved") throw new Error("approved expected");
    expect(readFileSync(join(h.home, "global-token"), "utf8")).toBe(done.token);
    c.clock.advance(61_000);
    await c.core.revokeProject(done.projectId, PASSWORD);
    expect(existsSync(join(h.home, "global-token"))).toBe(false);
    expect(c.core.findProject(done.token)).toBeNull();
  }, 20_000);

  test("projects survive a restart of the core", async () => {
    c.clock.advance(61_000);
    const { token } = await registerProject(c.core, "persist", "/tmp/persist");
    const again = await openCore(h.home);
    expect(again.core.findProject(token)?.name).toBe("persist");
  });
});

describe("approval limits and browser throttle (D45, D49)", () => {
  let h: ReturnType<typeof makeHome>;
  let c: Harness;
  let owner: { project: import("../src/types").Project; token: string };
  beforeAll(async () => {
    h = makeHome(fx);
    c = await unlockedCore(h.home);
    owner = await registerProject(c.core, "limits", "/tmp/limits");
  }, 30_000);
  afterAll(() => h.dispose());
  const initFrom = (root: string) => c.core.init({ name: `n-${root}`, root, global: false });
  const expireAll = () => c.clock.advance(10 * 60_000 + 1);
  const inputFrom = (project: import("../src/types").Project, name: string) =>
    c.core.requestInput(project, { service: "svc", name, description: "d", envName: null });

  test("D49: at most 5 init requests wait in total, whatever the root: the 6th is rate_limited", async () => {
    expireAll();
    for (let i = 0; i < 5; i++) expect((await initFrom(`/tmp/flood-${i % 2}`)).status).toBe("pending");
    expect(await codeOf(initFrom("/tmp/flood-0"))).toBe("rate_limited");
    expect(await codeOf(initFrom("/tmp/other"))).toBe("rate_limited");
  });

  test("D49: a full init queue never blocks requests that carry a project token", async () => {
    expireAll();
    const other = await registerProject(c.core, "limits-full", "/tmp/limits-full"); // registering needs an init, so before filling
    for (let i = 0; i < 5; i++) await initFrom(`/tmp/fill-${i}`);
    expect(await codeOf(initFrom("/tmp/fill-extra"))).toBe("rate_limited");
    expect((await inputFrom(owner.project, "still-works")).approvalId).toBeTruthy();
    const refs = (await c.core.store(owner.project, storeReq("use-while-full"))).ref;
    expect((await c.core.use(other.project, { ref: refs, purpose: "p", envName: null, addToProject: false })).status).toBe("pending");
  }, 30_000);

  test("D49: init requests do not count against the use and input limits", async () => {
    expireAll();
    for (let i = 0; i < 5; i++) await inputFrom(owner.project, `own-${i}`);
    expect(await codeOf(inputFrom(owner.project, "own-5"))).toBe("rate_limited");
    expect((await initFrom("/tmp/init-ok")).status).toBe("pending");
  });

  test("use and input requests wait at most 20 in total, 5 per project", async () => {
    expireAll();
    const projects = [owner.project];
    for (let i = 0; i < 3; i++) {
      c.clock.advance(61_000);
      projects.push((await registerProject(c.core, `limits-p${i}`, `/tmp/limits-p${i}`)).project);
    }
    c.clock.advance(61_000);
    const last = (await registerProject(c.core, "limits-last", "/tmp/limits-last")).project;
    for (const [index, project] of projects.entries()) for (let i = 0; i < 5; i++) await inputFrom(project, `t-${index}-${i}`);
    expect(c.core.approvals().filter((a) => a.kind === "input").length).toBe(20);
    expect(await codeOf(inputFrom(last, "t-last"))).toBe("rate_limited");
  }, 60_000);

  test("waiting approvals expire after 10 minutes and free their places", async () => {
    expireAll();
    for (let i = 0; i < 5; i++) await initFrom("/tmp/expire");
    expect(await codeOf(initFrom("/tmp/expire"))).toBe("rate_limited");
    expireAll();
    expect((await initFrom("/tmp/expire")).status).toBe("pending");
  });

  test("a project's 6th pending input request is rate_limited; the same request reuses its approval", async () => {
    expireAll();
    const first = await inputFrom(owner.project, "in-0");
    const same = await inputFrom(owner.project, "in-0");
    expect(same.approvalId).toBe(first.approvalId);
    for (let i = 1; i < 5; i++) await inputFrom(owner.project, `in-${i}`);
    expect(await codeOf(inputFrom(owner.project, "in-5"))).toBe("rate_limited");
  });

  test("a project's 6th pending use request is rate_limited", async () => {
    expireAll();
    c.clock.advance(61_000);
    const other = await registerProject(c.core, "limits-other", "/tmp/limits-other");
    const refs: string[] = [];
    for (let i = 0; i < 6; i++) refs.push((await c.core.store(owner.project, storeReq(`use-${i}`))).ref);
    const useOf = (ref: string) => c.core.use(other.project, { ref, purpose: "p", envName: null, addToProject: false });
    for (const ref of refs.slice(0, 5)) expect((await useOf(ref)).status).toBe("pending");
    expect(await codeOf(useOf(refs[5] as string))).toBe("rate_limited");
  }, 30_000);

  test("the browser opens once per 10 seconds, whatever the kind; a refused request opens nothing", async () => {
    expireAll();
    const before = c.opened.length;
    await initFrom("/tmp/b1");
    await inputFrom(owner.project, "b2");
    await initFrom("/tmp/b3");
    expect(c.opened.length - before).toBe(1);
    c.clock.advance(10_000);
    await initFrom("/tmp/b4");
    expect(c.opened.length - before).toBe(2);
    await codeOf(initFrom("/tmp/b5"));
    await codeOf(initFrom("/tmp/b6")); // the init queue is full by now
    c.clock.advance(10_000);
    const mark = c.opened.length;
    expect(await codeOf(initFrom("/tmp/b7"))).toBe("rate_limited");
    expect(c.opened.length).toBe(mark);
  });
});

describe("details the daemon path hides (D47)", () => {
  test("a successful password check starts the count again", async () => {
    const h = makeHome(fx);
    const { core } = await openCore(h.home);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) expect(await codeOf(core.unlock(WRONG_PASSWORD))).toBe("wrong_password");
      expect(await codeOf(core.unlock(PASSWORD))).toBe("ok"); // 4 + 4 wrong in a row would have blocked the second round
      core.lock();
    }
    h.dispose();
  }, 40_000);

  test("the core itself refuses work 24 hours after unlock, without anyone asking for the state first", async () => {
    const h = makeHome(fx);
    const c = await unlockedCore(h.home);
    const { project } = await registerProject(c.core, "late", "/tmp/late");
    c.clock.advance(24 * 3600 * 1000);
    expect(await codeOf(c.core.store(project, storeReq("too-late")))).toBe("locked");
    expect(await codeOf(c.core.resolve(project, { refs: [{ envName: "K", ref: makeRef("svc", "too-late") }] }))).toBe("locked");
    h.dispose();
  }, 30_000);

  test("the audit log records resolve and lock", async () => {
    const h = makeHome(fx);
    const c = await unlockedCore(h.home);
    const { token } = await registerProject(c.core, "audited", "/tmp/audited");
    const project = () => c.core.findProject(token) as import("../src/types").Project;
    const { ref } = await c.core.store(project(), storeReq("audited-key"));
    await c.core.resolve(project(), { refs: [{ envName: "K", ref }] });
    c.core.lock();
    await c.core.enqueue(async () => {}); // lets the queued lock entry reach the file
    const raw = readFileSync(join(h.home, "audit.jsonl"), "utf8");
    expect(raw).toContain('"action":"resolve"');
    expect(raw).toContain('"action":"lock"');
    h.dispose();
  }, 30_000);
});

describe("store, search, use, resolve", () => {
  let h: ReturnType<typeof makeHome>;
  let c: Harness;
  let sync: ReturnType<typeof countingSync>;
  let a: { project: import("../src/types").Project; token: string };
  let b: { project: import("../src/types").Project; token: string };
  beforeAll(async () => {
    h = makeHome(fx);
    sync = countingSync();
    c = await unlockedCore(h.home, { sync });
    a = await registerProject(c.core, "proj-a", "/tmp/a");
    c.clock.advance(61_000);
    b = await registerProject(c.core, "proj-b", "/tmp/b");
  }, 30_000);
  afterAll(() => h.dispose());
  const projA = () => c.core.findProject(a.token) as import("../src/types").Project;
  const projB = () => c.core.findProject(b.token) as import("../src/types").Project;

  test("store creates the record, grants the registrant, marks chat values exposed", async () => {
    const req = storeReq("one", { envName: "SVC_ONE" });
    const res = await c.core.store(projA(), req);
    expect(res).toEqual({ ref: makeRef("svc", "one"), created: true, sync: "pending" });
    expect(projA().grants).toContain(res.ref);
    const rec = (await readAll(join(h.home, "vault"), fx.keys)).secrets.find((s) => s.ref === res.ref);
    expect(rec).toMatchObject({ value: req.value, exposed: true, envName: "SVC_ONE", service: "svc", deleted: false });
  });

  test("a file-sourced value is not exposed", async () => {
    const res = await c.core.store(projA(), storeReq("filed", { source: "file" }));
    const rec = (await readAll(join(h.home, "vault"), fx.keys)).secrets.find((s) => s.ref === res.ref);
    expect(rec?.exposed).toBe(false);
  });

  test("same ref, same value: created false; different value: 409 without echoing either value", async () => {
    const req = storeReq("dup");
    await c.core.store(projA(), req);
    expect((await c.core.store(projA(), req)).created).toBe(false);
    const other = fakeValue();
    try {
      await c.core.store(projA(), { ...req, value: other });
      throw new Error("expected 409");
    } catch (err) {
      expect(err).toBeInstanceOf(KeyrefError);
      expect((err as KeyrefError).code).toBe("conflict");
      expect((err as KeyrefError).message).not.toContain(other);
      expect((err as KeyrefError).message).not.toContain(req.value);
    }
  });

  test("S10: a project without a grant gets the same 409 for the same and a different value and no grant", async () => {
    const req = storeReq("oracle");
    await c.core.store(projA(), req);
    const sameValue = await c.core.store(projB(), req).catch((e: KeyrefError) => e);
    const otherValue = await c.core.store(projB(), { ...req, value: fakeValue() }).catch((e: KeyrefError) => e);
    expect(sameValue).toBeInstanceOf(KeyrefError);
    expect(otherValue).toBeInstanceOf(KeyrefError);
    expect((sameValue as KeyrefError).code).toBe("conflict");
    expect((sameValue as KeyrefError).message).toBe((otherValue as KeyrefError).message);
    expect(projB().grants).not.toContain(makeRef("svc", "oracle"));
  });

  test("20 concurrent stores are all kept and readable", async () => {
    const reqs = Array.from({ length: 20 }, (_, i) => storeReq(`par-${i}`));
    const results = await Promise.all(reqs.map((r) => c.core.store(projA(), r)));
    expect(results.every((r) => r.created)).toBe(true);
    const { secrets, errors } = await readAll(join(h.home, "vault"), fx.keys);
    expect(errors).toEqual([]);
    for (const r of reqs) expect(secrets.find((s) => s.ref === makeRef("svc", r.name))?.value).toBe(r.value);
    expect(c.core.list().filter((s) => s.name.startsWith("par-")).length).toBe(20);
  });

  test("store checks the project token is still valid inside the queue", async () => {
    const stale = projA();
    c.clock.advance(61_000);
    const tmp = await registerProject(c.core, "tmp-proj", "/tmp/tmp-proj");
    c.clock.advance(61_000);
    await c.core.revokeProject(tmp.project.id, PASSWORD);
    expect(await codeOf(c.core.store(tmp.project, storeReq("late")))).toBe("unauthorized");
    expect(stale.id).toBe(a.project.id);
  }, 20_000);

  test("search matches ref, service, name and description, flags grants, never returns a value", async () => {
    const req = storeReq("findme", { description: "unique-needle description" });
    await c.core.store(projA(), req);
    const fromA = await c.core.search(projA(), { query: "NEEDLE" });
    expect(fromA.items).toEqual([
      { ref: makeRef("svc", "findme"), service: "svc", description: "unique-needle description", envName: null, granted: true },
    ]);
    const fromB = await c.core.search(projB(), { query: "findme" });
    expect(fromB.items[0]?.granted).toBe(false);
    expect(JSON.stringify(await c.core.search(projA(), { query: "" }))).not.toContain(req.value);
  });

  // D131: words split by blanks; a record is found when every word is in one of its fields (ref, service, description)
  describe("search with several words", () => {
    const refs = (items: readonly { ref: string }[]): string[] => items.map((i) => i.ref).sort();
    beforeAll(async () => {
      for (const [service, name, description] of [
        ["github", "ci", "deploy runner"],
        ["github", "personal", "my laptop"],
        ["gitlab", "ci", "build server"],
        ["alphaonly", "k1", "first"],
        ["betaonly", "k2", "second"],
      ] as const) {
        await c.core.store(projA(), storeReq(name, { service, description }));
      }
    });
    const find = async (query: string) => refs((await c.core.search(projA(), { query })).items);
    test("every word has to be there, each in any field, in any order, whatever the case and the blanks", async () => {
      expect(await find("github ci")).toEqual([makeRef("github", "ci")]);
      expect(await find("ci github")).toEqual([makeRef("github", "ci")]);
      expect(await find("  GitHub   CI  ")).toEqual([makeRef("github", "ci")]);
      expect(await find("github deploy")).toEqual([makeRef("github", "ci")]); // service and description
      expect(await find("ci build")).toEqual([makeRef("gitlab", "ci")]);
    });
    test("a word that is nowhere, or words that live in different records, find nothing", async () => {
      expect(await find("github nowhere")).toEqual([]);
      expect(await find("alphaonly betaonly")).toEqual([]);
    });
    test("one word and the empty search work as before, and no value is returned", async () => {
      expect(await find("github")).toEqual([makeRef("github", "ci"), makeRef("github", "personal")].sort());
      const all = await c.core.search(projA(), { query: "" });
      expect(all.items.length).toBeGreaterThanOrEqual(5);
      expect(Object.keys(all.items[0] as object).sort()).toEqual(["description", "envName", "granted", "ref", "service"]);
      expect(await find("   ")).toEqual([]); // only blanks: no word, nothing has them
    });
    test("a search that finds nothing still syncs once and retries, with words too", async () => {
      const before = sync.calls;
      expect(await find("github nowhere")).toEqual([]);
      expect(sync.calls).toBe(before + 1);
    });
  });

  test("an empty search result triggers one sync and a retry", async () => {
    const before = sync.calls;
    expect((await c.core.search(projA(), { query: "no-such-thing" })).items).toEqual([]);
    expect(sync.calls).toBe(before + 1);
  });

  test("use: granted → command in the exact format; default env name from service and name", async () => {
    const res = await c.core.store(projA(), storeReq("use-me"));
    const used = await c.core.use(projA(), { ref: res.ref, purpose: "call the API", envName: null, addToProject: false });
    expect(used).toEqual({
      status: "granted",
      envName: "SVC_USE_ME",
      command: `keyref run --ref "SVC_USE_ME=${res.ref}" -- <명령>`,
      envRefsLine: null,
    });
    const named = await c.core.use(projA(), { ref: res.ref, purpose: "x", envName: "MY_ENV", addToProject: false });
    expect(named.status === "granted" && named.envName).toBe("MY_ENV");
  });

  test("use: addToProject with a root returns the .env.refs line in its own field", async () => {
    const res = await c.core.store(projA(), storeReq("refs-line", { envName: "REFS_LINE" }));
    const used = await c.core.use(projA(), { ref: res.ref, purpose: "x", envName: null, addToProject: true });
    if (used.status !== "granted") throw new Error("granted expected");
    expect(used.command).toBe(`keyref run --ref "REFS_LINE=${res.ref}" -- <명령>`);
    expect(used.envRefsLine).toBe(`REFS_LINE="${res.ref}"`);
    const noRoot = await registerProject(c.core, "rootless", null);
    const own = await c.core.store(noRoot.project, storeReq("rootless-key"));
    const r2 = await c.core.use(c.core.findProject(noRoot.token) as never, { ref: own.ref, purpose: "x", envName: null, addToProject: true });
    expect(r2.status === "granted" && r2.envRefsLine).toBeNull();
  }, 20_000);

  test("use: command matches the S1-3 pattern and has no line break (also for odd names)", async () => {
    const S13 = /^keyref run( --ref "[A-Z_][A-Z0-9_]*=keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref")+ -- /;
    for (const [service, name] of [["svc", "plain"], ["1password", "main"], ["git", "token"]] as const) {
      const res = await c.core.store(projA(), storeReq(name, { service }));
      for (const addToProject of [false, true]) {
        const used = await c.core.use(projA(), { ref: res.ref, purpose: "x", envName: null, addToProject });
        if (used.status !== "granted") throw new Error("granted expected");
        expect(used.command).toMatch(S13);
        expect(used.command).not.toMatch(/[\r\n]/);
      }
    }
  });

  test("use: ungranted → one reusable approval, approve → granted, deny → denied once", async () => {
    const res = await c.core.store(projA(), storeReq("shared"));
    c.clock.advance(10_000); // the browser opens at most once per 10 seconds (D45)
    const first = await c.core.use(projB(), { ref: res.ref, purpose: "build", envName: null, addToProject: false });
    if (first.status !== "pending") throw new Error("pending expected");
    expect(c.opened).toContain(first.url);
    const second = await c.core.use(projB(), { ref: res.ref, purpose: "build", envName: null, addToProject: false });
    expect(second.status === "pending" && second.approvalId).toBe(first.approvalId);
    expect(c.core.approvals().find((x) => x.id === first.approvalId)).toMatchObject({
      kind: "use",
      ref: res.ref,
      purpose: "build",
      project: { id: b.project.id },
    });
    c.clock.advance(61_000);
    await c.core.decide(first.approvalId, "approve", PASSWORD);
    expect((await c.core.use(projB(), { ref: res.ref, purpose: "build", envName: null, addToProject: false })).status).toBe("granted");

    const res2 = await c.core.store(projA(), storeReq("shared-deny"));
    const p2 = await c.core.use(projB(), { ref: res2.ref, purpose: "build", envName: null, addToProject: false });
    if (p2.status !== "pending") throw new Error("pending expected");
    await c.core.decide(p2.approvalId, "deny", PASSWORD);
    expect((await c.core.use(projB(), { ref: res2.ref, purpose: "build", envName: null, addToProject: false })).status).toBe("denied");
    expect((await c.core.use(projB(), { ref: res2.ref, purpose: "build", envName: null, addToProject: false })).status).toBe("pending");
  }, 30_000);

  test("use and resolve: an unknown ref is 404 after one sync", async () => {
    const ref = makeRef("nope", "nothing");
    const before = sync.calls;
    expect(await codeOf(c.core.use(projA(), { ref, purpose: "x", envName: null, addToProject: false }))).toBe("not_found");
    expect(sync.calls).toBe(before + 1);
    expect(await codeOf(c.core.resolve(projA(), { refs: [{ envName: "X_KEY", ref }] }))).toBe("not_found");
  });

  test("resolve returns values for granted refs; ungranted is 403 and nothing is returned", async () => {
    const v1 = storeReq("res-1");
    const v2 = storeReq("res-2");
    const r1 = await c.core.store(projA(), v1);
    const r2 = await c.core.store(projA(), v2);
    const ok = await c.core.resolve(projA(), { refs: [{ envName: "ONE_KEY", ref: r1.ref }, { envName: "TWO_KEY", ref: r2.ref }] });
    expect(ok.values).toEqual([{ envName: "ONE_KEY", value: v1.value }, { envName: "TWO_KEY", value: v2.value }]);
    expect(await codeOf(c.core.resolve(projB(), { refs: [{ envName: "ONE_KEY", ref: r1.ref }] }))).toBe("forbidden");
    const mixed = await c.core.resolve(projA(), { refs: [{ envName: "ONE_KEY", ref: r1.ref }] });
    expect(mixed.values.length).toBe(1);
  });

  test("resolve over 1 MiB of values is 413", async () => {
    const refs: { envName: string; ref: string }[] = [];
    for (let i = 0; i < 50; i++) {
      const res = await c.core.store(projA(), storeReq(`big-${i}`, { value: "v".repeat(MAX_VALUE_BYTES) }));
      refs.push({ envName: `BIG_${i}`, ref: res.ref });
    }
    expect(await codeOf(c.core.resolve(projA(), { refs }))).toBe("payload_too_large");
    expect((await c.core.resolve(projA(), { refs: refs.slice(0, 10) })).values.length).toBe(10);
  }, 30_000);

  test("request-input: pending approval, 409 when the ref exists, approve with a value stores it unexposed", async () => {
    const req = { service: "svc", name: "typed", description: "typed by user", envName: "TYPED_KEY" };
    c.clock.advance(10_000); // the browser opens at most once per 10 seconds (D45)
    const pending = await c.core.requestInput(projA(), req);
    expect(pending.ref).toBe(makeRef("svc", "typed"));
    expect(c.opened).toContain(pending.url);
    expect(await codeOf(c.core.requestInput(projA(), { ...req, name: "one" }))).toBe("conflict");
    expect(await codeOf(c.core.decide(pending.approvalId, "approve", PASSWORD))).toBe("bad_request");
    c.clock.advance(61_000);
    const typed = fakeValue();
    await c.core.decide(pending.approvalId, "approve", PASSWORD, typed);
    const rec = (await readAll(join(h.home, "vault"), fx.keys)).secrets.find((s) => s.ref === pending.ref);
    expect(rec).toMatchObject({ value: typed, exposed: false, envName: "TYPED_KEY" });
    expect(projA().grants).toContain(pending.ref);
  }, 20_000);
});

describe("web operations", () => {
  let h: ReturnType<typeof makeHome>;
  let c: Harness;
  let a: { project: import("../src/types").Project; token: string };
  beforeAll(async () => {
    h = makeHome(fx);
    c = await unlockedCore(h.home);
    a = await registerProject(c.core, "web-proj", "/tmp/web");
  }, 20_000);
  afterAll(() => h.dispose());
  const proj = () => c.core.findProject(a.token) as import("../src/types").Project;

  test("list has no values and carries id, ref, conflicts without values", async () => {
    const req = storeReq("listed");
    await c.core.store(proj(), req);
    const items = c.core.list();
    const item = items.find((s) => s.name === "listed");
    expect(item).toMatchObject({ ref: makeRef("svc", "listed"), service: "svc", exposed: true, deviceId: "dev-test", conflicts: [] });
    expect(item?.id).toBe(recordId(makeRef("svc", "listed"), fx.keys));
    expect(JSON.stringify(items)).not.toContain(req.value);
  });

  test("reveal needs the password; a wrong one never returns the value", async () => {
    const req = storeReq("reveal-me");
    await c.core.store(proj(), req);
    const id = recordId(makeRef("svc", "reveal-me"), fx.keys);
    c.clock.advance(61_000);
    const err = await c.core.reveal(id, WRONG_PASSWORD).catch((e: KeyrefError) => e);
    expect((err as KeyrefError).code).toBe("wrong_password");
    expect(String((err as KeyrefError).message)).not.toContain(req.value);
    c.clock.advance(61_000);
    expect(await c.core.reveal(id, PASSWORD)).toBe(req.value);
    expect(await codeOf(c.core.reveal("0".repeat(64), PASSWORD))).toBe("not_found");
  }, 20_000);

  test("update changes fields, a new value is no longer exposed, bad env names are refused", async () => {
    await c.core.store(proj(), storeReq("upd"));
    const id = recordId(makeRef("svc", "upd"), fx.keys);
    c.clock.advance(61_000);
    const newValue = fakeValue();
    const item = await c.core.update(id, { value: newValue, description: "new desc", envName: "UPD_KEY" }, PASSWORD);
    expect(item).toMatchObject({ description: "new desc", envName: "UPD_KEY", exposed: false });
    c.clock.advance(61_000);
    expect(await c.core.reveal(id, PASSWORD)).toBe(newValue);
    expect(await codeOf(c.core.update(id, { envName: "PATH" }, PASSWORD))).toBe("bad_request");
    expect(await codeOf(c.core.update(id, { value: "" }, PASSWORD))).toBe("bad_request");
  }, 30_000);

  test("remove leaves a tombstone record, resolve answers 404 and grants are dropped", async () => {
    const res = await c.core.store(proj(), storeReq("rm"));
    const id = recordId(res.ref, fx.keys);
    c.clock.advance(61_000);
    await c.core.remove(id, PASSWORD);
    expect(existsSync(join(h.home, "vault", "records", `${id}.json`))).toBe(true);
    const rec = (await readAll(join(h.home, "vault"), fx.keys)).secrets.find((s) => s.ref === res.ref);
    expect(rec?.deleted).toBe(true);
    expect(c.core.list().find((s) => s.ref === res.ref)).toBeUndefined();
    expect(proj().grants).not.toContain(res.ref);
    expect(await codeOf(c.core.resolve(proj(), { refs: [{ envName: "RM_KEY", ref: res.ref }] }))).toBe("not_found");
    const again = await c.core.store(proj(), storeReq("rm"));
    expect(again.created).toBe(true);
  }, 20_000);

  test("D39: choosing a conflicting value brings it back as exposed", async () => {
    const res = await c.core.store(proj(), storeReq("conf", { source: "file" }));
    const id = recordId(res.ref, fx.keys);
    const current = (await readAll(join(h.home, "vault"), fx.keys)).secrets.find((s) => s.ref === res.ref) as Secret;
    const older = fakeValue();
    const withConflict: Secret = {
      ...current,
      exposed: false,
      conflicts: [{ value: older, updatedAt: "2026-12-24T00:00:00.000Z", deviceId: "dev-other" }],
    };
    await c.core.enqueue(async () => {
      await writeRecord(join(h.home, "vault"), withConflict, fx.keys);
    });
    expect(c.core.list().find((s) => s.id === id)?.conflicts).toEqual([{ updatedAt: "2026-12-24T00:00:00.000Z", deviceId: "dev-other", deviceName: null, thisDevice: false, deviceMark: null }]); // S08-2: an id with no stored name has a null name
    c.clock.advance(61_000);
    expect(await c.core.reveal(id, PASSWORD, 0)).toBe(older);
    c.clock.advance(61_000);
    const chosen = await c.core.resolveConflict(id, 0, PASSWORD);
    expect(chosen).toMatchObject({ exposed: true, conflicts: [] });
    c.clock.advance(61_000);
    expect(await c.core.reveal(id, PASSWORD)).toBe(older);
    expect(await codeOf(c.core.resolveConflict(id, 3, PASSWORD))).toBe("bad_request");
  }, 40_000);

  test("projects() hides token hashes; revokeProject kills the token and grants", async () => {
    c.clock.advance(61_000);
    const extra = await registerProject(c.core, "extra", "/tmp/extra");
    const view = c.core.projects().find((p) => p.id === extra.project.id);
    expect(view).toEqual({ id: extra.project.id, name: "extra", root: "/tmp/extra", grants: [] });
    c.clock.advance(61_000);
    await c.core.revokeProject(extra.project.id, PASSWORD);
    expect(c.core.findProject(extra.token)).toBeNull();
    expect(c.core.projects().find((p) => p.id === extra.project.id)).toBeUndefined();
  }, 30_000);

  test("audit lists newest first, records actions and never a value", async () => {
    const entries = await c.core.audit(1000);
    expect(entries.length).toBeGreaterThan(5);
    const actions = new Set(entries.map((e) => e.action));
    for (const want of ["store", "init", "unlock", "reveal", "update", "delete"]) expect(actions.has(want as never)).toBe(true);
    for (let i = 1; i < entries.length; i++) expect(entries[i - 1]!.at >= entries[i]!.at).toBe(true);
    const raw = readFileSync(join(h.home, "audit.jsonl"), "utf8");
    expect(raw).not.toMatch(/FAKE-/);
    expect((await c.core.audit(2)).length).toBe(2);
    const fields = Object.keys(entries[0]!).sort();
    expect(fields).toEqual(["action", "at", "deviceId", "deviceMark", "deviceName", "projectId", "ref", "thisDevice"]); // the entry and the name of its computer
  });
});

describe("every destructive web action asks for the password again", () => {
  let h: ReturnType<typeof makeHome>;
  let c: Harness;
  let a: { project: import("../src/types").Project; token: string };
  beforeAll(async () => {
    h = makeHome(fx);
    c = await unlockedCore(h.home);
    a = await registerProject(c.core, "pw-proj", "/tmp/pw");
  }, 20_000);
  afterAll(() => h.dispose());
  const proj = () => c.core.findProject(a.token) as import("../src/types").Project;
  // Each wrong attempt is followed by 61 s so the password gate's delay never hides a missing check.
  const wrong = async (work: Promise<unknown>): Promise<string> => {
    c.clock.advance(61_000);
    const code = await codeOf(work);
    c.clock.advance(61_000);
    return code;
  };

  test("update with a wrong password is refused and changes nothing", async () => {
    const res = await c.core.store(proj(), storeReq("pw-update"));
    const id = recordId(res.ref, fx.keys);
    const before = c.core.list().find((s) => s.id === id);
    expect(await wrong(c.core.update(id, { description: "changed" }, WRONG_PASSWORD))).toBe("wrong_password");
    expect(c.core.list().find((s) => s.id === id)).toEqual(before);
    expect((await c.core.update(id, { description: "changed" }, PASSWORD)).description).toBe("changed");
  }, 30_000);

  test("remove with a wrong password is refused and the secret stays", async () => {
    const res = await c.core.store(proj(), storeReq("pw-remove"));
    const id = recordId(res.ref, fx.keys);
    expect(await wrong(c.core.remove(id, WRONG_PASSWORD))).toBe("wrong_password");
    expect(c.core.list().some((s) => s.id === id)).toBe(true);
    expect(proj().grants).toContain(res.ref);
    await c.core.remove(id, PASSWORD);
    expect(c.core.list().some((s) => s.id === id)).toBe(false);
  }, 30_000);

  test("resolveConflict with a wrong password is refused and the conflict stays", async () => {
    const res = await c.core.store(proj(), storeReq("pw-conflict", { source: "file" }));
    const id = recordId(res.ref, fx.keys);
    const current = (await readAll(join(h.home, "vault"), fx.keys)).secrets.find((s) => s.ref === res.ref) as Secret;
    const conflicts = [{ value: fakeValue(), updatedAt: "2026-12-24T00:00:00.000Z", deviceId: "dev-other" }];
    await c.core.enqueue(async () => {
      await writeRecord(join(h.home, "vault"), { ...current, conflicts }, fx.keys);
    });
    expect(await wrong(c.core.resolveConflict(id, 0, WRONG_PASSWORD))).toBe("wrong_password");
    expect(c.core.list().find((s) => s.id === id)?.conflicts.length).toBe(1);
    await c.core.resolveConflict(id, "current", PASSWORD);
    expect(c.core.list().find((s) => s.id === id)?.conflicts.length).toBe(0);
  }, 30_000);

  test("revokeProject with a wrong password is refused and the token keeps working", async () => {
    const extra = await registerProject(c.core, "pw-extra", "/tmp/pw-extra");
    expect(await wrong(c.core.revokeProject(extra.project.id, WRONG_PASSWORD))).toBe("wrong_password");
    expect(c.core.findProject(extra.token)).not.toBeNull();
    await c.core.revokeProject(extra.project.id, PASSWORD);
    expect(c.core.findProject(extra.token)).toBeNull();
  }, 30_000);
});

describe("write queue and lock ownership (S8, S9)", () => {
  test("a lost daemon lock stops every write and reports it", async () => {
    const h = makeHome(fx);
    let owner = true;
    let lost = 0;
    const c = await unlockedCore(h.home, {
      assertLockOwner: async () => {
        if (!owner) throw new KeyrefError("conflict", "daemon lock lost");
      },
      onLockLost: () => void (lost += 1),
    });
    const { project } = await registerProject(c.core, "q", "/tmp/q");
    owner = false;
    expect(await codeOf(c.core.store(project, storeReq("nope")))).toBe("conflict");
    expect(lost).toBeGreaterThan(0);
    expect(readdirSync(join(h.home, "vault")).includes("records")).toBe(false);
    h.dispose();
  }, 20_000);

  test("jobs run one at a time in order, a failing job does not stop the queue", async () => {
    const h = makeHome(fx);
    const { core } = await openCore(h.home);
    const order: number[] = [];
    const jobs = [1, 2, 3].map((n) =>
      core
        .enqueue(async () => {
          await new Promise((r) => setTimeout(r, 5 - n));
          order.push(n);
          if (n === 2) throw new Error("boom");
        })
        .catch(() => order.push(-n)),
    );
    await Promise.all(jobs);
    expect(order).toEqual([1, 2, -2, 3]);
    h.dispose();
  });
});

describe("secrets never leak through errors or logs", () => {
  test("a rejected store, bad ref lookups and 409 messages carry no value", async () => {
    const h = makeHome(fx);
    const logs: string[] = [];
    const c = await unlockedCore(h.home, { log: (line) => void logs.push(line) });
    const { project } = await registerProject(c.core, "leak", "/tmp/leak");
    const req = storeReq("leak-key");
    await c.core.store(project, req);
    const other = fakeValue();
    const err = await c.core.store(project, { ...req, value: other }).catch((e: KeyrefError) => e);
    expect(JSON.stringify(err)).not.toContain(other);
    expect(String((err as KeyrefError).message)).not.toContain(req.value);
    expect(logs.join("\n")).not.toContain(req.value);
    expect(logs.join("\n")).not.toContain(other);
    h.dispose();
  }, 20_000);
});

// Design §3: a registration, edit or deletion made on the screen is sent at once, not at the next 60 second poll.
describe("writes on the screen start a sync", () => {
  test("create, update, conflict choice and remove each start one, and a read does not", async () => {
    const h = makeHome(fx);
    const sync = countingSync();
    const c = await unlockedCore(h.home, { sync, computerName: async () => "Test" });
    try {
      while (sync.calls < 1) await Bun.sleep(10); // the unlock starts its own sync after its answer (R1); it is not a screen write
      const before = sync.calls;
      const created = await c.core.create({ ...storeReq("screen-write"), envName: null });
      expect(sync.calls).toBe(before + 1);
      c.core.list();
      await c.core.reveal(created.id, PASSWORD);
      expect(sync.calls).toBe(before + 1);
      await c.core.update(created.id, { description: "changed" }, PASSWORD);
      expect(sync.calls).toBe(before + 2);
      await c.core.resolveConflict(created.id, "current", PASSWORD);
      expect(sync.calls).toBe(before + 3);
      await c.core.remove(created.id, PASSWORD);
      expect(sync.calls).toBe(before + 4);
    } finally {
      h.dispose();
    }
  }, 30_000);
});
