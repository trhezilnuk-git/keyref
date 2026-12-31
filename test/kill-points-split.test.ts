// D123: the kill-point cases (test/helpers/kill-points.ts) are split over several test files so that check:mac can run them side by
// side. Together the files must hold each kind of case once for each action, as the one file did: none is dropped, none twice.
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
const calls = readdirSync(dir)
  .filter((f) => /^sync-kill-points.*\.test\.ts$/.test(f))
  .map((f) => /registerKillPoints\((\[[^\]]*\])(?:, (\[[^\]]*\]))?\)/.exec(readFileSync(join(dir, f), "utf8")))
  .map((m) => ({ parts: JSON.parse(m?.[1] ?? "[]") as string[], actions: m?.[2] === undefined ? null : (JSON.parse(m[2]) as string[]) }));

test("every kind of case is in the files once, for each of its actions", () => {
  const per = (part: string): (string[] | null)[] => calls.filter((c) => c.parts.includes(part)).map((c) => c.actions);
  expect(per("before")).toEqual([null]); // all four actions in one file
  expect(per("orphan").flat().sort()).toEqual(["delete", "edit", "none", "write"]);
  expect(per("twice").flat().sort()).toEqual(["edit", "none"]);
  expect(calls.every((c) => c.parts.length === 1)).toBe(true);
});
