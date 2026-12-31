// The places that tell what to do must say the same thing: install.sh (its check rows and fix commands), AI-GUIDE.md (its
// table of the check rows; the person's guide INSTALL.html only says "do what the check says") and
// the screen's words in ui/text-ko.js and ui/text-en.js (the GitHub fix commands). Read as files; nothing is run.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const script = readFileSync(join(ROOT, "install.sh"), "utf8");
const ai = readFileSync(join(ROOT, "AI-GUIDE.md"), "utf8");
const { TEXT: KO } = (await import(`../ui/text-ko.js?as-module`.toString())) as typeof import("../ui/text-ko.js");
const { TEXT: EN } = (await import(`../ui/text-en.js?as-module`.toString())) as typeof import("../ui/text-en.js");
const DICTS: Record<"ko" | "en", Record<string, string | string[]>> = { ko: KO, en: EN };
const LANGS = ["ko", "en"] as const;

// install.sh keeps its words as `key.lang=text` lines.
const said = (key: string): string => {
  const line = script.split("\n").find((l) => l.startsWith(`${key}=`));
  if (line === undefined) throw new Error(`install.sh has no ${key}`);
  return line.slice(key.length + 1);
};
const ROW_IDS = [...script.matchAll(/^row\.([a-z]+)\.ko=/gm)].map((m) => m[1]!);

describe("install.sh and the AI guide (which section a row points to: test/guide-sections.test.ts)", () => {
  test("the check table names every row as install.sh does, in both languages, and nothing else", () => {
    const table = /\| Row \| Korean \| Fix \|\n\|[-|]+\|\n([\s\S]*?)\n\n/.exec(ai)?.[1] ?? "";
    const rows = table.split("\n").map((l) => l.split(" | ").slice(0, 2).map((c) => c.replace(/^\| /, "").trim()));
    expect(ROW_IDS.length).toBeGreaterThan(8);
    expect(rows.map(([en, ko]) => `${en}/${ko}`).sort()).toEqual(ROW_IDS.map((id) => `${said(`row.${id}.en`)}/${said(`row.${id}.ko`)}`).sort());
  });

  test("every fix command install.sh prints is in the AI guide", () => {
    const keys = [...script.matchAll(/^(fix\.[a-z.]+)\.en=/gm)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(15);
    const plain = ai.replace(/`/g, ""); // the guide marks commands with backticks
    for (const key of keys) {
      // the commands inside the words, or the whole line when it is a command: %s is a value the script fills in
      const parts = said(`${key}.en`).split("%s").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      expect([key, new RegExp(parts.join(".+?")).test(plain)]).toEqual([key, true]);
    }
  });
});

describe("the screen's GitHub fixes and install.sh", () => {
  const all = (lang: "ko" | "en") => Object.values(DICTS[lang]).flat().join("\n");

  test("the fix commands on the screen are install.sh's, word for word", () => {
    for (const lang of LANGS) {
      const lines = (key: string): string => [(DICTS[lang] as Record<string, string | string[]>)[key]].flat().join("\n");
      expect(lines("remote.reason.cannot-check")).toContain(`\`${said(`fix.rerun.${lang}`)}\``);
      expect(lines("remote.reason.cannot-check")).toContain(`\`${said(`fix.login.out.${lang}`)}\``);
      expect(lines("remote.reason.public")).toContain(said(`fix.repo.private.${lang}`).replace("%s", "{repo}"));
      // The installer makes no repository any more: the screen is where a person learns to make one, and it must be private.
      const creates = all(lang).match(/gh repo create [^`\n]*/g) ?? [];
      expect(creates.length).toBeGreaterThan(0);
      for (const command of creates) expect([lang, command]).toEqual([lang, expect.stringContaining(" --private")]);
    }
  });

  test("the update help gives the public repository, the new ZIP and the install command, after a backup", () => {
    for (const lang of LANGS) {
      const text = [DICTS[lang]["help.topic.update"]].flat().join("\n");
      const order = [String(DICTS[lang]["backup.now"]), "https://github.com/trhezilnuk-git/keyref", "ZIP", said(`fix.rerun.${lang}`)].map((part) => text.indexOf(part));
      expect([lang, order.every((at) => at >= 0), order]).toEqual([lang, true, [...order].sort((a, b) => a - b)]);
      expect([lang, /git pull|git clone|gh repo/.test(text)]).toEqual([lang, false]);
    }
  });

  test("the screen never says gh auth login without --web, which is how install.sh signs in", () => {
    for (const lang of LANGS) expect([lang, /gh auth login(?! --web)/.test(all(lang))]).toEqual([lang, false]);
  });
});
