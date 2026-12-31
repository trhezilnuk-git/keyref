// The initial key check on the core (D135, D137): the view the screen and keyref status show, the check itself (the vault's
// check value opened with the typed key, nothing changed, nothing kept), its own slow-down, putting it off, and that no
// stage blocks anything. The rules alone: test/keycheck.test.ts. The routes: test/web-keycheck.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sealCheck } from "../src/crypto";
import { KeyrefError } from "../src/errors";
import { DAY_MS, GRACE_MS, keyCheckPath, startState, writeKeyCheck } from "../src/keycheck";
import { PASSWORD, fakeValue, makeFixture, makeHome, openCore, registerProject, unlockedCore, type Fixture, type Harness } from "./helpers/core-fixture";

let fx: Fixture & { dispose(): void };
let other: Fixture & { dispose(): void };
beforeAll(async () => {
  fx = await makeFixture();
  other = await makeFixture();
});
afterAll(() => {
  fx.dispose();
  other.dispose();
});
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const T0 = Date.parse("2026-12-25T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function home(opts: { device?: boolean; vaultFile?: boolean } = {}): string {
  const h = makeHome(opts.device === false ? null : fx);
  cleanups.push(h.dispose);
  if (opts.vaultFile !== false) {
    writeFileSync(join(h.home, "vault", "vault.json"), `${JSON.stringify({ format: 1, vaultId: fx.vaultId, check: sealCheck(fx.keys) })}\n`);
  }
  return h.home;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof KeyrefError ? err.code : `other:${String(err)}`;
  }
  return "none";
}

// Every file under the folder with its bytes: the check must change none of them but its own state file.
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(p, readFileSync(p).toString("base64"));
    }
  };
  walk(dir);
  return out;
}

const withLog = async (h: string): Promise<{ core: Harness; lines: string[] }> => {
  const lines: string[] = [];
  const core = await unlockedCore(h, { log: (l) => void lines.push(l) });
  return { core, lines };
};

describe("the view", () => {
  test("no view before the setup", async () => {
    const { core } = await openCore(home({ device: false, vaultFile: false }));
    expect(await core.keyCheck()).toBeNull();
  });

  test("a device set up before this version: the first look writes a state due in seven days, even while locked", async () => {
    const h = home();
    const { core } = await openCore(h);
    const view = await core.keyCheck();
    expect(view?.stage).toBe("ok");
    expect(view?.dueAt).toBe(iso(T0 + 7 * DAY_MS));
    expect(JSON.parse(readFileSync(keyCheckPath(h), "utf8")).dueAt).toBe(iso(T0 + 7 * DAY_MS));
  });

  test("a state file that cannot be read never keeps the vault from opening: due, and unlock works", async () => {
    const h = home();
    mkdirSync(keyCheckPath(h)); // a folder where the file should be: it cannot be read or replaced
    const { core } = await unlockedCore(h);
    expect(core.state()).toBe("unlocked");
    expect((await core.keyCheck())?.stage).toBe("due");
  });
});

describe("the check", () => {
  test("refused while locked and before the setup, without looking at the key", async () => {
    const locked = await openCore(home());
    expect(await codeOf(locked.core.checkInitialKey(fx.initialKey))).toBe("locked");
    expect(await codeOf(locked.core.snoozeKeyCheck())).toBe("locked");
    const none = await openCore(home({ device: false, vaultFile: false }));
    expect(await codeOf(none.core.checkInitialKey(fx.initialKey))).toBe("setup_required");
  });

  test("the right key, as the setup takes it (any case, with or without dashes): ninety days, one audit line without a ref", async () => {
    const h = home();
    const { core, clock } = await unlockedCore(h);
    clock.advance(3 * DAY_MS);
    await core.unlock(PASSWORD); // days later: the 24 hour lock has closed it
    const typed = fx.initialKey.toLowerCase().replaceAll("-", "");
    const view = await core.checkInitialKey(typed);
    expect(view.stage).toBe("ok");
    expect(view.lastCheckAt).toBe(iso(T0 + 3 * DAY_MS));
    expect(view.dueAt).toBe(iso(T0 + 93 * DAY_MS));
    const entries = await core.audit(10);
    expect(entries[0]).toMatchObject({ action: "keycheck", ref: null, projectId: null });
  });

  test("changes no vault file and no device file; the key, a part of it or its bytes are in no file of the data folder", async () => {
    const h = home();
    const { core } = await unlockedCore(h);
    await core.keyCheck();
    const before = snapshot(h);
    await core.checkInitialKey(fx.initialKey);
    const after = snapshot(h);
    for (const [path, bytes] of before) if (path !== keyCheckPath(h) && !path.endsWith("audit.jsonl")) expect(after.get(path)).toBe(bytes);
    const plain = fx.initialKey.replaceAll("-", "");
    for (const bytes of after.values()) {
      const text = Buffer.from(bytes, "base64").toString("utf8").toUpperCase().replaceAll("-", "");
      for (let i = 0; i + 12 <= plain.length; i += 6) expect(text).not.toContain(plain.slice(i, i + 12));
    }
  });

  test("another vault's key or garbage: wrong_initial_key, the due date as it was, no audit line, no text of the input", async () => {
    const h = home();
    const { core } = await unlockedCore(h);
    const due = (await core.keyCheck())?.dueAt;
    for (const typed of [other.initialKey, "AAAAA-BBBBB", "", "x".repeat(200)]) {
      let message = "";
      try {
        await core.checkInitialKey(typed);
      } catch (err) {
        expect((err as KeyrefError).code).toBe("wrong_initial_key");
        message = (err as Error).message;
      }
      expect(message).toBe("the initial key does not match");
    }
    expect((await core.keyCheck())?.dueAt).toBe(due);
    expect((await core.audit(10)).some((e) => (e.action as string) === "keycheck")).toBe(false);
  });

  test("wrong keys slow down like the password does, on their own count: the password still works meanwhile", async () => {
    const h = home();
    const { core, clock } = await unlockedCore(h);
    for (let i = 0; i < 5; i++) expect(await codeOf(core.checkInitialKey(other.initialKey))).toBe("wrong_initial_key");
    expect(await codeOf(core.checkInitialKey(fx.initialKey))).toBe("rate_limited");
    expect(await codeOf(core.verifyPassword(PASSWORD))).toBe("none");
    clock.advance(60_000);
    expect(await codeOf(core.checkInitialKey(fx.initialKey))).toBe("none");
  });

  test("a vault file that cannot be read or belongs to another vault: integrity, the due date unchanged", async () => {
    const h = home({ vaultFile: false });
    const { core } = await unlockedCore(h);
    const due = (await core.keyCheck())?.dueAt;
    expect(await codeOf(core.checkInitialKey(fx.initialKey))).toBe("integrity");
    writeFileSync(join(h, "vault", "vault.json"), JSON.stringify({ format: 1, vaultId: other.vaultId, check: sealCheck(other.keys) }));
    expect(await codeOf(core.checkInitialKey(other.initialKey))).toBe("integrity");
    expect((await core.keyCheck())?.dueAt).toBe(due);
  });

  test("nothing typed reaches the log", async () => {
    const h = home();
    const { core, lines } = await withLog(h);
    await codeOf(core.core.checkInitialKey(other.initialKey));
    await core.core.checkInitialKey(fx.initialKey);
    const all = lines.join("\n").toUpperCase();
    for (const key of [fx.initialKey, other.initialKey]) expect(all).not.toContain(key.replaceAll("-", "").slice(0, 12));
  });
});

describe("putting it off", () => {
  test("only while due; while put off the view says until when", async () => {
    const h = home();
    const { core, clock } = await unlockedCore(h);
    await core.keyCheck();
    expect(await codeOf(core.snoozeKeyCheck())).toBe("conflict");
    clock.advance(7 * DAY_MS);
    await core.unlock(PASSWORD);
    const view = await core.snoozeKeyCheck();
    expect(view.stage).toBe("due");
    expect(view.snoozedUntil).toBe(iso(T0 + 8 * DAY_MS));
    clock.advance(GRACE_MS);
    await core.unlock(PASSWORD);
    expect(await codeOf(core.snoozeKeyCheck())).toBe("conflict");
  });
});

test("D137: overdue blocks nothing: a key typed on the screen, a key stored by a project, a change, an approval", async () => {
  const h = home();
  await writeKeyCheck(h, startState("new", T0 - 30 * DAY_MS, ["paper", "safe"]));
  const { core } = await unlockedCore(h);
  expect((await core.keyCheck())?.stage).toBe("overdue");
  const made = await core.create({ service: "svc", name: "typed", value: fakeValue(), description: "d", envName: null });
  const { project } = await registerProject(core);
  await core.store(project, { service: "svc", name: "chat", value: fakeValue(), description: "d", envName: null, source: "chat" });
  await core.update(made.id, { description: "e" }, PASSWORD);
  expect(core.list().length).toBe(2);
});
