// The guide's [Mac] [Windows] pick (D181). Every place whose words depend on the system is a pair of data-os parts: the
// page's script puts the buttons there and one pick shows one side everywhere; without the script, and in print, both sides
// show with their names. Read as a file; the script at the top runs with a stand-in window. `bun run check:guide` clicks the
// buttons in a browser.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { en, ko } from "./helpers/ui-text";

const guide = readFileSync(join(import.meta.dir, "..", "INSTALL.html"), "utf8");
const LANGS = [["ko", "", ko], ["en", "-en", en]] as const;
const OSES = ["mac", "windows"] as const;
const without = (html: string, os: string): string => new HTMLRewriter().on(`[data-os="${os}"]`, { element: (e) => void e.remove() }).transform(html);
const panes = (html: string, lang: string): string => [...html.matchAll(new RegExp(`<div lang="${lang}" class="lang-pane">\\n([\\s\\S]*?)\\n</div>\\n`, "g"))].map((m) => m[1]!).join("\n");
const cards = (html: string) => [...html.matchAll(/<article class="item" lang="(ko|en)" data-home="([^"]+)"[\s\S]*?<\/article>/g)].map((m) => ({ lang: m[1]!, id: m[2]!, html: m[0] }));
const counts = (html: string) => OSES.map((os) => html.split(`data-os="${os}"`).length - 1);

describe("the two sides of each place", () => {
  // what only one system has: its programs, its paths, its keys
  const ONLY = {
    mac: /터미널|Terminal|⌘|Finder|활성 상태 보기|Activity Monitor|~\/|install\.sh|launchctl|Return|command not found/,
    windows: /PowerShell|install\.ps1|LOCALAPPDATA|탐색기|File Explorer|Stop-Process|압축 풀기|Extract All|README\.md/,
  };
  test.each(LANGS)("%s: with one system picked, no word of the other is left", (lang) => {
    for (const [picked, other] of [["mac", "windows"], ["windows", "mac"]] as const) {
      const left = panes(without(guide, other), lang);
      expect(left).toMatch(ONLY[picked]); // the picked side is there
      expect([picked, left.split("\n").filter((line) => ONLY[other].test(line))]).toEqual([picked, []]);
    }
  });

  test("the cards that differ are these, and a card that has one side has the other", () => {
    const pairs = cards(guide).filter((c) => c.html.includes("data-os="));
    for (const c of pairs) expect([c.id, counts(c.html)[0]]).toEqual([c.id, counts(c.html)[1]]);
    const ids = (lang: string) => pairs.filter((c) => c.lang === lang).map((c) => c.id);
    expect(ids("ko")).toEqual(["download-zip", "install-run", "setup-open", "use-init", "use-run", "use-open", "setup-github", "r-pw", "install-update", "remove-steps", "check-run", "trouble-gitconfig"]);
    expect(ids("en")).toEqual(ids("ko").map((id) => `${id}-en`));
  });

  test("outside a card there are no buttons, so nothing there depends on the system", () => {
    expect(new HTMLRewriter().on("article.item", { element: (e) => void e.remove() }).transform(panes(guide, "ko") + panes(guide, "en"))).not.toContain("data-os=");
  });

  test("the removal and the forgotten password have the commands of Windows that the README gives", () => {
    const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
    const removal = "Stop-Process -Name keyref\nreg delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v keyref /f";
    const rename = 'Rename-Item "$env:LOCALAPPDATA\\keyref" keyref.old';
    for (const words of [removal, rename]) expect(readme).toContain(words);
    for (const c of cards(guide).filter(({ id }) => /^remove-steps/.test(id))) expect(c.html).toContain(removal);
    for (const c of cards(guide).filter(({ id }) => /^r-pw/.test(id))) expect(c.html.replaceAll("&quot;", '"')).toContain(rename);
  });
});

describe("the start of the page picks the system before it is drawn", () => {
  const head = /<script>([\s\S]*?)<\/script>/.exec(guide)![1]!;
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0.0.0";
  const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0";
  const open = (userAgent: string, search = "", saved: string | null | Error = null) => {
    const said = new Map<string, string>();
    const root = { className: "", setAttribute: (k: string, v: string) => void said.set(k, v) };
    const localStorage = { getItem: (key: string) => { if (saved instanceof Error) throw saved; return key === "keyref-guide-os" ? saved : null; } };
    new Function("document", "window", "navigator", head)({ documentElement: root }, { localStorage, location: { search } }, { userAgent, language: "ko" });
    return said.get("data-pick-os");
  };
  test("this computer's system, unless the address or this browser says another", () => {
    expect([open(MAC), open(WINDOWS)]).toEqual(["mac", "windows"]);
    expect([open(MAC, "?lang=ko&os=windows"), open(WINDOWS, "?os=mac")]).toEqual(["windows", "mac"]);
    expect([open(MAC, "", "windows"), open(WINDOWS, "", "mac")]).toEqual(["windows", "mac"]);
    expect(open(MAC, "?os=mac", "windows")).toBe("mac"); // the app's link says what was picked there
  });
  test("a word that is not a system, and a browser that keeps nothing, give this computer", () => {
    for (const odd of ["linux", "", "Mac OS", "__proto__"]) expect([odd, open(WINDOWS, `?os=${odd}`, odd)]).toEqual([odd, "windows"]);
    expect(open(MAC, "", new Error("sandbox"))).toBe("mac");
  });
});

describe("the page without its script, and on paper", () => {
  const css = /<style>([\s\S]*?)<\/style>/.exec(guide)![1]!;
  test("a side is hidden only on a screen with the script, and each side has its name when both show", () => {
    const screen = /@media screen \{\n([\s\S]*?)\n\}/.exec(css)![1]!;
    for (const [picked, other] of [["mac", "windows"], ["windows", "mac"]]) expect(screen).toContain(`.js[data-pick-os="${picked}"] [data-os="${other}"]`);
    expect(screen).toContain("display: none !important");
    expect(css.replace(screen, "")).not.toMatch(/data-pick-os/);
    expect(css).toContain('[data-os="mac"]::before { content: "Mac"; }');
    expect(css).toContain('[data-os="windows"]::before { content: "Windows"; }');
    expect(/@media print \{[\s\S]*?\n\}/.exec(css)![0]).toContain(".os-pick");
  });
});

describe("the buttons", () => {
  const script = [...guide.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)![1]!;
  test("their words are the app's", () => {
    for (const [, , t] of LANGS) {
      expect(script).toContain(`"${t("os.label")}"`);
      for (const key of ["os.own", "os.other"]) {
        const words = t(key, { os: "{os}", own: "{own}", shown: "{shown}" });
        expect(script).toContain(`"${words}"`);
      }
    }
  });
});
