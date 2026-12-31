// install.sh --check (D139): the 11 kinds of problems must each show their own way out in both languages, the check must change
// nothing, the two message tables must have the same keys, the script must stay within bash 3.2, the pinned hashes are the ones
// found in the official checksum files, and the real computer must be the same before and after these tests (stat only, no contents).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { INSTALL_SH, Sandbox, type RunResult } from "./helpers/install-sandbox";

const macOnly = process.platform === "darwin" ? describe : describe.skip;
const TIMEOUT_MS = 60_000;
const script = readFileSync(INSTALL_SH, "utf8");

function expectExit(r: RunResult, code: number): void {
  if (r.code !== code) throw new Error(`exit ${r.code}, wanted ${code}:\n${r.text}`);
}
async function withSandbox(body: (sb: Sandbox) => Promise<void>): Promise<void> {
  const sb = new Sandbox();
  try {
    await body(sb);
  } finally {
    await sb.cleanup();
  }
}
function fingerprint(dir: string): string {
  const lines: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) {
        lines.push(`${p}/`);
        walk(p);
      } else lines.push(`${p} ${st.size}`);
    }
  };
  walk(dir);
  return lines.join("\n");
}

// a healthy Mac of a person who also keeps the data on GitHub: the vault folder has the address of the data
function setDataAddress(sb: Sandbox, url: string): void {
  sb.gitIn(join(sb.dataDir, "vault"), ["config", "remote.origin.url", url]);
}
function makeConnected(sb: Sandbox): void {
  sb.makeHealthy();
  sb.seedRepo("alice/keyref-data", "PRIVATE", "ADMIN");
  mkdirSync(join(sb.dataDir, "vault"), { recursive: true });
  sb.gitIn(join(sb.dataDir, "vault"), ["init", "-q"]);
  setDataAddress(sb, "https://github.com/alice/keyref-data.git");
}

macOnly("the check on a healthy fake Mac", () => {
  test("finds nothing to do, in both languages, and exits 0", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
      expectExit(ko, 0);
      expectExit(en, 0);
      expect(ko.text).toContain("keyref 점검");
      expect(ko.text).toContain("점검 결과: 문제 0건, 주의 0건");
      expect(en.text).toContain("Check result: 0 problem(s), 0 warning(s)");
      expect(ko.text.match(/\[됨\]/g)).toHaveLength(10);
      expect(en.text.match(/\[ok\]/g)).toHaveLength(10);
      expect(ko.text).toContain("[됨] GitHub 로그인: 계정 alice");
      expect(en.text).toContain("[ok] Repository: alice/keyref-data, private, writable");
    });
  }, TIMEOUT_MS);

  test("without a login and without a repository of the data there is no problem and no warning, online and offline", async () => {
    await withSandbox(async (sb) => {
      sb.makeHealthy();
      sb.unctl("gh.account");
      for (const offline of [false, true]) {
        if (offline) sb.ctl("offline");
        const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
        expectExit(ko, 0);
        expectExit(en, 0);
        expect(ko.text).toContain("점검 결과: 문제 0건, 주의 0건");
        expect(ko.text).toContain("[됨] GitHub 로그인: 로그인하지 않음(선택입니다");
        expect(ko.text).toContain("[됨] 저장소: 쓰지 않음(선택입니다");
        expect(ko.text).toContain("[됨] 동기화: 이 컴퓨터에만 저장합니다.");
        expect(en.text).toContain("[ok] GitHub login: not signed in (optional");
        expect(en.text).toContain("[ok] Repository: not used (optional");
        expect(en.text).toContain("[ok] Sync: Kept on this computer only.");
      }
    });
  }, TIMEOUT_MS);

  test("the version row names the commit the app was built from, not the one of the folder the check runs in", async () => {
    await withSandbox(async (sb) => {
      sb.makeHealthy();
      const built = readFileSync(join(sb.home, ".local", "state", "keyref-install", "app"), "utf8").trim().split("|")[1] as string;
      sb.gitIn(sb.repoDir, ["commit", "-q", "--allow-empty", "-m", "newer, not installed"]);
      expect((await sb.run(["--check", "--lang", "en"])).text).toContain(`[ok] Program version: keyref 0.0.0-test (commit ${built.slice(0, 7)})`);
    });
  }, TIMEOUT_MS);

  test("changes nothing and starts nothing, also when the app is off and nothing is installed", async () => {
    await withSandbox(async (sb) => {
      sb.makeHealthy();
      sb.stopApp();
      const before = fingerprint(sb.home) + fingerprint(sb.remoteDir) + fingerprint(sb.ctlDir);
      const callsBefore = sb.calls();
      const r = await sb.run(["--check", "--lang", "en"]);
      expectExit(r, 0);
      expect(r.text).toContain("[warn] App and screen: The app is not running (the check does not start it).");
      expect(fingerprint(sb.home) + fingerprint(sb.remoteDir) + fingerprint(sb.ctlDir)).toBe(before);
      const added = sb.calls().slice(callsBefore.length);
      expect(added).not.toMatch(/^keyref /m);
      expect(added).not.toContain("curl ");
      expect(added).not.toMatch(/launchctl (bootstrap|load|kickstart|bootout)/);
      expect(existsSync(join(sb.dataDir, "daemon.lock"))).toBe(false);
    });
    await withSandbox(async (sb) => {
      sb.ctl("clt");
      const before = fingerprint(sb.home);
      const r = await sb.run(["--check", "--lang", "en"]);
      expectExit(r, 1);
      expect(r.text).toContain("[problem] Program version: The keyref app is not installed.");
      expect(fingerprint(sb.home)).toBe(before);
      expect(readdirSync(join(sb.root, "tmp"))).toEqual([]);
    });
  }, TIMEOUT_MS);
});

// each problem: how to make it, how bad it is, a fragment of the fix, the guide section. The fix is a command, so it is the same in both languages.
interface Problem {
  name: string;
  make: (sb: Sandbox) => void;
  level: "problem" | "warn";
  fix: string;
  guide: number;
  noLocalBin?: boolean;
}
const STATUS = (state: string, sync: string, web = "http://127.0.0.1:47653/"): string => `keyref 0.0.0-test\nstate: ${state}\nsync: ${sync}\n${web ? `web: ${web}\n` : "web: not running\n"}`;
const problems: Problem[] = [
  { name: "the app is not installed", make: (sb) => unlinkSync(join(sb.dataDir, "app", "keyref")), level: "problem", fix: "bash install.sh", guide: 2 },
  { name: "signed out of GitHub while the data also goes there", make: (sb) => sb.unctl("gh.account"), level: "warn", fix: "gh auth login --web", guide: 7 },
  { name: "the data goes to another account's repository", make: (sb) => setDataAddress(sb, "https://github.com/bob/keyref.git"), level: "problem", fix: "gh auth switch", guide: 7 },
  { name: "a public repository", make: (sb) => sb.ctl("repo.alice_keyref-data", "PUBLIC ADMIN"), level: "problem", fix: "gh repo edit alice/keyref-data --visibility private --accept-visibility-change-consequences", guide: 7 },
  { name: "the repository is gone", make: (sb) => sb.unctl("repo.alice_keyref-data"), level: "problem", fix: "gh repo create alice/keyref-data --private", guide: 7 },
  { name: "GitHub gives no answer", make: (sb) => sb.ctl("gh.error"), level: "problem", fix: "gh auth status", guide: 7 },
  { name: "the address of the data is not on GitHub", make: (sb) => setDataAddress(sb, "https://example.invalid/x/keyref.git"), level: "problem", fix: "remote -v", guide: 7 },
  { name: "the signature of the program is not valid", make: (sb) => sb.ctl("codesign.bad"), level: "problem", fix: "bun run install-app", guide: 2 },
  { name: "the keyref command link is missing", make: (sb) => unlinkSync(join(sb.home, ".local", "bin", "keyref")), level: "problem", fix: "ln -s", guide: 2 },
  { name: "no PATH line for a new terminal", make: (sb) => unlinkSync(join(sb.home, ".zshrc")), level: "problem", fix: "# keyref-install' >> ", guide: 2 },
  { name: "the PATH line is not in this terminal yet", make: () => undefined, level: "warn", fix: "source ", guide: 2, noLocalBin: true },
  { name: "the start-at-login entry is missing", make: (sb) => unlinkSync(join(sb.home, "Library", "LaunchAgents", "com.keyref.daemon.plist")), level: "problem", fix: "bun run install-app", guide: 2 },
  { name: "the start-at-login entry is not loaded", make: (sb) => sb.unctl("launchctl.loaded"), level: "warn", fix: "launchctl bootstrap gui/", guide: 2 },
  { name: "the app does not answer", make: (sb) => sb.ctl("keyref.nostatus"), level: "problem", fix: "keyref status", guide: 10 },
  { name: "the screen did not start", make: (sb) => sb.startApp(STATUS("unlocked", "synced", "")), level: "problem", fix: "lsof -nP -iTCP:47653", guide: 10 },
  { name: "the app is off", make: (sb) => sb.stopApp(), level: "warn", fix: "keyref status", guide: 10 },
  { name: "the computer is not set up yet", make: (sb) => sb.startApp(STATUS("setup-required", "synced")), level: "warn", fix: "keyref setup", guide: 3 },
  { name: "sync is offline", make: (sb) => sb.startApp(STATUS("unlocked", "pending (offline)")), level: "warn", fix: "keyref status", guide: 10 },
  { name: "sync fails because of the login", make: (sb) => sb.startApp(STATUS("unlocked", "pending (auth)")), level: "problem", fix: "gh auth login --web", guide: 10 },
  { name: "sync stopped because the repository is public", make: (sb) => sb.startApp(STATUS("unlocked", "pending (public-repo)")), level: "problem", fix: "gh repo edit alice/keyref-data --visibility private --accept-visibility-change-consequences", guide: 10 },
];

macOnly("a data address with a login in it", () => {
  test("says so in Korean and English and never prints any part of the login", async () => {
    const token = randomBytes(18).toString("hex");
    await withSandbox(async (sb) => {
      makeConnected(sb);
      setDataAddress(sb, `https://alice:${token}@github.com/alice/keyref-data.git`);
      const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
      expectExit(ko, 1);
      expectExit(en, 1);
      expect(ko.text).toContain("원격 주소에 비밀번호나 토큰이 들어 있습니다. 그 값은 여기 표시하지 않습니다.");
      expect(en.text).toContain("The remote address has a password or token in it. That value is not shown here.");
      expect(ko.text).toContain("remote set-url origin https://github.com/alice/keyref-data.git");
      expect(en.text).toContain("remote set-url origin https://github.com/alice/keyref-data.git");
      expect(ko.text).not.toContain(token);
      expect(en.text).not.toContain(token);
      expect(ko.text).not.toContain(token.slice(0, 6));
      expect(en.text).not.toContain(token.slice(0, 6));
      expect(ko.text).not.toContain("alice:");
      expect(en.text).not.toContain("alice:");
    });
  }, TIMEOUT_MS);

  test("a login without a password is the same sentence, and the part before @ is never printed", async () => {
    const token = randomBytes(18).toString("hex");
    await withSandbox(async (sb) => {
      makeConnected(sb);
      setDataAddress(sb, `https://${token}@github.com/alice/keyref-data.git`);
      const r = await sb.run(["--check", "--lang", "en"]);
      expectExit(r, 1);
      expect(r.text).toContain("The remote address has a password or token in it. That value is not shown here.");
      expect(r.text).not.toContain(token.slice(0, 6));
    });
  }, TIMEOUT_MS);

  test("ssh and git@ addresses are not this sentence", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      for (const address of ["git@github.com:alice/keyref-data.git", "ssh://git@github.com/alice/keyref-data.git"]) {
        setDataAddress(sb, address);
        const r = await sb.run(["--check", "--lang", "en"]);
        expect([address, r.text.includes("password or token")]).toEqual([address, false]);
      }
    });
  }, TIMEOUT_MS);
});

macOnly("each problem shows its own way out", () => {
  for (const p of problems) {
    test(`${p.name}`, async () => {
      await withSandbox(async (sb) => {
        makeConnected(sb);
        p.make(sb);
        const opts = { pathHasLocalBin: p.noLocalBin ? false : true };
        const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"], opts), sb.run(["--check", "--lang", "en"], opts)]);
        const code = p.level === "problem" ? 1 : 0;
        expectExit(ko, code);
        expectExit(en, code);
        const koLevel = p.level === "problem" ? "[문제]" : "[주의]";
        const enLevel = p.level === "problem" ? "[problem]" : "[warn]";
        expect(ko.text).toContain(koLevel);
        expect(en.text).toContain(enLevel);
        expect(ko.text).toContain(`해결: `);
        expect(en.text).toContain(`Fix: `);
        expect(ko.text).toContain(p.fix);
        expect(en.text).toContain(p.fix);
        expect(ko.text).toContain(`안내서 ${p.guide}절 (INSTALL.html)`);
        expect(en.text).toContain(`Guide section ${p.guide} (INSTALL.html)`);
      });
    }, TIMEOUT_MS);
  }

  test("a problem found at the end of an install stops it at step 8 with the number of problems and a way to look again", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.ctl("codesign.bad");
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 1);
      expect(r.text).toMatch(/\[8\/8\] .* … failed/);
      expect(r.text).toContain("The check found 1 problem(s).");
      expect(r.text).toContain("bash install.sh --check");
    });
  }, TIMEOUT_MS);
});

// Real install (2026-12-26): before the first setup the check printed "[됨] 동기화: pending", and before the install it listed
// four problems with four different fixes although one command fixes them all. The rows speak in words, not in status codes.
macOnly("the check speaks in words a person can read", () => {
  const rowOf = (text: string, name: string): string => text.split("\n").find((l) => l.includes(`] ${name}: `)) ?? "";
  const cases: { state: string; sync: string; ko: [string, string]; en: [string, string] }[] = [
    { state: "setup-required", sync: "pending", ko: ["이 컴퓨터는 아직 설정하지 않았습니다.", "첫 설정을 마치면 시작합니다."], en: ["This computer is not set up yet.", "Starts after the first setup."] },
    { state: "setup-required", sync: "synced", ko: ["이 컴퓨터는 아직 설정하지 않았습니다.", "첫 설정을 마치면 시작합니다."], en: ["This computer is not set up yet.", "Starts after the first setup."] },
    { state: "unlocked", sync: "synced", ko: ["설정되어 있습니다. 지금은 열려 있습니다.", "동기화되어 있습니다."], en: ["Set up. It is unlocked now.", "Synced."] },
    { state: "locked", sync: "pending", ko: ["설정되어 있습니다. 지금은 잠겨 있습니다.", "동기화 대기 중입니다. 앱이 이어서 올립니다."], en: ["Set up. It is locked now.", "Waiting to sync. The app sends the changes by itself."] },
    { state: "unlocked", sync: "pending (stuck)", ko: ["설정되어 있습니다. 지금은 열려 있습니다.", "동기화 문제: 동기화가 멈춤"], en: ["Set up. It is unlocked now.", "Sync problem: sync is stuck"] },
    { state: "unlocked", sync: "pending (rollback)", ko: ["설정되어 있습니다. 지금은 열려 있습니다.", "동기화 문제: 기록이 되돌려짐"], en: ["Set up. It is unlocked now.", "Sync problem: history went back"] },
    { state: "unlocked", sync: "pending (corrupt)", ko: ["설정되어 있습니다. 지금은 열려 있습니다.", "동기화 문제: 기록이 손상됨"], en: ["Set up. It is unlocked now.", "Sync problem: history is damaged"] },
  ];
  for (const c of cases) {
    test(`state ${c.state}, sync ${c.sync}`, async () => {
      await withSandbox(async (sb) => {
        makeConnected(sb);
        sb.startApp(STATUS(c.state, c.sync));
        const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
        expect([rowOf(ko.text, "설정").replace(/^.*?: /, ""), rowOf(ko.text, "동기화").replace(/^.*?: /, "")]).toEqual(c.ko);
        expect([rowOf(en.text, "Setup").replace(/^.*?: /, ""), rowOf(en.text, "Sync").replace(/^.*?: /, "")]).toEqual(c.en);
        for (const word of ["pending", "synced", "unlocked", "locked", "setup-required", "stuck", "rollback", "corrupt"]) {
          expect([word, rowOf(ko.text, "동기화").includes(word), rowOf(en.text, "Sync").includes(`(${word})`)]).toEqual([word, false, false]);
        }
      });
    }, TIMEOUT_MS);
  }

  test("before the install, the check ends with one line: bash install.sh alone fixes all of it", async () => {
    await withSandbox(async (sb) => {
      const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
      expectExit(ko, 1);
      expectExit(en, 1);
      const last = (text: string): string => text.trim().split("\n").at(-1)!.trim();
      expect(last(ko.text)).toBe("아직 설치하지 않은 컴퓨터입니다. 위 문제는 bash install.sh 하나로 해결됩니다.");
      expect(last(en.text)).toBe("keyref is not installed on this computer yet. bash install.sh alone fixes the problems above.");
      // Verification: keyref is not there, so the app, setup and sync rows must not send the person to `keyref status`: only the install row has a fix
      for (const text of [ko.text, en.text]) {
        expect(text).not.toContain("keyref status");
        expect(text).toContain("bash install.sh");
      }
      makeConnected(sb);
      const after = await sb.run(["--check", "--lang", "en"]);
      expect(after.text).not.toContain("not installed on this computer yet");
    });
  }, TIMEOUT_MS);
});

macOnly("the options and the language", () => {
  test("--help prints the usage in each language and exits 0; an unknown option exits 2", async () => {
    await withSandbox(async (sb) => {
      const ko = await sb.run(["--help", "--lang", "ko"]);
      const en = await sb.run(["--help", "--lang", "en"]);
      expectExit(ko, 0);
      expectExit(en, 0);
      expect(ko.text).toContain("사용법: bash install.sh [--check] [--yes] [--lang ko|en]");
      expect(en.text).toContain("Usage: bash install.sh [--check] [--yes] [--lang ko|en]");
      const bad = await sb.run(["--nope", "--lang", "en"]);
      expectExit(bad, 2);
      expect(bad.text).toContain("Unknown option: --nope");
      const badLang = await sb.run(["--lang", "fr"]);
      expectExit(badLang, 2);
    });
  }, TIMEOUT_MS);

  test("without --lang the language of the Mac decides, Korean for ko, English for anything else", async () => {
    await withSandbox(async (sb) => {
      sb.makeHealthy();
      sb.ctl("lang", "ko-KR");
      expect((await sb.run(["--check"])).text).toContain("keyref 점검");
      sb.ctl("lang", "ja-JP");
      expect((await sb.run(["--check"])).text).toContain("keyref check");
    });
  }, TIMEOUT_MS);
});

macOnly("the repository of the data is the one the app wrote down", () => {
  const remoteJson = (sb: Sandbox, repo: string): void => writeFileSync(join(sb.dataDir, "remote.json"), JSON.stringify({ format: 1, repo, ownerId: 1, repoId: 2, confirmedAt: null, inherited: false, askOwner: false, stopped: "public" }));

  test("after a stop the vault folder has no address, and remote.json still names the repository", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.gitIn(join(sb.dataDir, "vault"), ["remote", "remove", "origin"]);
      remoteJson(sb, "alice/keyref-data");
      sb.ctl("repo.alice_keyref-data", "PUBLIC ADMIN");
      sb.startApp(STATUS("unlocked", "pending (public-repo)"));
      const r = await sb.run(["--check", "--lang", "en"]);
      expectExit(r, 1);
      expect(r.text.match(/Fix: gh repo edit alice\/keyref-data --visibility private/g)).toHaveLength(2); // the repository row and the sync row
    });
  }, TIMEOUT_MS);

  test("a vault folder without its own .git inside somebody's git repository: their address is not taken for the one of the data", async () => {
    await withSandbox(async (sb) => {
      sb.makeHealthy();
      sb.gitIn(sb.home, ["init", "-q"]);
      sb.gitIn(sb.home, ["remote", "add", "origin", "https://github.com/bob/dotfiles.git"]);
      mkdirSync(join(sb.dataDir, "vault"));
      const r = await sb.run(["--check", "--lang", "en"]);
      expectExit(r, 0);
      expect(r.text).toContain("[ok] Repository: not used (optional");
    });
  }, TIMEOUT_MS);

  test("signed out and the app says the login failed: a warning, and an install ends", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.unctl("gh.account");
      sb.startApp(STATUS("unlocked", "pending (auth)"));
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 0);
      expect(r.text).toContain("[warn] Sync: ");
      expect(r.text).toContain("Fix: gh auth login --web");
    });
  }, TIMEOUT_MS);
});

// ---- the source of the script ----
const table = script.slice(script.indexOf("cat <<'MSGS'\n") + "cat <<'MSGS'\n".length, script.indexOf("\nMSGS\n"));
const entries = table.split("\n").filter((l) => l.length > 0);
const byLang = (lang: string): Map<string, string> => new Map(entries.filter((l) => new RegExp(`^[a-z0-9.]+\\.${lang}=`).test(l)).map((l) => [l.slice(0, l.indexOf(`.${lang}=`)), l.slice(l.indexOf("=") + 1)]));
const conversions = (text: string): number => (text.match(/%s/g) ?? []).length;
const breaks = (text: string): number => (text.match(/\\n/g) ?? []).length;

describe("the two message tables", () => {
  const ko = byLang("ko");
  const en = byLang("en");
  test("hold the same keys, each line once", () => {
    expect(entries.every((l) => /^[a-z0-9.]+\.(ko|en)=/.test(l))).toBe(true);
    expect(ko.size + en.size).toBe(entries.length);
    expect([...ko.keys()].sort()).toEqual([...en.keys()].sort());
    expect(ko.size).toBeGreaterThan(150);
  });
  test("each text has the same number of values to fill in and of line breaks in both languages", () => {
    for (const [key, text] of ko) {
      expect(`${key}: ${conversions(en.get(key) as string)}`).toBe(`${key}: ${conversions(text)}`);
      expect(`${key}: ${breaks(en.get(key) as string)}`).toBe(`${key}: ${breaks(text)}`);
      expect(text.trim().length).toBeGreaterThan(0);
      expect((en.get(key) as string).trim().length).toBeGreaterThan(0);
    }
  });
  test("every text the code asks for exists, and every reason has both a why and a to-do", () => {
    const code = script.replace(table, "");
    const used = new Set<string>();
    for (const m of code.matchAll(/\b(?:say|fmt|t)\s+"?([a-z]+\.[a-z0-9]+(?:\.[a-z0-9]+)*)/g)) used.add(m[1] as string);
    for (const m of code.matchAll(/\bstop\s+\d+\s+(\w+)\s+([a-z]+\.[a-z]+)/g)) {
      used.add(`step.${m[1]}`);
      used.add(`${m[2]}.why`);
      used.add(`${m[2]}.todo`);
    }
    for (const m of code.matchAll(/\brow\s+(\w+)\s+(?:ok|warn|problem)\b/g)) used.add(`row.${m[1]}`);
    for (const id of ["mac", "git", "tools", "login", "repo", "app", "path", "check"]) used.add(`step.${id}`);
    for (const lvl of ["ok", "warn", "problem"]) used.add(`lvl.${lvl}`);
    const missing = [...used].filter((k) => !ko.has(k));
    expect(missing).toEqual([]);
    expect(used.size).toBeGreaterThan(100);
  });
  test("the step names are the ones of interface.md", () => {
    expect(ko.get("step.mac")).toBe("macOS 확인");
    expect(ko.get("step.tools")).toBe("gh와 Bun");
    expect(en.get("step.repo")).toBe("Private repository");
    expect(en.get("step.check")).toBe("Check and first setup");
  });
});

describe("the source of install.sh", () => {
  const codeLines = script.split("\n").filter((l) => !l.trim().startsWith("#"));
  const code = codeLines.join("\n");
  test("stays within bash 3.2: no arrays of names, no case changes, no mapfile, no [[ -v", () => {
    for (const banned of [/declare\s+-A/, /\bmapfile\b/, /\breadarray\b/, /\$\{[a-zA-Z_]+(,,|\^\^)\}/, /&>>/, /\|&/, /\bcoproc\b/, /\[\[\s+-v\b/, /\blocal\s+-n\b/]) expect(code).not.toMatch(banned);
    expect(script.startsWith("#!/bin/bash\n")).toBe(true);
  });
  test("never reads a token or asks for more rights, and runs nothing it downloaded except the pinned tools", () => {
    expect(code).not.toContain("auth token");
    expect(code).not.toMatch(/\bsudo\b/);
    expect(code).not.toMatch(/\|\s*(ba)?sh\b/);
    expect(code).not.toMatch(/\beval\b/);
    expect(code).not.toMatch(/push\s+(-f|--force)/);
    expect(code).not.toMatch(/--public\b/);
  });
  test("pins the versions and the SHA-256 values of the official release files that were compared by hand (D139)", () => {
    const value = (name: string): string => script.match(new RegExp(`^${name}="([^"]*)"`, "m"))?.[1] ?? "";
    expect(value("GH_VERSION")).toBe("2.108.0");
    expect(value("BUN_VERSION")).toBe("1.3.12");
    expect(value("GH_SHA256_ARM64")).toBe("1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509");
    expect(value("GH_SHA256_X64")).toBe("6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4");
    expect(value("BUN_SHA256_ARM64")).toBe("6c4bb87dd013ed1a8d6a16e357a3d094959fd5530b4d7061f7f3680c3c7cea1c");
    expect(value("BUN_SHA256_X64")).toBe("0f58c53a3e7947f1e626d2f8d285f97c14b7cadcca9c09ebafc0ae9d35b58c3d");
    expect(value("GH_URL_BASE")).toBe("https://github.com/cli/cli/releases/download/v${GH_VERSION}");
    expect(value("BUN_URL_BASE")).toBe("https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}");
  });
  test("the bun the repository's CI uses is the one pinned", () => {
    const ci = readdirSync(join(import.meta.dir, "..", ".github", "workflows")).map((f) => readFileSync(join(import.meta.dir, "..", ".github", "workflows", f), "utf8")).join("\n");
    const versions = [...ci.matchAll(/bun-version:\s*["']?([0-9.]+)/g)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set(["1.3.12"]));
  });
  macOnly("is run by the bash 3.2 of this Mac", () => {
    test("/bin/bash is 3.2", () => {
      expect(Bun.spawnSync(["/bin/bash", "--version"]).stdout.toString()).toContain("version 3.2");
      expect(Bun.spawnSync(["/bin/bash", "-n", INSTALL_SH]).exitCode).toBe(0);
    });
  });
});

// ---- the real computer, by stat only: names, sizes and modification times, never contents ----
const home = homedir();
const REAL_PLACES = [".zshrc", ".zprofile", ".zshenv", ".bash_profile", ".bashrc", ".profile", ".gitconfig", ".local/bin", ".local/state/keyref-install", "Library/LaunchAgents", ".config/gh", "Library/Application Support/keyref"];
function realFingerprint(): string {
  const lines: string[] = [];
  const walk = (path: string, depth: number): void => {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      lines.push(`${path} -`);
      return;
    }
    lines.push(`${path} ${st.isDirectory() ? "d" : st.size} ${Math.round(st.mtimeMs)}`);
    if (st.isDirectory() && depth < 3) for (const name of readdirSync(path).sort()) walk(join(path, name), depth + 1);
  };
  for (const place of REAL_PLACES) walk(join(home, place), 0);
  const repo = join(import.meta.dir, "..");
  lines.push(`HEAD ${Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim()}`);
  lines.push(`config ${lstatSync(join(repo, ".git")).isFile() ? "worktree" : Math.round(lstatSync(join(repo, ".git", "config")).mtimeMs)}`);
  return lines.join("\n");
}
macOnly("the real computer", () => {
  let before = "";
  beforeAll(() => {
    before = realFingerprint();
  });
  test("the tests above leave the real profile files, ~/.local, LaunchAgents, the gh login files and this repository as they were", () => {
    // the first test of this file that ran the script is long done: look now
    expect(realFingerprint()).toBe(before);
  });
  afterAll(() => {
    expect(realFingerprint()).toBe(before);
  });
});

// Verification, round 2: with no internet, step 4 and the check's login and repository rows say so, not "sign in again". It is looked
// at before any login window is opened.
macOnly("the words of a few rows (하 6, 7, 9)", () => {
  test("a repository the account cannot write to: the fix is to sign in with an account that can write, or to ask the owner", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.ctl("repo.alice_keyref-data", "PRIVATE READ");
      const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
      expect(ko.text).toContain("해결: 저장소 쓰기 권한이 있는 계정으로 로그인하거나 저장소 주인에게 쓰기 권한을 요청하세요");
      expect(en.text).toContain("Fix: Sign in with an account that can write to the repository, or ask the owner of the repository for write access");
      expect(ko.text + en.text).not.toContain("gh auth switch");
    });
  }, TIMEOUT_MS);

  test("the start-at-login entry is not loaded: the fix says to run only one of it and bun run install-app", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.unctl("launchctl.loaded");
      const [ko, en] = await Promise.all([sb.run(["--check", "--lang", "ko"]), sb.run(["--check", "--lang", "en"])]);
      expect(ko.text).toContain("com.keyref.daemon.plist (bun run install-app 과 둘 중 하나만 실행합니다)");
      expect(en.text).toContain("com.keyref.daemon.plist (run only one of this and bun run install-app)");
    });
  }, TIMEOUT_MS);

  test("a healthy computer: start at login is on, and the app is running", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      const en = await sb.run(["--check", "--lang", "en"]);
      expect(en.text).toContain("[ok] Start at login: on (com.keyref.daemon)");
      expect(en.text).toMatch(/\[ok\] App and screen: running\. Screen: http/);
    });
  }, TIMEOUT_MS);
});

macOnly("no internet is not a login problem", () => {
  test("offline with everything there: the install ends, opens no login window, and the check says no internet as warnings", async () => {
    for (const signedIn of [true, false]) {
      await withSandbox(async (sb) => {
        makeConnected(sb);
        if (!signedIn) sb.unctl("gh.account");
        sb.ctl("offline");
        const r = await sb.run(["--yes", "--lang", "ko"]);
        expectExit(r, 0);
        expect(r.text).toContain("[주의] GitHub 로그인: 인터넷에 연결되지 않아 로그인을 확인하지 못했습니다.");
        expect(sb.calls()).not.toContain("gh auth login");
      });
    }
  }, TIMEOUT_MS);

  test("--check offline: the login and repository rows say no internet, as warnings, with the command to look again", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.ctl("offline");
      const r = await sb.run(["--check", "--lang", "en"]);
      expect(r.text).toContain("[warn] GitHub login: Could not check the login because there is no internet connection.");
      expect(r.text).toContain("[warn] Repository: Could not check the repository because there is no internet connection.");
      expect(r.text).not.toContain("Not signed in to GitHub");
      expect(r.text).toContain("Fix: bash install.sh --check");
    });
  }, TIMEOUT_MS);

  test("online and signed out says so in its own words, as a warning: the data stays on this computer", async () => {
    await withSandbox(async (sb) => {
      makeConnected(sb);
      sb.unctl("gh.account");
      const r = await sb.run(["--check", "--lang", "en"]);
      expect(r.text).toContain("[warn] GitHub login: Not signed in to GitHub");
    });
  }, TIMEOUT_MS);
});
