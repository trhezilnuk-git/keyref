// Item 9: the help topic on copying says when the clipboard is cleared, as the code does (ui/app.js clearClipboardLater): a timer in
// the open keyref page, 30 seconds after the copy. A closed screen clears nothing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const ko = (await import(`../ui/text-ko.js?as-module`.toString())).TEXT as Record<string, string[]>;
const en = (await import(`../ui/text-en.js?as-module`.toString())).TEXT as Record<string, string[]>;
describe("help: copying a value", () => {
  test("both languages say it is cleared only while the screen is open, and the lines still pair up", () => {
    const koLines = ko["help.topic.copy"] ?? [];
    const enLines = en["help.topic.copy"] ?? [];
    expect(koLines.length).toBe(enLines.length);
    expect(koLines.join(" ")).toContain("화면이 열려 있을 때만");
    expect(enLines.join(" ")).toContain("only while the keyref screen is open");
  });
  test("the code does what the help says: a timer in the page, 30 seconds, nothing outside the page", () => {
    const app = readFileSync(join(import.meta.dir, "..", "ui", "app.js"), "utf8");
    expect(app).toContain("const CLIPBOARD_CLEAR_MS = 30_000;");
    expect(app).toMatch(/function clearClipboardLater\(mark\) \{\s*setTimeout\(/);
    expect(readFileSync(join(import.meta.dir, "..", "src", "daemon.ts"), "utf8")).not.toMatch(/clipboard/i);
  });
});
