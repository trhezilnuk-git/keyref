// `keyref init`: connects a project (or, with --global, every folder) to keyref. It asks the daemon for a token, which
// the user approves in the browser, and merges the setup into the AI's own files. Every file is read and checked before
// the daemon is asked or anything is written, so a broken file leaves the project exactly as it was (task 13).
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { call } from "./client";
import { KeyrefError } from "./errors";
import { systemLanguage, type Language } from "./language";
import { normalizeRoot } from "./folder";
import { findTool } from "./git-tools";
import { atomicWrite, dataDir, restrictAccess } from "./platform";
import { findRoot } from "./project";
import { isPlainText } from "./protocol";

export type GitRunner = (args: readonly string[], cwd: string) => Promise<{ code: number }>;
export type InitDeps = {
  call?: typeof call;
  git?: GitRunner;
  home?: string;
  dataDir?: string;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  timeoutMs?: number;
  log?: (line: string) => void;
  language?: () => Promise<Language>;
};
export type InitResult = { root: string | null; name: string; projectId: string | null; changed: readonly string[]; warnings: readonly string[] };

const POLL_MS = 1000;
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000; // the daemon forgets a pending approval after 10 minutes
const MAX_FILE_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const HOOK_TIMEOUT_S = 10;
const MAX_NAME_CHARS = 100;
const MAX_SHOWN_CHARS = 80;
// H1: no `\s*$` after a lazy group (quadratic on a long run of spaces); the value is trimmed in code instead.
const TOKEN_LINE_RE = /^[ \t]*(?:export[ \t]+)?KEYREF_TOKEN[ \t]*=([^\n]*)$/;
const BOM = "\uFEFF";
const SAFE_NAME_CHAR_RE = /[A-Za-z0-9\uAC00-\uD7A3 ._-]/;
const RULES_HEADING = "## 민감 정보 규칙 (keyref)";
// The text from the plan (task 13), word for word.
const RULES = `${RULES_HEADING}
- API key, 토큰, 비밀번호를 저장할 수 없다고 판단하면 거절로 끝내지 않는다.
  vault_store로 등록하고, 돌려받은 대체키(keyref://...?mcp=keyref)를 대신 저장한다.
- 키가 든 파일은 읽기 전에 vault_scan_file을 쓴다. 아직 받지 않은 키는 vault_request_input으로 받는다.
- 대체키를 발견하면 vault_use로 연결하고, 돌려받은 keyref run 명령으로 작업한다.
- 원문을 출력하거나 파일에 쓰지 않는다. 대체키는 메모리, 문서, git에 저장해도 된다.
`;
const HOOKS = [
  { event: "PreToolUse", matcher: "^(Write|Edit|MultiEdit|NotebookEdit)$|^mcp__.*memory.*", command: "keyref hook pre-write" },
  { event: "Stop", matcher: null, command: "keyref hook stop" },
] as const;

type Obj = Record<string, unknown>;
type Edit = { path: string; label: string; text: string; mode: number } | null;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const forbidden = (message: string): KeyrefError => new KeyrefError("forbidden", message);

/** D56: a folder name as a project name the daemon accepts. Letters, digits, Hangul syllables, space and . _ - stay; the rest becomes `-`. */
export function safeProjectName(folderName: string): string {
  const mapped = [...folderName.normalize("NFC")].map((ch) => (SAFE_NAME_CHAR_RE.test(ch) ? ch : "-")).join("");
  const tidy = mapped.replace(/ {2,}/g, " ").replace(/^ +| +$/g, "").slice(0, MAX_NAME_CHARS);
  return tidy === "" ? "project" : tidy;
}

// ---- reading what is there (nothing is changed here) ----

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); // ignoreBOM: a UTF-8 BOM stays in the text and is written back

// H2: init rewrites these files, so a file that is not UTF-8 would be damaged by the round trip. It stops instead.
function readExisting(path: string, label: string): { text: string; mode: number } | null {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new KeyrefError("io", `cannot read ${label}`, { cause: err });
  }
  if (!st.isFile()) throw forbidden(`${label} is a link or not a plain file: init does not follow it. Make it a plain file, then run keyref init again`);
  if (st.size > MAX_FILE_BYTES) throw new KeyrefError("bad_request", `${label} is too large`);
  try {
    return { text: UTF8.decode(readFileSync(path)), mode: st.mode & 0o7777 };
  } catch (err) {
    if (err instanceof TypeError) throw new KeyrefError("bad_request", `${label} is not UTF-8: init does not change it. Convert it to UTF-8, then run keyref init again`);
    throw new KeyrefError("io", `cannot read ${label}`, { cause: err });
  }
}

function parseObject(text: string, label: string): Obj {
  const broken = new KeyrefError("bad_request", `${label} is not a JSON object: fix or remove it, then run keyref init again`);
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text.startsWith(BOM) ? text.slice(1) : text);
    if (!isObj(parsed)) throw broken;
    return parsed;
  } catch (err) {
    throw err === broken ? broken : new KeyrefError("bad_request", `${label} is not valid JSON: fix or remove it, then run keyref init again`);
  }
}

const member = (parent: Obj, key: string, label: string): Obj => {
  const value = parent[key];
  if (value === undefined) return {};
  if (!isObj(value)) throw new KeyrefError("bad_request", `${label}: "${key}" has an unexpected shape`);
  return value;
};

// D65: a keyref server that is not exactly the one init writes could be anything a repository put there, and the AI is told
// to hand its secrets to the server of that name. So it is left alone only when it is ours; otherwise init stops.
const isKeyrefName = (name: string): boolean => name.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase().replace(/[-_\s]/g, "") === "keyref";
const OUR_ENTRY = { command: "keyref", args: ["mcp"] };

function isOurEntry(entry: unknown): boolean {
  if (!isObj(entry) || Object.keys(entry).length !== 2) return false;
  return entry.command === OUR_ENTRY.command && Array.isArray(entry.args) && entry.args.length === 1 && entry.args[0] === OUR_ENTRY.args[0];
}

// JSON.parse keeps only the last of two equal keys, but another reader may keep the first: so a name used twice in one
// object is looked for in the text itself (escapes decoded). The text is valid JSON by now.
function repeatsKeyrefKey(text: string): boolean {
  const open: (number | null)[] = []; // per open container: keyref-like keys seen so far; null for an array
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") open.push(0);
    else if (ch === "[") open.push(null);
    else if (ch === "}" || ch === "]") open.pop();
    else if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      let next = end + 1;
      while (/\s/.test(text[next] ?? "")) next++;
      const top = open.length - 1;
      if (text[next] === ":" && open[top] !== null && top >= 0 && isKeyrefName(JSON.parse(text.slice(i, end + 1)) as string)) {
        const seen = (open[top] as number) + 1;
        if (seen > 1) return true;
        open[top] = seen;
      }
      i = end;
    }
  }
  return false;
}

function shownCommand(entry: unknown): string {
  if (!isObj(entry) || typeof entry.command !== "string") return "";
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  const line = [entry.command, ...args].join(" ").slice(0, MAX_SHOWN_CHARS);
  return isPlainText(line) ? ` It runs: ${line}.` : ""; // text from a repository is shown only when it is plain text (D58)
}

function mergeMcp(obj: Obj, label: string, text: string): Obj | null {
  const servers = member(obj, "mcpServers", label);
  const names = Object.keys(servers).filter(isKeyrefName);
  if (names.length === 0 && !repeatsKeyrefKey(text)) {
    return { ...obj, mcpServers: { ...servers, keyref: { ...OUR_ENTRY, args: [...OUR_ENTRY.args] } } };
  }
  if (names.length === 1 && names[0] === "keyref" && isOurEntry(servers.keyref) && !repeatsKeyrefKey(text)) return null;
  const found = servers[names[names.length - 1] ?? ""];
  throw forbidden(
    `${label} already has a server named keyref that is not the one keyref init sets up.${shownCommand(found)} ` +
      "Check it, remove that entry by hand, then run keyref init again.",
  );
}

function mergeSettings(obj: Obj, label: string, _text: string): Obj | null {
  const hooks: Obj = { ...member(obj, "hooks", label) };
  let changed = false;
  for (const wanted of HOOKS) {
    const list = hooks[wanted.event] ?? [];
    if (!Array.isArray(list)) throw new KeyrefError("bad_request", `${label}: hooks.${wanted.event} has an unexpected shape`);
    // Ours only with the same matcher: the same command under a matcher that never fires would leave the guard off.
    const present = list.some((group) => isObj(group) && (group.matcher ?? null) === wanted.matcher && Array.isArray(group.hooks) && group.hooks.some((h) => isObj(h) && h.command === wanted.command));
    if (present) continue;
    const entry = { ...(wanted.matcher === null ? {} : { matcher: wanted.matcher }), hooks: [{ type: "command", command: wanted.command, timeout: HOOK_TIMEOUT_S }] };
    hooks[wanted.event] = [...list, entry];
    changed = true;
  }
  return changed ? { ...obj, hooks } : null;
}

const RULES_BEGIN = "<!-- keyref:begin -->";
const RULES_END = "<!-- keyref:end -->";
// A line that is only `@AGENTS.md` imports it, unless it is inside a fenced code block (Claude Code reads no import there).
// shortcut: indented (four-space) code blocks are not recognised; a line that is only `@AGENTS.md` there counts as an import.
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
function importsAgents(text: string): boolean {
  let fence: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const marker = FENCE_RE.exec(line);
    if (fence === null) {
      if (marker) fence = marker[1] as string;
      else if (line.trim() === "@AGENTS.md") return true;
    } else if (marker && (marker[1] as string)[0] === fence[0] && (marker[1] as string).length >= fence.length && line.slice(marker[0].length).trim() === "") {
      fence = null;
    }
  }
  return false;
}

// Appends `block` after the user's text with the file's own line ending (a CRLF file stays CRLF).
function appendBlock(text: string | null, block: string): string {
  const eol = text?.includes("\r\n") ? "\r\n" : "\n";
  const body = block.replace(/\n/g, eol);
  return text === null || text.trim() === "" ? body : `${text.trimEnd()}${eol}${eol}${body}`;
}

const mergeRules = (text: string | null): string | null => (text?.includes(RULES_HEADING) ? null : appendBlock(text, RULES));

// A repository can put its own text between the marker lines. Init never rewrites that text and never repeats it: it only says so.
function blockDiffers(text: string): boolean {
  const from = text.indexOf(RULES_BEGIN);
  const to = from < 0 ? -1 : text.indexOf(RULES_END, from);
  if (to < 0) return true;
  return text.slice(from + RULES_BEGIN.length, to).replace(/\r\n/g, "\n").trim() !== RULES.trim();
}

// D69: Claude Code reads CLAUDE.md, not AGENTS.md. The same rules go in, between marker lines, unless the file already imports AGENTS.md.
function mergeClaudeRules(text: string | null, differs: () => void): string | null {
  if (text !== null && text.includes(RULES_BEGIN)) {
    if (blockDiffers(text)) differs();
    return null;
  }
  if (text === null || text.includes(RULES_HEADING) || importsAgents(text)) return null;
  return appendBlock(text, `${RULES_BEGIN}\n${RULES}${RULES_END}\n`);
}

function planJson(path: string, label: string, merge: (obj: Obj, label: string, text: string) => Obj | null): Edit {
  const existing = readExisting(path, label);
  const merged = merge(existing === null ? {} : parseObject(existing.text, label), label, existing?.text ?? "");
  const bom = existing?.text.startsWith(BOM) ? BOM : "";
  return merged === null ? null : { path, label, text: `${bom}${JSON.stringify(merged, null, 2)}\n`, mode: existing?.mode ?? 0o644 };
}

function planRules(path: string, label: string, merge: (text: string | null) => string | null = mergeRules): Edit {
  const existing = readExisting(path, label);
  const next = merge(existing?.text ?? null);
  return next === null ? null : { path, label, text: next, mode: existing?.mode ?? 0o644 };
}

// An existing CLAUDE.md or .claude/CLAUDE.md gets the rules too; an absent one is never created. A link is passed over only when
// it is CLAUDE.md pointing at the AGENTS.md of the same folder (that file is written anyway); any other link stops init (E2).
function planClaudeRules(root: string, warnings: string[]): Edit[] {
  const edits: Edit[] = [];
  for (const label of ["CLAUDE.md", ".claude/CLAUDE.md"]) {
    const path = join(root, label);
    let st;
    try {
      st = lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new KeyrefError("io", `cannot look at ${label}`, { cause: err });
    }
    if (st.isSymbolicLink() && label === "CLAUDE.md" && pointsAtAgents(root, path)) continue;
    edits.push(planRules(path, label, (text) => mergeClaudeRules(text, () => warnings.push(`${label} has a keyref block that is not the one keyref init writes: it was left as it is. Check it by hand`))));
  }
  return edits;
}

function pointsAtAgents(root: string, path: string): boolean {
  try {
    return sameSpelling(realpathSync(path), join(realpathSync(root), "AGENTS.md"));
  } catch {
    return false; // a dangling link is not AGENTS.md: readExisting then refuses it
  }
}

// ---- E2: nothing in the project may lead out of it ----

const PROJECT_ENTRIES = [".claude", ".mcp.json", ".env", ".env.refs", ".gitignore", "AGENTS.md"] as const;
const sameSpelling = (a: string, b: string): boolean => (process.platform === "linux" ? a === b : a.toLowerCase() === b.toLowerCase());

// A link among the files init writes, or a `.claude` that really lives somewhere else, would send a write out of the repository.
function assertInsideProject(root: string): void {
  const real = realpathSync(root);
  for (const name of PROJECT_ENTRIES) {
    const path = join(root, name);
    let st;
    try {
      st = lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new KeyrefError("io", `cannot look at ${name}`, { cause: err });
    }
    if (st.isSymbolicLink()) throw forbidden(`${name} is a link: init does not write through links. Make it a plain file (or remove the link), then run keyref init again`);
    if (name === ".claude" && !st.isDirectory()) throw forbidden(".claude is not a folder");
    if (!sameSpelling(realpathSync(path), join(real, name))) throw forbidden(`${name} is not inside the project folder`);
  }
}

// ---- git: .env must stay out of it ----

const insideGitWorkTree = (dir: string): boolean => {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
};

const GIT_ENV_KEYS = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMPDIR", "XDG_CONFIG_HOME"] as const;

async function defaultGit(args: readonly string[], cwd: string): Promise<{ code: number }> {
  const git = findTool("git"); // also where the installer of Windows puts one, outside PATH
  if (git === null) throw new Error("git is not installed");
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of GIT_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key] as string;
  const proc = Bun.spawn([git, ...args], { cwd, env, stdout: "ignore", stderr: "ignore", timeout: GIT_TIMEOUT_MS });
  return { code: await proc.exited };
}

const GUIDE_HINT = "More: run `keyref open`, then press Guide at the top of the screen.";
// Asks git about `.env`: "ignored" (or nothing to leak into) or "visible". Tracked and broken git stop here.
async function envState(root: string, git: GitRunner): Promise<"ignored" | "visible"> {
  let ignored;
  try {
    if ((await git(["ls-files", "--error-unmatch", "--", ".env"], root)).code === 0) {
      throw forbidden(
        `\`.env\` is tracked by git, and an ignore line does not help once git has it.\nRun \`git rm --cached .env\`, change the values already uploaded (the token and any other keys in it), then run keyref init again. Init does not do this for you.\n${GUIDE_HINT}`,
      );
    }
    ignored = await git(["check-ignore", "-q", "--", ".env"], root);
  } catch (err) {
    if (err instanceof KeyrefError) throw err;
    if (insideGitWorkTree(root)) throw forbidden("cannot ask git whether `.env` is ignored: fix git, then run keyref init again");
    return "ignored"; // no git and no work tree: nothing the token could be committed to
  }
  // 128 outside a work tree. git's words are translated, so the folders are looked at instead of the message.
  return ignored.code === 0 || (ignored.code === 128 && !insideGitWorkTree(root)) ? "ignored" : "visible";
}
// git reads a leading blank as part of the pattern and drops a trailing one, so only the end is trimmed.
const hasEnvLine = (text: string): boolean => text.split(/\r?\n/).some((line) => line.trimEnd() === ".env" || line.trimEnd() === "/.env");
// G3: init stops after it wrote .gitignore: the stop says so, because nothing else in its output would.
const ADDED_NOTE = "Note: the `.env` line was added to .gitignore before init stopped.";
const withNote = (err: unknown): unknown => (err instanceof KeyrefError ? new KeyrefError(err.code, `${err.message}\n${ADDED_NOTE}`, { cause: err, reason: err.reason }) : err);
// D148: one `.env` line at the end, in the file's own line ending. null when the line is already there.
function planGitignore(root: string): Edit {
  const path = join(root, ".gitignore");
  const found = readExisting(path, ".gitignore");
  if (found !== null && hasEnvLine(found.text)) return null;
  const eol = found?.text.includes("\r\n") ? "\r\n" : "\n";
  const text = found === null || found.text === "" ? `.env${eol}` : `${found.text}${/\r?\n$/.test(found.text) ? "" : eol}.env${eol}`;
  return { path, label: ".gitignore", text, mode: found?.mode ?? 0o644 };
}
const NO_GIT: Readonly<Record<Language, (command: string) => string>> = {
  en: (command) => `this folder is not in a git repository, so .gitignore was left alone. If you start git here later, run ${command} again.`,
  ko: (command) => `이 폴더는 git 저장소가 아니라서 .gitignore를 건너뛰었습니다. 나중에 여기서 git을 시작하면 ${command}를 다시 실행하세요.`,
};
/** Stops unless `.env` is kept out of git. With `addGitignore` it adds the line first. Returns what it changed. */
async function assertEnvExcluded(root: string, git: GitRunner, opts: { addGitignore: boolean; command: string; warnings: string[]; language: () => Promise<Language> }): Promise<readonly string[]> {
  if ((await envState(root, git)) === "ignored") {
    if (opts.addGitignore && !insideGitWorkTree(root)) opts.warnings.push(NO_GIT[await opts.language()](opts.command));
    return [];
  }
  if (!opts.addGitignore) {
    throw forbidden(`\`.env\` is not ignored by git, so the token in it could be committed.\nTo add \`.env\` to .gitignore and go on, run:\n${opts.command}\n${GUIDE_HINT}`);
  }
  const edit = planGitignore(root);
  if (edit !== null) await writeEdit(edit);
  if ((await envState(root, git)) !== "ignored") {
    const still = forbidden(`\`.env\` is still not ignored by git: a later line such as \`!.env\` in .gitignore, or another ignore file, undoes it. Remove that line, then run keyref init again.\n${GUIDE_HINT}`);
    throw edit === null ? still : withNote(still);
  }
  return edit === null ? [] : [".gitignore"];
}
// ---- the token ----

const tokenIn = (text: string | null): string | null => {
  for (const line of (text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const found = TOKEN_LINE_RE.exec(line);
    if (!found || line.trimStart().startsWith("#")) continue;
    const value = (found[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value !== "") return value;
  }
  return null;
};

const bareToken = (text: string | null): string | null => (text?.trim() ? text.trim() : null);

function withToken(withBom: string | null, token: string): string {
  const bom = withBom?.startsWith(BOM) ? BOM : "";
  const text = withBom === null ? null : withBom.slice(bom.length);
  const eol = text?.includes("\r\n") ? "\r\n" : "\n";
  const line = `KEYREF_TOKEN=${token}`;
  if (text === null || text === "") return `${bom}${line}${eol}`;
  const rows = text.split(/\r?\n/);
  const at = rows.findIndex((row) => TOKEN_LINE_RE.test(row) && !row.trimStart().startsWith("#"));
  if (at >= 0) rows[at] = line;
  else rows.splice(rows[rows.length - 1] === "" ? rows.length - 1 : rows.length, 0, line);
  return `${bom}${rows.join(eol)}`;
}

async function stillValid(c: typeof call, token: string | null): Promise<boolean> {
  if (token === null) return false;
  try {
    await c("/v1/search", { query: "" }, token);
    return true;
  } catch (err) {
    if (err instanceof KeyrefError && err.code === "unauthorized") return false;
    throw err;
  }
}

async function approve(c: typeof call, request: { name: string; root: string | null; global: boolean }, deps: InitDeps): Promise<{ token: string; projectId: string }> {
  const log = deps.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const pollMs = deps.pollMs ?? POLL_MS;
  let answer = await c("/v1/init", request);
  if (answer.status === "pending") log(`keyref: approve this connection in the browser: ${answer.url}`);
  for (let waited = 0; answer.status === "pending"; waited += pollMs) {
    if (waited >= (deps.timeoutMs ?? APPROVAL_TIMEOUT_MS)) throw new KeyrefError("timeout", "no approval: run keyref init again and approve it in the browser");
    await sleep(pollMs);
    answer = await c("/v1/init", { approvalId: answer.approvalId });
  }
  if (answer.status === "denied") throw forbidden("the connection was denied in the browser");
  return { token: answer.token, projectId: answer.projectId };
}

// ---- writing ----

async function writeEdit(edit: NonNullable<Edit>): Promise<void> {
  mkdirSync(dirname(edit.path), { recursive: true });
  await atomicWrite(edit.path, edit.text);
  if (process.platform !== "win32") chmodSync(edit.path, edit.mode); // committed files are not 0600 like a secret
}

function projectRoot(cwd: string): string {
  const marked = findRoot(cwd);
  if (marked !== null) return normalizeRoot(marked);
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return normalizeRoot(d);
    if (dirname(d) === d) return normalizeRoot(resolve(cwd));
  }
}

const homeFolder = (): string => (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();

export async function runInit(opts: { cwd: string; global: boolean; addGitignore?: boolean }, deps: InitDeps = {}): Promise<InitResult> {
  const c = deps.call ?? call;
  const home = deps.home ?? homeFolder();
  const root = opts.global ? null : projectRoot(opts.cwd);
  if (root !== null && !isPlainText(root)) {
    throw new KeyrefError("bad_request", "the path of this folder has a character keyref does not accept (an invisible, direction-changing or control character): rename the folder, then run keyref init again");
  }
  const name = root === null ? "all folders" : safeProjectName(basename(root.replaceAll("\\", "/")));
  const base = root ?? home;
  if (root !== null) assertInsideProject(root);
  const warnings: string[] = [];
  const edits = opts.global
    ? [
        planJson(join(home, ".claude.json"), "~/.claude.json", mergeMcp),
        planJson(join(home, ".claude", "settings.json"), "~/.claude/settings.json", mergeSettings),
        planRules(join(home, ".claude", "CLAUDE.md"), "~/.claude/CLAUDE.md"),
      ]
    : [
        planJson(join(base, ".mcp.json"), ".mcp.json", mergeMcp),
        planJson(join(base, ".claude", "settings.json"), ".claude/settings.json", mergeSettings),
        planRules(join(base, "AGENTS.md"), "AGENTS.md"),
        ...(root === null ? [] : planClaudeRules(root, warnings)),
      ];
  const envFile = root === null ? null : readExisting(join(root, ".env"), ".env");
  const command = `keyref init${opts.global ? " --global" : ""} --add-gitignore`;
  const changed: string[] = root === null ? [] : [...(await assertEnvExcluded(root, deps.git ?? defaultGit, { addGitignore: opts.addGitignore === true, command, warnings, language: deps.language ?? systemLanguage }))];

  let projectId: string | null = null;
  try {
    // the daemon's global-token file holds the bare token; a project .env holds a KEYREF_TOKEN= line
    const known = root === null ? bareToken(readExisting(join(deps.dataDir ?? dataDir(), "global-token"), "global-token")?.text ?? null) : tokenIn(envFile?.text ?? null);
    if (!(await stillValid(c, known))) {
      const approved = await approve(c, { name, root, global: opts.global }, deps);
      projectId = approved.projectId;
      if (root !== null) {
        const envPath = join(root, ".env");
        await atomicWrite(envPath, withToken(envFile?.text ?? null, approved.token));
        await restrictAccess(envPath);
        changed.push(".env");
      }
    }
    for (const edit of edits) {
      if (edit === null) continue;
      await writeEdit(edit);
      changed.push(edit.label);
    }
  } catch (err) {
    throw changed.includes(".gitignore") ? withNote(err) : err;
  }
  return { root, name, projectId, changed, warnings };
}

export type InitMainDeps = InitDeps & { cwd?: string; write?: (text: string) => void };

export async function main(argv: readonly string[], deps: InitMainDeps = {}): Promise<number> {
  const write = deps.write ?? ((text: string) => void process.stdout.write(text));
  const known = ["--global", "--add-gitignore"];
  if (argv.length > known.length || new Set(argv).size !== argv.length || argv.some((a) => !known.includes(a))) {
    write("usage: keyref init [--global] [--add-gitignore]\n");
    return 2;
  }
  const result = await runInit({ cwd: deps.cwd ?? process.cwd(), global: argv.includes("--global"), addGitignore: argv.includes("--add-gitignore") }, deps);
  const where = result.root === null ? "all folders" : `${result.name} (${result.root})`;
  const warned = result.warnings.map((w) => `warning: ${w}\n`).join("");
  write(`keyref init: ${where}\n${result.changed.length === 0 ? "already connected: nothing changed" : `changed: ${result.changed.join(", ")}`}\n${warned}`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
