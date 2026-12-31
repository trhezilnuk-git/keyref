// import.meta.url is a URL: its .pathname is "/C:/Users/..." on Windows, which is not a path. Use import.meta.dir (or
// fileURLToPath) for a folder on disk. This guards the places that build one (D81, found by the verification in scripts/install.ts).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const files = ["src", "scripts"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && /\.(ts|js)$/.test(e.name)).map((e) => join(e.parentPath, e.name)));

test("no source or script turns import.meta.url into a path with .pathname", () => {
  expect(files.length).toBeGreaterThan(10);
  const bad = files.filter((f) => /import\.meta\.url[\s\S]{0,40}\.pathname|new URL\([^)]*import\.meta\.url\)\.pathname/.test(readFileSync(f, "utf8")));
  expect(bad).toEqual([]);
});
