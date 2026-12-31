// D149: the admin screen's base text is 15px (it was 16px); every other size follows the same ratio and none is below 12px.
// Module under test: ui/app.css (read as text). Existing css checks live in test/web.test.ts; none covers font sizes.
// User's instruction (verbatim): "관리 화면 기본 글자 16px → 15px, 나머지 크기도 같은 비율로, 가장 작은 글자는 12px 밑으로 내려가지 않게."
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "..", "ui", "app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const BROWSER_DEFAULT_PX = 16;
const BASE_PX = 15;
const MIN_PX = 12;

const rootRule = /(?:^|\n)html\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
const rootSize = /font-size:\s*([\d.]+)(%|px)/.exec(rootRule);
const rootPx = rootSize === null ? BROWSER_DEFAULT_PX : rootSize[2] === "%" ? (Number(rootSize[1]) / 100) * BROWSER_DEFAULT_PX : Number(rootSize[1]);

// every size a rule declares, as [value, unit]
const sizes = [...css.matchAll(/font(?:-size)?:\s*([\d.]+)(rem|em|px)\b/g)].map((m) => ({ value: Number(m[1]), unit: m[2] as string }));

describe("the admin screen text is 15px", () => {
  test("the root size is 15px at the browser default and scales with the reader's own setting", () => {
    expect(rootPx).toBe(BASE_PX);
    expect(rootRule).toMatch(/font-size:\s*[\d.]+%/); // not a fixed px: a reader who chose a larger text size keeps it
  });
  test("the body text is 1rem, so it is the root size", () => {
    expect(/body\s*\{[^}]*font:\s*1rem\//.test(css)).toBe(true);
  });
  test("some sizes exist (the reader below is not reading nothing)", () => {
    expect(sizes.length).toBeGreaterThan(20);
  });
});

describe("no text is smaller than 12px", () => {
  test("every rem size, at the root size, is at least 12px", () => {
    const small = sizes.filter((s) => s.unit === "rem" && s.value * rootPx < MIN_PX - 1e-9).map((s) => `${s.value}rem = ${s.value * rootPx}px`);
    expect(small).toEqual([]);
  });
  test("every px size is at least 12px", () => {
    expect(sizes.filter((s) => s.unit === "px" && s.value < MIN_PX)).toEqual([]);
  });
  test("an em size follows its parent, so it carries its own 12px floor: max(<n>em, 12px)", () => {
    // 0.9em inside a 0.875rem hint is 11.8px: only a floor keeps it at 12px whatever the parent is (found in the browser, D149)
    const bare = [...css.matchAll(/font-size:\s*([\d.]+)em\b/g)].map((m) => `${m[1]}em`).filter((v) => parseFloat(v) < 1);
    expect(bare).toEqual([]);
    expect(css).toMatch(/font-size:\s*max\([\d.]+em,\s*12px\)/);
  });
  test("the smallest declared size is exactly 12px, so nothing was shrunk below the floor", () => {
    const smallest = Math.min(...sizes.filter((s) => s.unit !== "em").map((s) => (s.unit === "rem" ? s.value * rootPx : s.value)));
    expect(smallest).toBeGreaterThanOrEqual(MIN_PX - 1e-9);
    expect(smallest).toBeLessThan(MIN_PX + 0.5);
  });
});

describe("the sizes keep their ratio to the body text", () => {
  // The rem values were designed against a 16px root; the same numbers against 15px keep every ratio, so none was edited
  // except the one that would have fallen below 12px.
  test("the only rem size below the old 0.8125rem step is the 12px floor", () => {
    const low = [...new Set(sizes.filter((s) => s.unit === "rem" && s.value < 0.8125).map((s) => s.value))];
    expect(low).toEqual([MIN_PX / BASE_PX]);
  });
});
