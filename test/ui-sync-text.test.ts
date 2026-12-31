// The words the screen shows for each sync problem (D74): a short label and a longer explanation, in both languages
// (sync.problem.<p> and sync.help.<p> in ui/text-ko.js and ui/text-en.js).
import { expect, test } from "bun:test";
import { SyncStateSchema } from "../src/protocol";
import { en, ko } from "./helpers/ui-text";

const PROBLEMS = ["offline", "auth", "public-repo", "rollback", "corrupt", "stuck"];
const accepted = (problem: string): boolean => SyncStateSchema.safeParse({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem }).success;

test("every problem the daemon can report has a label and an explanation in each language", () => {
  for (const p of PROBLEMS) expect([p, accepted(p)]).toEqual([p, true]); // the list above is the protocol's list
  expect(accepted("something-new")).toBe(false);
  for (const t of [ko, en]) {
    for (const p of PROBLEMS) {
      expect([t.lang, p, t.has(`sync.problem.${p}`)]).toEqual([t.lang, p, true]);
      expect([t.lang, p, t(`sync.help.${p}`).length > 10 && t.has(`sync.help.${p}`)]).toEqual([t.lang, p, true]);
    }
  }
});

test("auth also names a push address that differs from the fetch address", () => {
  expect(ko("sync.help.auth")).toContain("올리는 주소와 받는 주소가 다름");
  expect(en("sync.help.auth")).toContain("fetch and push addresses differ");
});

test("public-repo also names company-internal (INTERNAL) repositories", () => {
  expect(ko("sync.help.public-repo")).toContain("회사 내부 공개(INTERNAL) 저장소도 해당");
  expect(en("sync.help.public-repo")).toContain("company-internal (INTERNAL)");
});
