// The rules of the initial key check (D135, D137): when it is due, the three stages, putting it off by a day, and a state
// file that is missing, damaged or set ahead. Pure rules and the file only; the core side is test/core-keycheck.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAY_MS,
  GRACE_MS,
  PLACE_KINDS,
  isPlacePair,
  keyCheckPath,
  loadKeyCheck,
  passedState,
  snoozedState,
  startState,
  viewOf,
  writeKeyCheck,
  type KeyCheckState,
} from "../src/keycheck";
import { KeyrefError } from "../src/errors";

const T0 = Date.parse("2026-12-25T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const homes: string[] = [];
afterEach(() => homes.splice(0).forEach((h) => rmSync(h, { recursive: true, force: true })));
const home = (): string => {
  const h = mkdtempSync(join(tmpdir(), "kr-keycheck-"));
  homes.push(h);
  return h;
};
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return err instanceof KeyrefError ? err.code : "other";
  }
  return "none";
};

describe("when the check is due", () => {
  test("a new vault: seven days after the setup, to the millisecond", () => {
    const s = startState("new", T0, ["paper", "password-manager"]);
    expect(viewOf(s, T0 + 7 * DAY_MS - 1).stage).toBe("ok");
    expect(viewOf(s, T0 + 7 * DAY_MS).stage).toBe("due");
    expect(s.places).toEqual(["paper", "password-manager"]);
  });

  test("a device that joined with the initial key: ninety days", () => {
    const s = startState("joined", T0, null);
    expect(viewOf(s, T0 + 90 * DAY_MS - 1).stage).toBe("ok");
    expect(viewOf(s, T0 + 90 * DAY_MS).stage).toBe("due");
  });

  test("a device that was in use before this version: seven days after its first run", () => {
    const s = startState("upgrade", T0, null);
    expect(s.dueAt).toBe(iso(T0 + 7 * DAY_MS));
  });

  test("a passed check: ninety days from then, the put-off forgotten", () => {
    const due = snoozedState(startState("new", T0, null), T0 + 8 * DAY_MS);
    const at = T0 + 9 * DAY_MS;
    const s = passedState(due, at);
    expect(s.lastCheckAt).toBe(iso(at));
    expect(s.snoozedAt).toBeNull();
    expect(viewOf(s, at + 90 * DAY_MS - 1).stage).toBe("ok");
    expect(viewOf(s, at + 90 * DAY_MS).stage).toBe("due");
  });

  test("due lasts fourteen days, then overdue", () => {
    const s = startState("new", T0, null);
    const dueAt = T0 + 7 * DAY_MS;
    expect(GRACE_MS).toBe(14 * DAY_MS);
    expect(viewOf(s, dueAt + GRACE_MS - 1).stage).toBe("due");
    const late = viewOf(s, dueAt + GRACE_MS);
    expect(late.stage).toBe("overdue");
    expect(late.overdueAt).toBe(iso(dueAt + GRACE_MS));
  });
});

describe("putting it off by a day", () => {
  const dueAt = T0 + 7 * DAY_MS;
  test("only while due; it lasts one day and can be done again the next day", () => {
    const s = startState("new", T0, null);
    expect(code(() => snoozedState(s, dueAt - 1))).toBe("conflict");
    const once = snoozedState(s, dueAt + 1000);
    const v = viewOf(once, dueAt + 1000 + DAY_MS - 1);
    expect(v.stage).toBe("due");
    expect(v.snoozedUntil).toBe(iso(dueAt + 1000 + DAY_MS));
    expect(viewOf(once, dueAt + 1000 + DAY_MS).snoozedUntil).toBeNull();
    expect(snoozedState(once, dueAt + 1000 + DAY_MS).snoozedAt).toBe(iso(dueAt + 1000 + DAY_MS));
  });

  test("not when overdue, and a day put off never reaches into overdue", () => {
    const s = startState("new", T0, null);
    expect(code(() => snoozedState(s, dueAt + GRACE_MS))).toBe("conflict");
    const last = snoozedState(s, dueAt + GRACE_MS - 3600_000);
    expect(viewOf(last, dueAt + GRACE_MS - 1).snoozedUntil).toBe(iso(dueAt + GRACE_MS));
    expect(viewOf(last, dueAt + GRACE_MS).stage).toBe("overdue");
    expect(viewOf(last, dueAt + GRACE_MS).snoozedUntil).toBeNull();
  });
});

describe("the state file", () => {
  test("holds only the times, the stage start and the two kinds: no key, no part of it, no hash", async () => {
    const h = home();
    await writeKeyCheck(h, startState("new", T0, ["paper", "safe"]));
    const saved = JSON.parse(readFileSync(keyCheckPath(h), "utf8"));
    expect(Object.keys(saved).sort()).toEqual(["createdAt", "dueAt", "format", "lastCheckAt", "places", "snoozedAt"]);
    expect(saved.places).toEqual(["paper", "safe"]);
  });

  test("missing on a device that is set up: a first run of this version, due in seven days, to be written", async () => {
    const h = home();
    const loaded = await loadKeyCheck(h, T0);
    expect(loaded.changed).toBe(true);
    expect(loaded.state.dueAt).toBe(iso(T0 + 7 * DAY_MS));
    expect(viewOf(loaded.state, T0).stage).toBe("ok");
  });

  test("read back as written: nothing to write", async () => {
    const h = home();
    const s = startState("joined", T0, null);
    await writeKeyCheck(h, s);
    expect(await loadKeyCheck(h, T0 + DAY_MS)).toEqual({ state: s, changed: false });
  });

  const dueNow = async (content: string | null, at = T0 + DAY_MS): Promise<void> => {
    const h = home();
    if (content === null) mkdirSync(keyCheckPath(h));
    else writeFileSync(keyCheckPath(h), content);
    const loaded = await loadKeyCheck(h, at);
    expect(loaded.changed).toBe(true);
    expect(viewOf(loaded.state, at).stage).toBe("due");
    expect(loaded.state.dueAt).toBe(iso(at));
  };
  const good: KeyCheckState = startState("new", T0, ["paper", "other"]);
  const edited = (over: Partial<KeyCheckState>): string => JSON.stringify({ ...good, ...over });

  test("damaged: not JSON, the wrong shape, an unknown field, a folder in its place: due now", async () => {
    await dueNow("{not json");
    await dueNow(JSON.stringify({ format: 2 }));
    await dueNow(edited({ dueAt: "yesterday" }));
    await dueNow(JSON.stringify({ ...good, key: "x" }));
    await dueNow(edited({ places: ["paper", "paper"] as never }));
    await dueNow(null);
  });

  test("a time ahead of the clock (the clock went back, or the file was set ahead): due now", async () => {
    await dueNow(edited({ createdAt: iso(T0 + 2 * DAY_MS) }));
    await dueNow(edited({ lastCheckAt: iso(T0 + 2 * DAY_MS), dueAt: iso(T0 + 92 * DAY_MS) }));
    await dueNow(edited({ snoozedAt: iso(T0 + 2 * DAY_MS) }), T0 + DAY_MS);
  });

  test("K2: a due date later than ninety days after the last check (or the start) turns the check on again", async () => {
    await dueNow(edited({ dueAt: iso(T0 + 90 * DAY_MS + 1) }));
    const h = home();
    writeFileSync(keyCheckPath(h), edited({ dueAt: iso(T0 + 90 * DAY_MS) }));
    expect((await loadKeyCheck(h, T0 + DAY_MS)).changed).toBe(false);
    const passed = passedState(good, T0 + 10 * DAY_MS);
    writeFileSync(keyCheckPath(h), JSON.stringify({ ...passed, dueAt: iso(T0 + 100 * DAY_MS + 1) }));
    expect((await loadKeyCheck(h, T0 + 11 * DAY_MS)).changed).toBe(true);
  });

  test("a damaged file keeps the two kinds when they are still readable", async () => {
    const h = home();
    writeFileSync(keyCheckPath(h), edited({ dueAt: "never" }));
    expect((await loadKeyCheck(h, T0)).state.places).toEqual(["paper", "other"]);
  });
});

test("the kinds of place: five, two different ones make a pair", () => {
  expect(PLACE_KINDS).toEqual(["paper", "password-manager", "safe", "trusted-person", "other"]);
  expect(isPlacePair(["paper", "safe"])).toBe(true);
  expect(isPlacePair(["paper", "paper"])).toBe(false);
  expect(isPlacePair(["paper"])).toBe(false);
  expect(isPlacePair(["paper", "safe", "other"])).toBe(false);
  expect(isPlacePair(["paper", "drawer"])).toBe(false);
  expect(isPlacePair("paper")).toBe(false);
});
