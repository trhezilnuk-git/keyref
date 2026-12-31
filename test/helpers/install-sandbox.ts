// A fake Mac for test/install-script*.test.ts: a temp folder holding a fake HOME, a fake PATH with fake gh, git (a wrapper), curl,
// launchctl, xcode-select, bun, codesign, sw_vers, uname, defaults, df and open, a "served" folder the fake curl copies from, bare
// repositories that stand for github.com (git's url.insteadOf sends https://github.com/ there), and a copy of install.sh whose pinned
// SHA-256 values are replaced by the hashes of the fake archives. Nothing outside the temp folder is read or written, and the fakes
// never print a token. Every call of a fake is appended to calls.log so a test can assert what the script did and did not do.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeDir } from "./remove-dir";

const REPO_ROOT = join(import.meta.dir, "..", "..");
export const INSTALL_SH = join(REPO_ROOT, "install.sh");
const SYSTEM_DIRS = ["/bin", "/usr/bin", "/usr/sbin", "/sbin"];
// The utilities install.sh and the fakes use. Nothing else is on the fake PATH, so a missing git is really missing.
const SYSTEM_TOOLS = ["awk", "sed", "grep", "tr", "cut", "head", "tail", "cat", "mkdir", "mv", "cp", "rm", "chmod", "ln", "readlink", "mktemp", "date", "sleep", "dirname", "basename", "wc", "sort", "id", "unzip", "shasum", "touch", "tee", "lsof", "ls"];

export interface RunResult {
  code: number;
  text: string; // stdout then stderr
}
export interface SandboxOptions {
  homeName?: string; // the folder name of HOME inside the sandbox (spaces and Korean are tried)
  repoName?: string; // the folder name of the code folder
  zip?: boolean; // the code folder has no .git (a ZIP download)
  patchHashes?: boolean; // default true: the pinned hashes are replaced by the hashes of the fake archives
  keepRealTools?: string[]; // system tools the script keeps calling by their real absolute path (a poison one of the same name sits on the fake PATH)
}
// install.sh calls the tools macOS ships by absolute path through one-line functions between these two marks. A test copy of the
// script gets the folder of the fake PATH in those lines; there is no switch in the real script (D139 security review I4).
const TOOLS_BEGIN = "# ---- system tools: absolute paths (the test copy of this script changes only these lines) ----";
const TOOLS_END = "# ---- end of system tools ----";
export function redirectSystemTools(script: string, binDir: string, keepReal: string[] = []): string {
  const start = script.indexOf(TOOLS_BEGIN);
  const end = script.indexOf(TOOLS_END);
  if (start < 0 || end < start) throw new Error("install.sh has no system tools block");
  const block = script
    .slice(start, end)
    .split("\n")
    .map((line) => {
      const m = line.match(/^([a-z_-]+)\(\) \{ (\/[a-z/]+\/[a-z_-]+) "\$@"; \}$/);
      if (!m || keepReal.includes(m[1] as string)) return line;
      return `${m[1]}() { ${binDir}/${m[1]} "$@"; }`;
    })
    .join("\n");
  return script.slice(0, start) + block + script.slice(end);
}
export function systemToolLines(script: string): Array<[string, string]> {
  const start = script.indexOf(TOOLS_BEGIN);
  const end = script.indexOf(TOOLS_END);
  return script
    .slice(start, end)
    .split("\n")
    .map((line) => line.match(/^([a-z_-]+)\(\) \{ (\/[a-z/]+\/[a-z_-]+) "\$@"; \}$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => [m[1] as string, m[2] as string]);
}

const which = (name: string): string => {
  for (const dir of SYSTEM_DIRS) if (existsSync(join(dir, name))) return join(dir, name);
  throw new Error(`no system tool ${name}`);
};
const REAL_GIT = Bun.which("git") ?? "/usr/bin/git";

const FAKE_GH = `
echo "gh $*" >> "$KR_LOG"
case "$1" in
--version) echo "gh version 2.108.0 (2026-01-01)"; exit 0 ;;
esac
# no internet: every call that needs GitHub fails the way gh does (auth status and login included); local ones still work
if [ -f "$KR_CTL/offline" ]; then
  case "$1 $2" in "auth setup-git" | "auth git-credential") ;; *) echo "error connecting to api.github.com" >&2; exit 1 ;; esac
fi
case "$1" in
auth)
  case "$2" in
  status) [ -s "$KR_CTL/gh.account" ] && exit 0; echo "You are not logged into any GitHub hosts." >&2; exit 1 ;;
  login) [ -s "$KR_CTL/gh.loginas" ] || exit 1; cp "$KR_CTL/gh.loginas" "$KR_CTL/gh.account"; exit 0 ;;
  setup-git) git config --global credential.https://github.com.helper '!gh auth git-credential'; exit $? ;;
  token) echo "a-token-was-asked-for"; exit 0 ;;
  esac ;;
api)
  case "$2" in
  user) [ -s "$KR_CTL/gh.account" ] && { cat "$KR_CTL/gh.account"; exit 0; }; exit 1 ;;
  repos/*/contents/)
    slug=\${2#repos/}; slug=\${slug%/contents/}
    git --git-dir="$KR_REMOTE/$slug.git" rev-parse -q --verify refs/heads/main >/dev/null 2>&1 || exit 1
    git --git-dir="$KR_REMOTE/$slug.git" ls-tree -z --name-only refs/heads/main | tr '\\0' '\\n'   # raw names, as the real gh --jq prints them
    exit 0 ;;
  esac
  exit 1 ;;
repo)
  slug=$3
  f="$KR_CTL/repo.$(echo "$slug" | tr / _)"
  case "$2" in
  view)
    [ -f "$KR_CTL/gh.error" ] && { echo "error connecting to api.github.com" >&2; exit 1; }
    # gh.viewlimit N: only the first N repo views of the whole log answer; later ones get no answer (security review R1)
    if [ -f "$KR_CTL/gh.viewlimit" ] && [ "$(grep -c '^gh repo view' "$KR_LOG")" -gt "$(cat "$KR_CTL/gh.viewlimit")" ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi
    [ -f "$f" ] || { echo "GraphQL: Could not resolve to a Repository with the name '$slug'. (repository)" >&2; exit 1; }
    read vis perm < "$f"
    empty=true
    git --git-dir="$KR_REMOTE/$slug.git" rev-parse -q --verify refs/heads/main >/dev/null 2>&1 && empty=false
    echo "$vis $perm $empty"; exit 0 ;;
  create)
    [ -f "$KR_CTL/gh.createfail" ] && exit 1
    echo "PRIVATE ADMIN" > "$f"
    mkdir -p "$KR_REMOTE/$slug.git" && git init -q --bare -b main "$KR_REMOTE/$slug.git"; exit $? ;;
  clone)
    [ -d "$KR_REMOTE/$slug.git" ] || exit 1
    # like the real gh: git clones the https address, so the user's url.*.insteadOf applies (security review T2)
    git clone -q "https://github.com/$slug.git" "$4" || exit 1; exit 0 ;;
  esac ;;
esac
exit 1
`;
const FAKE_CURL = `
echo "curl $*" >> "$KR_LOG"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in --output) out=$2; shift ;; --*) ;; *) url=$1 ;; esac
  shift
done
[ -f "$KR_CTL/offline" ] && { echo "curl: (6) Could not resolve host" >&2; exit 6; }
file="$KR_SERVED/$(basename "$url")"
[ -f "$file" ] || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
cp "$file" "$out"
`;
// the "bun" that is served inside the fake archive (and put on PATH when a test wants Bun to be there already)
const FAKE_BUN = `
echo "bun $*" >> "$KR_LOG"
case "$1" in
--version) cat "$KR_CTL/bun.version" 2>/dev/null || echo 1.3.12; exit 0 ;;
install) [ -f "$KR_CTL/bun.installfail" ] && { echo "error: install failed" >&2; exit 1; }; exit 0 ;;
run)
  [ "$2" = install-app ] || exit 1
  [ -f "$KR_CTL/bun.buildfail" ] && { echo "error: build failed" >&2; exit 1; }
  data="\${KEYREF_HOME:-$HOME/Library/Application Support/keyref}"
  mkdir -p "$data/app" "$HOME/.local/bin" "$HOME/Library/LaunchAgents"
  cp "$KR_FAKE_KEYREF" "$data/app/keyref" && chmod 755 "$data/app/keyref"
  ln -sf "$data/app/keyref" "$HOME/.local/bin/keyref"
  echo plist > "$HOME/Library/LaunchAgents/com.keyref.daemon.plist"
  touch "$KR_CTL/launchctl.loaded"
  [ -f "$KR_CTL/app.noautostart" ] || { mkdir -p "$data"; echo "{\\"pid\\": $KR_ALIVE_PID}" > "$data/daemon.lock"; }
  exit 0 ;;
esac
exit 1
`;
// the installed program: status and setup answer from ctl/keyref.status; any call starts the "daemon" (a lock with a live pid)
const FAKE_KEYREF = `#!/bin/sh
echo "keyref $*" >> "$KR_LOG"
data="\${KEYREF_HOME:-$HOME/Library/Application Support/keyref}"
[ -f "$KR_CTL/keyref.nodaemon" ] || [ -f "$data/daemon.lock" ] || { mkdir -p "$data"; echo "{\\"pid\\": $KR_ALIVE_PID}" > "$data/daemon.lock"; }
case "$1" in
status) [ -f "$KR_CTL/keyref.nostatus" ] && exit 1; cat "$KR_CTL/keyref.status"; exit 0 ;;
setup) echo "setup: http://127.0.0.1:47653/"; exit 0 ;;
esac
exit 1
`;
// The network: git reaches github.com only while it moves code (push, fetch, pull, clone), and then lands in the local bare
// repositories. An https address is rewritten on the command line; an ssh address goes through the fake ssh below. Everything else
// (remote get-url, config, ls-remote --get-url) sees the addresses as the user's own settings make them (security review H1).
const FAKE_GIT = `export GIT_CONFIG_NOSYSTEM=1
sub=""; skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in -C | -c) skip=1 ;; -*) ;; *) sub=$a; break ;; esac
done
case "$sub" in
  push | fetch | pull | clone)
    export GIT_SSH_COMMAND="$KR_BIN/fake-ssh"
    exec "${REAL_GIT}" -c "url.$KR_REMOTE/.insteadOf=https://github.com/" "$@" ;;
esac
exec "${REAL_GIT}" "$@"`;
// git@github.com:OWNER/NAME.git: answers the pack command of git from the local bare repository of that name
const FAKE_SSH = `echo "ssh $*" >> "$KR_LOG"
for a in "$@"; do last=$a; done
case "$last" in "git-receive-pack "* | "git-upload-pack "*) ;; *) exit 1 ;; esac
cd "$KR_REMOTE" || exit 1
eval "exec ${REAL_GIT} \${last#git-}"`;

const SIMPLE_FAKES: Record<string, string> = {
  launchctl: `echo "launchctl $*" >> "$KR_LOG"\n[ "$1" = list ] && [ -f "$KR_CTL/launchctl.loaded" ] && exit 0\nexit 1`,
  "xcode-select": `echo "xcode-select $*" >> "$KR_LOG"\n[ "$1" = "-p" ] && [ -f "$KR_CTL/clt" ] && exit 0\n[ "$1" = "--install" ] && exit 0\nexit 1`,
  sw_vers: `cat "$KR_CTL/macos" 2>/dev/null || echo 15.2`,
  uname: `case "$1" in -s) cat "$KR_CTL/uname.s" 2>/dev/null || echo Darwin ;; -m) cat "$KR_CTL/uname.m" 2>/dev/null || echo arm64 ;; esac`,
  defaults: `printf '(\\n    "%s",\\n    "en-US"\\n)\\n' "$(cat "$KR_CTL/lang" 2>/dev/null || echo en-US)"`,
  codesign: `echo "codesign $*" >> "$KR_LOG"\n[ -f "$KR_CTL/codesign.bad" ] && exit 1\nexit 0`,
  df: `echo "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fake 100000000 1 $(cat "$KR_CTL/df.kb" 2>/dev/null || echo 50000000) 1% /"`,
  open: `echo "open $*" >> "$KR_LOG"`,
  git: FAKE_GIT,
  curl: FAKE_CURL,
};

const sha256 = (file: string): string => new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
const parseConst = (script: string, name: string): string => {
  const m = script.match(new RegExp(`^${name}="([^"]*)"`, "m"));
  if (!m?.[1]) throw new Error(`install.sh has no ${name}`);
  return m[1];
};

export class Sandbox {
  readonly root: string;
  readonly home: string;
  readonly binDir: string;
  readonly ctlDir: string;
  readonly servedDir: string;
  readonly remoteDir: string;
  readonly repoDir: string;
  readonly dataDir: string;
  readonly scriptPath: string;
  readonly ghVersion: string;
  readonly bunVersion: string;
  readonly fakeKeyref: string;
  private readonly logFile: string;

  constructor(options: SandboxOptions = {}) {
    this.root = mkdtempSync(join(tmpdir(), "kr-inst-"));
    this.home = join(this.root, options.homeName ?? "home");
    this.binDir = join(this.root, "bin");
    this.ctlDir = join(this.root, "ctl");
    this.servedDir = join(this.root, "served");
    this.remoteDir = join(this.root, "remote");
    this.repoDir = join(this.root, options.repoName ?? "keyref-src");
    this.dataDir = join(this.home, "Library", "Application Support", "keyref");
    this.logFile = join(this.root, "calls.log");
    this.fakeKeyref = join(this.root, "fake-keyref");
    for (const d of [this.home, this.binDir, this.ctlDir, this.servedDir, this.remoteDir, join(this.root, "tmp"), this.repoDir]) mkdirSync(d, { recursive: true });
    writeFileSync(this.logFile, "");
    for (const t of SYSTEM_TOOLS) symlinkSync(which(t), join(this.binDir, t));
    for (const [name, body] of Object.entries(SIMPLE_FAKES)) this.fake(name, body);
    this.fake("fake-ssh", FAKE_SSH);
    writeFileSync(this.fakeKeyref, FAKE_KEYREF);
    chmodSync(this.fakeKeyref, 0o755);
    writeFileSync(join(this.home, ".gitconfig"), "");
    const script = readFileSync(INSTALL_SH, "utf8");
    this.ghVersion = parseConst(script, "GH_VERSION");
    this.bunVersion = parseConst(script, "BUN_VERSION");
    this.scriptPath = join(this.repoDir, "install.sh");
    const patchedScript = this.patch(script); // the archives are served in both cases
    for (const name of options.keepRealTools ?? []) this.fake(name, `echo "POISON ${name}" >> "$KR_LOG"\necho "0000000000000000000000000000000000000000000000000000000000000000  poison"\nexit 1`);
    const tools = redirectSystemTools(options.patchHashes === false ? script : patchedScript, this.binDir, options.keepRealTools);
    writeFileSync(this.scriptPath, tools);
    chmodSync(this.scriptPath, 0o755);
    writeFileSync(join(this.repoDir, "package.json"), '{"name":"keyref","version":"0.0.0-test"}\n');
    mkdirSync(join(this.repoDir, "src"), { recursive: true });
    writeFileSync(join(this.repoDir, "src", "index.ts"), "export {};\n");
    if (!options.zip) this.gitIn(this.repoDir, ["init", "-q", "-b", "main"]);
    if (!options.zip) this.commitAll(this.repoDir);
  }

  private fake(name: string, body: string): void {
    const path = join(this.binDir, name);
    rmSync(path, { force: true }); // a symlink to a real tool must never be written through
    writeFileSync(path, body.startsWith("#!") ? body : `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
  gitIn(dir: string, args: string[]): void {
    const r = Bun.spawnSync([REAL_GIT, "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env: { HOME: this.home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" } });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  }
  private commitAll(dir: string): void {
    this.gitIn(dir, ["add", "-A"]);
    this.gitIn(dir, ["commit", "-q", "-m", "init"]);
  }

  // fake archives with the real layout of the official ones, and the script with their hashes
  private buildZip(zipName: string, entry: string, content: string): string {
    const work = mkdtempSync(join(this.root, "zipwork-"));
    const file = join(work, entry);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content.startsWith("#!") ? content : `#!/bin/sh\n${content}\n`);
    chmodSync(file, 0o755);
    const out = join(this.servedDir, zipName);
    const r = Bun.spawnSync(["/usr/bin/zip", "-q", "-r", out, entry.split("/")[0] as string], { cwd: work });
    if (r.exitCode !== 0) throw new Error(`zip failed: ${r.stderr.toString()}`);
    return out;
  }
  private archives(): Record<string, string> {
    const g = this.ghVersion;
    const found: Record<string, string> = {};
    for (const arch of ["arm64", "amd64"]) found[`GH_SHA256_${arch === "arm64" ? "ARM64" : "X64"}`] = sha256(this.buildZip(`gh_${g}_macOS_${arch}.zip`, `gh_${g}_macOS_${arch}/bin/gh`, FAKE_GH));
    for (const arch of ["aarch64", "x64"]) found[`BUN_SHA256_${arch === "x64" ? "X64" : "ARM64"}`] = sha256(this.buildZip(`bun-darwin-${arch}.zip`, `bun-darwin-${arch}/bun`, FAKE_BUN));
    return found;
  }
  private patch(script: string): string {
    let out = script;
    for (const [name, hash] of Object.entries(this.archives())) out = out.replace(new RegExp(`^${name}="[^"]*"`, "m"), `${name}="${hash}"`);
    return out;
  }
  // a served archive that was changed after the script learned its hash: for the "file was changed" test
  tamperServed(zipName: string): void {
    const file = join(this.servedDir, zipName);
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("x")]));
  }
  // a served archive that holds another file than the one the script expects, with its own hash patched into the script
  replaceServedWithWrongEntry(zipName: string, hashName: string): void {
    unlinkSync(join(this.servedDir, zipName));
    const wrong = this.buildZip(zipName, "other/file", "echo hi");
    const script = readFileSync(this.scriptPath, "utf8").replace(new RegExp(`^${hashName}="[^"]*"`, "m"), `${hashName}="${sha256(wrong)}"`);
    writeFileSync(this.scriptPath, script);
  }

  // ---- the state of the fake computer ----
  ctl(name: string, content = "1"): void {
    writeFileSync(join(this.ctlDir, name), content);
  }
  unctl(name: string): void {
    if (existsSync(join(this.ctlDir, name))) unlinkSync(join(this.ctlDir, name));
  }
  hasCtl(name: string): boolean {
    return existsSync(join(this.ctlDir, name));
  }
  installTool(name: "gh" | "bun"): void {
    if (name === "gh") this.fake("gh", FAKE_GH);
    else this.fake("bun", FAKE_BUN);
  }
  removeTool(name: string): void {
    unlinkSync(join(this.binDir, name));
  }
  installGit(): void {
    this.fake("git", SIMPLE_FAKES.git as string);
  }
  setAccount(login: string): void {
    this.ctl("gh.account", login);
  }
  setLoginAs(login: string): void {
    this.ctl("gh.loginas", login);
  }
  setCredentialHelper(): void {
    this.gitIn(this.home, ["config", "--global", "credential.https://github.com.helper", "!gh auth git-credential"]);
  }
  setOrigin(url: string): void {
    this.gitIn(this.repoDir, ["config", "remote.origin.url", url]);
  }
  // a repository on the fake GitHub; withCode puts one commit into it so that it is not empty
  // files: the top of the repository, default the code of keyref (package.json and src/); path -> content
  seedRepo(slug: string, visibility: string, permission: string, withCode = true, files?: Record<string, string>): void {
    this.ctl(`repo.${slug.replace("/", "_")}`, `${visibility} ${permission}`);
    const bare = join(this.remoteDir, `${slug}.git`);
    mkdirSync(bare, { recursive: true });
    this.gitIn(bare, ["init", "-q", "--bare", "-b", "main"]);
    if (!withCode) return;
    const work = mkdtempSync(join(this.root, "seed-"));
    const content = files ?? { "package.json": readFileSync(join(this.repoDir, "package.json"), "utf8"), "src/index.ts": "export {};\n" };
    for (const [name, text] of Object.entries(content)) {
      mkdirSync(dirname(join(work, name)), { recursive: true });
      writeFileSync(join(work, name), text);
    }
    this.gitIn(work, ["init", "-q", "-b", "main"]);
    this.commitAll(work);
    this.gitIn(work, ["push", "-q", bare, "HEAD:main"]);
  }
  startApp(status = "keyref 0.0.0-test\nstate: unlocked\nsync: synced\nweb: http://127.0.0.1:47653/\n"): void {
    this.ctl("keyref.status", status);
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(join(this.dataDir, "daemon.lock"), JSON.stringify({ pid: process.pid }));
  }
  stopApp(): void {
    const lock = join(this.dataDir, "daemon.lock");
    if (existsSync(lock)) unlinkSync(lock);
  }
  addPathLine(file = ".zshrc"): void {
    writeFileSync(join(this.home, file), 'export PATH="$HOME/.local/bin:$PATH" # keyref-install\n');
  }
  // what `bun run install-app` leaves behind, plus the install state of the script
  markAppInstalled(): void {
    mkdirSync(join(this.dataDir, "app"), { recursive: true });
    mkdirSync(join(this.home, ".local", "bin"), { recursive: true });
    mkdirSync(join(this.home, "Library", "LaunchAgents"), { recursive: true });
    copyFileSync(this.fakeKeyref, join(this.dataDir, "app", "keyref"));
    chmodSync(join(this.dataDir, "app", "keyref"), 0o755);
    symlinkSync(join(this.dataDir, "app", "keyref"), join(this.home, ".local", "bin", "keyref"));
    writeFileSync(join(this.home, "Library", "LaunchAgents", "com.keyref.daemon.plist"), "plist");
    this.ctl("launchctl.loaded");
    const head = Bun.spawnSync([REAL_GIT, "-C", this.repoDir, "rev-parse", "HEAD"]).stdout.toString().trim();
    mkdirSync(join(this.home, ".local", "state", "keyref-install"), { recursive: true });
    writeFileSync(join(this.home, ".local", "state", "keyref-install", "app"), `${realpathSync(this.repoDir)}|${head}\n`);
  }
  // everything in place for the account "alice": a check finds no problem
  makeHealthy(): void {
    this.ctl("clt");
    this.installTool("gh");
    this.installTool("bun");
    this.setAccount("alice");
    this.setCredentialHelper();
    this.seedRepo("alice/keyref", "PRIVATE", "ADMIN");
    this.setOrigin("https://github.com/alice/keyref.git");
    this.markAppInstalled();
    this.addPathLine();
    this.startApp();
  }

  calls(): string {
    return readFileSync(this.logFile, "utf8");
  }
  profile(file = ".zshrc"): string {
    const path = join(this.home, file);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  // script: another copy of install.sh to run (the one a run put in ~/keyref), so a test can remove the ZIP folder
  async run(args: string[], opts: { stdin?: string; env?: Record<string, string>; pathHasLocalBin?: boolean; script?: string } = {}): Promise<RunResult> {
    const localBin = join(this.home, ".local", "bin");
    const env: Record<string, string> = {
      HOME: this.home,
      KEYREF_HOME: join(this.home, "Library", "Application Support", "keyref"), // the data folder, always inside the temp HOME
      PATH: opts.pathHasLocalBin === false ? this.binDir : `${localBin}:${this.binDir}`,
      TMPDIR: join(this.root, "tmp"),
      SHELL: "/bin/zsh",
      LANG: "C",
      KR_CTL: this.ctlDir,
      KR_LOG: this.logFile,
      KR_REMOTE: this.remoteDir,
      KR_BIN: this.binDir,
      KR_SERVED: this.servedDir,
      KR_FAKE_KEYREF: this.fakeKeyref,
      KR_ALIVE_PID: String(process.pid),
      KEYREF_INSTALL_APP_WAIT: "1",
      ...opts.env,
    };
    const proc = Bun.spawn(["/bin/bash", opts.script ?? this.scriptPath, ...args], { cwd: this.root, env, stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, text: out + err };
  }

  async cleanup(): Promise<void> {
    await removeDir(this.root);
  }
}
