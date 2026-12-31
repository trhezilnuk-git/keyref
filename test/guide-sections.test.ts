// Verification: the help said "section 8" and "section 6" of the guide, and the numbers were wrong (10 and 8). The fix: the screens
// do not write section numbers at all; they link to a guide item through the one table (ui/guide-links.js). The only program text
// that still names a guide section is install.sh (its check prints "Guide section N"), so this test reads INSTALL.html's headings
// and compares each number install.sh prints with the title that belongs to it.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dir, "..");
const guide = readFileSync(join(root, "INSTALL.html"), "utf8");
const script = readFileSync(join(root, "install.sh"), "utf8");
const tags = (s: string): string => s.replace(/<[^>]+>/g, "").trim();
// "5. Initial key ..." -> { 5: "Initial key ..." }, one map per language (the Korean headings come first in each section)
const titles = (lang: "ko" | "en"): Map<number, string> => {
  const found = new Map<number, string>();
  for (const m of guide.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)) {
    const h = tags(m[1]!);
    const n = /^(\d+)\.\s+(.+)$/.exec(h);
    const isKo = /[가-힣]/.test(h);
    if (n && isKo === (lang === "ko")) found.set(Number(n[1]), n[2]!);
  }
  return found;
};
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
const code = (file: string): string[] =>
  readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).map((line) => line.replace(/\s\/\/ .*$/, ""));
describe("the guide's section numbers", () => {
  test("the guide numbers its sections 1 to 10 in both languages", () => {
    for (const lang of ["ko", "en"] as const) expect([...titles(lang).keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  test("the screens and the program write no guide section number: they link to an item", () => {
    const files = [...walk(join(root, "ui")).filter((f) => f.endsWith(".js")), ...walk(join(root, "src")).filter((f) => f.endsWith(".ts"))];
    expect(files.length).toBeGreaterThan(20);
    const found = files.flatMap((f) => code(f).filter((line) => /\d+\s?절|[Ss]ection \d+/.test(line)).map((line) => `${f.slice(root.length + 1)}: ${line.trim()}`));
    expect(found).toEqual([]);
  });
  const want: Record<string, [number, string, string]> = {
    "login repo": [7, "GitHub에도 두기 (선택)", "GitHub too (optional)"],
    setup: [3, "첫 설정", "First setup"],
    "app sync": [10, "문제 해결", "Fix problems"],
    default: [2, "설치", "Install"],
  };
  test("the sections install.sh has to name have these titles", () => {
    for (const [n, ko, en] of Object.values(want)) {
      expect([n, titles("ko").get(n)]).toEqual([n, ko]);
      expect([n, titles("en").get(n)]).toEqual([n, en]);
    }
  });
  test("install.sh names a guide section in one place (guide_of), and each number is the title it points to", () => {
    const body = /guide_of\(\) \{[^\n]*\n([\s\S]*?)\n\}/.exec(script)?.[1] ?? "";
    const got = Object.fromEntries(
      [...body.matchAll(/^\s*([a-z |*]+)\) printf '(\d+)'/gm)].map((m) => [m[1]!.trim().replace(/ \| /g, " ").replace("*", "default"), Number(m[2])]),
    );
    expect(got).toEqual(Object.fromEntries(Object.entries(want).map(([k, v]) => [k, v[0]])));
    const uses = [...script.matchAll(/fmt lbl\.guide (\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).toBe('"$(guide_of'); // never a number written at the place of use
  });
});
