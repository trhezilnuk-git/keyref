// install.sh (D139, design A): the whole install on a fake Mac (test/helpers/install-sandbox.ts): a fake HOME, a fake PATH with fake
// gh, git (a wrapper), curl, launchctl and xcode-select, and a copy of the script that is run by the bash 3.2 of macOS. Nothing here
// touches the real computer; test/install-script-check.test.ts compares the real HOME files before and after to prove it.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Sandbox, type RunResult, type SandboxOptions } from "./helpers/install-sandbox";

const macOnly = process.platform === "darwin" ? describe : describe.skip;
const TIMEOUT_MS = 60_000;
const SETUP_REQUIRED = "keyref 0.0.0-test\nstate: setup-required\nsync: synced\nweb: http://127.0.0.1:47653/\n";

async function withSandbox(options: SandboxOptions, body: (sb: Sandbox) => Promise<void>): Promise<void> {
  const sb = new Sandbox(options);
  try {
    await body(sb);
  } finally {
    await sb.cleanup();
  }
}
// a failed assertion shows what the script printed
function expectExit(r: RunResult, code: number): void {
  if (r.code !== code) throw new Error(`exit ${r.code}, wanted ${code}:\n${r.text}`);
}
const stepsDone = (text: string): number => (text.match(/^\[\d\/8\] .* … (됨|이미 됨|건너뜀|done|already done|skipped)/gm) ?? []).length;
// the computer of a user with nothing: git (from the Apple tools) only, no GitHub account, no repository
function newComputer(sb: Sandbox): void {
  sb.ctl("clt");
  sb.ctl("keyref.status", SETUP_REQUIRED);
}
// the data of a person who also keeps it on GitHub: the vault folder and its repository, which is not the one of the code
function connectData(sb: Sandbox): void {
  sb.seedRepo("alice/keyref-data", "PRIVATE", "ADMIN");
  mkdirSync(join(sb.dataDir, "vault"), { recursive: true });
  sb.gitIn(join(sb.dataDir, "vault"), ["init", "-q", "-b", "vault"]);
  sb.gitIn(join(sb.dataDir, "vault"), ["remote", "add", "origin", "https://github.com/alice/keyref-data.git"]);
}
// a fingerprint of everything below a folder: names, sizes, kinds, link targets and contents
function fingerprint(dir: string): string {
  const lines: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) lines.push(`${p} -> ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        lines.push(`${p}/`);
        walk(p);
      } else lines.push(`${p} ${st.size} ${Bun.hash(readFileSync(p))}`);
    }
  };
  walk(dir);
  return lines.join("\n");
}
const ghCalls = (sb: Sandbox): string[] => sb.calls().split("\n").filter((l) => l.startsWith("gh "));

macOnly("a new computer", () => {
  // AC-014-1: from the folder of a ZIP and from a clone of the public repository, whose address is the one of the code
  for (const zip of [true, false]) {
    test(`${zip ? "a ZIP folder" : "a cloned folder"}: installs in the 8 steps without a GitHub account, and the check finds 0 problems`, async () => {
      await withSandbox({ zip }, async (sb) => {
        newComputer(sb);
        if (!zip) sb.setOrigin("https://github.com/trhezilnuk-git/keyref.git");
        const gitconfig = readFileSync(join(sb.home, ".gitconfig"), "utf8");
        const r = await sb.run(["--yes", "--lang", "en"]);
        expectExit(r, 0);
        for (let n = 1; n <= 8; n++) expect(r.text).toContain(`[${n}/8]`);
        expect(stepsDone(r.text)).toBe(8);
        expect(r.text).toContain("[4/8] GitHub login … skipped");
        expect(r.text).toContain("[5/8] Private repository … skipped");
        expect(r.text).toContain("Guide section 7 (INSTALL.html)");
        expect(existsSync(join(sb.home, ".local", "bin", "gh"))).toBe(true);
        expect(existsSync(join(sb.home, ".local", "bin", "bun"))).toBe(true);
        expect(sb.calls()).toContain("bun run install-app");
        expect(sb.calls()).toContain("keyref setup");
        expect(r.text).toContain("Opening the first setup screen");
        // one marked PATH line in a new profile
        expect(sb.profile().split("\n").filter((l) => l.includes("# keyref-install"))).toHaveLength(1);
        // no login window, nothing on GitHub, no other copy of the code, no address for the data, no change of the git settings
        expect(ghCalls(sb).filter((l) => !/^gh (--version|auth status)$/.test(l))).toEqual([]);
        expect(readdirSync(sb.remoteDir)).toEqual([]);
        expect(existsSync(join(sb.home, "keyref"))).toBe(false);
        expect(existsSync(join(sb.dataDir, "remote.json"))).toBe(false);
        expect(existsSync(join(sb.dataDir, "vault"))).toBe(false);
        expect(existsSync(join(sb.repoDir, ".git"))).toBe(!zip);
        expect(readFileSync(join(sb.home, ".gitconfig"), "utf8")).toBe(gitconfig);
        // the temporary folder of the script is gone
        expect(readdirSync(join(sb.root, "tmp"))).toEqual([]);
        for (const [lang, said] of [["en", "Check result: 0 problem(s), 1 warning(s)"], ["ko", "점검 결과: 문제 0건, 주의 1건"]] as const) {
          const check = await sb.run(["--check", "--lang", lang]);
          expectExit(check, 0);
          expect(check.text).toContain(said); // the one warning: not set up yet
        }
      });
    }, TIMEOUT_MS);
  }

  test("speaks Korean when the Mac does, and the steps have the Korean names of the interface", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.ctl("lang", "ko-KR");
      const r = await sb.run(["--yes"]);
      expectExit(r, 0);
      expect(r.text).toContain("keyref 설치 (macOS)");
      for (const name of ["macOS 확인", "git", "gh와 Bun", "GitHub 로그인", "비공개 저장소", "앱 설치", "PATH 등록", "점검과 첫 설정"]) expect(r.text).toContain(name);
      expect(stepsDone(r.text)).toBe(8);
    });
  }, TIMEOUT_MS);

  test("downloads only from the two official release addresses, over https, and never asks for a token", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 0);
      const curls = sb.calls().split("\n").filter((l) => l.startsWith("curl "));
      const urls = curls.map((l) => l.split(" ").at(-1) as string);
      expect(urls.sort()).toEqual([`https://github.com/cli/cli/releases/download/v${sb.ghVersion}/gh_${sb.ghVersion}_macOS_arm64.zip`, `https://github.com/oven-sh/bun/releases/download/bun-v${sb.bunVersion}/bun-darwin-aarch64.zip`].sort());
      expect(sb.calls()).toContain("--proto =https");
      expect(sb.calls()).not.toContain("auth token");
      expect(r.text).not.toContain("a-token-was-asked-for");
    });
  }, TIMEOUT_MS);

  test("an Intel Mac gets the x64 files", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.ctl("uname.m", "x86_64");
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 0);
      expect(sb.calls()).toContain(`gh_${sb.ghVersion}_macOS_amd64.zip`);
      expect(sb.calls()).toContain("bun-darwin-x64.zip");
    });
  }, TIMEOUT_MS);

  test("shows what will change and asks once; no stops without any change, no answer stops too", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      const no = await sb.run(["--lang", "en"], { stdin: "n\n" });
      expectExit(no, 1);
      expect(no.text).toContain("What will change on this computer:");
      expect(no.text).toContain("Nothing was changed.");
      expect(existsSync(join(sb.home, ".local", "bin", "gh"))).toBe(false);
      expect(sb.calls()).toBe("");
      const eof = await sb.run(["--lang", "en"]);
      expectExit(eof, 1);
      expect(eof.text).toContain("run again with --yes");
      const yes = await sb.run(["--lang", "en"], { stdin: "y\n" });
      expectExit(yes, 0);
      expect(yes.text.match(/Continue\? \[y\/N\]/g)).toHaveLength(1);
      expect(yes.text.match(/\[y\/N\]/g)).toHaveLength(1);
    });
  }, TIMEOUT_MS);
});

macOnly("everything is there already, and a second run", () => {
  test("changes nothing, downloads nothing and does not ask", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      connectData(sb);
      const before = fingerprint(sb.home) + fingerprint(sb.remoteDir);
      const r = await sb.run(["--lang", "en"]);
      expectExit(r, 0);
      expect(r.text).not.toContain("Continue?");
      expect(sb.calls()).not.toContain("curl ");
      expect(sb.calls()).not.toContain("bun install");
      expect(sb.calls()).not.toContain("install-app");
      expect(sb.calls()).not.toContain("keyref setup");
      expect(r.text).toContain("This computer is already set up");
      expect(stepsDone(r.text)).toBe(8);
      expect(r.text.match(/already done/g)?.length).toBeGreaterThanOrEqual(6);
      expect(fingerprint(sb.home) + fingerprint(sb.remoteDir)).toBe(before);
    });
  }, TIMEOUT_MS);

  for (const zip of [true, false]) {
    test(`${zip ? "a ZIP folder" : "a cloned folder"}: a run after a finished install builds nothing again and keeps the one PATH line`, async () => {
      await withSandbox({ zip }, async (sb) => {
        newComputer(sb);
        expectExit(await sb.run(["--yes", "--lang", "en"]), 0);
        const second = await sb.run(["--yes", "--lang", "en"]);
        expectExit(second, 0);
        expect(second.text).not.toContain("What will change on this computer:");
        expect(second.text).toContain("[3/8] gh and Bun … already done");
        expect(second.text).toContain("[6/8] App install … already done");
        expect(second.text).toContain("[7/8] PATH setup … already done");
        expect(sb.calls().match(/bun run install-app/g)).toHaveLength(1);
        expect(sb.profile().match(/# keyref-install/g)).toHaveLength(1);
      });
    }, TIMEOUT_MS);
  }

  test("a new commit in the folder builds the app again", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      writeFileSync(join(sb.repoDir, "NOTES.txt"), "x");
      sb.gitIn(sb.repoDir, ["add", "-A"]);
      sb.gitIn(sb.repoDir, ["commit", "-q", "-m", "more"]);
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 0);
      expect(r.text).toContain("[6/8] App install … done");
      expect(sb.calls()).toContain("bun run install-app");
    });
  }, TIMEOUT_MS);

  test("keeps the profile and adds the PATH line after a backup when it is missing", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      writeFileSync(join(sb.home, ".zshrc"), "alias ll='ls -l'"); // no line break at the end
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 0);
      const names = readdirSync(sb.home).filter((n) => n.startsWith(".zshrc.keyref-backup-"));
      expect(names).toHaveLength(1);
      expect(readFileSync(join(sb.home, names[0] as string), "utf8")).toBe("alias ll='ls -l'");
      expect(sb.profile()).toBe(`alias ll='ls -l'\nexport PATH="$HOME/.local/bin:$PATH" # keyref-install\n`);
    });
  }, TIMEOUT_MS);

  test("a PATH line written by hand counts", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      writeFileSync(join(sb.home, ".zshrc"), 'export PATH="$PATH:$HOME/.local/bin"\n');
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 0);
      expect(r.text).toContain("[7/8] PATH setup … already done");
      expect(sb.profile()).toBe('export PATH="$PATH:$HOME/.local/bin"\n');
    });
  }, TIMEOUT_MS);
});

macOnly("an interruption at each step, then the same command again", () => {
  interface Cut {
    step: number;
    name: string;
    cut: (sb: Sandbox) => void;
    shows: string;
    repair: (sb: Sandbox) => void;
  }
  const cuts: Cut[] = [
    { step: 2, name: "git is missing and the Apple tools window opens", cut: (sb) => { sb.unctl("clt"); sb.removeTool("git"); }, shows: "command line tools", repair: (sb) => { sb.ctl("clt"); sb.installGit(); } },
    { step: 3, name: "the network is down", cut: (sb) => sb.ctl("offline"), shows: "internet connection", repair: (sb) => sb.unctl("offline") },
    { step: 6, name: "bun install fails", cut: (sb) => sb.ctl("bun.installfail"), shows: "bun install failed", repair: (sb) => sb.unctl("bun.installfail") },
    { step: 6, name: "the build fails", cut: (sb) => sb.ctl("bun.buildfail"), shows: "install-app", repair: (sb) => sb.unctl("bun.buildfail") },
    { step: 7, name: "the profile cannot be changed", cut: (sb) => mkdirSync(join(sb.home, ".zshrc")), shows: "Could not change", repair: (sb) => void Bun.spawnSync(["/bin/rmdir", join(sb.home, ".zshrc")]) },
  ];
  for (const c of cuts) {
    test(`step ${c.step}: ${c.name}`, async () => {
      await withSandbox({}, async (sb) => {
        newComputer(sb);
        c.cut(sb);
        const stopped = await sb.run(["--yes", "--lang", "en"]);
        expectExit(stopped, 1);
        expect(stopped.text).toMatch(new RegExp(`\\[${c.step}/8\\] .* … failed`));
        expect(stopped.text).toContain(c.shows);
        expect(stopped.text).toContain("run the same command again: bash install.sh");
        expect(stopped.text).not.toContain(`[${c.step + 1}/8]`);
        c.repair(sb);
        const again = await sb.run(["--yes", "--lang", "en"]);
        expectExit(again, 0);
        expect(stepsDone(again.text)).toBe(8);
      });
    }, TIMEOUT_MS);
  }

  test("an Apple tools window is opened once for a missing git", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.unctl("clt");
      sb.removeTool("git");
      const r = await sb.run(["--yes", "--lang", "en"]);
      expectExit(r, 1);
      expect(sb.calls().match(/xcode-select --install/g)).toHaveLength(1);
    });
  }, TIMEOUT_MS);
});
