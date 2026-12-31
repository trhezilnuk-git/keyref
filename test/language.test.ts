// The language of a hint in the terminal: the same rule as detect_lang in install.sh.
import { expect, test } from "bun:test";
import { systemLanguage } from "../src/language";

const mac = process.platform === "darwin";
test.each([
  ["a Korean Mac with an English LANG", "ko-KR", { LANG: "en_US.UTF-8" }, mac ? "ko" : "en"],
  ["an English Mac with a Korean LANG", "en-US", { LANG: "ko_KR.UTF-8" }, mac ? "en" : "ko"],
  ["no answer of the Mac: LC_ALL before LANG", "", { LC_ALL: "ko_KR.UTF-8", LANG: "en_US.UTF-8" }, "ko"],
  ["no answer and nothing set", "", {}, "en"],
  ["a language that is neither", "", { LANG: "ja_JP.UTF-8" }, "en"],
] as const)("%s", async (_name, ofMac, env, wanted) => {
  expect(await systemLanguage(env, async () => ofMac)).toBe(wanted);
});

test("the real lookup answers one of the two and does not throw", async () => {
  expect(["ko", "en"]).toContain(await systemLanguage());
});
