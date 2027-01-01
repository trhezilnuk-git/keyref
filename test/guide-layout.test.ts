// The guide INSTALL.html is topics, cards and a detail (D145). These checks read the built file and install.sh; nothing
// is run. They hold what the layout promises: both languages carry the same cards and commands, numbered cards are only
// things a person does, every way install.sh can stop is answered in the guide, old addresses still lead somewhere, and
// with the script off every card shows its whole text in place.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const script = readFileSync(join(ROOT, "install.sh"), "utf8");
const guide = readFileSync(join(ROOT, "INSTALL.html"), "utf8");
const ai = readFileSync(join(ROOT, "AI-GUIDE.md"), "utf8"); // the details the person's guide leaves out
const LANGS = ["ko", "en"] as const;
type Lang = (typeof LANGS)[number];

const said = (key: string): string => {
  const line = script.split("\n").find((l) => l.startsWith(`${key}=`));
  if (line === undefined) throw new Error(`install.sh has no ${key}`);
  return line.slice(key.length + 1);
};
const unescape = (html: string): string =>
  html.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const text = (html: string): string => unescape(html.replace(/<br>/g, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ");

type Item = { id: string; sit: string; html: string };
const TOPIC_RE =
  /<section id="(s-[a-z]+)">\n<div lang="ko" class="lang-pane">\n([\s\S]*?)\n<\/div>\n<div lang="en" class="lang-pane">\n([\s\S]*?)\n<\/div>\n<\/section>/g;
const topics = [...guide.matchAll(TOPIC_RE)].map((m) => ({ id: m[1]!, pane: { ko: m[2]!, en: m[3]! } as Record<Lang, string> }));
const itemsOf = (pane: string): Item[] =>
  [...pane.matchAll(/<li class="entry" id="([^"]+)" data-sit="([^"]*)">([\s\S]*?)<\/article>\n {2}<\/li>/g)].map((m) => ({
    id: m[1]!,
    sit: m[2]!,
    html: m[3]!,
  }));
const item = (lang: Lang, id: string): Item => {
  const want = lang === "en" ? `${id}-en` : id;
  const found = topics.flatMap((t) => itemsOf(t.pane[lang])).find((i) => i.id === want);
  if (!found) throw new Error(`no card ${want}`);
  return found;
};
// A place is a card, or an anchor inside a card (the guide's script opens the card that holds it).
const holder = (lang: Lang, id: string): Item => {
  const want = lang === "en" ? `${id}-en` : id;
  const found = topics.flatMap((t) => itemsOf(t.pane[lang])).find((i) => i.id === want || i.html.includes(` id="${want}"`));
  if (!found) throw new Error(`no place ${want}`);
  return found;
};
// The command boxes of a card, with <placeholders> and "quoted words" (a commit message) made equal across the languages.
// Lines to say to the AI and the block to paste for it are in the reader's language, not commands, so they are left out.
const commands = (html: string): string[] =>
  [...html.matchAll(/<div class="cmd(?: danger)?"><div class="cmd-bar"><span>([\s\S]*?)<\/span><button[\s\S]*?<pre><code>([\s\S]*?)<\/code>/g)]
    .filter((m) => !["AI에게 말하기", "Say to the AI", "CLAUDE.md나 AGENTS.md에 붙여 넣기", "Paste into CLAUDE.md or AGENTS.md"].includes(m[1]!))
    .map((m) => unescape(m[2]!).replace(/<[^<>\n]*>/g, "<>").replace(/"[^"\n]*"/g, '""'));
const numbers = (html: string): string[] => [...html.matchAll(/<span class="entry-n">(\d+)<\/span>/g)].map((m) => m[1]!);
const title = (it: Item): string => text(/<span class="entry-t">([\s\S]*?)<\/span>/.exec(it.html)?.[1] ?? "");

describe("topics and cards", () => {
  test("every topic in the contents is a section with cards in both languages, the same ids, situations and order", () => {
    const listed = [...new Set([...guide.matchAll(/class="toc-c" data-sec="(s-[a-z]+)"/g)].map((m) => m[1]!))];
    expect(topics.map((t) => t.id)).toEqual(listed);
    expect(topics.length).toBe(12);
    for (const t of topics) {
      const ko = itemsOf(t.pane.ko);
      const en = itemsOf(t.pane.en);
      expect(ko.length).toBeGreaterThan(0);
      expect(en.map((i) => i.id)).toEqual(ko.map((i) => `${i.id}-en`));
      expect(en.map((i) => i.sit)).toEqual(ko.map((i) => i.sit));
      // the number shown next to the topic in the contents is its count of cards
      const count = new RegExp(`data-sec="${t.id}">(\\d+)<`).exec(guide)?.[1];
      expect([t.id, Number(count)]).toEqual([t.id, ko.length]);
    }
  });

  test("both languages give the same commands in the same cards", () => {
    for (const t of topics) {
      const ko = itemsOf(t.pane.ko);
      const en = itemsOf(t.pane.en);
      ko.forEach((k, n) => expect([k.id, commands(en[n]!.html)]).toEqual([k.id, commands(k.html)]));
    }
  });

  test("numbered cards count from 1 in each topic, the same in both languages", () => {
    for (const t of topics) {
      const ko = numbers(t.pane.ko);
      expect(numbers(t.pane.en)).toEqual(ko);
      expect(ko).toEqual(ko.map((_n, i) => String(i + 1)));
    }
  });

  test("section 2 is one card: the install command, what success looks like, and what to do when it fails", () => {
    const names = { ko: "설치 명령 실행하기", en: "Run the install command" };
    const version = { ko: ["할 일", "이렇게 되면 성공", "안 될 때"], en: ["What to do", "It worked if", "If it does not work"] };
    for (const lang of LANGS) {
      const run = item(lang, "install-run");
      expect(title(run)).toBe(names[lang]);
      expect(commands(run.html)).toEqual(["cd ~/Downloads/keyref-main\nbash install.sh", "powershell -ExecutionPolicy Bypass -File install.ps1"]); // Mac, Windows
      expect(run.html).toContain(`id="install-windows${lang === "en" ? "-en" : ""}"`); // the address of the card that was Windows' own
      for (const words of version[lang]) expect([lang, words, text(run.html).includes(words)]).toEqual([lang, words, true]);
      // the question and the last word are the ones install.sh prints
      expect(text(run.html)).toContain(said(`plan.ask.${lang}`));
    }
  });

  test("an open card does not say its title or summary a second time", () => {
    expect(guide).not.toContain('class="item-s"');
    expect(guide).toContain(".js .entry.on .entry-s, .js .entry.on > .item > .item-h, .js .entry.on > .item > .tags { display: none; }");
    // the first card of the start says its point once and uses the room for what to do
    for (const lang of LANGS) {
      const first = item(lang, "start-decide");
      expect(first.html.match(/<h4 class="item-sub">/g)?.length).toBe(3);
      expect(first.html).toContain("<ol");
    }
  });
});

describe("the guide answers install.sh", () => {
  const stopKeys = [...new Set([...script.matchAll(/\bstop [0-9] [a-z]+ ([a-z][a-z.]*)/g)].map((m) => m[1]!))];
  // the reasons install.sh holds that do not stop it: its check says them in the Repository row
  const rowKeys = [...new Set([...script.matchAll(/\brow [a-z]+ problem "\$\((?:t|fmt) ([a-z][a-z.]*)\.why\b/g)].map((m) => m[1]!))];

  // The person's guide says "do what the screen says"; so the screen itself must always say why and what to do.
  test("every way install.sh can stop prints its reason and its to-do itself, in both languages", () => {
    // no call is missed: each `stop N` has a reason key, and each reason in the script belongs to a stop or to a check row
    expect(script.match(/\bstop [0-9] /g)?.length).toBe([...script.matchAll(/\bstop [0-9] [a-z]+ [a-z][a-z.]*/g)].length);
    const reasons = [...script.matchAll(/^([a-z.]+)\.why\.en=/gm)].map((m) => m[1]!).filter((key) => key !== "lbl");
    expect([...stopKeys, ...rowKeys].sort()).toEqual(reasons.sort());
    for (const lang of LANGS) {
      for (const key of stopKeys) for (const part of ["why", "todo"]) expect([key, part, lang, said(`${key}.${part}.${lang}`).trim().length > 5]).toEqual([key, part, lang, true]);
    }
    expect(text(item("ko", "install-run").html)).toContain("화면에 이유와 할 일이 나옵니다");
    expect(text(item("en", "install-run").html)).toContain("the screen shows why and what to do");
    for (const lang of LANGS) for (const label of ["Why:", "To do:", "이유:", "할 일:"]) expect([lang, label, ai.includes(label)]).toEqual([lang, label, true]);
  });

  test("the AI guide knows how many steps install.sh prints", () => {
    const total = Number(/^STEPS=(\d+)$/m.exec(script)?.[1]);
    // the lines the script prints for its steps are numbered 1 to that total, and each has a name
    const printed = [...new Set([...script.matchAll(/\b(?:stop|[a-z]+_line) ([0-9]) ([a-z]+)\b/g)].map((m) => `${m[1]} ${m[2]}`))].sort();
    const named = [...script.matchAll(/^step\.([a-z]+)\.en=/gm)].map((m, i) => `${i + 1} ${m[1]}`);
    expect(printed).toEqual(named);
    expect(printed.length).toBe(total);
    expect(ai).toContain(`\`[1/${total}]\` to \`[${total}/${total}]\``);
  });

  test("the check card runs the check that changes nothing and names the words it prints", () => {
    for (const lang of LANGS) {
      const run = item(lang, "check-run");
      expect(commands(run.html)).toEqual(["cd ~/Downloads/keyref-main\nbash install.sh --check", "powershell -ExecutionPolicy Bypass -File install.ps1 -Check"]);
      for (const words of lang === "ko" ? ["[문제]", "해결", "문제 0건"] : ["[problem]", "Fix", "0 problem(s)"]) expect([lang, words, text(run.html).includes(words)]).toEqual([lang, words, true]);
    }
  });

  // the app's setup.join link opens backup-newpc: the card walks the whole join screen (ui/setup.js remoteForm), words of g6/words bd26260
  test("the new computer card holds every step, from the backup file and from GitHub", () => {
    const words = {
      ko: ["백업 파일에서 복구", "최초 키", "새 비밀번호를 두 번", "복구하기", "저장소 주소", "내 GitHub의 금고 가져오기", "연결"],
      en: ["Recover from a backup file", "initial key", "new password twice", "repository address", "vault from my GitHub"],
    };
    for (const lang of LANGS) {
      const card = text(item(lang, "backup-newpc").html);
      for (const w of words[lang]) expect([lang, w, card.toLowerCase().includes(w.toLowerCase())]).toEqual([lang, w, true]);
    }
  });

  test("one table names the four kinds of files that go up and how they are locked (D167)", () => {
    for (const lang of LANGS) {
      const up = text(item(lang, "note-upload").html);
      for (const word of ["vault", "vault.json", "records/", "devices/", ".gitattributes", "256", "AES-256-GCM"]) expect([lang, word, up.includes(word)]).toEqual([lang, word, true]);
    }
  });
});

describe("addresses and the page without its script", () => {
  test("the addresses of the guide on main still exist, once each, and the old inner ones are places", () => {
    const ids = [...guide.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
    const once = (id: string): number => ids.filter((i) => i === id).length;
    const old = ["main", "toc", "results", ...topics.map((t) => t.id)];
    const places = ["r-pw", "r-key", "s-remove"].flatMap((id) => [id, `${id}-en`]);
    for (const id of [...old, ...places]) expect([id, once(id)]).toEqual([id, 1]);
    for (const lang of LANGS) for (const id of ["r-pw", "r-key", "s-remove"]) expect(holder(lang, id).html.length).toBeGreaterThan(0);
    // and no id appears twice anywhere in the file
    expect(ids.filter((id, n) => ids.indexOf(id) !== n)).toEqual([]);
  });

  test("with the script off every card holds its whole text in place and the side panel is empty", () => {
    expect(guide).toMatch(/<aside class="detail" id="detail"[^>]*><\/aside>/);
    expect(guide).toContain("html:not(.js) .entry-link { display: none; }");
    expect(guide).toContain(".js .entry .item { display: none; }");
    for (const t of topics) {
      for (const lang of LANGS) {
        for (const it of itemsOf(t.pane[lang])) {
          expect(it.html).toContain(`<article class="item" lang="${lang}" data-home="${it.id}"`);
        }
      }
    }
  });
});

// The app's screens link to these cards ("see it in the guide"). Their ids are fixed: renaming one breaks a link in the app.
export const APP_PLACES = {
  "first setup: open the screen": "setup-open",
  "first setup: GitHub connection": "setup-github",
  "GitHub line: GitHub program (gh)": "gh-tool",
  "GitHub line: GitHub sign-in": "gh-signin",
  "GitHub line: repository": "gh-repo",
  "GitHub line: private repository": "gh-private",
  "first setup: make the initial key": "setup-create",
  "first setup: write it down": "setup-write",
  "first setup: print or save the card with the key": "setup-card",
  "first setup: type it again and the password": "setup-confirm",
  "first setup: check the sync": "setup-done",
  "add a key": "use-add",
  "approval request": "use-approve",
  "connect a project": "use-init",
  "project and .gitignore": "use-gitignore",
  "sync problem": "sync-problem",
  "lock and password": "use-lock",
  "initial key check": "key-check",
  "open the screen, app off": "use-open",
} as const;

describe("the guide and the app", () => {
  test("every place in the app that links to the guide is a card or a place inside a card, in both languages", () => {
    const ids = Object.values(APP_PLACES);
    expect(new Set(ids).size).toBe(ids.length);
    const all = [...guide.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
    for (const id of ids) {
      for (const lang of LANGS) {
        expect([id, lang, holder(lang, id).html.length > 0]).toEqual([id, lang, true]);
        expect([id, all.filter((i) => i === (lang === "en" ? `${id}-en` : id)).length]).toEqual([id, 1]);
      }
    }
    // the script shows the card around the place, not only a card's own id
    expect(guide).toContain('closest(".item")');
  });

  test("every link inside the guide leads to an id that exists", () => {
    const ids = new Set([...guide.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!));
    const broken = [...new Set([...guide.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!))].filter((id) => !ids.has(id));
    expect(broken).toEqual([]);
  });

  test("each GitHub line of the app leads to a card that has what fixes it", () => {
    const fix = { "gh-tool": "command not found", "gh-signin": "gh auth login --web", "gh-repo": "keyref-data", "gh-private": "Private" };
    for (const lang of LANGS) for (const [id, words] of Object.entries(fix)) expect([lang, id, text(holder(lang, id).html).includes(words)]).toEqual([lang, id, true]);
  });

  test("the start and the open-the-screen card lead to the app, and say what to do when it is off", () => {
    for (const lang of LANGS) {
      const top = topics.find((t) => t.id === "s-top")!.pane[lang];
      expect(top).toContain('href="http://127.0.0.1:47653/"');
      expect(top).toContain("<code>keyref open</code>");
      const open = item(lang, "use-open").html;
      expect(open).toContain('href="http://127.0.0.1:47653/"');
      expect(commands(open)).toEqual(["keyref open"]);
      expect(text(open)).toContain("keyref status");
    }
  });

  // `bun run check:guide` clicks it in a browser; this keeps the button, its words and its handler in the page.
  test("the start has a button that follows the first install: it turns on that filter and goes to its second card when the first is open, else to the first", () => {
    const label = { ko: "처음 설치 따라가기", en: "Follow the first install" };
    for (const lang of LANGS) {
      const head = /<header class="topic-head">([\s\S]*?)<\/header>/.exec(topics.find((t) => t.id === "s-top")!.pane[lang])?.[1] ?? "";
      expect(head).toContain(`<p class="follow"><button class="btn primary js-follow-first" type="button">${label[lang]}</button></p>`);
      expect(topics.flatMap((t) => itemsOf(t.pane[lang])).filter((i) => ` ${i.sit} `.includes(" first ")).length).toBeGreaterThan(0);
    }
    expect(guide).toMatch(/js-follow-first[\s\S]*setSit\("first"\)/);
    // the first card is already open when the start shows, so the button goes to the second one; with another card open it goes to the first
    expect(guide).toMatch(/open === list\[0\] && list\[1\] \? list\[1\] : list\[0\]/);
    expect(guide).toContain("html:not(.js) .follow { display: none; }");
  });

  test("the card with the key warns that the image and a PDF keep the key, and says to move and delete them", () => {
    const words = { ko: ["휴지통", "PDF", "파일을 지우고"], en: ["Trash", "PDF", "delete"] };
    for (const lang of LANGS) {
      const card = holder(lang, "setup-card").html;
      expect(card).toContain('<div class="note danger">');
      for (const w of words[lang]) expect(text(card)).toContain(w);
    }
  });

  test("the page text is 15px and no font size is under 12px (D149)", () => {
    expect(guide).toContain("html { font-size: 93.75%;");
    expect(guide).toContain("font: 1rem/1.75 var(--font);");
    const rems = [...guide.matchAll(/font(?:-size)?:\s*([0-9.]+)rem/g)].map((m) => Number(m[1]));
    expect(Math.min(...rems) * 15).toBeGreaterThanOrEqual(12);
  });

  // B1: an English card must not hand the reader a sentence of the app in Korean; the Korean card keeps Korean.
  test("the English conflict card and the English AI card use English words, the Korean AI card Korean", () => {
    const conflict = text(item("en", "trouble-28").html);
    expect(conflict).not.toMatch(/[가-힣]/);
    expect(conflict).toContain('"Two values"'); // keys.badge_conflicts of this release
    const said = (lang: Lang) => [...item(lang, "use-ai").html.matchAll(/<pre><code>([\s\S]*?)<\/code>/g)].map((m) => unescape(m[1]!));
    expect(said("en")).toHaveLength(1);
    for (const line of said("en")) expect(line).not.toMatch(/[가-힣]/);
    expect(said("ko")).toHaveLength(1);
    for (const line of said("ko")) expect(line).toMatch(/[가-힣]/);
  });

  // B2: on a narrow screen the open card hides its .item-h, so a title hit must also mark the card line.
  test("a search hit marks the chosen card line as well as the place found", () => {
    expect(guide).toContain(".js .entry.on > .item > .item-h");
    expect(guide).toMatch(/function pick[\s\S]*markIn\(link, ws\)/);
  });

  // B3: picking a result for the card that is already open still writes its address.
  test("picking a search result writes the card address even when that card is already open", () => {
    expect(guide).toMatch(/function pick[\s\S]*go\(lang\(\) === "en" \? h\.key \+ "-en" : h\.key\)/);
    expect(guide).not.toContain("if (h.key && h.key !== cur)");
  });

  // B4: with the script off, ?lang=en cannot be read, so both languages show, with a line that leads to the English.
  test("with the script off both languages show, and a line leads to the English part", () => {
    expect(guide).toContain('html.js[data-lang="en"] [lang="ko"] { display: none !important; }');
    expect(guide).toContain('html.js:not([data-lang="en"]) [lang="en"] { display: none !important; }');
    expect(guide).not.toContain('html:not([data-lang="en"]) [lang="en"] { display: none');
    expect(guide).toContain("html.js [data-lang-note] { display: none; }");
    const note = /<p class="lang-note" data-lang-note>([\s\S]*?)<\/p>/.exec(guide)?.[1] ?? "";
    const links = [...note.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(0);
    for (const id of links) expect(guide).toContain(`id="${id}"`);
    expect(text(note)).toContain("English");
  });

  // C: the header is the chapter 4 block of the S04 design, with the guide's own title, in the same order as the app.
  test("the header is the shared bar: guide title, Mac state, search, language, theme, in the app's words", () => {
    const bar = /<header class="kr-bar">([\s\S]*?)<\/header>/.exec(guide)?.[1] ?? "";
    const order = ["kr-brand", "state", "kr-search", 'data-seg="lang"', 'data-seg="theme"'].map((c) => bar.indexOf(c));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(bar).toContain('<span lang="ko">keyref 가이드</span><span lang="en">keyref Guide</span>');
    const app = (lang: Lang, key: string) => new RegExp(`"${key.replace(".", "\\.")}": "([^"]+)"`).exec(readFileSync(join(ROOT, `ui/text-${lang}.js`), "utf8"))?.[1];
    for (const [v, key] of [["auto", "theme.system"], ["light", "theme.light"], ["dark", "theme.dark"]] as const) {
      expect(bar).toContain(`data-v="${v}"`);
      for (const lang of LANGS) expect(bar).toContain(`<span lang="${lang}">${app(lang, key)}</span>`);
    }
    expect(guide).toContain("--bar-h: 3.5rem;");
    expect(guide).not.toContain('class="topbar"');
  });

  // C: the guide copies the .kr-bar rules of the design; when the app's ui/bar.css is in this tree, the two are the same.
  const contract = (css: string): string => /\.kr-bar \{[\s\S]*?\n\.kr-btn \{[\s\S]*?\n\}/.exec(css)?.[0] ?? "";
  test("the guide's .kr-bar rules are the design block", () => {
    const mine = contract(guide);
    expect(mine).toContain("height: var(--bar-h);");
    expect(mine).toContain(".kr-seg button[aria-pressed=\"true\"] { background: var(--accent); color: var(--accent-ink); font-weight: 700; }");
    for (const sel of [".kr-brand {", ".kr-search {", ".kr-search input {", ".kr-search kbd {", ".kr-seg {", ".kr-seg button {", ".kr-btn {"]) expect(mine).toContain(sel);
    expect(mine).not.toContain("sticky"); // the guide's own additions stay outside the copied block
  });
  test.skipIf(!existsSync(join(ROOT, "ui/bar.css")))("the guide's .kr-bar rules equal the app's ui/bar.css", () => {
    expect(contract(guide)).toBe(contract(readFileSync(join(ROOT, "ui/bar.css"), "utf8")));
  });
});

// E: the words of this release (feat/words), the right column, one guide window, and the card that teaches the AI.
describe("the guide uses the words of this release", () => {
  const ko = topics.map((t) => t.pane.ko).join("\n");
  const en = topics.map((t) => t.pane.en).join("\n");

  test("old words of the app are gone from both languages", () => {
    for (const old of ["발급처", "대화에 보인 적", "장치 비밀번호", "충돌 해결", "충돌 N개", "공개 저장소임", "환경 변수 이름으로 찾습니다", ">값 복사<", "장치마다"])
      expect(text(ko)).not.toContain(old.replace(/[<>]/g, ""));
    for (const old of ["issuing service", "service that issued", "services that issued", "Seen in a chat", "device password", "Device password", "N conflicts", "Resolve", '"repository is public"', "Copy value", "per device"])
      expect(text(en)).not.toContain(old);
  });

  test("the conflict, chat and copy cards name the app's new words", () => {
    expect(text(item("ko", "trouble-28").html)).toContain('"두 값이 다름"');
    expect(item("ko", "trouble-28").html).toContain('<span class="ui">남길 값 고르기</span>');
    expect(text(item("en", "trouble-28").html)).toContain('"Two values"');
    expect(item("en", "trouble-28").html).toContain('<span class="ui">Pick which to keep</span>');
    expect(text(item("ko", "note-1").html)).toContain("채팅에 넣은 값, 바꾸세요");
    expect(text(item("en", "note-1").html)).toContain("Pasted in chat: replace it");
    expect(item("ko", "r-key").html).toContain('<span class="ui">클립보드에 복사</span>');
    expect(item("en", "r-key").html).toContain('<span class="ui">Copy to clipboard</span>');
    expect(text(item("ko", "sync-problem").html)).toContain("비공개가 아님");
    expect(text(item("en", "sync-problem").html)).toContain("repository is not private");
  });

  test("adding a key: Add a key on top of the list, the form in the right column", () => {
    expect(item("ko", "use-add").html).toContain('<span class="ui">키 목록</span>');
    expect(text(item("ko", "use-add").html)).toContain("오른쪽 칸");
    // the list button is add.title "Add key"; the start step that leads here is "Add a key"
    expect(item("en", "use-add").html).toContain('<span class="ui">Add key</span>');
    expect(text(item("en", "use-add").html)).toContain("Add a key");
    expect(text(item("en", "use-add").html)).toContain("right column");
  });

  test("the conflict card says to look at the computer names", () => {
    expect(text(item("ko", "trouble-28").html)).toContain("컴퓨터 이름");
    expect(text(item("en", "trouble-28").html)).toContain("computer name");
  });

  test("the guide takes a card id from the app's guide window and nothing else", () => {
    expect(guide).toContain('e.data.type === "keyref-guide-hash"');
    expect(guide).toContain("/^[A-Za-z0-9-]+$/.test(id)");
    const scripts = [...guide.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).join("\n");
    expect(scripts).not.toContain("event.source");
    expect(scripts).not.toContain("e.source");
    expect(scripts).not.toContain("opener");
  });

  test("the first card has one line to paste into the AI: it names AI-GUIDE.md and forbids asking for secrets", () => {
    const lines = { ko: ["AI-GUIDE.md", "최초 키", "비밀번호", "키 값", "묻지 마"], en: ["AI-GUIDE.md", "initial key", "password", "key value", "Do not ask me"] };
    for (const lang of LANGS) {
      const say = [...item(lang, "start-decide").html.matchAll(/<pre><code>([\s\S]*?)<\/code>/g)].map((m) => unescape(m[1]!));
      expect(say).toHaveLength(1);
      expect(say[0]).not.toContain("\n");
      for (const w of lines[lang]) expect([lang, w, say[0]!.includes(w)]).toEqual([lang, w, true]);
    }
  });

  // moved from the person's guide: the AI pastes it into the project's CLAUDE.md or AGENTS.md
  test("the AI guide has the block to paste, in each language", () => {
    const blocks = [...ai.matchAll(/```[a-z]*\n(## keyref[\s\S]*?)```/g)].map((m) => m[1]!);
    expect(blocks).toHaveLength(2);
    for (const b of blocks) expect(b).toContain("vault_store");
    expect(blocks.filter((b) => /[가-힣]/.test(b))).toHaveLength(1);
  });

  // E: the release words. 대체키 stays. Forms are the right column. Add a key is the top button. The record names the computer. A guide link reuses one window.
  test("cards that describe the app match this release", () => {
    const ko = text(topics.map((t) => t.pane.ko).join("\n"));
    const en = text(topics.map((t) => t.pane.en).join("\n"));
    expect(ko).toContain("오른쪽");
    expect(en).toContain("right column");
    expect(ko).not.toMatch(/대화상자|팝업/);
    expect(en).not.toMatch(/\bdialog\b|\bpop-up\b/i);
    expect(ko).toContain("키 추가");
    expect(en).toContain("Add a key");
    expect(ko).toContain("컴퓨터 이름");
    expect(en).toContain("computer name");
    expect(ko).toContain("대체키");
    expect(guide).toContain("AI-GUIDE.md");
  });

});
