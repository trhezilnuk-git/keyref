// Item 8: below 768 the guide's top bar lays its parts out like the app's (ui/bar.css): name and buttons, then language and theme
// side by side, then the search across the width. The guide had no `order` rules, so its language box sat beside the name and the
// theme box under it: five rows, 140 high, against the app's 138. Only the "Mac verified" badge is the guide's own.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dir, "..");
const guide = readFileSync(join(root, "INSTALL.html"), "utf8");
const bar = readFileSync(join(root, "ui", "bar.css"), "utf8");
const narrowBlocks = (css: string): string[] => [...css.matchAll(/@media \(max-width: 767px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1] ?? "");
const squash = (css: string): string => css.replace(/\s+/g, " ").trim();
describe("the guide's narrow top bar follows the app's", () => {
  const app = squash(narrowBlocks(bar).join(" "));
  const own = squash(narrowBlocks(guide).join(" "));
  test("the app's order rules are the contract", () => {
    expect(app).toContain(".kr-bar > * { order: 2; }");
    expect(app).toContain(".kr-bar > .kr-brand { order: 1; margin-right: auto; }");
    expect(app).toContain(".kr-bar > .kr-seg { order: 3; }");
    expect(app).toContain(".kr-search { order: 5;");
  });
  test("the guide has the same order rules below 768", () => {
    expect(own).toMatch(/\.kr-bar > \* \{ order: 2;/);
    expect(own).toMatch(/\.kr-bar > \.kr-brand \{ order: 1; margin-right: auto;/);
    expect(own).toMatch(/\.kr-bar > \.kr-seg \{ order: 3;/);
    expect(own).toMatch(/\.kr-search \{ order: 5;/);
  });
  test("language and theme start the second row: an empty full-width item ends the first", () => {
    const small = squash(guide.match(/@media \(max-width: 620px\) \{([\s\S]*?)\n\}/)?.[1] ?? "");
    expect(small).toContain(".kr-bar > .kr-seg { margin-top: -0.5rem; }");
    expect(small).toMatch(/\.kr-bar::after \{ content: ""; order: 2; flex: 1 0 100%; height: 0; \}/);
  });
  test("the badge is still there, beside the name", () => {
    expect(guide).toContain('<span class="state"><span lang="ko">Mac 확인됨</span>');
  });
});
