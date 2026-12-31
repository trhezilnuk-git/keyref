// What to do with one record when a remote branch meets the local one (design §6.4, S3 point 2, S14).
import { describe, expect, test } from "bun:test";
import { planRecord, type Side } from "../src/sync-records";
import type { Secret } from "../src/types";

const secret = (over: Partial<Secret> = {}): Secret => ({
  ref: "keyref://svc/key?mcp=keyref",
  value: "value-a-0001",
  envName: null,
  service: "svc",
  description: "",
  exposed: false,
  deleted: false,
  createdAt: "2026-12-25T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
  deviceId: "dev-a",
  conflicts: [],
  ...over,
});
let counter = 0;
const side = (s: Secret, rev: number, hash = `h${++counter}`): Side => ({ secret: s, rev, hash, text: `text-of-${hash}` });

const T1 = "2026-12-25T01:00:00.000Z";
const T2 = "2026-12-25T02:00:00.000Z";

describe("planRecord", () => {
  test("a record the remote branch no longer has stays, so the next push puts it back", () => {
    const local = side(secret(), 2);
    expect(planRecord({ base: local, local, remote: null })).toEqual({ kind: "keep", problem: null });
  });

  test("the same bytes on both sides need nothing", () => {
    const local = side(secret(), 2, "same");
    expect(planRecord({ base: null, local, remote: { ...local } })).toEqual({ kind: "keep", problem: null });
  });

  test("only the remote changed: its file is taken as it is", () => {
    const base = side(secret(), 1);
    const local = { ...base };
    const remote = side(secret({ value: "value-b-0002", updatedAt: T1, deviceId: "dev-b" }), 2);
    expect(planRecord({ base, local, remote })).toEqual({ kind: "adopt", text: remote.text });
  });

  test("only the remote changed, but the local file has the higher rev: sealed again above both, so revs keep rising", () => {
    const base = side(secret(), 1);
    const local = { ...side(secret(), 5), hash: base.hash };
    const remote = side(secret({ value: "value-b-0002", updatedAt: T1, deviceId: "dev-b" }), 2);
    const plan = planRecord({ base, local, remote });
    expect(plan.kind).toBe("write");
    if (plan.kind === "write") expect(plan.minRev).toBe(2);
  });

  test("only the local side changed: nothing to write", () => {
    const base = side(secret(), 1);
    const local = side(secret({ value: "value-b-0002", updatedAt: T1 }), 2);
    expect(planRecord({ base, local, remote: { ...base } })).toEqual({ kind: "keep", problem: null });
  });

  test("the local side wins but its rev is not above the remote's: sealed again above, or a later merge would look like a replay", () => {
    const base = side(secret(), 1);
    const local = side(secret({ value: "value-l-0003", updatedAt: T2 }), 2);
    const remote = side(secret({ value: "value-r-0004", updatedAt: T1, deviceId: "dev-b" }), 2);
    const plan = planRecord({ base, local, remote });
    expect(plan.kind).toBe("write");
    if (plan.kind === "write") expect(plan.minRev).toBe(2);
  });

  test("both changed the value: the later one wins and the other is kept as a conflict, nothing is lost", () => {
    const base = side(secret(), 1);
    const local = side(secret({ value: "value-l-0003", updatedAt: T1, deviceId: "dev-a" }), 2);
    const remote = side(secret({ value: "value-r-0004", updatedAt: T2, deviceId: "dev-b" }), 2);
    const plan = planRecord({ base, local, remote });
    expect(plan.kind).toBe("write");
    if (plan.kind === "write") {
      expect(plan.secret.value).toBe("value-r-0004");
      expect(plan.secret.conflicts.map((c) => c.value)).toEqual(["value-l-0003"]);
    }
  });

  test("a record only the remote has is taken as it is", () => {
    const remote = side(secret(), 1);
    expect(planRecord({ base: null, local: null, remote })).toEqual({ kind: "adopt", text: remote.text });
  });

  test("a damaged remote record is not taken and is reported", () => {
    expect(planRecord({ base: null, local: side(secret(), 1), remote: "bad" })).toEqual({ kind: "keep", problem: "corrupt" });
    expect(planRecord({ base: null, local: null, remote: "bad" })).toEqual({ kind: "keep", problem: "corrupt" });
  });

  test("a damaged local record is left alone", () => {
    expect(planRecord({ base: null, local: "bad", remote: side(secret(), 1) })).toEqual({ kind: "keep", problem: "corrupt" });
  });

  describe("S3 point 2: the remote content differs from base, so its rev must be higher", () => {
    test("an older rev is not taken: the local value stays and a rollback is reported", () => {
      const base = side(secret({ value: "value-new-0005", updatedAt: T2 }), 3);
      const local = { ...base };
      const replayed = side(secret({ value: "value-old-0006" }), 1);
      expect(planRecord({ base, local, remote: replayed })).toEqual({ kind: "keep", problem: "rollback" });
    });

    test("the same rev with other bytes is a replay too", () => {
      const base = side(secret(), 3);
      expect(planRecord({ base, local: { ...base }, remote: side(secret({ value: "value-x-0007" }), 3) })).toEqual({
        kind: "keep",
        problem: "rollback",
      });
    });

    test("a record the local side no longer has is not brought back by a replay", () => {
      const base = side(secret(), 3);
      expect(planRecord({ base, local: null, remote: side(secret({ value: "value-old-0006" }), 2) })).toEqual({
        kind: "keep",
        problem: "rollback",
      });
    });

    test("no base, no rollback rule: a record both sides added is merged", () => {
      const local = side(secret({ value: "value-l-0003", updatedAt: T1 }), 1);
      const remote = side(secret({ value: "value-r-0004", updatedAt: T2, deviceId: "dev-b" }), 1);
      expect(planRecord({ base: null, local, remote }).kind).toBe("write");
    });

    test("a remote that did not change from base is never a rollback, whatever its rev", () => {
      const base = side(secret(), 5, "h-base");
      expect(planRecord({ base, local: side(secret({ value: "value-b-0002", updatedAt: T1 }), 6), remote: { ...base } })).toEqual({
        kind: "keep",
        problem: null,
      });
    });
  });
});
