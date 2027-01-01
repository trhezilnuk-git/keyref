// The screen's words on Windows: the install command, the folder and the file manager are those of Windows, in both languages.
// On a Mac the screen shows the text files as they are. The pick of the other system: test/ui-os-guide.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// A query keeps these imports apart from web.ts, which loads the same files as text.
const i18n = (await import(`../ui/i18n.js?as-module`.toString())) as typeof import("../ui/i18n.js");
const ko = (await import(`../ui/text-ko.js?as-module`.toString())) as typeof import("../ui/text-ko.js");
const en = (await import(`../ui/text-en.js?as-module`.toString())) as typeof import("../ui/text-en.js");

type Dict = Record<string, string | string[]>;
const FILES = { ko: { mac: ko.TEXT as Dict, words: ko.WINDOWS_WORDS }, en: { mac: en.TEXT as Dict, words: en.WINDOWS_WORDS } };
const LANGS = ["ko", "en"] as const;
const all = (dict: Dict): string => Object.values(dict).flat().join("\n");
const windows = (lang: "ko" | "en"): Dict => i18n.windowsText(FILES[lang].mac, FILES[lang].words);
const INSTALL = "powershell -ExecutionPolicy Bypass -File install.ps1";
const CHANGED = ["help.topic.update", "help.topic.new-computer", "help.topic.forgot", "keycheck.lost_steps", "setup.error.unavailable", "remote.reason.cannot-check", "backup.path_hint", "restore.path_hint",
  // the word for the window where commands go, and what a whole path starts with
  "access.lede", "access.other_browser", "access.hint", "projects.hint", "sync.help.auth", "help.topic.connect", "start.connect_body", "setup.key_once_body",
  ...["not-owner", "public", "fork", "account-changed"].map((r) => `remote.reason.${r}`), "backup.folder.not-absolute", "restore.error.not-absolute"];

describe("the screen's words on Windows", () => {
  test.each([
    ["Chrome on Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", true],
    ["Edge on Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0", true],
    ["Firefox on Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0", true],
    ["Safari on a Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15", false],
    ["Chrome on a Mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", false],
  ])("%s", (_browser, userAgent, expected) => {
    expect(i18n.isWindows(userAgent)).toBe(expected);
  });

  test("the page picks by the browser it runs in, and hands the text files on as they are on a Mac", () => {
    const app = readFileSync(join(import.meta.dir, "../ui/app.js"), "utf8");
    expect(app).toContain("const DICTS = { mac: { ko: KO, en: EN }, windows: { ko: windowsText(KO, KO_WINDOWS), en: windowsText(EN, EN_WINDOWS) } };");
    expect(app).toContain("t = makeText(DICTS[OWN_OS][lang], lang)");
  });

  test("on Windows no word of a Mac is left, and on a Mac there is none of Windows", () => {
    for (const lang of LANGS) {
      expect([lang, all(windows(lang)).match(/install\.sh|\bbash\b|Finder|[⌘⌥]|Library\/|\bMac\b|\bTrash\b|터미널|[Tt]erminal|\/Volumes/g)]).toEqual([lang, null]);
      expect([lang, all(FILES[lang].mac).match(/install\.ps1|powershell|탐색기|Explorer|Recycle Bin|LOCALAPPDATA|\b[A-Z]:\\/gi)]).toEqual([lang, null]);
    }
  });

  test("only these texts differ, with the same keys, shapes and holes", () => {
    for (const lang of LANGS) {
      const [mac, win] = [FILES[lang].mac, windows(lang)];
      expect(Object.keys(win)).toEqual(Object.keys(mac));
      const changed = Object.keys(mac).filter((key) => JSON.stringify(mac[key]) !== JSON.stringify(win[key]));
      // the Korean word for the Trash and the Recycle Bin is the same
      expect([lang, changed.sort()]).toEqual([lang, [...CHANGED, ...(lang === "en" ? ["setup.card_risk_file"] : [])].sort()]);
      for (const key of changed) {
        expect([key, [win[key]].flat().length]).toEqual([key, [mac[key]].flat().length]);
        expect([key, all({ key: win[key]! }).match(/\{\w+\}/g)]).toEqual([key, all({ key: mac[key]! }).match(/\{\w+\}/g)]);
      }
    }
  });

  test("every Mac phrase in the list is still in the text file, so a reworded text cannot lose its Windows words", () => {
    for (const lang of LANGS) for (const [mac] of FILES[lang].words) expect([lang, mac, all(FILES[lang].mac).includes(mac!)]).toEqual([lang, mac, true]);
  });

  test("the commands and the folder are those of install.ps1", () => {
    for (const lang of LANGS) {
      const t = i18n.makeText(windows(lang), lang);
      for (const key of ["help.topic.update", "help.topic.new-computer", "help.topic.forgot", "keycheck.lost_steps"]) expect([lang, key, t.list(key).join("\n").includes(INSTALL)]).toEqual([lang, key, true]);
      expect(t("setup.error.unavailable")).toContain(`${INSTALL} -Check`);
      expect(t.list("help.topic.forgot").join("\n")).toContain("(%LOCALAPPDATA%\\keyref)");
      // install.ps1 does not install gh
      expect(t.list("remote.reason.cannot-check").join("\n")).toContain("https://cli.github.com");
      expect(t.list("remote.reason.cannot-check").join("\n")).not.toContain("install.ps1");
    }
  });

  test("the path hints name File Explorer's own menu, and the quotes it adds", () => {
    const [k, e] = [i18n.makeText(windows("ko"), "ko"), i18n.makeText(windows("en"), "en")];
    for (const key of ["backup.path_hint", "restore.path_hint"]) {
      for (const words of ["파일 탐색기", "경로로 복사", "따옴표"]) expect([key, k(key).includes(words)]).toEqual([key, true]);
      for (const words of ["File Explorer", "Copy as path", "quotation marks"]) expect([key, e(key).includes(words)]).toEqual([key, true]);
    }
  });
});
