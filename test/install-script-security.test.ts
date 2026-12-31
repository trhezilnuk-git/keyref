// install.sh, the findings of the security review (D139 round 2), on the fake Mac of test/helpers/install-sandbox.ts. The probe cases of that review are here:
// nothing goes up at all (I1, U1, R1 and H1 were about an upload the script no longer has); I2 an archive is unpacked inside the temp
// folder and a planted link is never followed; I3 text from a repository or a remote is printed without control characters;
// I4 the tools of macOS are called by absolute path, so a look-alike earlier on PATH is never run; I5 the copy of a shell
// profile is readable by the owner only.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INSTALL_SH, Sandbox, systemToolLines, type RunResult, type SandboxOptions } from "./helpers/install-sandbox";

const macOnly = process.platform === "darwin" ? describe : describe.skip;
const TIMEOUT_MS = 90_000;
const SETUP_REQUIRED = "keyref 0.0.0-test\nstate: setup-required\nsync: synced\nweb: http://127.0.0.1:47653/\n";
const YES = ["--yes", "--lang", "en"];
const script = readFileSync(INSTALL_SH, "utf8");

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
// the vault folder of a person who also keeps the data on GitHub
function dataAddress(sb: Sandbox, url: string): string {
  const vault = join(sb.dataDir, "vault");
  mkdirSync(vault, { recursive: true });
  sb.gitIn(vault, ["init", "-q"]);
  sb.gitIn(vault, ["config", "remote.origin.url", url]);
  return vault;
}

describe("nothing of the folder goes to GitHub and nothing comes from there but the two pinned tools", () => {
  test("install.sh has no git or gh command that sends, fetches, clones, creates or signs in", () => {
    const code = script.slice(script.indexOf("\nMSGS\n")).split("\n").filter((l) => !l.trimStart().startsWith("#"));
    expect(code.length).toBeGreaterThan(300);
    for (const banned of [/\bgit\b.*\b(push|fetch|pull|clone|ls-remote|submodule|commit)\b/, /\bgit\b.*\bremote (add|set-url|remove)\b/, /\bgit\b.*--global/, /\bgh repo (?!view\b)/, /\bgh auth (?!status\b)/, /\bgh api (?!user\b)/]) {
      expect([String(banned), code.filter((l) => banned.test(l))]).toEqual([String(banned), []]);
    }
  });

  macOnly("on the fake Mac", () => {
    test("a folder with keys and notes, an own empty private repository, and a login: the repository stays empty and gh is only asked", async () => {
      for (const zip of [true, false]) {
        await withSandbox({ zip }, async (sb) => {
          newComputer(sb);
          sb.setAccount("alice");
          for (const slug of ["alice/keyref", "alice/keyref-data"]) sb.seedRepo(slug, "PRIVATE", "ADMIN", false);
          for (const f of [".env", "notes-private.txt", "src/cert.pem"]) writeFileSync(join(sb.repoDir, f), "KEYREF_TOKEN=a-fake-value-for-this-test\n");
          if (!zip) sb.setOrigin("https://github.com/alice/keyref.git");
          dataAddress(sb, "https://github.com/alice/keyref-data.git");
          expectExit(await sb.run(YES), 0);
          for (const slug of ["alice/keyref", "alice/keyref-data"]) expect(git(["--git-dir", join(sb.remoteDir, `${slug}.git`), "for-each-ref"])).toBe("");
          const asked = sb.calls().split("\n").filter((l) => l.startsWith("gh ")).filter((l) => !/^gh (--version$|auth status$|api user |repo view alice\/keyref-data )/.test(l));
          expect(asked).toEqual([]);
        });
      }
    }, TIMEOUT_MS * 2);
  });
});

macOnly("I2: unpacking stays inside the temp folder and never follows a link", () => {
  test("a ~/.local/bin/gh.part link that points to a file leaves that file alone, and gh is installed", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      const victim = join(sb.home, "victim.txt");
      writeFileSync(victim, "original\n");
      mkdirSync(join(sb.home, ".local", "bin"), { recursive: true });
      symlinkSync(victim, join(sb.home, ".local", "bin", "gh.part"));
      const r = await sb.run(YES);
      expectExit(r, 0);
      expect(readFileSync(victim, "utf8")).toBe("original\n");
      expect(statSync(victim).mode & 0o111).toBe(0);
      expect(existsSync(join(sb.home, ".local", "bin", "gh"))).toBe(true);
      expect(lstatSync(join(sb.home, ".local", "bin", "gh")).isSymbolicLink()).toBe(false);
    });
  }, TIMEOUT_MS);

  test("a dangling link at ~/.local/bin/gh is not written through: the script stops", async () => {
    await withSandbox({}, async (sb) => {
      newComputer(sb);
      const target = join(sb.home, "not-there.txt");
      mkdirSync(join(sb.home, ".local", "bin"), { recursive: true });
      symlinkSync(target, join(sb.home, ".local", "bin", "gh"));
      const r = await sb.run(YES);
      expectExit(r, 1);
      expect(r.text).toContain("already exists");
      expect(existsSync(target)).toBe(false);
    });
  }, TIMEOUT_MS);
});

macOnly("I3, U2, T1: text that comes from a setting or a person is printed without control characters and without a login", () => {
  test("a data address with an escape sequence and a C1 character is shown clean, and Korean stays readable", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      dataAddress(sb, "https://github.com/alice/a\u001b]0;PWNED\u0007b한글\u009b[31m\u0085");
      for (const args of [YES, ["--check", "--lang", "en"]]) {
        const r = await sb.run(args);
        expect(r.text).toContain("alice/a]0;PWNEDb한글[31m");
        expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(r.text)).toBe(false);
      }
    });
  }, TIMEOUT_MS);

  test("a login in an address is never printed: a data address, and an address given as an option; an ssh name stays readable", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      const token = `ghp_${crypto.randomUUID().replace(/-/g, "")}`;
      dataAddress(sb, `https://alice:${token}@github.com/alice/keyref-data.git`);
      const runs = [await sb.run(YES), await sb.run(["--check", "--lang", "ko"]), await sb.run([`https://x:${token}@github.com/a/b`, "--lang", "en"]), await sb.run([`https://${token}@github.com/a/b`, "--lang", "en"])];
      for (const r of runs) expect(r.text).not.toContain(token);
      for (const r of runs.slice(2)) expect(r.text).toContain("Unknown option: https://***@github.com/a/b");
      expect((await sb.run(["ssh://git@github.com/a/b", "--lang", "en"])).text).toContain("Unknown option: ssh://git@github.com/a/b");
    });
  }, TIMEOUT_MS);
});

macOnly("I4: the tools of macOS are called by absolute path", () => {
  test("every one-line tool function points to a file that exists on this Mac", () => {
    const lines = systemToolLines(script);
    expect(lines.length).toBeGreaterThan(25);
    for (const [name, path] of lines) {
      expect(path.endsWith(`/${name}`)).toBe(true);
      expect([`/bin/${name}`, `/usr/bin/${name}`, `/usr/sbin/${name}`, `/sbin/${name}`]).toContain(path);
      expect(existsSync(path)).toBe(true);
    }
    for (const must of ["curl", "shasum", "unzip", "awk", "sed", "tr", "launchctl", "codesign", "xcode-select"]) expect(lines.map(([n]) => n)).toContain(must);
  });

  // A git hook, or a person's shell, can leave variables that point git at another repository.
  test.each([true, false])("git variables of the caller do not reach another repository or change which code is seen (ZIP folder: %p)", async (zip) => {
    await withSandbox({ zip }, async (sb) => {
      newComputer(sb);
      const other = join(sb.home, "other");
      mkdirSync(other);
      sb.gitIn(other, ["init", "-q"]);
      writeFileSync(join(other, "f"), "1");
      sb.gitIn(other, ["add", "f"]);
      sb.gitIn(other, ["commit", "-q", "-m", "other"]);
      const all = (): Record<string, string> =>
        Object.fromEntries(
          readdirSync(other, { recursive: true, encoding: "utf8" })
            .filter((path) => statSync(join(other, path)).isFile())
            .map((path) => [path, readFileSync(join(other, path)).toString("base64")]),
        );
      const before = all();
      const state = join(sb.home, ".local", "state", "keyref-install", "app");
      expectExit(await sb.run(YES), 0);
      const built = readFileSync(state, "utf8");
      const dir = join(other, ".git");
      const cases: Record<string, string>[] = [
        { GIT_DIR: dir },
        { GIT_INDEX_FILE: join(dir, "index") },
        { GIT_OBJECT_DIRECTORY: join(dir, "objects") },
        { GIT_WORK_TREE: other },
        { GIT_DIR: dir, GIT_WORK_TREE: other, GIT_INDEX_FILE: join(dir, "index") },
      ];
      for (const env of cases) {
        const again = await sb.run(YES, { env });
        expectExit(again, 0);
        expect(again.text).toContain("[6/8] App install … already done");
        expect(readFileSync(state, "utf8")).toBe(built);
        expect(all()).toEqual(before);
      }
    });
  }, TIMEOUT_MS);

  test("a shasum, unzip and grep placed first on PATH are never run", async () => {
    await withSandbox({ keepRealTools: ["shasum", "unzip", "grep"] }, async (sb) => {
      newComputer(sb);
      const r = await sb.run(YES);
      expectExit(r, 0);
      expect(sb.calls()).not.toContain("POISON");
    });
  }, TIMEOUT_MS);

  test("the script has no switch that lets an environment variable change which tool is used", () => {
    const code = script.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/\$\{?(CURL|SHASUM|UNZIP|KEYREF_INSTALL_(CURL|SHASUM|UNZIP|TOOLS?|BIN))\b/);
  });
});

macOnly("I5: the copy of a shell profile is private", () => {
  test("a profile of 644 gets a copy of 600 with the same content", async () => {
    await withSandbox({}, async (sb) => {
      sb.makeHealthy();
      const profile = join(sb.home, ".zshrc");
      writeFileSync(profile, "export SECRET_THING=fake-value\n");
      Bun.spawnSync(["/bin/chmod", "644", profile]);
      const r = await sb.run(YES);
      expectExit(r, 0);
      const names = Bun.spawnSync(["/bin/ls", "-A", sb.home]).stdout.toString().split("\n").filter((n) => n.startsWith(".zshrc.keyref-backup-"));
      expect(names).toHaveLength(1);
      const backup = join(sb.home, names[0] as string);
      expect(statSync(backup).mode & 0o777).toBe(0o600);
      expect(readFileSync(backup, "utf8")).toBe("export SECRET_THING=fake-value\n");
      expect(statSync(profile).mode & 0o777).toBe(0o644);
    });
  }, TIMEOUT_MS);

  test("a profile of 600 and one of 400 get a copy that is not wider", async () => {
    for (const mode of ["600", "400"]) {
      await withSandbox({}, async (sb) => {
        sb.makeHealthy();
        const profile = join(sb.home, ".zshrc");
        writeFileSync(profile, "alias a=b\n");
        Bun.spawnSync(["/bin/chmod", mode, profile]);
        // a 400 file cannot be appended to: the script must say so instead of widening anything
        const r = await sb.run(YES);
        const names = Bun.spawnSync(["/bin/ls", "-A", sb.home]).stdout.toString().split("\n").filter((n) => n.startsWith(".zshrc.keyref-backup-"));
        for (const n of names) expect(statSync(join(sb.home, n)).mode & 0o077).toBe(0);
        expect(statSync(profile).mode & 0o777).toBe(Number.parseInt(mode, 8));
        if (mode === "600") expectExit(r, 0);
      });
    }
  }, TIMEOUT_MS * 2);
});
