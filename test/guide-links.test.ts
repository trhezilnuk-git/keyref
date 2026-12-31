// "가이드에서 보기" (D150): every place in the app that links into the guide takes its address from ONE table,
// ui/guide-links.js. Module under test: that table and guideAddress(); the places that use it are tested beside the screens
// (ui-setup, ui-remote, ui-keycheck, ui-password, ui-guide-bar). Existing guide test: test/web-guide.test.ts (the page itself).
// User's instruction (verbatim): "주소는 표 하나에 모으고, 표의 모든 항목이 INSTALL.html에 두 언어로 있는지 시험이 확인한다."
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { el, FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

const root = join(import.meta.dir, "..");
const { GUIDE_PLACES, GUIDE_NEAREST_ONLY, guideAddress, guideSeeLink } = (await import("../ui/guide-links.js?as-module".toString())) as typeof import("../ui/guide-links.js");
const guide = readFileSync(join(root, "INSTALL.html"), "utf8");
const hasId = (id: string): boolean => guide.includes(`id="${id}"`);

describe("the table", () => {
  test("it has the places the task names", () => {
    const names = Object.keys(GUIDE_PLACES);
    for (const prefix of ["top", "setup.", "backup", "restore", "remote.stopped", "keys.add", "approvals", "projects", "sync.", "unlock", "password", "keycheck", "open"]) {
      expect(names.some((n) => n === prefix || n.startsWith(prefix))).toBe(true);
    }
  });
  test.each(Object.entries(GUIDE_PLACES))("%s → %s exists in INSTALL.html in Korean and in English", (_name, id) => {
    expect(id).toMatch(/^[a-z0-9-]+$/);
    expect(hasId(id as string)).toBe(true); // the Korean entry
    expect(hasId(`${id}-en`)).toBe(true); // the English entry: its id ends in -en
  });
  test("the backup screens lead to the entry about what they do, and the entry names the screen's buttons", () => {
    const expected = { backup: ["backup-file", "backup.confirm"], restore: ["backup-deleted", "restore.apply"], "setup.restore": ["backup-newpc", "restore.empty_button"], "remote.stopped": ["github-stop", "remote.recheck"] } as const;
    for (const [name, [id, button]] of Object.entries(expected)) {
      expect([name, GUIDE_PLACES[name as keyof typeof GUIDE_PLACES]]).toEqual([name, id]);
      for (const [lang, t] of [["", ko], ["-en", en]] as const) {
        const from = guide.indexOf(`id="${id}${lang}"`);
        const entry = guide.slice(from, guide.indexOf('class="entry"', from)).replace(/<[^>]+>/g, "");
        expect([name, lang, entry.includes(t(button))]).toEqual([name, lang, true]);
      }
      expect(GUIDE_NEAREST_ONLY).not.toContain(name as never);
    }
  });
  test("the places that only reach the nearest section are all in the table", () => {
    expect(GUIDE_NEAREST_ONLY.length).toBeGreaterThan(0);
    for (const name of GUIDE_NEAREST_ONLY) expect(Object.keys(GUIDE_PLACES)).toContain(name);
  });
});

describe("guideAddress", () => {
  test("Korean: language, theme and the entry id; English: the id with -en", () => {
    expect(guideAddress("ko", "system", "keycheck")).toBe(`/guide?lang=ko&theme=system#${GUIDE_PLACES.keycheck}`);
    expect(guideAddress("en", "dark", "keycheck")).toBe(`/guide?lang=en&theme=dark#${GUIDE_PLACES.keycheck}-en`);
  });
  test("a name that is not in the table is a mistake, not a dead link", () => {
    expect(() => guideAddress("ko", "light", "nowhere")).toThrow();
  });
  test("only words the guide accepts reach the address", () => {
    expect(() => guideAddress("fr", "light", "top")).toThrow();
    expect(() => guideAddress("ko", "pink", "top")).toThrow();
  });
});

describe("every place the screens ask for is in the table", () => {
  const uiDir = join(root, "ui");
  const sources = readdirSync(uiDir).filter((f) => f.endsWith(".js") && !f.startsWith("text-")).map((f) => [f, readFileSync(join(uiDir, f), "utf8")] as const);
  const asked = sources.flatMap(([file, text]) => [...text.matchAll(/\bguide\(\s*"([a-z][a-z0-9.-]*)"|\bplace:\s*"([a-z][a-z0-9.-]*)"/g)].map((m) => ({ file, name: (m[1] ?? m[2]) as string })));
  test("the screens ask for places", () => {
    expect(asked.length).toBeGreaterThan(8);
  });
  test.each(asked.map((a) => [a.file, a.name]))("%s asks for %s", (_file, name) => {
    expect(Object.keys(GUIDE_PLACES)).toContain(name as string);
  });
});

describe("the help topics (verification: they named sections 8 and 6; the right ones were 10 and 8)", () => {
  // the section an entry of the guide lives in, by the number in that section's heading
  const sectionOf = (id: string): number => {
    const at = guide.indexOf(`<li class="entry" id="${id}"`);
    const sections = [...guide.matchAll(/<section id="s-[a-z]+"/g)].filter((m) => m.index! < at);
    const from = sections.at(-1)!.index!;
    return Number(/<h2[^>]*>\s*(\d+)\./.exec(guide.slice(from))?.[1]);
  };
  test("the sync topic goes to the sync-problem item (section 10), the delete topic to the removal steps (section 9)", () => {
    expect(GUIDE_PLACES["sync.offline"]).toBe("sync-problem");
    expect(GUIDE_PLACES["help.delete"]).toBe("remove-steps");
    expect(sectionOf("remove-steps")).toBe(9);
    expect(sectionOf("sync-problem")).toBe(10);
  });
});
describe("sync problems", () => {
  test("every problem the chip can show has its own place, in the language file and in the table", () => {
    const problems = [...readFileSync(join(root, "ui", "text-ko.js"), "utf8").matchAll(/"sync\.problem\.([a-z-]+)":/g)].map((m) => m[1] as string);
    expect(problems.length).toBeGreaterThanOrEqual(6);
    for (const problem of problems) expect(Object.keys(GUIDE_PLACES)).toContain(`sync.${problem}`);
  });
});

describe("every link says what it explains (G: two links with one name are not told apart)", () => {
  const names = Object.keys(GUIDE_PLACES).filter((n) => n !== "top"); // the top bar link is the word 가이드 itself
  test.each([["ko", ko], ["en", en]] as const)("%s: each place has its own words, and no two are the same", (_lang, t) => {
    const labels = names.map((n) => {
      expect(t.has(`guide.of.${n}`)).toBe(true);
      return t(`guide.of.${n}`);
    });
    expect(new Set(labels).size).toBe(labels.length);
    for (const l of labels) expect(l.trim().length).toBeGreaterThan(2);
  });
  test("the link text is the words plus the place, so the visible name and the name a screen reader reads are one", () => {
    const link = guideSeeLink(el, ko, "system", "setup.key") as FakeElement;
    expect(link.textContent).toBe("가이드에서 보기: 키를 적어 두는 방법");
    expect(link.props["aria-label"]).toBeUndefined();
    expect(guideSeeLink(el, en, "dark", "setup.card").textContent).toBe("See in the guide: Printing and saving the card");
  });
});

describe("the words", () => {
  test("both languages have the link words", () => {
    expect(ko("guide.see", { what: "X" })).toBe("가이드에서 보기: X");
    expect(en("guide.see", { what: "X" })).toBe("See in the guide: X");
    expect(ko("shell.guide")).toBe("가이드");
    expect(en("shell.guide")).toBe("Guide");
  });
});
