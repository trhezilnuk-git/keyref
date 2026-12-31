// R2: "deny all" denies the requests the person saw, by id, and nothing else. A request that came in meanwhile stays, one that is
// already settled is skipped without a word, a wrong password denies nothing. Real core on a fixture vault; fake values.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { KeyrefError } from "../src/errors";
import { makeFixture, makeHome, openCore, PASSWORD, WRONG_PASSWORD, type Fixture, type Harness } from "./helpers/core-fixture";
setDefaultTimeout(30_000);
let fx: Fixture & { dispose(): void };
const cleanups: (() => void)[] = [];
beforeEach(async () => {
  fx = await makeFixture();
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  fx.dispose();
});
async function unlocked(): Promise<Harness> {
  const home = makeHome(fx);
  cleanups.push(home.dispose);
  const h = await openCore(home.home);
  await h.core.unlock(PASSWORD);
  return h;
}
let n = 0;
async function request(h: Harness): Promise<string> {
  n += 1;
  const res = await h.core.init({ name: `proj-${n}`, root: `/tmp/proj-${n}`, global: false });
  if (res.status !== "pending") throw new Error("expected pending");
  return res.approvalId;
}
const pending = (h: Harness): string[] => h.core.approvals().map((a) => a.id);
describe("deny many, by id", () => {
  test("only the ids that were sent are denied; one that came in meanwhile stays", async () => {
    const h = await unlocked();
    const a = await request(h);
    const b = await request(h);
    const late = await request(h);
    await h.core.denyMany([a, b], PASSWORD);
    expect(pending(h)).toEqual([late]);
  });
  test("an id that is already settled or unknown is skipped without an error, the rest are still denied", async () => {
    const h = await unlocked();
    const a = await request(h);
    const b = await request(h);
    await h.core.decide(a, "deny", PASSWORD);
    await h.core.denyMany([a, "no-such-id", b], PASSWORD);
    expect(pending(h)).toEqual([]);
  });
  test("a wrong password denies nothing", async () => {
    const h = await unlocked();
    const a = await request(h);
    await expect(h.core.denyMany([a], WRONG_PASSWORD)).rejects.toBeInstanceOf(KeyrefError);
    expect(pending(h)).toEqual([a]);
  });
  test("a locked core refuses", async () => {
    const h = await unlocked();
    const a = await request(h);
    h.core.lock();
    await expect(h.core.denyMany([a], PASSWORD)).rejects.toMatchObject({ code: "locked" });
  });
});
