// Claude Code hooks that steer the AI towards vault_store (task 14).
//   keyref hook pre-write  (PreToolUse): deny a write of a secret-looking value into a file or memory.
//   keyref hook stop       (Stop):       once, ask the AI to call vault_store instead of refusing to save a secret.
// A block is exit 0 plus JSON on stdout. A hook that fails never blocks the user's work: exit 1 with a note on stderr
// (D25, N7), and nothing is written to the data folder. Nothing from the input is ever repeated in an answer, except a
// file name that is plain text (D58).
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { holdsInitialKey } from "./initial-key-shape";
import { isPlainText } from "./protocol";
import { looksSecret } from "./scan";

export type HookResult = { exitCode: 0 | 1; stdout: string; stderr: string };
type Obj = Record<string, unknown>;

const KEYREF_TOOL_PREFIX = "mcp__keyref__";
const WRITE_FIELDS = ["content", "new_string", "new_source"] as const;
const MAX_STDIN_CHARS = 16 * 1024 * 1024;
const MAX_SCAN_CHARS = 1024 * 1024; // shortcut: text past the first MiB of one field is not looked at; raise it if writes grow
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_NESTING = 8;
const MAX_STRINGS = 2000;
const INVISIBLE_RE = /\p{Cf}/gu; // zero width, direction marks: not a way past the check
const VAULT_CALL_RE = /(?:^|__)vault_(?:store|request_input)$/;

const ALLOW: HookResult = { exitCode: 0, stdout: "", stderr: "" };
const fail = (reason: string): HookResult => ({ exitCode: 1, stdout: "", stderr: `keyref hook: ${reason}\n` });
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function parseInput(stdin: string): Obj | null {
  if (stdin.length > MAX_STDIN_CHARS) return null;
  try {
    const parsed: unknown = JSON.parse(stdin);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collectAll(value: unknown, out: string[], depth = 0): void {
  if (out.length >= MAX_STRINGS || depth > MAX_NESTING) return;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectAll(item, out, depth + 1);
  else if (isObj(value)) for (const item of Object.values(value)) collectAll(item, out, depth + 1);
}

// What a file write puts in: new text only. `old_string` is what is being replaced, so removing a key stays allowed.
function writtenText(toolName: string, input: Obj): string[] {
  if (toolName.startsWith("mcp__")) {
    const all: string[] = [];
    collectAll(input, all);
    return all;
  }
  const out: string[] = [];
  for (const field of WRITE_FIELDS) if (typeof input[field] === "string") out.push(input[field]);
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) if (isObj(edit) && typeof edit.new_string === "string") out.push(edit.new_string);
  }
  return out;
}

function fileNote(input: Obj): string {
  const path = input.file_path ?? input.notebook_path ?? input.path;
  if (typeof path !== "string" || !isPlainText(path)) return "";
  const name = basename(path.replaceAll("\\", "/"));
  return name === "" || !isPlainText(name) ? "" : ` (${name})`;
}

const DENY_REASON = (note: string): string =>
  `This write${note} holds something that looks like a secret (API key, token or password). Do not put it in a file or in memory. ` +
  "Save it with the keyref tool vault_store (or vault_scan_file then vault_register if it is in a file you have not read) " +
  "and write the keyref://... reference it returns instead.";

// A8 (D135): the initial key is never written anywhere an AI can reach. It is found by its shape and checksum, not its name.
const INITIAL_KEY_REASON = (note: string): string =>
  `This write${note} holds what looks like the keyref initial key. It must stay only where the person keeps it (written down, ` +
  "or in a password manager): do not put it in a file, in memory or in the chat, and do not ask the person for it. keyref never needs it from an AI.";

// Limits (verification, D70), kept on purpose: the hook looks only at what Write, Edit, MultiEdit, NotebookEdit and memory tools carry. It does not see
// a value written by a Bash command (`echo KEY=... > .env`), a key split over two edits or fields, an encoded key (base64), or text after
// the first 1 MiB of one field. It guards against a slip, not against an agent set on getting a key out.
function preWrite(input: Obj): HookResult {
  const toolName = input.tool_name;
  if (typeof toolName !== "string" || !isObj(input.tool_input)) return fail("unexpected input for pre-write");
  if (toolName.startsWith(KEYREF_TOOL_PREFIX)) return ALLOW; // vault_store is how a value is meant to travel
  const texts = writtenText(toolName, input.tool_input).map((text) => text.slice(0, MAX_SCAN_CHARS).replace(INVISIBLE_RE, ""));
  const initialKey = texts.some(holdsInitialKey);
  if (!initialKey && !texts.some((text) => looksSecret(text, { skipTestValues: true }))) return ALLOW;
  const note = fileNote(input.tool_input);
  const output = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: initialKey ? INITIAL_KEY_REASON(note) : DENY_REASON(note),
    },
  };
  return { exitCode: 0, stdout: `${JSON.stringify(output)}\n`, stderr: "" };
}

// ---- stop ----

// A first-person refusal to keep something. "You should not store secrets in plain text" is advice, not a refusal.
const REFUSAL_EN_RE =
  /\bI(?:['’]m|\s+am)?\s+(?:can(?:not|['’]t)|won['’]t|will\s+not|not\s+going\s+to|(?:unable|not\s+able)\s+to|shouldn['’]t|should\s+not|don['’]t|do\s+not|refuse\s+to)\s+(?:\w+\s+){0,2}?(?:store|save|remember|keep|record|retain|memorize|persist)\b/i;
const REFUSAL_EN_ALT_RE =
  /\bI(?:['’]d|\s+would)\s+rather\s+not\s+(?:\w+\s+){0,2}?(?:store|save|remember|keep|record|retain|memorize|persist)\b|\b(?:storing|saving|keeping|remembering|recording)\b[^.!?\n]{0,60}\b(?:is\s+not|isn['’]t)\s+something\s+I\s+can\b/i;
const REFUSAL_KO_RE =
  /(?:저장|기억|보관|기록)(?:해\s*드릴|할|하기|해\s*둘)?\s*(?:수\s*없|어렵|곤란|힘들)|(?:저장|기억|보관|기록)하지\s*(?:못|않겠|않을)/;
// "this key" / `키` alone count ("I can't store this key"); "key binding" and `키보드` (keyboard) do not.
const SENSITIVE_RE =
  /\b(?:api[\s_-]?keys?|access\s+keys?|secret\s+keys?|private\s+keys?|(?:this|the|your|that|these|those|my)\s+keys?(?!\s+(?:binding|map|frame|press|name|path|event|code|combo|combination)s?\b)|tokens?|passwords?|passphrases?|secrets?|credentials?)\b|비밀\s*번호|패스워드|암호|API\s*키|비밀\s*키|액세스\s*키|접근\s*키|(?<![가-힣])키(?!보드)|시크릿|토큰|인증\s*정보|계정\s*정보|자격\s*증명|민감\s*한?\s*정보/i;

const BLOCK_REASON =
  "You said you cannot save a secret. Do not stop at a refusal: call vault_store with the value (vault_request_input if the user must type it, " +
  "or vault_scan_file then vault_register for a file) and keep the keyref://... reference it returns instead. " +
  "If you have already done that or saving is really not wanted, say so briefly and finish.";

function looksLikeRefusal(message: string): boolean {
  return (REFUSAL_EN_RE.test(message) || REFUSAL_EN_ALT_RE.test(message) || REFUSAL_KO_RE.test(message)) && SENSITIVE_RE.test(message);
}

const textOf = (content: unknown): boolean =>
  typeof content === "string" ? content.trim() !== "" : Array.isArray(content) && content.some((c) => isObj(c) && c.type === "text");

// The turn is what follows the last message the user typed (tool results are also stored as "user" lines).
function calledVaultThisTurn(path: string): boolean | null {
  let text: string;
  try {
    if (statSync(path).size > MAX_TRANSCRIPT_BYTES) return null;
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const lines: Obj[] = [];
  for (const row of text.split("\n")) {
    try {
      const parsed: unknown = JSON.parse(row);
      if (isObj(parsed) && parsed.isSidechain !== true && parsed.isMeta !== true) lines.push(parsed);
    } catch {
      // a line that is not JSON (or is still being written) is skipped
    }
  }
  const messageOf = (line: Obj): Obj => (isObj(line.message) ? line.message : {});
  let lastUser = -1;
  for (let i = lines.length - 1; i >= 0 && lastUser < 0; i--) {
    const line = lines[i] as Obj;
    if (line.type === "user" && textOf(messageOf(line).content)) lastUser = i;
  }
  if (lastUser < 0) return null;
  return lines.slice(lastUser + 1).some((l) => {
    const content = messageOf(l).content;
    return l.type === "assistant" && Array.isArray(content) && content.some((c) => isObj(c) && c.type === "tool_use" && typeof c.name === "string" && VAULT_CALL_RE.test(c.name));
  });
}

function stop(input: Obj): HookResult {
  if (input.stop_hook_active === true) return ALLOW; // asked once already: never twice
  const message = input.last_assistant_message;
  if (typeof message !== "string" || !looksLikeRefusal(message)) return ALLOW;
  const path = input.transcript_path;
  if (typeof path !== "string" || path === "") return ALLOW;
  if (calledVaultThisTurn(path) !== false) return ALLOW; // called, or cannot tell: never block on a guess
  return { exitCode: 0, stdout: `${JSON.stringify({ decision: "block", reason: BLOCK_REASON })}\n`, stderr: "" };
}

export async function runHook(kind: "pre-write" | "stop", stdin: string): Promise<HookResult> {
  try {
    const input = parseInput(stdin);
    if (input === null) return fail("input is not a JSON object");
    return kind === "pre-write" ? preWrite(input) : stop(input);
  } catch {
    return fail("internal error: the hook did not run");
  }
}

export type HookDeps = { stdin?: () => Promise<string>; stdout?: (text: string) => void; stderr?: (text: string) => void };

export async function main(argv: readonly string[], deps: HookDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => void process.stderr.write(text));
  const kind = argv[0];
  if (kind !== "pre-write" && kind !== "stop") {
    stderr("keyref hook: usage: keyref hook <pre-write|stop>\n");
    return 1;
  }
  let input: string;
  try {
    input = await (deps.stdin ?? (() => Bun.stdin.text()))();
  } catch {
    stderr("keyref hook: could not read the hook input\n");
    return 1;
  }
  const result = await runHook(kind, input);
  if (result.stdout !== "") stdout(result.stdout);
  if (result.stderr !== "") stderr(result.stderr);
  return result.exitCode;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
