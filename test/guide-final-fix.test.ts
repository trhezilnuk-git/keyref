// Last fixes of the guide INSTALL.html and the unlock words (head's final-fix list, items 3, 4, 5 and 10.5). Read as text;
// nothing is run. The questions the script asks are taken from install.sh, so a change there shows here.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { en, ko } from "./helpers/ui-text";

const ROOT = join(import.meta.dir, "..");
const guide = readFileSync(join(ROOT, "INSTALL.html"), "utf8");
const script = readFileSync(join(ROOT, "install.sh"), "utf8");
const card = (id: string): string => {
  const m = new RegExp(`<li class="entry" id="${id}" [\\s\\S]*?</article>\\n {2}</li>`).exec(guide);
  if (!m) throw new Error(`no card ${id}`);
  return m[0];
};
const said = (key: string): string => script.split("\n").find((l) => l.startsWith(`${key}=`))!.slice(key.length + 1);

describe("10.5: a new tab asks for the password once", () => {
  test("the unlock words name this tab, not this browser", () => {
    expect(ko("unlock.opened")).toContain("이 탭");
    expect(en("unlock.opened")).toContain("this tab");
  });
  test("the lock card says a new tab asks once, beside the 24 hours", () => {
    expect(card("use-open")).toContain("새로 열린 탭"); // use-lock is a place in this card
    expect(card("use-open-en")).toContain("newly opened tab");
  });
});

describe("3: the first card holds the one choice", () => {
  test("it names both places for the keys and links to the GitHub section", () => {
    expect(card("start-decide")).toContain("내 컴퓨터에만");
    expect(card("start-decide")).toContain("내 GitHub에도");
    expect(card("start-decide")).toContain('href="#s-github"');
    expect(card("start-decide-en")).toContain("Only on my computer");
    expect(card("start-decide-en")).toContain("On my GitHub too");
    expect(card("start-decide-en")).toMatch(/href="#s-github(-en)?"/);
  });
});

// Items 9 and 10.3: run for real (test/example.test.ts flow, vault_use after approval, with addToProject: true), 2026-12-27.
const REAL_GRANTED =
  '{"status":"granted","envName":"WEATHER_API_KEY","command":"keyref run --ref \\"WEATHER_API_KEY=keyref://weather/demo?mcp=keyref\\" -- <명령>","envRefsLine":"WEATHER_API_KEY=\\"keyref://weather/demo?mcp=keyref\\"","envRefsFile":"added"}';
describe("9 and 10.3: the example shows the real answer and leads the AI to addToProject", () => {
  // the example moved from the guide to its own folder
  const example = readFileSync(join(ROOT, "examples", "hello-keyref", "README.md"), "utf8");
  test("the answer after approval is the real one, letter for letter", () => {
    expect(example).toContain(REAL_GRANTED);
  });
  test("the sentence to the AI asks for .env.refs, and the trouble line names addToProject: true", () => {
    expect(/say: "([^"]*)"/.exec(example)?.[1] ?? "").toContain(".env.refs");
    expect(example).toContain("addToProject: true");
  });
  test("10.2: the approval line comes first, the summary after it", () => {
    const lines = (/\$ keyref init --add-gitignore\n([\s\S]*?)```/.exec(example)?.[1] ?? "").trim().split("\n").map((l) => l.trim().split(":")[0]);
    expect(lines).toEqual(["keyref", "keyref init", "changed"]);
  });
  test("the vault_use description tells the AI when to set addToProject", () => {
    const mcp = readFileSync(join(ROOT, "src", "mcp.ts"), "utf8");
    expect(mcp).toContain("Set addToProject: true when an app in this project needs the key when it runs");
  });
});

// Item 10.8: the removal card. bootout already ends the program; the folder goes to the Trash, so it can come back.
describe("10.8: the removal card", () => {
  test("it quits keyref only if it is still there, by the name macOS shows", () => {
    expect(card("remove-steps")).toContain("활성 상태 보기");
    expect(card("remove-steps-en")).toContain("Activity Monitor");
    expect(guide).not.toContain("활동 상태 보기");
  });
  test("it checks the backup first, and moves the data to the Trash instead of deleting it", () => {
    const ko = card("remove-steps");
    const en = card("remove-steps-en");
    expect(ko.indexOf("백업")).toBeLessThan(ko.indexOf("launchctl bootout"));
    for (const c of [ko, en]) {
      expect(c).toContain("<pre><code>~/Library/Application Support</code></pre>");
      expect(c).not.toMatch(/rm -r/);
    }
    expect(ko).toContain("휴지통");
    expect(en).toContain("Trash");
  });
});

// 기타: a new user does not know where README.md is. Each pointer to it says it is in the downloaded folder.
describe("기타: the README pointer says where the file is", () => {
  test("the Windows line names the README in the downloaded folder, and the README has a Windows section", () => {
    expect(card("download-zip")).toContain("받은 폴더의 <code>README.md</code>");
    expect(card("download-zip-en")).toContain("<code>README.md</code> in the downloaded folder");
    expect(readFileSync(join(ROOT, "README.md"), "utf8")).toContain("\n## Windows\n");
    expect(said("mac.notmac.todo.en")).toContain("Windows section of README.md");
  });
});

// Item 12: from 760 to 840 wide the language and theme buttons broke onto two rows. `bun run check:guide` sweeps 700..900;
// this keeps the rule that fixed it.
describe("12: the top bar buttons do not shrink", () => {
  test("names and button groups keep their width; only the search box gives way", () => {
    expect(guide).toContain(".kr-brand, .kr-bar .state, .kr-seg { flex: none; }");
    expect(guide).toContain(".kr-seg button, .kr-bar .state { white-space: nowrap; }");
  });
});

// Item 13: the app's left list is the main menu. The guide called its items tabs; a browser tab stays a tab.
describe("13: the app's menu is called a menu", () => {
  test("no app menu name is followed by tab", () => {
    const names = ["키 목록", "승인 요청", "프로젝트", "기록", "설정", "Keys", "Requests", "Projects", "Log", "Settings"];
    for (const name of names) expect([name, guide.includes(`${name}</span> 탭`) || guide.includes(`${name}</span> tab`)]).toEqual([name, false]);
    expect(guide).not.toContain("승인 요청 탭에");
    expect(guide).not.toContain("in the Requests tab");
    expect(readFileSync(join(ROOT, "ui", "text-ko.js"), "utf8")).not.toContain("프로젝트 탭에서");
    expect(readFileSync(join(ROOT, "ui", "text-en.js"), "utf8")).not.toContain("The Projects tab shows");
  });
});
