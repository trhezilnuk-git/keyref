// Final-fix 13: words that said one thing in one place and another elsewhere. A losing value in a conflict may come from this
// computer, so it is "another value", not "another computer's value".
import { describe, expect, test } from "bun:test";
import { en, ko } from "./helpers/ui-text";

describe("13: a conflict's other value does not claim another computer", () => {
  test("the choice and the copy title say other value", () => {
    expect(ko("conflict.other", { n: "1", when: "w", device: "d" })).toBe("다른 값 1 (w, 컴퓨터 d)");
    expect(en("conflict.other", { n: "1", when: "w", device: "d" })).toBe("Other value 1 (w, computer d)");
    expect(ko("key.copy_other")).toBe("다른 값을 클립보드에 복사");
    expect(en("key.copy_other")).toBe("Copy the other value to the clipboard");
  });
});

// The add form called it 환경 변수 이름 and the list called it 앱이 읽는 이름: one thing, one plain name everywhere.
describe("13: the name the app reads has one name", () => {
  test("the form label, the rule and the list badge use the same words", () => {
    for (const [t, words] of [[ko, "앱이 읽는 이름"], [en, "Name the app reads"]] as const) {
      expect(t("field.env")).toBe(words);
      expect(t("field.env_optional").startsWith(words)).toBe(true);
      expect(t("rule.envName").startsWith(words)).toBe(true);
      expect(t("keys.badge_env", { name: "X" }).startsWith(words)).toBe(true);
    }
  });
});

// Item 6: keyref open opens the page in the computer's default browser (src/platform.ts: macOS `open location` through
// AppleScript, Windows the URL handler). The printed address has no one-time code, so typing it here does not connect.
// The one step that works: look in the default browser and use keyref there.
describe("6: the connect screen says where keyref open opens", () => {
  test("a line names the default browser, in both languages, and the screen shows it", () => {
    expect(ko("access.other_browser")).toContain("기본 브라우저");
    expect(en("access.other_browser")).toContain("default browser");
    const app = require("node:fs").readFileSync(require("node:path").join(import.meta.dir, "..", "ui", "app.js"), "utf8");
    expect(app).toContain('el("p", { class: "hint" }, said("access.other_browser"))');
  });
});
