// After a stop (design 5.5): what starts the sending again by itself, what does not, and how often GitHub is asked.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { healthy, httpError, failAll, ME, OTHER, REPO_ID } from "./helpers/gate-gh";
import { CONNECTED, fakeValue, makeWorld, REF_A, REF_B, REF_C, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
const TEN_MINUTES = 10 * 60_000;
let world: World;
let dev: Device;
beforeEach(async () => {
  world = await makeWorld();
  dev = await world.device("a");
  await dev.put(REF_A, fakeValue());
  expect((await dev.sync.syncNow()).status).toBe("synced");
});
afterEach(() => world.dispose());

const remoteRecords = async (): Promise<number> =>
  (await world.git(world.bare, "ls-tree", "-r", "--name-only", "vault", "--", "records")).trim().split("\n").filter((l) => l !== "").length;

describe("TC-007 a repository that was fine changes", () => {
  test.each([
    ["shared", (): void => void (dev.gh.collaborators = [ME, OTHER])],
    ["public", (): void => void Object.assign(dev.gh.repo, { private: false, visibility: "public" })],
  ] as const)("%s: the very next push does not go out", async (reason, change) => {
    change();
    await dev.put(REF_B, fakeValue());
    const [since, before] = [dev.calls.length, await world.remoteHead()];
    expect((await dev.sync.syncNow()).status).toBe("pending");
    expect(dev.network(since)).not.toContain("push");
    expect(await world.remoteHead()).toBe(before);
    expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason });
  });
});

describe("TC-008 the cause is gone", () => {
  beforeEach(async () => {
    dev.gh.collaborators = [ME, OTHER];
    await dev.put(REF_B, fakeValue());
    await dev.sync.syncNow();
    await dev.put(REF_C, fakeValue());
    await dev.sync.syncNow();
    expect(await dev.origin()).toBeNull();
  });

  test("ten minutes later it goes on without a question, and everything written meanwhile goes out", async () => {
    healthy(dev.gh);
    dev.later(TEN_MINUTES);
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(await dev.origin()).toBe(world.url);
    expect(dev.remoteFile()).toEqual(CONNECTED);
    expect(await remoteRecords()).toBe(3);
  });

  test("'check again' does not wait for the ten minutes", async () => {
    healthy(dev.gh);
    expect(await dev.gate.recheck()).toMatchObject({ mode: "on", reason: null, account: "me" });
    expect((await dev.sync.syncNow()).status).toBe("synced");
    expect(await remoteRecords()).toBe(3);
  });

  test("another account that passes is not the one that was confirmed", async () => {
    healthy(dev.gh);
    dev.gh.user = { ...dev.gh.user, id: OTHER, login: "other" };
    dev.gh.repo.owner = { id: OTHER, type: "User", login: "other" };
    dev.gh.collaborators = [OTHER];
    const since = dev.calls.length;
    expect(await dev.gate.recheck()).toMatchObject({ mode: "stopped", reason: "account-changed" });
    await dev.sync.syncNow();
    expect(dev.network(since)).toEqual([]);
    expect(await dev.origin()).toBeNull();
  });
});

describe("TC-009 deleted and made again under the same name", () => {
  test("another number is another repository; the old number back goes on; connecting writes the new number", async () => {
    dev.gh.repo.id = REPO_ID + 1;
    await dev.put(REF_B, fakeValue());
    const since = dev.calls.length;
    await dev.sync.syncNow();
    expect(dev.network(since)).not.toContain("push");
    expect(dev.remoteFile()).toEqual({ ...CONNECTED, stopped: "moved" });
    expect(await dev.origin()).toBeNull();

    dev.gh.repo.id = REPO_ID;
    expect(await dev.gate.recheck()).toMatchObject({ mode: "on" });
    expect(dev.remoteFile()).toEqual(CONNECTED);

    dev.gh.repo.id = REPO_ID + 1;
    await dev.gate.recheck();
    await dev.gate.connect("https://github.com/me/vault", ME);
    expect(dev.remoteFile()).toMatchObject({ repoId: REPO_ID + 1, stopped: null });
    expect((await dev.sync.syncNow()).status).toBe("synced");
  });
});

test("TC-010 ended between writing `stopped` and removing the origin: the next start removes it", async () => {
  await dev.sync.close();
  writeFileSync(join(dev.home, "remote.json"), JSON.stringify({ ...CONNECTED, stopped: "shared" }));
  const again = await world.device("a");
  expect(await again.origin()).toBe(world.url);
  await again.gate.inherit();
  expect(await again.origin()).toBeNull();
  expect(again.gate.status()).toMatchObject({ mode: "stopped", reason: "shared" });
});

test("a trouble that passes keeps the address and needs nobody", async () => {
  failAll(dev.gh, httpError(502, "Bad Gateway"));
  await dev.put(REF_B, fakeValue());
  expect(await dev.sync.syncNow()).toMatchObject({ status: "pending", problem: "offline" });
  expect(await dev.origin()).toBe(world.url);
  healthy(dev.gh);
  expect((await dev.sync.syncNow()).status).toBe("synced"); // the failure is not kept for ten minutes
  expect(await remoteRecords()).toBe(2);
});

// Security review, finding 3: the first answer says private, the repository becomes public, and the other answers are slow.
test("the age of an answer counts from before the first question: made public while the questions run, nothing is sent", async () => {
  dev.later(TEN_MINUTES + 60_000);
  await dev.put(REF_B, fakeValue());
  let rounds = 0;
  dev.gh.before = (question) => {
    if (question !== "keys" || rounds++ > 0) return;
    dev.later(9_000);
    Object.assign(dev.gh.repo, { private: false, visibility: "public" });
  };
  const [since, before] = [dev.calls.length, await world.remoteHead()];
  expect((await dev.sync.syncNow()).status).toBe("pending");
  expect(rounds).toBeGreaterThan(0);
  expect(dev.network(since)).not.toContain("push");
  expect(await world.remoteHead()).toBe(before);
});

// Only the round that asked may push on its answer (design 5.2): an answer of a moment before says nothing about this push.
test.each([
  ["a poll that had nothing to send", async (): Promise<void> => void (await dev.sync.syncNow())],
  ["the button that checks again", async (): Promise<void> => void (await dev.gate.recheck())],
])("made public right after %s: the next push asks for itself and does not go out", async (_name, askedBefore) => {
  dev.later(TEN_MINUTES + 60_000);
  const asked = dev.gh.calls.length;
  await askedBefore();
  expect(dev.gh.calls.length - asked).toBe(5);
  Object.assign(dev.gh.repo, { private: false, visibility: "public" });
  await dev.put(REF_B, fakeValue());
  const [since, before] = [dev.calls.length, await world.remoteHead()];
  expect((await dev.sync.syncNow()).status).toBe("pending");
  expect(dev.network(since)).not.toContain("push");
  expect(await world.remoteHead()).toBe(before);
  expect(dev.gate.status()).toMatchObject({ mode: "stopped", reason: "public" });
});

test("one round that fetches and pushes asks once; a write right after a poll asks for itself", async () => {
  dev.later(TEN_MINUTES + 60_000);
  let before = dev.gh.calls.length;
  await dev.put(REF_B, fakeValue());
  expect((await dev.sync.syncNow()).status).toBe("synced");
  expect(dev.gh.calls.length - before).toBe(5);

  dev.later(TEN_MINUTES + 60_000);
  before = dev.gh.calls.length;
  await dev.sync.syncNow();
  await dev.put(REF_C, fakeValue());
  expect((await dev.sync.syncNow()).status).toBe("synced");
  expect(dev.gh.calls.length - before).toBe(10); // 5 for the poll, 5 for the push
});

describe("TC-021 how often GitHub is asked", () => {
  test("an hour without a change: 30 questions at most; one write: five", async () => {
    let before = dev.gh.calls.length;
    for (let minute = 0; minute < 60; minute++) {
      dev.later(60_000);
      await dev.sync.syncNow();
    }
    expect(dev.gh.calls.length - before).toBeLessThanOrEqual(30);
    expect(dev.gh.calls.length - before).toBeGreaterThan(0);

    dev.later(60_000); // an answer of the last seconds would serve this write too
    before = dev.gh.calls.length;
    await dev.put(REF_B, fakeValue());
    await dev.sync.syncNow();
    expect(dev.gh.calls.length - before).toBe(5);
    await dev.put(REF_C, fakeValue());
    await dev.sync.syncNow();
    expect(dev.gh.calls.length - before).toBe(10);
  }, 120_000);

  test("stopped for good: asked again every ten minutes, not at every poll", async () => {
    dev.gh.collaborators = [ME, OTHER];
    await dev.gate.recheck();
    const before = dev.gh.calls.length;
    for (let minute = 0; minute < 30; minute++) {
      dev.later(60_000);
      await dev.sync.syncNow();
    }
    expect(dev.gh.calls.length - before).toBe(15);
  });
});
