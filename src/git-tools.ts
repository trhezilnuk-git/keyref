// Running git and gh: by absolute path (B8), with an environment built from scratch (S15) and arguments that switch
// off everything a repository could use to run code or change bytes (S2). Failures come back as results, never as
// exceptions, and their text is only ever classified, not shown (it could name a remote).
import { delimiter, win32 } from "node:path";
import { spawnCapture, systemToolPath, type ToolResult } from "./platform";

export type { ToolResult };
// maxOutputBytes: a tool that prints more than this is stopped and answers OUTPUT_TOO_LARGE_CODE with no output.
export type GitRunner = (args: readonly string[], opts: { cwd: string; maxOutputBytes?: number }) => Promise<ToolResult>;
export type GhRunner = (args: readonly string[]) => Promise<ToolResult>;
export type FailureKind = "auth" | "offline";

export const GIT_TIMEOUT_MS = 60_000; // plan: git runs with a 60 second limit
export const MISSING_CODE = 127;
const TIMEOUT_CODE = 124;
export const OUTPUT_TOO_LARGE_CODE = 125;

type ToolName = "git" | "gh";
type Env = Readonly<Record<string, string | undefined>>;
// runTaskkill: what runs taskkill on Windows (a test replaces it to see the call without ending anything).
export type RunnerOptions = { env?: Env; extraDirs?: readonly string[]; timeoutMs?: number; platform?: NodeJS.Platform; runTaskkill?: typeof spawnCapture };
// The one protocol a git runner may use. GIT_ALLOW_PROTOCOL outranks every setting, so a runner for "file" cannot reach a
// network whatever a settings file says (ADR-001).
export type GitProtocol = "https" | "http" | "file";

// Only these are handed on. GH_TOKEN, GIT_SSH_COMMAND, GIT_CONFIG_*, NODE_OPTIONS and KEYREF_TOKEN never are.
const ENV_KEYS = [
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "SystemDrive", "ProgramData", "HOMEDRIVE", "HOMEPATH",
  "TEMP", "TMP", "TMPDIR",
] as const;

// A LaunchAgent starts with PATH=/usr/bin:/bin:...: Homebrew's folders are not there (B8).
export function defaultToolDirs(platform: NodeJS.Platform, env: Env): readonly string[] {
  if (platform === "win32") {
    const dirs: string[] = [];
    for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")]) {
      if (base) dirs.push(win32.join(base, "Git", "cmd"), win32.join(base, "GitHub CLI"));
    }
    return dirs;
  }
  return ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin"];
}

/** The tool's absolute path, looked up on PATH and then in the well-known folders; null when it is nowhere. */
export function findTool(name: ToolName, opts: RunnerOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const extra = opts.extraDirs ?? defaultToolDirs(opts.platform ?? process.platform, env);
  const search = [...(env.PATH ?? "").split(delimiter).filter((d) => d !== ""), ...extra].join(delimiter);
  return Bun.which(name, { PATH: search });
}

const nullDevice = (platform: NodeJS.Platform): string => (platform === "win32" ? "NUL" : "/dev/null");

export function toolEnv(env: Env, extraDirs: readonly string[], platform: NodeJS.Platform = process.platform): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  out.PATH = [...(env.PATH ?? "").split(delimiter).filter((d) => d !== ""), ...extraDirs].join(delimiter);
  out.GIT_TERMINAL_PROMPT = "0";
  out.LC_ALL = "C"; // stable English messages: classifyFailure reads them
  out.TZ = "UTC"; // a commit's date must not tell where its author lives (F1)
  // No global and no system settings (ADR-013): a value given with -c loses to one written for an address, so one line in a
  // person's settings could follow a redirect, add a login header or send the vault to another address.
  out.GIT_CONFIG_GLOBAL = nullDevice(platform);
  out.GIT_CONFIG_NOSYSTEM = "1";
  return out;
}

// `!'<path>' auth git-credential`: git runs the helper through a shell, so the path is quoted; forward slashes also
// work for Git for Windows' shell. A path with a quote in it is not trusted.
function credentialHelper(ghPath: string | null, platform: NodeJS.Platform): string | null {
  if (ghPath === null || ghPath.includes("'")) return null;
  const path = platform === "win32" ? ghPath.replaceAll("\\", "/") : ghPath;
  return `!'${path}' auth git-credential`;
}

export type GitArgsContext = { cwd: string; ghPath: string | null; platform: NodeJS.Platform; devNull?: string; protocol?: GitProtocol };

const protocolSettings = (protocol: GitProtocol): string[] => [
  "protocol.allow=never",
  `protocol.${protocol}.allow=always`,
  ...(protocol === "file" ? [] : ["http.followRedirects=false", "http.extraHeader="]), // a renamed repository is not followed
];

export function gitArgs(args: readonly string[], ctx: GitArgsContext): string[] {
  const helper = credentialHelper(ctx.ghPath, ctx.platform);
  const settings = [
    `core.hooksPath=${ctx.devNull ?? nullDevice(ctx.platform)}`,
    "commit.gpgsign=false",
    "tag.gpgsign=false",
    "core.symlinks=false",
    "core.autocrlf=false",
    "core.fsmonitor=false",
    "gc.auto=0",
    "protocol.ext.allow=never",
    "user.name=keyref",
    "user.email=keyref@localhost",
    "credential.helper=",
    "core.askPass=", // a program named in the settings of the folder is never started
    ...(helper === null ? [] : [`credential.helper=${helper}`]),
    ...(ctx.protocol === undefined ? [] : protocolSettings(ctx.protocol)),
  ];
  return ["-C", ctx.cwd, ...settings.flatMap((s) => ["-c", s]), ...args];
}

// What the failure text says, read from fixed phrases. Anything not recognised is treated as a network problem
// (retry later); only a recognised credential problem asks the person to sign in again.
const AUTH_RE =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|invalid (?:username|credentials)|bad credentials|gh auth login|not logged in|permission .*denied|repository not found|could not resolve to a repository|http 40[134]|requires authentication|was not found|not found/i;

export function classifyFailure(stderr: string): FailureKind {
  return AUTH_RE.test(stderr) ? "auth" : "offline";
}

const failed = (code: number, message: string): ToolResult => ({ code, stdout: "", stderr: message });
const KILL_GRACE_MS = 1000;

// A child of the tool (git-remote-https, a credential helper) can keep the pipes open after the tool is killed, so
// once the limit and a short grace have passed the output is given up instead of awaited.
async function readLimited(stream: ReadableStream<Uint8Array>, max: number | undefined, onOver: () => void): Promise<string | null> {
  if (max === undefined) return new Response(stream).text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > max) {
      onOver();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// How a tool that is stopped is ended together with what it started (D86). On Windows git.exe is a launcher: ending
// it alone leaves the git it started (and git-remote-https) running in the folder, so System32's taskkill ends the
// tree of our own pid. Null elsewhere: the tool's own process group is ended instead (endGroup, D90).
export function treeKillArgv(pid: number, platform: NodeJS.Platform): string[] | null {
  return platform === "win32" ? [systemToolPath("taskkill", "win32"), "/PID", String(pid), "/T", "/F"] : null;
}

// A process group (or, on Windows, a process tree) may be ended only through a pid we started and only before that pid
// was reaped: 0, 1 and negative numbers mean other groups or every process (D90), a reaped pid may be reused (N2).
export function mayKillGroup(pid: number | undefined, reaped: boolean): boolean {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && !reaped;
}

const GROUP_TERM_GRACE_MS = 1_000; // what SIGTERM has not ended by then gets SIGKILL
const GROUP_GONE_MS = 2_000;
const GROUP_POLL_MS = 20;

// Whether the group still has a member. EPERM: one we may not signal is still there.
function groupLeft(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function groupEmpty(pgid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (groupLeft(pgid)) {
    if (Date.now() >= until) return false;
    await Bun.sleep(GROUP_POLL_MS);
  }
  return true;
}

// macOS and Linux: the tool leads its own process group, so the group holds everything it started, children that
// ignore SIGTERM or outlive it included; git alone does not always end them (D90). A group number stays taken while
// any member lives, so once the first signal went to our unreaped pid, the group can be signalled again until empty.
async function endGroup(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  const pgid = proc.pid; // capture's end() checked that it is ours and not reaped
  const send = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pgid, signal);
    } catch {
      // the group emptied meanwhile
    }
  };
  send("SIGTERM");
  if (await groupEmpty(pgid, GROUP_TERM_GRACE_MS)) return;
  send("SIGKILL");
  await groupEmpty(pgid, GROUP_GONE_MS); // shortcut: a member that SIGKILL cannot end (stuck in the kernel) is waited for this long only
}

async function capture(argv: readonly string[], env: Record<string, string>, timeoutMs: number, platform: NodeJS.Platform, runTaskkill: typeof spawnCapture, maxOutputBytes?: number): Promise<ToolResult | null> {
  // detached: its own process group (and session) off Windows, so endGroup can reach all it started (D90)
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env, detached: platform !== "win32" });
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, work: () => void): void => void timers.push(setTimeout(work, ms));
  let ending: Promise<unknown> | null = null;
  const end = (): void => {
    if (ending !== null) return;
    // A tool that ended by itself gets nothing, on any OS: its pid may already be another process's (N2).
    if (!mayKillGroup(proc.pid, proc.exitCode !== null || proc.signalCode !== null)) {
      ending = Promise.resolve();
      return;
    }
    const tree = treeKillArgv(proc.pid, platform);
    // taskkill that cannot run or fails falls back to ending our own pid
    ending = tree === null ? endGroup(proc) : runTaskkill(tree, env).then((r) => r.code === 0 || proc.kill(), () => proc.kill());
  };
  const gaveUp = new Promise<null>((resolve) => after(timeoutMs + KILL_GRACE_MS, () => resolve(null)));
  after(timeoutMs, end);
  const output = Promise.all([proc.exited, readLimited(proc.stdout, maxOutputBytes, end), new Response(proc.stderr).text()]);
  try {
    const done = await Promise.race([output, gaveUp]);
    if (done === null) return null;
    return done[1] === null ? failed(OUTPUT_TOO_LARGE_CODE, "output too large") : { code: done[0], stdout: done[1], stderr: done[2] };
  } finally {
    for (const t of timers) clearTimeout(t);
    await ending; // the tree or group is gone before the caller runs the next command in the folder
  }
}

async function run(path: string | null, name: ToolName, argv: readonly string[], opts: RunnerOptions, maxOutputBytes?: number, protocol?: GitProtocol): Promise<ToolResult> {
  if (path === null) return failed(MISSING_CODE, `${name} was not found`);
  const env = opts.env ?? process.env;
  const extra = opts.extraDirs ?? defaultToolDirs(opts.platform ?? process.platform, env);
  const limit = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  const toolEnvironment = { ...toolEnv(env, extra, opts.platform), ...(protocol === undefined ? {} : { GIT_ALLOW_PROTOCOL: protocol }) };
  const started = Date.now();
  try {
    const result = await capture([path, ...argv], toolEnvironment, limit, opts.platform ?? process.platform, opts.runTaskkill ?? spawnCapture, maxOutputBytes);
    // A tool killed at the limit exits with a signal code: say what happened, whatever it printed on the way out.
    return result === null || Date.now() - started >= limit ? failed(TIMEOUT_CODE, `${name} timed out`) : result;
  } catch {
    return failed(MISSING_CODE, `${name} could not be started`);
  }
}

function gitRunner(opts: RunnerOptions, protocol?: GitProtocol): GitRunner {
  return (args, { cwd, maxOutputBytes }) => {
    const git = findTool("git", opts);
    const gh = findTool("gh", opts);
    const ctx: GitArgsContext = { cwd, ghPath: gh, platform: opts.platform ?? process.platform, ...(protocol === undefined ? {} : { protocol }) };
    return run(git, "git", gitArgs(args, ctx), opts, maxOutputBytes, protocol);
  };
}

/** Git for everything that stays on this computer: it can read a bundle file, and no network protocol works. */
export const createLocalGit = (opts: RunnerOptions = {}): GitRunner => gitRunner(opts, "file");

/** Git for the repository gate only (src/repo-gate.ts): one protocol, no redirects, no login header from elsewhere. */
export const createGateGit = (protocol: GitProtocol, opts: RunnerOptions = {}): GitRunner => gitRunner(opts, protocol);

/** Git without a protocol limit, for the tests: nothing in src/ uses it (test/repo-gate-source.test.ts). */
export const createRunGit = (opts: RunnerOptions = {}): GitRunner => gitRunner(opts);

export function createRunGh(opts: RunnerOptions = {}): GhRunner {
  return (args) => run(findTool("gh", opts), "gh", args, opts);
}

export const runGh: GhRunner = createRunGh();
