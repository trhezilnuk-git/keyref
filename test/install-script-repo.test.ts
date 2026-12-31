// install.sh (D139): the places where it must stop or choose a way, on the fake Mac of test/helpers/install-sandbox.ts: a file that
// does not match its SHA-256, paths with spaces and Korean, and a computer the script does not support. Each failure must name the way
// out and change nothing wrong. And the two places it must keep apart: the folder of the code (a ZIP or a clone, whatever its address)
// and the data with its repository, which an install never touches.
import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
function expectExit(r: RunResult, code: number): void {
  if (r.code !== code) throw new Error(`exit ${r.code}, wanted ${code}:\n${r.text}`);
}
function newComputer(sb: Sandbox): void {
  sb.ctl("clt");
  sb.ctl("keyref.status", SETUP_REQUIRED);
}
const git = (args: string[]): string => Bun.spawnSync(["/usr/bin/env", "git", ...args]).stdout.toString().trim();
const localBin = (sb: Sandbox, name: string): string => join(sb.home, ".local", "bin", name);
const YES = ["--yes", "--lang", "en"];

macOnly("a downloaded file that is not what the script expects", () => {
  test("a hash that differs from the pinned one: the file is deleted, nothing is installed, the login is never reached", async () => {
    await withSandbox({ patchHashes: false }, async (sb) => {
      newComputer(sb);
      const r = await sb.run(YES);
      expectExit(r, 1);
      expect(r.text).toMatch(/\[3\/8\] .* … failed/);
      expect(r.text).toContain("does not match the value written in this script");
      expect(r.text).toContain("nothing was installed");
      expect(existsSync(localBin(sb, "gh"))).toBe(false);
      expect(existsSync(localBin(sb, "bun"))).toBe(false);
      expect(readdirSync(join(sb.root, "tmp"))).toEqual([]);
      expect(sb.calls()).not.toContain("gh auth");
    });
  }, TIMEOUT_MS);

  test("a file changed after the script learned its hash gives the same stop", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.tamperServed("bun-darwin-aarch64.zip");
      const r = await sb.run(YES);
      expectExit(r, 1);
      expect(r.text).toContain("The SHA-256 of the Bun release file does not match");
      expect(existsSync(localBin(sb, "bun"))).toBe(false);
    });
  }, TIMEOUT_MS);

  test("an archive without the expected file inside is refused even when its hash fits", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.replaceServedWithWrongEntry(`gh_${sb.ghVersion}_macOS_arm64.zip`, "GH_SHA256_ARM64");
      const r = await sb.run(YES);
      expectExit(r, 1);
      expect(r.text).toContain("The contents of the gh archive are not what was expected");
      expect(existsSync(localBin(sb, "gh"))).toBe(false);
    });
  }, TIMEOUT_MS);

  test("a file already at ~/.local/bin/gh that does not work is not overwritten", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      mkdirSync(join(sb.home, ".local", "bin"), { recursive: true });
      writeFileSync(localBin(sb, "gh"), "#!/bin/sh\nexit 1\n");
      chmodSync(localBin(sb, "gh"), 0o755);
      const r = await sb.run(YES);
      expectExit(r, 1);
      expect(r.text).toContain("already exists");
      expect(readFileSync(localBin(sb, "gh"), "utf8")).toBe("#!/bin/sh\nexit 1\n");
      expect(sb.calls()).not.toContain("curl ");
    });
  }, TIMEOUT_MS);

  test("a Bun at ~/.local/bin that is too old is not replaced, and says how to go on", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.installTool("gh");
      mkdirSync(join(sb.home, ".local", "bin"), { recursive: true });
      writeFileSync(localBin(sb, "bun"), "#!/bin/sh\necho 1.0.0\n");
      chmodSync(localBin(sb, "bun"), 0o755);
      const r = await sb.run(YES);
      expectExit(r, 1);
      expect(r.text).toContain("is older than the required");
      expect(r.text).toContain("upgrade");
      expect(readFileSync(localBin(sb, "bun"), "utf8")).toBe("#!/bin/sh\necho 1.0.0\n");
    });
  }, TIMEOUT_MS);

  test("an old Bun elsewhere on PATH is left alone and the pinned one is downloaded next to it", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.installTool("gh");
      writeFileSync(join(sb.binDir, "bun"), "#!/bin/sh\necho 1.0.0\n");
      chmodSync(join(sb.binDir, "bun"), 0o755);
      const r = await sb.run(YES);
      expectExit(r, 0);
      expect(existsSync(localBin(sb, "bun"))).toBe(true);
      expect(readFileSync(join(sb.binDir, "bun"), "utf8")).toBe("#!/bin/sh\necho 1.0.0\n");
    });
  }, TIMEOUT_MS);
});

const stateOf = (sb: Sandbox): string => readFileSync(join(sb.home, ".local", "state", "keyref-install", "app"), "utf8").trim();
const builds = (sb: Sandbox): number => (sb.calls().match(/^bun run install-app$/gm) ?? []).length;
// every file below a folder with its content, .git included
function contents(dir: string): string {
  return (readdirSync(dir, { recursive: true }) as string[])
    .sort()
    .map((f) => join(dir, f))
    .map((f) => (lstatSync(f).isFile() ? `${f} ${Bun.hash(readFileSync(f))}` : f))
    .join("\n");
}

macOnly("the GitHub login is a choice", () => {
  test("not signed in: no login window, the install ends, and the step says it is a choice", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.setLoginAs("alice"); // a login window would succeed: it must not be opened all the same
      const [en, ko] = [await sb.run(YES), await sb.run(["--yes", "--lang", "ko"])];
      expectExit(en, 0);
      expectExit(ko, 0);
      expect(en.text).toContain("[4/8] GitHub login … skipped (optional:");
      expect(ko.text).toContain("[4/8] GitHub 로그인 … 건너뜀 (선택입니다.");
      expect(sb.calls()).not.toContain("auth login");
      expect(sb.calls()).not.toContain("auth token");
    });
  }, TIMEOUT_MS);

  test("signed in: the account is shown, and the git settings are left alone (the app hands git its own login)", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      sb.setAccount("alice");
      const r = await sb.run(YES);
      expectExit(r, 0);
      expect(r.text).toContain("[4/8] GitHub login … already done (account alice)");
      expect(sb.calls()).not.toContain("auth login");
      expect(sb.calls()).not.toContain("setup-git");
      expect(readFileSync(join(sb.home, ".gitconfig"), "utf8")).toBe("");
    });
  }, TIMEOUT_MS);
});

macOnly("the address of the code is not read", () => {
  const token = `t${Math.random().toString(36).slice(2, 12)}Z${Math.random().toString(36).slice(2, 8)}`; // a fake value made now
  const origins: [string, string][] = [
    ["the public repository of keyref", "https://github.com/trhezilnuk-git/keyref.git"],
    ["another account's repository", "https://github.com/bob/keyref.git"],
    ["a place that is not GitHub", "https://example.invalid/x/keyref.git"],
    ["an address with a login in it", `https://alice:${token}@github.com/alice/keyref.git`],
  ];
  for (const [name, url] of origins) {
    test(`${name}: signed in or not, the install ends, nothing goes to GitHub, the address stays and is not the one of the data`, async () => {
      await withSandbox({}, async (sb) => {
        newComputer(sb);
        sb.setOrigin(url);
        for (const signedIn of [false, true]) {
          if (signedIn) sb.setAccount("alice");
          const r = await sb.run(YES);
          expectExit(r, 0);
          const check = await sb.run(["--check", "--lang", "en"]);
          expectExit(check, 0);
          expect(check.text).toContain("[ok] Repository: not used (optional");
          for (const part of [token, token.slice(0, 6), "bob/", "example.invalid"]) expect(r.text + check.text).not.toContain(part);
        }
        expect(sb.calls()).not.toMatch(/^gh repo/m);
        expect(readdirSync(sb.remoteDir)).toEqual([]);
        expect(git(["-C", sb.repoDir, "config", "remote.origin.url"])).toBe(url);
        expect(existsSync(join(sb.dataDir, "remote.json"))).toBe(false);
        expect(existsSync(join(sb.dataDir, "vault"))).toBe(false);
      });
    }, TIMEOUT_MS);
  }
});

macOnly("a folder from a ZIP download (no .git)", () => {
  // the same code in another folder, as a second download gives it; change: what the new version has
  const download = (sb: Sandbox, name: string, change?: string): string => {
    const dir = join(sb.root, name);
    cpSync(sb.repoDir, dir, { recursive: true });
    if (change !== undefined) writeFileSync(join(dir, "src", "index.ts"), change);
    return join(dir, "install.sh");
  };

  test("the app is built from the ZIP folder, and still answers when that folder is gone", async () => {
    await withSandbox({ zip: true }, async (sb) => {
      newComputer(sb);
      expectExit(await sb.run(YES), 0);
      expect(stateOf(sb).startsWith(`${realpathSync(sb.repoDir)}|`)).toBe(true);
      const other = download(sb, "again");
      rmSync(sb.repoDir, { recursive: true, force: true });
      const check = await sb.run(["--check", "--lang", "en"], { script: other });
      expectExit(check, 0);
      expect(check.text).toContain("[ok] Program file and signature");
      expect(check.text).toMatch(/\[ok\] App and screen: running/);
      // a folder the app was not built from has no packages yet: only the whole install repairs the program there
      sb.ctl("codesign.bad");
      const broken = await sb.run(["--check", "--lang", "en"], { script: other });
      expectExit(broken, 1);
      expect(broken.text).toContain("Fix: bash install.sh\n");
      expect(broken.text).not.toContain("bun run install-app");
    });
  }, TIMEOUT_MS);

  test("a new ZIP is a new version: built again, in a new folder and in a folder of the same name", async () => {
    await withSandbox({ zip: true }, async (sb) => {
      newComputer(sb);
      expectExit(await sb.run(YES), 0);
      expect(builds(sb)).toBe(1);
      const first = stateOf(sb);
      const elsewhere = await sb.run(YES, { script: download(sb, "keyref-main 2", "export const v = 2;\n") });
      expectExit(elsewhere, 0);
      expect(elsewhere.text).toContain("[6/8] App install … done");
      expect(builds(sb)).toBe(2);
      // the old folder goes to the Trash and the new one takes its name (guide section 9)
      writeFileSync(join(sb.repoDir, "src", "index.ts"), "export const v = 3;\n");
      const samePlace = await sb.run(YES);
      expectExit(samePlace, 0);
      expect(samePlace.text).toContain("[6/8] App install … done");
      expect(builds(sb)).toBe(3);
      expect(stateOf(sb)).not.toBe(first);
    });
  }, TIMEOUT_MS);

  test("a ZIP folder inside somebody's git repository (a HOME kept in git): the new version is still seen", async () => {
    await withSandbox({ zip: true }, async (sb) => {
      newComputer(sb);
      sb.gitIn(sb.root, ["init", "-q", "-b", "main"]);
      sb.gitIn(sb.root, ["commit", "-q", "--allow-empty", "-m", "dotfiles"]);
      expectExit(await sb.run(YES), 0);
      writeFileSync(join(sb.repoDir, "src", "index.ts"), "export const v = 2;\n");
      expectExit(await sb.run(YES), 0);
      expect(builds(sb)).toBe(2);
    });
  }, TIMEOUT_MS);

  test("a cloned folder built with a changed file is built again once the file is back", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      const file = join(sb.repoDir, "src", "index.ts");
      const original = readFileSync(file, "utf8");
      writeFileSync(file, "export const mine = 1;\n");
      expectExit(await sb.run(YES), 0);
      writeFileSync(file, original);
      expectExit(await sb.run(YES), 0);
      expect(builds(sb)).toBe(2);
    });
  }, TIMEOUT_MS);

  test("a ~/keyref of any kind is left alone", async () => {
    await withSandbox({ zip: true }, async (sb) => {
      newComputer(sb);
      mkdirSync(join(sb.home, "keyref"));
      writeFileSync(join(sb.home, "keyref", "mine.txt"), "mine");
      expectExit(await sb.run(YES), 0);
      expect(readdirSync(join(sb.home, "keyref"))).toEqual(["mine.txt"]);
    });
  }, TIMEOUT_MS);
});

// D170: the repository was renamed to keyref-data, so on such a Mac the old app folder ~/keyref and the vault folder have the same address
macOnly("a person who already uses keyref: ~/keyref and the vault both point to <account>/keyref-data", () => {
  const ADDRESS = "https://github.com/alice/keyref-data.git";
  const oldUser = (sb: Sandbox): void => {
    sb.makeHealthy();
    sb.seedRepo("alice/keyref-data", "PRIVATE", "ADMIN");
    const appDir = join(sb.home, "keyref");
    const vault = join(sb.dataDir, "vault");
    mkdirSync(join(vault, "records"), { recursive: true });
    writeFileSync(join(vault, "records", "a.json"), '{"locked":"a fake record"}\n');
    writeFileSync(join(sb.dataDir, "device.json"), '{"fake":"device"}\n');
    cpSync(join(sb.repoDir, "src"), join(appDir, "src"), { recursive: true });
    for (const dir of [appDir, vault]) {
      sb.gitIn(dir, ["init", "-q", "-b", "main"]);
      sb.gitIn(dir, ["add", "-A"]);
      sb.gitIn(dir, ["commit", "-q", "-m", "old"]);
      sb.gitIn(dir, ["remote", "add", "origin", ADDRESS]);
    }
    writeFileSync(join(sb.home, ".local", "state", "keyref-install", "app"), `${appDir}|${git(["-C", appDir, "rev-parse", "HEAD"])}\n`);
  };
  for (const zip of [true, false]) {
    for (const signedIn of [true, false]) {
      test(`${zip ? "a new ZIP" : "a new clone"}, ${signedIn ? "signed in" : "signed out"}: the app is new, the data files, the data address, ~/keyref and GitHub are as they were`, async () => {
        await withSandbox({ zip }, async (sb) => {
          if (zip) sb.gitIn(sb.repoDir, ["init", "-q"]); // makeHealthy sets the address of the code folder
          oldUser(sb);
          if (zip) rmSync(join(sb.repoDir, ".git"), { recursive: true });
          if (!signedIn) sb.unctl("gh.account");
          const data = (): string => [contents(join(sb.dataDir, "vault")), readFileSync(join(sb.dataDir, "device.json"), "utf8"), contents(join(sb.home, "keyref")), contents(sb.remoteDir)].join("\n");
          const before = data();
          const names = readdirSync(sb.dataDir).sort();
          const r = await sb.run(YES);
          expectExit(r, 0);
          expect(r.text).toContain("[5/8] Private repository … already done (alice/keyref-data)");
          expect(r.text).toContain("[6/8] App install … done");
          expect(builds(sb)).toBe(1);
          expect(stateOf(sb).startsWith(`${realpathSync(sb.repoDir)}|`)).toBe(true);
          expect(data()).toBe(before);
          expect(readdirSync(sb.dataDir).sort()).toEqual(names);
          expect(git(["-C", join(sb.dataDir, "vault"), "config", "remote.origin.url"])).toBe(ADDRESS);
          expect(sb.calls()).not.toMatch(/gh (repo (create|clone|edit)|auth (login|setup-git))/);
          const check = await sb.run(["--check", "--lang", "en"]);
          expectExit(check, 0);
          expect(check.text).toContain(signedIn ? "[ok] Repository: alice/keyref-data, private, writable" : "[warn] Repository: Could not check the repository because you are not signed in.");
        });
      }, TIMEOUT_MS);
    }
  }
});

macOnly("paths with spaces and Korean", () => {
  test("a HOME and a code folder with spaces and Korean letters install completely", async () => {
    await withSandbox({ homeName: "내 폴더 home", repoName: "키레프 src" }, async (sb) => {
      newComputer(sb);
      const r = await sb.run(YES);
      expectExit(r, 0);
      expect(existsSync(localBin(sb, "gh"))).toBe(true);
      expect(sb.profile()).toContain("# keyref-install");
      const again = await sb.run(YES);
      expectExit(again, 0);
      expect(again.text).toContain("[6/8] App install … already done");
    });
  }, TIMEOUT_MS);

  test("a ZIP folder with spaces and Korean letters installs in such a HOME, and a second run builds nothing", async () => {
    await withSandbox({ homeName: "한글 home dir", repoName: "keyref 다운로드", zip: true }, async (sb) => {
      newComputer(sb);
      expectExit(await sb.run(YES), 0);
      const again = await sb.run(YES);
      expectExit(again, 0);
      expect(again.text).toContain("[6/8] App install … already done");
    });
  }, TIMEOUT_MS);
});

macOnly("a computer the script does not support", () => {
  const cases: Array<[string, (sb: Sandbox) => void, string]> = [
    ["not macOS", (sb) => sb.ctl("uname.s", "Linux"), "for macOS only"],
    ["a macOS that is too old", (sb) => sb.ctl("macos", "12.7"), "is too old"],
    ["a chip it does not know", (sb) => sb.ctl("uname.m", "i386"), "This chip is not supported: i386"],
    ["too little disk space", (sb) => sb.ctl("df.kb", "1000"), "MB of disk space is free"],
    ["a folder that is not the keyref code", (sb) => writeFileSync(join(sb.repoDir, "package.json"), '{"name":"other"}'), "is not the keyref code"],
  ];
  for (const [name, cut, shows] of cases) {
    test(`${name}: stops in step 1 before anything is changed`, async () => {
      await withSandbox({}, async (sb) => {
        newComputer(sb);
        cut(sb);
        const r = await sb.run(YES);
        expectExit(r, 1);
        expect(r.text).toMatch(/\[1\/8\] .* … failed/);
        expect(r.text).toContain(shows);
        expect(sb.calls()).toBe("");
        expect(existsSync(join(sb.home, ".local"))).toBe(false);
      });
    }, TIMEOUT_MS);
  }
});
