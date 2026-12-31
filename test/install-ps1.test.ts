// install.ps1 read as a file: what can be checked without Windows. scripts/ci-install-ps1.ts runs it for real on the Windows CI.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { gitsIn, quietSnapshot, systemPath, windowEnv, withoutFolders } from "../scripts/ci-install-ps1";
import { defaultToolDirs } from "../src/git-tools";
import { windowsAutostartCommand } from "../src/platform";
import { HERE_ONLY } from "../src/state-files";

const ROOT = join(import.meta.dir, "..");
const bytes = readFileSync(join(ROOT, "install.ps1"));
const script = bytes.toString("utf8").replace(/^\uFEFF/, "");
const mac = readFileSync(join(ROOT, "install.sh"), "utf8");
const [head, tableText, code] = script.split(/^\$MessageTable = @'\n|\n'@\n/m) as [string, string, string];
const table = new Map(tableText.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
const macTable = new Map([...mac.matchAll(/^([a-z.]+\.(?:ko|en))=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
const names = [...new Set([...table.keys()].map((key) => key.replace(/\.(ko|en)$/, "")))];
// the program without its comments and without the words it prints
const program = `${head}\n${code}`.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

describe("the file", () => {
  test("starts with the UTF-8 mark that PowerShell 5.1 needs for Korean, and has no other one", () => {
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(script).not.toContain("\uFEFF");
  });
  test("uses nothing that only PowerShell 7 knows: &&, ||, ??, ?. and a ? b : c", () => {
    expect(program.split("\n").filter((line) => /&&|\|\||\?\?|\?\.|\s\?\s.*\s:\s/.test(line))).toEqual([]);
  });
});

describe("the words", () => {
  test("every message is in both languages with the same places to fill", () => {
    for (const name of names) {
      const [ko, en] = ["ko", "en"].map((lang) => table.get(`${name}.${lang}`)?.match(/%s/g)?.length ?? (table.has(`${name}.${lang}`) ? 0 : null));
      expect([name, ko]).toEqual([name, en as number]);
      expect([name, ko === null]).toEqual([name, false]);
    }
  });
  test("a message with the name of one of install.sh has its words", () => {
    const shared = names.filter((name) => macTable.has(`${name}.en`) && name !== "title.install");
    expect(shared.length).toBeGreaterThan(50);
    for (const name of shared) for (const lang of ["ko", "en"]) expect([name, table.get(`${name}.${lang}`)]).toEqual([name, macTable.get(`${name}.${lang}`)]);
  });
  test("every message the program asks for exists and gets as many values as it has places, and none is left over", () => {
    const calls = [...program.matchAll(/\(T '([a-z.]+)'((?: (?:'[^']*'|\$[A-Za-z.]+))*)\)|\bT '([a-z.]+)'/g)].map((m) => ({ name: (m[1] ?? m[3])!, values: m[1] === undefined ? null : (m[2]!.match(/ /g)?.length ?? 0) }));
    expect(calls.length).toBeGreaterThan(60);
    for (const { name, values } of calls) {
      expect([name, table.has(`${name}.en`)]).toEqual([name, true]);
      if (values !== null) expect([name, values]).toEqual([name, table.get(`${name}.en`)!.match(/%s/g)?.length ?? 0]);
    }
    const steps = [...program.matchAll(/(?:Write|Stop)-Step \d '([a-z]+)'/g)].map((m) => `step.${m[1]}`);
    const rows = [...program.matchAll(/Write-Row '([a-z]+)'/g)].map((m) => `row.${m[1]}`);
    const used = new Set([...calls.map((c) => c.name), ...steps, ...rows, ...["done", "already", "failed", "working"].map((r) => `res.${r}`), ...["ok", "warn", "problem"].map((l) => `lvl.${l}`)]);
    expect(names.filter((name) => !used.has(name))).toEqual([]);
    for (const name of [...steps, ...rows]) expect([name, table.has(`${name}.ko`)]).toEqual([name, true]);
  });
  test("the steps are numbered 1 to the total", () => {
    const numbers = new Set([...program.matchAll(/(?:Write|Stop)-Step (\d) '/g)].map((m) => Number(m[1])));
    expect([...numbers].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(program).toContain("$Steps = 5\n");
  });
});

describe("what it does to the computer", () => {
  test("downloads only the two pinned official files, and checks the SHA-256 before it unpacks", () => {
    const urls = [...program.matchAll(/https?:\/\/[^\s"')]+/g)].map((m) => m[0]);
    expect(urls).toEqual([
      "https://github.com/oven-sh/bun/releases/download/bun-v$BunVersion/bun-windows-x64-baseline.zip",
      "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-$GitVersion-64-bit.zip",
    ]);
    expect(program.match(/Sha256 = '[0-9a-f]{64}'/g)).toHaveLength(2);
    expect(program.match(/Invoke-WebRequest/g)).toHaveLength(1);
    const order = ["Invoke-WebRequest", "Get-FileHash", "ExtractToDirectory"].map((word) => program.indexOf(word));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(program).toContain(`$BunVersion = '${/^BUN_VERSION="(.+)"$/m.exec(mac)![1]}'`);
  });
  test("changes no setting of Windows, asks for no administrator, and never touches a repository or a token", () => {
    expect(program).not.toMatch(/Set-ExecutionPolicy|RunAs|Unblock-File|Set-MpPreference|Invoke-Expression|\biex\b|auth token|auth login|repo create|git[^\n]* (?:push|clone|fetch|pull)\b/i);
    expect(program.split("\n").filter((line) => line.includes("HKLM:")).every((line) => line.includes("Get-ItemProperty"))).toBe(true);
    // install-app writes the user PATH and autostart (src/install.ts, src/platform.ts): one rule for each, so this file writes neither
    expect(program).not.toMatch(/\.SetValue\(|Set-ItemProperty|New-ItemProperty|reg add|SetEnvironmentVariable/);
    expect(program).toContain("'DoNotExpandEnvironmentNames'");
  });
  test("puts git where keyref looks for it, and reads the autostart entry and the sync line as keyref writes them", () => {
    const dirs = defaultToolDirs("win32", { LOCALAPPDATA: "C:\\L" });
    expect(program).toContain("$GitDir = Join-Path $env:LOCALAPPDATA 'Programs\\Git'");
    expect(program).toContain("$GitExe = Join-Path $GitDir 'cmd\\git.exe'");
    expect(dirs).toContain(win32.join("C:\\L", "Programs\\Git", "cmd"));
    // the same places in the same order, after PATH: a git that keyref will use is not downloaded again
    const places = defaultToolDirs("win32", { ProgramFiles: "$env:ProgramFiles", "ProgramFiles(x86)": "${env:ProgramFiles(x86)}", LOCALAPPDATA: "$env:LOCALAPPDATA" }).filter((d) => d.endsWith("\\Git\\cmd"));
    expect(places.map((d) => d.split("\\")[0])).toEqual(["$env:ProgramFiles", "${env:ProgramFiles(x86)}", "$env:LOCALAPPDATA"]);
    const find = /function Find-Git \{([\s\S]*?)\n\}/.exec(program)![1]!;
    const order = ["Get-OnPath 'git.exe'", "$env:ProgramFiles", "${env:ProgramFiles(x86)}", "$GitExe"].map((word) => find.indexOf(word));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(find).toContain("'Git\\cmd\\git.exe'");
    expect(windowsAutostartCommand("X")).toBe('"X" status');
    expect(program).toContain('$autostart -eq "`"$Exe`" status"');
    expect(program).toContain(`'${HERE_ONLY}' {`);
  });
  test("names the same guide sections as install.sh", () => {
    const body = /guide_of\(\) \{[^\n]*\n([\s\S]*?)\n\}/.exec(mac)![1]!;
    const want = [...body.matchAll(/^\s*([a-z |]+)\) printf '(\d+)'/gm)].flatMap((m) => m[1]!.split("|").map((name) => `${name.trim()} = ${m[2]}`));
    const got = /\$GuideOf = @\{ (.*?) \}/.exec(program)![1]!.split("; ");
    expect(got).toEqual(want);
    expect(body).toMatch(/\*\) printf '2'/);
    expect(program).toContain("else { 2 }");
  });
});

// D178: in an administrator window git and Bun of PATH and the app itself would run with administrator rights.
describe("an administrator window", () => {
  const main = program.slice(program.indexOf("[Console]::OutputEncoding = New-Object"));
  test("stops before anything else runs, for the install and for -Check, unless -AllowAdmin is typed", () => {
    expect(program).toContain("[switch]$AllowAdmin");
    expect(program).toMatch(/if \(-not \$AllowAdmin -and \(Test-Administrator\)\) \{ Stop-Step 1 'win' \(T 'win\.admin\.why'\) \(T 'win\.admin\.todo'\) \}/);
    const order = ["$AllowAdmin", "Invoke-Check", "Step-Windows", "Confirm-Plan"].map((word) => main.indexOf(word));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(program.match(/\$AllowAdmin/g)).toHaveLength(2); // the option and the one check: -Yes does not set it
  });
  test("the words say what to do and name the option in both languages", () => {
    expect(table.get("win.admin.todo.ko")).toContain("보통 PowerShell 창");
    expect(table.get("win.admin.todo.en")).toContain("ordinary PowerShell window");
    for (const lang of ["ko", "en"]) expect(table.get(`win.admin.todo.${lang}`)).toContain("-AllowAdmin");
  });
  test("README and AI-GUIDE name the option", () => {
    for (const file of ["README.md", "AI-GUIDE.md"]) expect(readFileSync(join(ROOT, file), "utf8")).toContain("-AllowAdmin");
  });
});

describe("the CI check", () => {
  test("an ordinary window: no module path of PowerShell 7, no KEYREF_HOME, and one PATH whatever its letters", () => {
    const env = windowEnv({ Path: "C:\\runner", PSModulePath: "C:\\7", KEYREF_HOME: "C:\\k", TEMP: "C:\\t", NONE: undefined }, { PATH: systemPath("C:\\Windows") });
    expect(env).toEqual({ TEMP: "C:\\t", PATH: "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0" });
  });

  // The first sync starts after the setup has answered. The first Windows run compared a folder in which it was still writing.
  test("the data is compared only after a sync that changed nothing", async () => {
    const folder = new Map([["vault/vault.json", "a"], ["vault/.git/info/.keyref-1-ab.tmp", "b"]]);
    const work = [() => void (folder.delete("vault/.git/info/.keyref-1-ab.tmp"), folder.set("vault/.git/info/attributes", "b")), () => void folder.set("vault/.git/index", "c")];
    const quiet = await quietSnapshot(async () => work.shift()?.(), async () => new Map(folder));
    expect([...quiet.keys()]).toEqual(["vault/vault.json", "vault/.git/info/attributes", "vault/.git/index"]);
    expect(work).toEqual([]);
  });
  test("a folder that never gets quiet is an error, not a comparison", async () => {
    let n = 0;
    await expect(quietSnapshot(async () => {}, async () => new Map([["state.json", String(n++)]]))).rejects.toThrow("state.json");
  });

  // Windows gives a new process the real ProgramFiles whatever the caller says, so the git of the runner is moved aside instead.
  test("the git of the runner is out of sight during the work and back after it, also when the work fails; only on a runner", async () => {
    const root = mkdtempSync(join(tmpdir(), "keyref-ci-git-"));
    const RUNNER = { GITHUB_ACTIONS: "true", RUNNER_TEMP: root };
    const [git, missing] = [join(root, "Program Files", "Git"), join(root, "Program Files (x86)", "Git")];
    const [exe, dirs] = [join(git, "cmd", "git.exe"), [join(git, "cmd"), join(missing, "cmd"), join(git, "cmd")]];
    try {
      mkdirSync(join(git, "cmd"), { recursive: true });
      writeFileSync(exe, "git");
      expect(gitsIn(dirs)).toEqual([exe]);
      expect(await withoutFolders([git, missing], async () => gitsIn(dirs), RUNNER)).toEqual([]);
      expect(readFileSync(exe, "utf8")).toBe("git");
      await expect(withoutFolders([git, missing], () => Promise.reject(new Error(`hidden: ${!existsSync(git)}`)), RUNNER)).rejects.toThrow("hidden: true");
      expect(readFileSync(exe, "utf8")).toBe("git");
      await expect(withoutFolders([git], async () => gitsIn(dirs), {})).rejects.toThrow("only in CI");
      expect(existsSync(missing)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A bash of the hidden folder would hold it open.
  test("the step that moves the git of the runner aside does not run in the bash of that git", () => {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(workflow).toContain("- { os: windows-latest, script: ci-install-ps1.ts, shell: cmd }");
    expect(workflow.slice(workflow.indexOf("  install-check:"))).toContain("defaults:\n      run:\n        shell: ${{ matrix.shell }}");
    expect(workflow.slice(workflow.indexOf("  install-check:"))).not.toMatch(/^ +shell: bash$/m);
  });
});
