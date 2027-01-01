// The guide link in the top bar and the "see in the guide" links drawn by app.js (D150). app.js runs only in a browser, so
// this reads its source: what it imports, what it draws, which places it asks for. The table itself: test/guide-links.test.ts.
// The screens that get the helper by argument: ui-setup, ui-remote, ui-keycheck, ui-password.
// User's instruction (verbatim): "맨 위 줄에 늘 보이는 '가이드' 링크(현재 언어와 테마로 연다)".
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ui = (name: string): string => readFileSync(join(import.meta.dir, "..", "ui", name), "utf8");
const html = ui("index.html");
const app = ui("app.js");
const webTs = readFileSync(join(import.meta.dir, "..", "src", "web.ts"), "utf8");

describe("the top bar", () => {
  const bar = /<header class="kr-bar">([\s\S]*?)<\/header>/.exec(html)?.[1] ?? "";
  const link = /<a\b[^>]*\bid="guide"[^>]*>/.exec(bar)?.[0] ?? "";
  test("has a guide link that opens in a new window and cannot reach this one", () => {
    expect(link).not.toBe("");
    expect(link).toMatch(/target="_blank"/);
    expect(link).toMatch(/rel="noopener noreferrer"/);
    expect(link).toMatch(/href="\/guide"/);
  });
  test("is always shown: neither the page nor app.js hides it", () => {
    expect(link).not.toMatch(/\bhidden\b/);
    expect(app).not.toMatch(/guideButton\.hidden/);
  });
  test("takes its words, language and theme from the screen, again when either changes", () => {
    expect(app).toMatch(/getElementById\("guide"\)/);
    expect(app).toMatch(/shell\.guide/);
    expect(app).toMatch(/guideButton\.href = placeAddress\("top"\)/);
    expect(app).toMatch(/placeAddress = \(place\) => guideAddress\(t\.lang, theme, place, osGuide\.os\(\)\)/); // D181: and the system that was picked
    const themeHandler = /themeGroup\.addEventListener\("click"[\s\S]*?\n  \}\);/.exec(app)?.[0] ?? "";
    expect(themeHandler).toContain("drawGuideLink()");
    expect(/function drawShell\(\) \{[\s\S]*?\n\}/.exec(app)?.[0]).toContain("drawGuideLink()");
  });
});

describe("the links inside the screens", () => {
  test("app.js loads the table module and the server hands it out like the other assets", () => {
    expect(app).toMatch(/from "\/assets\/guide-links\.js"/);
    expect(webTs).toMatch(/\["\/assets\/guide-links\.js", \{ body: guideLinksJs, type: "text\/javascript; charset=utf-8" \}\]/);
  });
  test("a link drawn before the theme or language changed is made current when it is used, not by drawing the screen again", () => {
    // drawing again would lose a key that is on the screen
    expect(app).toMatch(/closest\("a\[data-guide\]"\)/);
    expect(app).toMatch(/\["click", "auxclick", "contextmenu"\]/);
  });
  test.each([
    ["approvals", "approvals-view.js"],
    ["projects", "projects-view.js"],
    ["projects.gitignore", "projects-view.js"],
    ["keys.add", "keys-view.js"],
    ["keys.conflict", "keys-view.js"],
    ["setup.github", "remote.js"],
    ["remote.stopped", "remote.js"],
    ["backup", "backup-view.js"],
    ["restore", "restore-view.js"],
    ["unlock", "app.js"],
    ["open", "app.js"],
  ])("the screen asks for the place %s", (place, file) => {
    expect(file === "app.js" ? app : ui(file)).toContain(`guide("${place}")`);
  });
  test("the setup, backup, key check and password screens are given the helper", () => {
    expect(app).toMatch(/buildSetupView\(\{[^}]*\bguide\b/);
    expect(app).toMatch(/function currentDeps[\s\S]*?\bguide\b[\s\S]*?\n\}/); // the backup screens take the whole set
    for (const name of ["Remote", "Backup", "Restore"]) expect(ui("settings-view.js")).toContain(`build${name}Settings(deps)`);
    expect(app).toMatch(/buildKeyCheckView\(\{[^}]*\bguide\b/);
    expect(ui("settings-view.js")).toMatch(/buildKeyCheckSettings\(\{[^}]*\bguide\b/);
    expect(ui("settings-view.js")).toMatch(/buildPasswordForm\(\{[^}]*\bguide\b/);
  });
  test("the sync chip has a link beside it that goes to the place of the problem it shows, and only then", () => {
    expect(html).toMatch(/<a\b[^>]*\bid="sync-guide"[^>]*\bhidden\b[^>]*>/);
    expect(app).toMatch(/`sync\.\$\{s\.problem\}`/);
    expect(app).toMatch(/syncGuide\.hidden = /);
  });
});
