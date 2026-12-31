import { describe, expect, test } from "bun:test";
import { KeyrefError } from "../src/errors";
import { mergeSecret } from "../src/merge";
import type { Secret } from "../src/types";

function makeSecret(overrides: Partial<Secret> = {}): Secret {
  return {
    ref: "keyref://svc/key?mcp=keyref",
    value: "val-base",
    envName: "SVC_KEY",
    service: "svc",
    description: "desc",
    exposed: false,
    deleted: false,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    deviceId: "dev-a",
    conflicts: [],
    ...overrides,
  };
}

function cloneFrozen(s: Secret): Secret {
  return Object.freeze({
    ...s,
    conflicts: Object.freeze(s.conflicts.map((c) => Object.freeze({ ...c }))),
  });
}

// Deterministic PRNG for reproducible fuzz testing
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function conflictKey(c: Secret["conflicts"][number]): string {
  return `${c.updatedAt}|${c.deviceId}|${c.value}`;
}

function allValues(s: Secret): Set<string> {
  return new Set([s.value, ...s.conflicts.map((c) => c.value)]);
}

describe("mergeSecret", () => {
  test("throws bad_request when both local and remote are null", () => {
    let caught: unknown;
    try {
      mergeSecret(null, null, null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(KeyrefError);
    expect((caught as KeyrefError).code).toBe("bad_request");
  });

  test("handles one-side-only creation and unchanged single-side update", () => {
    const localOnly = makeSecret({ value: "val-local", updatedAt: "2026-12-25T01:00:00.000Z" });
    expect(mergeSecret(null, localOnly, null)).toEqual(localOnly);
    expect(mergeSecret(null, null, localOnly)).toEqual(localOnly);

    const base = makeSecret({ value: "val-base" });
    const remoteChanged = makeSecret({
      value: "val-remote",
      updatedAt: "2026-12-25T02:00:00.000Z",
      deviceId: "dev-b",
    });
    expect(mergeSecret(base, base, remoteChanged)).toEqual(remoteChanged);
    expect(mergeSecret(base, remoteChanged, base)).toEqual(remoteChanged);
  });

  test("keeps later updatedAt and stores loser value in conflicts", () => {
    const base = makeSecret({ value: "val-0" });
    const local = makeSecret({
      value: "val-local",
      updatedAt: "2026-12-25T01:00:00.000Z",
      deviceId: "dev-a",
    });
    const remote = makeSecret({
      value: "val-remote",
      updatedAt: "2026-12-25T02:00:00.000Z",
      deviceId: "dev-b",
    });
    const lr = mergeSecret(base, local, remote);
    const rl = mergeSecret(base, remote, local);
    expect(lr).toEqual(rl);
    expect(lr.value).toBe("val-remote");
    expect(lr.conflicts).toEqual([
      { value: "val-local", updatedAt: "2026-12-25T01:00:00.000Z", deviceId: "dev-a" },
    ]);
  });

  test("breaks equal updatedAt ties deterministically by deviceId", () => {
    const base = makeSecret({ value: "val-0" });
    const ts = "2026-12-25T03:00:00.000Z";
    const devA = makeSecret({ value: "val-a", updatedAt: ts, deviceId: "dev-a" });
    const devZ = makeSecret({ value: "val-z", updatedAt: ts, deviceId: "dev-z" });
    const lr = mergeSecret(base, devA, devZ);
    const rl = mergeSecret(base, devZ, devA);
    expect(lr).toEqual(rl);
    expect(lr.value).toBe("val-z");
    expect(lr.deviceId).toBe("dev-z");
    expect(lr.conflicts).toEqual([{ value: "val-a", updatedAt: ts, deviceId: "dev-a" }]);
  });

  test("modify wins over delete regardless of timestamp or input order", () => {
    const base = makeSecret({ value: "val-base", deleted: false });
    const deleted = makeSecret({
      value: "val-base",
      deleted: true,
      updatedAt: "2026-12-25T09:00:00.000Z",
      deviceId: "dev-z",
    });
    const modified = makeSecret({
      value: "val-modified",
      deleted: false,
      updatedAt: "2026-12-25T01:00:00.000Z",
      deviceId: "dev-a",
    });

    const lr = mergeSecret(base, deleted, modified);
    const rl = mergeSecret(base, modified, deleted);
    expect(lr).toEqual(rl);
    expect(lr.deleted).toBe(false);
    expect(lr.value).toBe("val-modified");
    expect(lr.conflicts).toEqual([]);
  });

  test("preserves existing conflicts, removes winner value, sorts, and deduplicates", () => {
    const base = makeSecret({ value: "v0" });
    const c1 = { value: "c1", updatedAt: "2026-12-25T01:00:00.000Z", deviceId: "dev-a" };
    const c2 = { value: "c2", updatedAt: "2026-12-25T01:00:00.000Z", deviceId: "dev-b" };
    const winnerDup = { value: "v-win", updatedAt: "2026-12-25T00:30:00.000Z", deviceId: "dev-a" };
    const local = makeSecret({
      value: "v-lose",
      updatedAt: "2026-12-25T02:00:00.000Z",
      deviceId: "dev-a",
      conflicts: [c2, c1, winnerDup],
    });
    const remote = makeSecret({
      value: "v-win",
      updatedAt: "2026-12-25T03:00:00.000Z",
      deviceId: "dev-b",
      conflicts: [c1],
    });
    const merged = mergeSecret(base, local, remote);
    expect(merged.value).toBe("v-win");
    expect(merged.conflicts).toEqual([
      c1,
      c2,
      { value: "v-lose", updatedAt: "2026-12-25T02:00:00.000Z", deviceId: "dev-a" },
    ]);
  });

  test("satisfies commutativity, value preservation, and immutability across 3000 random cases", () => {
    const rng = createRng(20261225);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
    const timestamps = [
      "2026-12-25T01:00:00.000Z",
      "2026-12-25T02:00:00.000Z",
      "2026-12-25T03:00:00.000Z",
    ];
    const devices = ["dev-1", "dev-2", "dev-3"];
    const values = ["val-a", "val-b", "val-c", "val-d", "val-e"];

    const randomSecret = (): Secret => {
      const conflictCount = Math.floor(rng() * 3);
      const conflicts = Array.from({ length: conflictCount }, () => ({
        value: pick(values),
        updatedAt: pick(timestamps),
        deviceId: pick(devices),
      }));
      return cloneFrozen(
        makeSecret({
          value: pick(values),
          description: pick(["d-1", "d-2"]),
          envName: pick(["ENV_1", "ENV_2", null]),
          exposed: rng() < 0.5,
          deleted: rng() < 0.3,
          updatedAt: pick(timestamps),
          deviceId: pick(devices),
          conflicts,
        }),
      );
    };

    for (let i = 0; i < 3000; i += 1) {
      const base = rng() < 0.4 ? null : randomSecret();
      const local = randomSecret();
      const remote = randomSecret();
      const lr = mergeSecret(base, local, remote);
      const rl = mergeSecret(base, remote, local);
      expect(lr).toEqual(rl);

      // Every value a side newly introduced (vs base) survives in value or conflicts. A conflict
      // that already existed in base may be dropped: a side that removed it resolved it (D37).
      const resultVals = allValues(lr);
      const baseVal = base?.value;
      const baseConflictKeys = new Set((base?.conflicts ?? []).map(conflictKey));
      for (const side of [local, remote]) {
        if (side.value !== baseVal) expect(resultVals.has(side.value)).toBe(true);
        for (const c of side.conflicts) {
          if (!baseConflictKeys.has(conflictKey(c))) expect(resultVals.has(c.value)).toBe(true);
        }
      }
      // The merge never invents a value: base's old value is not added unless a side still holds it.
      const sideVals = new Set([...allValues(local), ...allValues(remote)]);
      for (const v of allValues(lr)) expect(sideVals.has(v)).toBe(true);
      expect(lr.conflicts.some((c) => c.value === lr.value)).toBe(false);
      expect(Object.isFrozen(lr)).toBe(true);
      expect(Object.isFrozen(lr.conflicts)).toBe(true);
    }
  });
});

describe("mergeSecret field-wise three-way rules (D37)", () => {
  const T1 = "2026-12-25T01:00:00.000Z";
  const T2 = "2026-12-25T02:00:00.000Z";
  const T3 = "2026-12-25T03:00:00.000Z";
  const base = makeSecret({ value: "v0", description: "d0", exposed: true });
  const both = (b: Secret | null, l: Secret, r: Secret): Secret => {
    const lr = mergeSecret(b, l, r);
    expect(mergeSecret(b, r, l)).toEqual(lr);
    return lr;
  };

  test("a value replaced on one side and a later description edit on the other keep both without conflicts", () => {
    const replaced = makeSecret({ value: "v-new", description: "d0", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    const described = makeSecret({ value: "v0", description: "d-new", exposed: true, updatedAt: T2, deviceId: "dev-b" });
    const merged = both(base, replaced, described);
    expect(merged.value).toBe("v-new");
    expect(merged.description).toBe("d-new");
    expect(merged.conflicts).toEqual([]);
    expect(merged.updatedAt).toBe(T2);
    expect(merged.deviceId).toBe("dev-b");
  });

  test("both sides changing the value keeps the later one and stores only the other, never the base value", () => {
    const a = makeSecret({ value: "v-a", description: "d0", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    const b = makeSecret({ value: "v-b", description: "d0", exposed: true, updatedAt: T2, deviceId: "dev-b" });
    const merged = both(base, a, b);
    expect(merged.value).toBe("v-b");
    expect(merged.conflicts).toEqual([{ value: "v-a", updatedAt: T1, deviceId: "dev-a" }]);
    expect(merged.conflicts.some((c) => c.value === "v0")).toBe(false);
  });

  test("with no base both sides count as changed, and equal values create no conflict", () => {
    const a = makeSecret({ value: "v-a", updatedAt: T1, deviceId: "dev-a" });
    const b = makeSecret({ value: "v-b", updatedAt: T2, deviceId: "dev-b" });
    expect(both(null, a, b).conflicts).toEqual([{ value: "v-a", updatedAt: T1, deviceId: "dev-a" }]);
    const same = makeSecret({ value: "v-a", updatedAt: T2, deviceId: "dev-b" });
    expect(both(null, a, same).conflicts).toEqual([]);
  });

  test("exposed follows the side the value came from", () => {
    const valueSide = makeSecret({ value: "v-new", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    const revoker = makeSecret({ value: "v0", exposed: false, updatedAt: T2, deviceId: "dev-b" });
    expect(both(base, valueSide, revoker).exposed).toBe(true);

    const exposedLater = makeSecret({ value: "v-x", exposed: true, updatedAt: T3, deviceId: "dev-a" });
    const unexposedEarlier = makeSecret({ value: "v-y", exposed: false, updatedAt: T2, deviceId: "dev-b" });
    expect(both(base, exposedLater, unexposedEarlier).exposed).toBe(true);
    const unexposedLater = makeSecret({ value: "v-y", exposed: false, updatedAt: T3, deviceId: "dev-b" });
    const exposedEarlier = makeSecret({ value: "v-x", exposed: true, updatedAt: T2, deviceId: "dev-a" });
    expect(both(base, exposedEarlier, unexposedLater).exposed).toBe(false);
  });

  test("with equal values a one-sided exposed change wins, a revoke included, and an undecidable pair is true", () => {
    const revoked = makeSecret({ value: "v0", description: "d0", exposed: false, updatedAt: T1, deviceId: "dev-a" });
    const untouched = makeSecret({ value: "v0", description: "d-late", exposed: true, updatedAt: T2, deviceId: "dev-b" });
    expect(both(base, revoked, untouched).exposed).toBe(false);
    const unchangedBoth = makeSecret({ value: "v0", description: "d1", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    expect(both(base, unchangedBoth, untouched).exposed).toBe(true);
    const sameChange = makeSecret({ value: "v0", exposed: false, updatedAt: T1, deviceId: "dev-a" });
    const sameChangeB = makeSecret({ value: "v0", exposed: false, updatedAt: T2, deviceId: "dev-b" });
    expect(both(base, sameChange, sameChangeB).exposed).toBe(false);
    const noBaseA = makeSecret({ value: "v0", exposed: false, updatedAt: T1, deviceId: "dev-a" });
    const noBaseB = makeSecret({ value: "v0", exposed: true, updatedAt: T2, deviceId: "dev-b" });
    expect(both(null, noBaseA, noBaseB).exposed).toBe(true);
  });

  test("description, envName, and service: the changed side wins, both changed means the later side", () => {
    const a = makeSecret({ value: "v0", description: "d-a", envName: "ENV_A", service: "svc", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    const b = makeSecret({ value: "v0", description: "d0", envName: "ENV_B", service: "svc-b", exposed: true, updatedAt: T2, deviceId: "dev-b" });
    const merged = both(base, a, b);
    expect(merged.description).toBe("d-a");
    expect(merged.envName).toBe("ENV_B");
    expect(merged.service).toBe("svc-b");
    const aLater = { ...a, updatedAt: T3 };
    const mergedLater = both(base, aLater, makeSecret({ value: "v0", description: "d-b", exposed: true, updatedAt: T2, deviceId: "dev-b" }));
    expect(mergedLater.description).toBe("d-a");
  });

  test("a conflict that one side removed stays resolved, a conflict either side added stays", () => {
    const x = { value: "x-old", updatedAt: T1, deviceId: "dev-a" };
    const y = { value: "y-new", updatedAt: T2, deviceId: "dev-b" };
    const baseWithX = makeSecret({ value: "v0", description: "d0", exposed: true, conflicts: [x] });
    const resolver = makeSecret({ value: "v-resolved", description: "d0", exposed: true, conflicts: [], updatedAt: T2, deviceId: "dev-a" });
    const describer = makeSecret({ value: "v0", description: "d-late", exposed: true, conflicts: [x], updatedAt: T3, deviceId: "dev-b" });
    expect(both(baseWithX, resolver, describer).conflicts).toEqual([]);

    const adder = makeSecret({ value: "v0", description: "d0", exposed: true, conflicts: [x, y], updatedAt: T2, deviceId: "dev-b" });
    expect(both(baseWithX, adder, { ...describer, conflicts: [x] }).conflicts).toEqual([x, y]);
    expect(both(baseWithX, adder, resolver).conflicts).toEqual([y]);
  });

  test("a conflict equal to the final value is dropped", () => {
    const c = { value: "v-final", updatedAt: T1, deviceId: "dev-a" };
    const a = makeSecret({ value: "v-final", conflicts: [c], updatedAt: T2, deviceId: "dev-a" });
    const b = makeSecret({ value: "v-other", updatedAt: T1, deviceId: "dev-b" });
    expect(both(null, a, b).conflicts).toEqual([{ value: "v-other", updatedAt: T1, deviceId: "dev-b" }]);
  });

  test("delete versus untouched deletes, delete versus any change keeps the record with the changer's fields", () => {
    const deleted = makeSecret({ value: "v0", description: "d0", exposed: true, deleted: true, updatedAt: T3, deviceId: "dev-z" });
    const untouched = { ...base };
    const gone = both(base, deleted, untouched);
    expect(gone.deleted).toBe(true);

    const editedDesc = makeSecret({ value: "v0", description: "d-edit", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    const kept = both(base, deleted, editedDesc);
    expect(kept.deleted).toBe(false);
    expect(kept.description).toBe("d-edit");
    expect(kept.value).toBe("v0");
    expect(kept.updatedAt).toBe(T3);

    const edited = makeSecret({ value: "v-edit", description: "d0", exposed: true, updatedAt: T1, deviceId: "dev-a" });
    const keptValue = both(base, deleted, edited);
    expect(keptValue.deleted).toBe(false);
    expect(keptValue.value).toBe("v-edit");
    expect(keptValue.conflicts).toEqual([]);

    const bothDeleted = both(base, deleted, { ...deleted, updatedAt: T2, deviceId: "dev-y" });
    expect(bothDeleted.deleted).toBe(true);
    expect(both(null, deleted, edited).deleted).toBe(false);
  });

  test("a side whose only change is updatedAt loses to a deletion", () => {
    const deleted = makeSecret({ value: "v0", description: "d0", exposed: true, deleted: true, updatedAt: T3, deviceId: "dev-z" });
    const touched = { ...base, updatedAt: T2, deviceId: "dev-a" };
    expect(both(base, deleted, touched).deleted).toBe(true);
    expect(both(base, touched, deleted).deleted).toBe(true);
  });

  test("updatedAt and deviceId come from the later side, createdAt from the earlier one", () => {
    const a = makeSecret({ value: "v-a", createdAt: "2026-12-23T00:00:00.000Z", updatedAt: T1, deviceId: "dev-a" });
    const b = makeSecret({ value: "v-b", createdAt: "2026-12-24T00:00:00.000Z", updatedAt: T2, deviceId: "dev-b" });
    const merged = both(base, a, b);
    expect(merged.updatedAt).toBe(T2);
    expect(merged.deviceId).toBe("dev-b");
    expect(merged.createdAt).toBe("2026-12-23T00:00:00.000Z");
  });
});
