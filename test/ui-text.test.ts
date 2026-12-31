// The screen text in two languages (D141 C5): ui/text-ko.js and ui/text-en.js have the same keys, every key the screen
// code asks for is in both, no Korean is left in the code itself, and t() fills, splits and formats as the language says.
// The sync problem words: test/ui-sync-text.test.ts.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A query keeps these imports apart from web.ts, which loads the same files as text.
const i18n = (await import(`../ui/i18n.js?as-module`.toString())) as typeof import("../ui/i18n.js");
const { TEXT: KO } = (await import(`../ui/text-ko.js?as-module`.toString())) as typeof import("../ui/text-ko.js");
const { TEXT: EN } = (await import(`../ui/text-en.js?as-module`.toString())) as typeof import("../ui/text-en.js");

const UI = join(import.meta.dir, "../ui");
const DICTS = { ko: KO as Record<string, string | string[]>, en: EN as Record<string, string | string[]> };
const codeFiles = readdirSync(UI).filter((f) => f.endsWith(".js") && !f.startsWith("text-"));
const code = (file: string) => readFileSync(join(UI, file), "utf8");
const holes = (text: string | string[]) => [...[text].flat().join("\n").matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("the two language files", () => {
  test("have the same keys", () => {
    expect(Object.keys(DICTS.en).sort()).toEqual(Object.keys(DICTS.ko).sort());
  });

  test("each key has the same shape and the same {holes} in both, and no text is empty", () => {
    for (const key of Object.keys(DICTS.ko)) {
      const ko = DICTS.ko[key] as string | string[];
      const en = DICTS.en[key] as string | string[];
      expect([key, Array.isArray(en), Array.isArray(en) ? en.length : 0]).toEqual([key, Array.isArray(ko), Array.isArray(ko) ? ko.length : 0]);
      expect([key, holes(en)]).toEqual([key, holes(ko)]);
      for (const text of [ko, en].flat()) expect([key, text.trim().length > 0]).toEqual([key, true]);
    }
  });

  test("every key the screen code names is in both files", () => {
    const named = new Set<string>();
    for (const file of codeFiles) {
      for (const m of code(file).matchAll(/\bt(?:\.list|\.nodes)?\(\s*"([^"]+)"/g)) named.add(m[1] ?? "");
    }
    expect(named.size).toBeGreaterThan(150);
    const missing = [...named].filter((key) => !(key in DICTS.ko) || !(key in DICTS.en));
    expect(missing).toEqual([]);
  });

  test("the keys built from a fixed word are all there: help topics, places, errors, audit actions", async () => {
    const help = (await import(`../ui/help.js?as-module`.toString())) as typeof import("../ui/help.js");
    const keycheck = (await import(`../ui/keycheck.js?as-module`.toString())) as typeof import("../ui/keycheck.js");
    const built = [
      ...help.HELP_TOPIC_IDS.map((id) => `help.topic.${id}`),
      ...keycheck.PLACE_KINDS.map((kind) => `place.${kind}`),
      ...["wrong_password", "rate_limited", "forbidden", "not_found", "conflict", "payload_too_large", "bad_request", "unavailable", "clipboard", "nochange", "no_access_key"].map((c) => `error.${c}`),
      ...["store", "use", "resolve", "update", "delete", "grant", "revoke", "init", "unlock", "lock", "reveal", "keycheck"].map((a) => `action.${a}`),
    ];
    expect(built.filter((key) => !(key in DICTS.ko) || !(key in DICTS.en))).toEqual([]);
    // A topic is a title plus 2 to 4 short sentences (the answer). Both languages keep that shape.
    for (const id of help.HELP_TOPIC_IDS) {
      for (const dict of [DICTS.ko, DICTS.en]) {
        const topic = dict[`help.topic.${id}`];
        expect([id, Array.isArray(topic)]).toEqual([id, true]);
        const lines = topic as string[];
        expect([id, lines.length >= 3 && lines.length <= 5]).toEqual([id, true]);
      }
    }
  });

  test("no Korean is left in the screen code: it is all in text-ko.js", () => {
    expect(codeFiles.length).toBeGreaterThan(5);
    for (const file of codeFiles) expect([file, /[\u3131-\u318e\uac00-\ud7a3]/.test(code(file))]).toEqual([file, false]);
  });

  // r2: installing is bash install.sh in the downloaded folder (744590b); it runs bun run install-app itself and opens the
  // setup screen, so the help and the error that send someone to install name the script, in both languages.
  test("help that sends someone to install names bash install.sh, not bun run install-app", () => {
    const installs = ["help.topic.new-computer", "help.topic.forgot", "keycheck.lost_steps", "setup.error.unavailable"];
    for (const [lang, dict] of Object.entries(DICTS)) {
      for (const key of installs) {
        const text = [dict[key]].flat().join("\n");
        expect([lang, key, text.includes("bash install.sh"), text.includes("install-app")]).toEqual([lang, key, true, false]);
      }
    }
  });

  // The product says "대체키" / "stand-in key", not "표식". Visible text must not bring that word back.
  test("visible text does not call a stand-in key 표식", () => {
    for (const [key, text] of Object.entries(DICTS.ko)) {
      expect([key, String([text].flat().join("\n")).includes("표식")]).toEqual([key, false]);
    }
  });

  // The first line of the keys screen says what a stand-in key is, in the words chosen for the product.
  test("the keys screen's first line names the stand-in key as an address used in place of the real value", () => {
    expect(String(KO["keys.lede"])).toContain("대체키는 실제 값 대신 쓰는 주소입니다");
    expect(String(EN["keys.lede"])).toContain("A stand-in key is an address used in place of the real value");
  });

  // r2: "검색" / "Search" names only the box in the top bar; the box over the key list narrows that list and says so.
  test("the key list's box is a filter of that list, never called search", () => {
    expect(KO["keys.filter"]).toBe("이 목록에서 찾기");
    expect(EN["keys.filter"]).toBe("Filter");
    for (const key of ["keys.filter", "keys.filter_hint", "keys.no_match"]) {
      expect([key, String(DICTS.ko[key]).includes("검색")]).toEqual([key, false]);
      expect([key, /search/i.test(String(DICTS.en[key]))]).toEqual([key, false]);
    }
  });
});

describe("t()", () => {
  const ko = i18n.makeText(DICTS.ko, "ko");
  const en = i18n.makeText(DICTS.en, "en");

  test("fills {holes}, leaves a hole it was not given, and answers the key itself for an unknown key", () => {
    expect(ko("keys.count", { total: 3, shown: 1 })).toBe("3개 중 1개");
    expect(en("keys.count", { total: 3, shown: 1 })).toBe("1 of 3");
    expect(en("keys.count", { total: 3 })).toBe("{shown} of 3");
    expect(en("no.such.key")).toBe("no.such.key");
  });

  test("a list comes back as it is, and t() of a list or t.list() of a text is the empty answer", () => {
    expect(en.list("keycheck.lost_steps").length).toBe(6);
    expect(en.list("help.title")).toEqual([]);
    expect(en("keycheck.lost_steps")).toBe("keycheck.lost_steps");
  });

  test("nodes() puts the given parts where the holes are, in the language's own order", () => {
    const cmd = { tag: "code" };
    expect(ko.nodes("access.lede", { cmd })).toEqual(["터미널에서 ", cmd, "을 실행하세요. 그러면 이 브라우저에서 keyref가 열립니다."]);
    expect(en.nodes("access.lede", { cmd })).toEqual(["Run ", cmd, " in the terminal. keyref then opens in this browser."]);
  });

  test("dates and numbers follow the language", () => {
    const at = "2027-01-15T00:00:00.000Z";
    expect(ko.day(at)).toBe(new Intl.DateTimeFormat("ko-KR", { dateStyle: "long" }).format(new Date(at)));
    expect(en.day(at)).toBe(new Intl.DateTimeFormat("en-US", { dateStyle: "long" }).format(new Date(at)));
    expect(en.date(null)).toBe("—");
    expect(en.number(12345)).toBe("12,345");
    expect([ko.lang, en.lang]).toEqual(["ko", "en"]);
  });
});

describe("picking the language and the theme", () => {
  test("a choice kept in this browser wins, then the browser's languages in order, then English", () => {
    expect(i18n.pickLang("en", ["ko-KR"])).toBe("en");
    expect(i18n.pickLang(null, ["ko-KR", "en"])).toBe("ko");
    expect(i18n.pickLang(null, ["fr-FR", "en-GB", "ko"])).toBe("en");
    expect(i18n.pickLang(null, ["fr-FR", "ko"])).toBe("ko");
    expect(i18n.pickLang(null, ["fr-FR"])).toBe("en");
    expect(i18n.pickLang("de", [])).toBe("en");
  });

  test("only the fixed words are taken for a theme; anything else is the device setting", () => {
    expect(i18n.THEMES).toEqual(["system", "light", "dark"]);
    for (const theme of ["light", "dark", "system"]) expect(i18n.pickTheme(theme)).toBe(theme);
    for (const odd of [null, "", "Dark", "blue", "dark;x"]) expect(i18n.pickTheme(odd)).toBe("system");
  });
});
