// The person's guide INSTALL.html is short on purpose. These are the sentences no shortening may drop, in both languages,
// the limit on its length, and the rule that stands first in AI-GUIDE.md. Read as files; nothing is run.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { en, ko } from "./helpers/ui-text";

const ROOT = join(import.meta.dir, "..");
const guide = readFileSync(join(ROOT, "INSTALL.html"), "utf8");
const ai = readFileSync(join(ROOT, "AI-GUIDE.md"), "utf8");
const KOREAN_LIMIT = 8500;

const text = (html: string): string =>
  html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
// the page source of one card, for links and button names
const raw = (id: string): string => new RegExp(`<li class="entry" id="${id}" [\\s\\S]*?</article>`).exec(guide)?.[0] ?? "";
const card = (id: string): string => {
  const m = new RegExp(`<li class="entry" id="${id}" [\\s\\S]*?</article>\\n {2}</li>`).exec(guide);
  if (!m) throw new Error(`no card ${id}`);
  return text(m[0]);
};

const MUST: [string, string, string[], string[]][] = [
  ["a lost initial key cannot be recovered", "setup-write", ["최초 키를 잃으면 되찾을 수 없습니다"], ["If you lose the initial key, nobody can get it back"]],
  ["the initial key and the backup live in different places", "backup-care", ["최초 키와 백업 파일은 서로 다른 곳에 둡니다", "둘을 함께 가져간 사람은 키를 모두 읽을 수 있습니다"], ["Keep the initial key and the backup file in different places", "Someone who takes both can read all your keys"]],
  ["a password change does not close old backups, which hold deleted keys and old values", "backup-care", ["비밀번호를 바꿔도", "지운 키", "옛 값"], ["Changing your password does not change that", "Deleted keys and old values"]],
  ["what keyref cannot stop", "note-limits", ["악성 프로그램", "함께 도둑맞은", "밖으로 보내는", "채팅에 붙여 넣은 키"], ["harmful program", "steals the initial key together with a backup file", "sends it out", "already pasted into a chat"]],
  ["already uploaded to someone else's repository", "trouble-shared", ["다른 사람의 저장소에 이미 올린 경우", "새로 받아 값을 바꿉니다", "vault 브랜치를 지웁니다"], ["If you already uploaded to someone else's repository", "get new ones", "delete the vault branch"]],
  ["the code comes from the keyref repository, which is not the person's own", "download-zip", ["keyref 저장소에서만 받습니다", "ZIP은 저장소의 코드를 파일 하나로 받는 방법입니다", "내 키를 올리는 내 저장소와 다릅니다"], ["only from the keyref repository", "as one file", "It is not your own repository"]],
  ["the keyref repository is not a place for the person's keys", "setup-github", ["keyref 저장소의 주소는 넣지 않습니다"], ["Do not put in the address of the keyref repository"]],
  ["a new version comes from the same repository", "install-update", ["keyref 저장소에서 새 ZIP"], ["ZIP from the keyref repository"]],
  ["no secret in the chat", "use-add", ["키 값을 채팅에 붙여 넣지 않습니다"], ["Do not paste a key value into a chat"]],
  ["no password while an AI drives the browser", "use-approve", ["AI가 브라우저를 조작하고 있을 때는 비밀번호를 입력하지 않습니다"], ["Do not type your password while an AI is controlling your browser"]],
  ["both lost: nothing to do", "r-key", ["비밀번호까지 잃으면 되살릴 방법이 없습니다"], ["If you lose the password too, there is no way back"]],
  ["what goes on by itself once the drive or the internet is back", "sync-problem", ["꽂으면 저절로 다시 백업", "저절로 이어집니다"], ["backs up again by itself", "goes on by itself"]],
  ["whose computer to look at when the settings changed", "trouble-gitconfig", ["이 컴퓨터에 모르는 프로그램"], ["check this computer for programs"]],
  ["one of the two backups is enough", "backup-file", ["둘 중 하나", "GitHub 백업이 완료면 안 해도 됩니다"], ["one of the two", "not needed when GitHub backup is Done"]],
  // the app's screens name this card by its title (docs of the backup design)
  ["the git settings of the vault folder", "trouble-gitconfig", ["금고 폴더의 git 설정 되돌리기"], ["git settings"]],
];

describe("sentences the person's guide must keep", () => {
  test.each(MUST)("%s", (_what, id, ko, en) => {
    for (const words of ko) expect([id, words, card(id).includes(words)]).toEqual([id, words, true]);
    for (const words of en) expect([id, words, card(`${id}-en`).toLowerCase().includes(words.toLowerCase())]).toEqual([id, words, true]);
  });
});

// The address was a placeholder until it was decided (2026-12-30). A placeholder, or another address, must not come back.
describe("where keyref comes from", () => {
  const REPO = "https://github.com/trhezilnuk-git/keyref";
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const docs = { "INSTALL.html": guide, "AI-GUIDE.md": ai, "README.md": readme };
  const linked = `<a href="${REPO}" target="_blank" rel="noopener noreferrer">`;

  test("no document has a placeholder for the address, and each one gives the address", () => {
    for (const [name, doc] of Object.entries(docs)) {
      expect([name, /정해지면|아직 정해지지|to be filled in|<that address>|저장소 주소(?:&gt;|>)|repository address(?:&gt;|>)/i.test(doc)]).toEqual([name, false]);
      expect([name, doc.includes(REPO)]).toEqual([name, true]);
    }
  });
  test("the download card shows the address and links to it; the update card links to it", () => {
    for (const end of ["", "-en"]) {
      expect(raw(`download-zip${end}`)).toContain(`${linked}${REPO}</a>`);
      expect(raw(`install-update${end}`)).toContain(linked);
    }
  });
  test("the account name is in the documents only as part of that address", () => {
    for (const [name, doc] of Object.entries(docs)) expect([name, /trhezilnuk/i.test(doc.replaceAll(REPO, ""))]).toEqual([name, false]);
  });
  test("the keyref repository is public: no document asks for an account, an invitation or a sign-in to download", () => {
    for (const [name, doc] of Object.entries(docs)) expect([name, /초대를 수락|accept(?:s|ed)? the invitation|keyref repository is private|\b404\b/i.test(doc)]).toEqual([name, false]);
    for (const id of ["download-zip", "download-zip-en"]) expect([id, /로그인|초대|sign in|invit/i.test(card(id))]).toEqual([id, false]);
    // the text of the open card: its summary line is hidden while it is open
    const open = (id: string): string => text(raw(id).split("<article")[1] ?? "");
    for (const w of ["GitHub 계정은 없어도 됩니다", "키를 GitHub에 올리는 것은 선택"]) expect([w, open("start-decide").includes(w)]).toEqual([w, true]);
    for (const w of ["You do not need a GitHub account", "Putting your keys on GitHub is optional"]) expect([w, open("start-decide-en").includes(w)]).toEqual([w, true]);
  });
  test("the person's own repository must be private, and no key or backup goes into a public one", () => {
    for (const w of ["keyref-data", "Private", "공개 저장소에 키나 백업 파일을 올리지 않습니다", "반드시 비공개"]) expect([w, card("setup-github").includes(w)]).toEqual([w, true]);
    for (const w of ["keyref-data", "Never put keys or backup files in a public repository", "must be Private"]) expect([w, card("setup-github-en").includes(w)]).toEqual([w, true]);
    expect(ai).toContain("Keys and backup files never go into a public repository.");
  });
});

// A person looks for the words on the screen in the guide's tables, so the words must be the same in both.
describe("the guide says what the screen says", () => {
  const LANGS = [["", ko], ["-en", en]] as const;
  const has = (id: string, words: string): void => expect([id, words, card(id).toLowerCase().includes(words.toLowerCase())]).toEqual([id, words, true]);
  const REASONS = ["not-owner", "org", "public", "fork", "shared", "invited", "deploy-key", "moved", "account-changed", "address", "cannot-check", "other-vault", "vault-unreadable", "vault-unrelated", "not-github"];

  test.each(REASONS)("the reason %s is in the card about the repository check", (reason) => {
    // "Not sent: this repository is not private" is looked up by its second part
    for (const [end, t] of LANGS) has(`github-stop${end}`, t.list(`remote.reason.${reason}`)[0]!.split(": ").at(-1)!);
  });
  test("what the band says about signing in, gh and a repository that is gone is there too", () => {
    for (const [end, t] of LANGS) for (const why of ["signed-out", "no-gh", "no-access"]) has(`github-stop${end}`, t(`alert.why.${why}`).replace(/\.$/, ""));
  });
  test("every word of the chip and the first words of every band are in the card about notices", () => {
    for (const [end, t] of LANGS) {
      for (const key of ["chip.stopped", "chip.undo", "chip.old", "chip.checking", "chip.uncheckable", "sync.pending", ...["offline", "auth", "public-repo", "rollback", "corrupt", "stuck"].map((p) => `sync.problem.${p}`)]) has(`sync-problem${end}`, t(key));
      for (const key of ["alert.none", "alert.same_disk", "alert.no-folder", "alert.no-file", "alert.stopped", "alert.ask"]) has(`sync-problem${end}`, t(key, { why: "", account: "" }).split(". ")[0]!);
      has(`sync-problem${end}`, t("alert.stale", { n: "○", why: "" }).trim().replace(/\.$/, ""));
      has(`sync-problem${end}`, t("alert.failed", { why: "" }).trim().replace(/\.$/, ""));
    }
  });
});

// Two people followed the guide without help on 2026-12-30. These are the places where they had to guess.
describe("what the first followers had to guess", () => {
  const LANGS = [["", ko], ["-en", en]] as const;

  test("the new computer card splits the two ways before their steps, and the work that is left comes before the success line", () => {
    for (const [end, words] of [["", ["둘 중 하나만", "GitHub에 올려 두었으면", "백업 파일로 되살리려면", "두 길 모두 마지막에", "백업 폴더", "이렇게 되면 성공"]], ["-en", ["only one of the two", "If your keys are on GitHub", "If you use a backup file", "Last, for both", "backup folder", "It worked if"]]] as const) {
      const at = words.map((w) => card(`backup-newpc${end}`).indexOf(w));
      expect(at).not.toContain(-1);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    }
  });
  test("the first choice and the GitHub card both lead to it", () => {
    for (const end of ["", "-en"]) for (const id of ["start-decide", "setup-github"]) expect([id, end, raw(id + end).includes(`href="#backup-newpc${end}"`)]).toEqual([id, end, true]);
  });
  test("changing a value, the optional box and picking a request use the words of the screen", () => {
    for (const [end, t] of LANGS) {
      for (const key of ["key.edit", "key.new_value", "field.env_optional"]) expect([key, end, raw(`use-add${end}`).includes(`<span class="ui">${t(key)}</span>`)]).toEqual([key, end, true]);
      expect(raw(`note-1${end}`)).toContain(`<span class="ui">${t("key.replace")}</span>`);
      expect(raw(`use-approve${end}`)).toContain(`<span class="ui">${t("view.approvals")}</span>`);
    }
  });
  test("the run card names the file that says which keys the app gets, with one line to copy", () => {
    for (const end of ["", "-en"]) for (const w of [".env.refs", 'OPENAI_API_KEY="keyref://openai/main?mcp=keyref"']) expect([end, w, card(`use-run${end}`).includes(w)]).toEqual([end, w, true]);
  });
  test("a command that got no key, and a folder without git: the guides say what the app says", () => {
    const source = (name: string) => readFileSync(join(ROOT, "src", name), "utf8");
    for (const [end, said] of [["", "이 명령에 키를 하나도 주지 않았습니다"], ["-en", "no key was given to this command"]] as const) {
      expect([said, source("run.ts").includes(said), card(`use-run${end}`).includes(said)]).toEqual([said, true, true]);
    }
    expect(source("init.ts")).toContain("이 폴더는 git 저장소가 아니라서 .gitignore를 건너뛰었습니다");
    expect(card("use-init")).toContain("git을 쓰지 않는 폴더면 건너뛰었다고 알려 줍니다");
    expect(card("use-init-en")).toContain("In a folder without git it is skipped, and the command says so");
    expect(ai).toContain("`no key was given to this command`");
    expect(ai).not.toContain("says nothing");
  });
  test("no guide excuses a waiting sync on a computer without GitHub: the app says \"only on this computer\"", () => {
    expect(guide).not.toContain("sync: pending");
    expect(ai).toContain("`only on this computer` when no repository is connected");
  });
});

// The public copy of the repository has no planning documents (docs/design.md and the like).
describe("links to files", () => {
  test("no document names a planning document that the public copy lacks", () => {
    for (const name of ["INSTALL.html", "AI-GUIDE.md", "README.md"]) expect([name, /(?:ceo-report|head-prompt|plan|design)\.md/.test(readFileSync(join(ROOT, name), "utf8"))]).toEqual([name, false]);
  });
});

describe("the person's guide stays short", () => {
  test(`the Korean text is at most ${KOREAN_LIMIT} characters, without spaces and command boxes`, () => {
    const panes = [...guide.matchAll(/<div lang="ko" class="lang-pane">\n([\s\S]*?)\n<\/div>\n/g)].map((m) => m[1]!);
    expect(panes.length).toBeGreaterThan(10);
    const words = text(panes.join("\n").replace(/<div class="cmd-bar">[\s\S]*?<\/div>/g, "").replace(/<pre>[\s\S]*?<\/pre>/g, "")).replace(/\s/g, "");
    expect(words.length).toBeGreaterThan(3000); // the count really read the page
    expect(words.length).toBeLessThanOrEqual(KOREAN_LIMIT);
  });
});

describe("AI-GUIDE.md", () => {
  test("its first section is the rule: never ask for, read or print the initial key, the password or a key value", () => {
    const first = ai.split(/\n## /)[1] ?? "";
    expect(first).toContain("Never ask for, read, print, log or store the initial key, the password, or a raw key value.");
    expect(first).toContain("The person types these on the keyref screen");
  });
  test("every link to a card of the person's guide leads to a place that exists", () => {
    const ids = [...ai.matchAll(/INSTALL\.html#([a-z0-9-]+)/g)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThan(5);
    for (const id of ids) expect([id, guide.includes(`id="${id}"`)]).toEqual([id, true]);
  });
  test("every link to its own section leads to a heading that exists", () => {
    const heads = [...ai.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ /g, "-"));
    for (const m of ai.matchAll(/\]\(#([a-z0-9-]+)\)/g)) expect([m[1], heads.includes(m[1]!)]).toEqual([m[1], true]);
  });
});
