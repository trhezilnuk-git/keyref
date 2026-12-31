// What the setup screen says for an error: the reason word from the server picks the text; without one the error code decides.
const { setupMessage } = (await import(`../ui/setup.js?as-module`.toString())) as typeof import("../ui/setup.js");
import { expect, test } from "bun:test";
import { en, ko } from "./helpers/ui-text";

const messageOf = (err: { code: string }): string => `fallback:${err.code}`;

test.each([["ko", ko], ["en", en]] as const)("%s: a repository the gate refuses is named with the gate's own reason", (_lang, t) => {
  for (const reason of ["public", "fork", "shared", "not-owner", "account-changed", "other-vault", "vault-unreadable"]) {
    expect(setupMessage({ code: "conflict", reason }, messageOf, t)).toBe(t.list(`remote.reason.${reason}`)[0]!);
  }
  // keyref could not ask GitHub: the way it happened where it is known, as in the band and the settings
  expect(setupMessage({ code: "conflict", reason: "offline" }, messageOf, t)).toBe(t.list("remote.reason.cannot-check")[0]!);
  for (const reason of ["signed-out", "no-gh", "no-access"]) expect(setupMessage({ code: "conflict", reason }, messageOf, t)).toBe(t(`alert.why.${reason}`).replace(/\.$/, ""));
});

test("without a reason the code decides, and an unknown code falls back to the page's own words", () => {
  expect(setupMessage({ code: "bad_request" }, messageOf, ko)).toContain("12자");
  expect(setupMessage({ code: "wrong_initial_key" }, messageOf, ko)).toContain("최초 키");
  expect(setupMessage({ code: "nope" }, messageOf, ko)).toBe("fallback:nope");
  expect(setupMessage({ code: "bad_request", reason: "something-new" }, messageOf, ko)).toContain("12자");
});
test("a setup that another screen replaced says so, in both languages; an ordinary forbidden still says the repository", () => {
  const replaced = { code: "forbidden", reason: "setup_replaced" };
  for (const text of [ko, en]) {
    const said = setupMessage(replaced, messageOf, text);
    expect(said).not.toContain(text("setup.error.forbidden"));
    expect(said).toBe(text("setup.error.setup_replaced"));
  }
  expect(setupMessage(replaced, messageOf, ko)).toContain("다른 화면");
  expect(setupMessage(replaced, messageOf, ko)).toContain("새로 고");
  expect(setupMessage(replaced, messageOf, en)).toContain("nother screen");
  expect(setupMessage(replaced, messageOf, en)).toContain("Reload");
  expect(setupMessage({ code: "forbidden" }, messageOf, ko)).toContain("비공개");
  expect(setupMessage({ code: "forbidden", reason: "something-else" }, messageOf, en)).toBe(en("setup.error.forbidden"));
});
