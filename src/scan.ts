// Finding secret-looking values in a file for `vault_scan_file`, and replacing them once they are stored (task 12).
// The values stay in this process: a candidate leaves it as id, line, label, type and length only (S16).
import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { KeyrefError } from "./errors";
import { atomicWrite } from "./platform";

export type SecretType = "openai" | "anthropic" | "github" | "aws" | "slack" | "jwt" | "private-key" | "password" | "generic";
export type Candidate = { id: string; line: number; label: string; type: SecretType; length: number };

export type Scanner = {
  scanFile(root: string, path: string, lines?: readonly [number, number]): Promise<Candidate[]>;
  /** For mcp.ts to send to /v1/store. Not found or expired: KeyrefError("not_found"). */
  takeValue(id: string): string;
  /** KeyrefError("conflict") when the file changed since the scan. */
  replaceCandidate(id: string, ref: string): Promise<void>;
};

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CANDIDATES = 50;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_LABEL_CHARS = 64;
const NAME_LOOKBACK_CHARS = 128; // a key name is short; looking further back made a long line quadratic (E3)
const MAX_HITS = 2000; // shortcut: past this many values in one text the rest are ignored; raise it if real files need more
const REF_RE = /^keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref$/;

type Hit = { start: number; end: number; type: SecretType; name: string | null };

// Provider tokens. Order matters: an Anthropic key also fits the OpenAI shape, so it is taken first and the overlap skipped.
const PROVIDERS: readonly (readonly [SecretType, RegExp])[] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{16,}[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|(?![\s\S]))/g],
  ["anthropic", /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/g],
  ["openai", /(?<![A-Za-z0-9_-])sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g],
  ["github", /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g],
  ["aws", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g],
  ["slack", /(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ["jwt", /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
];

// `NAME = value`, `"name": "value"`, `name: 'value'`. The name must sound secret; the value is quoted or one bare word.
const SECRET_NAME_RE = /pass(?:word|wd)?|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth|(?:^|[_.-])key$/i;
const ASSIGNMENT_RE = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*[:=][ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'#,;]+))/g;
const NAME_PASSWORD_RE = /pass|pwd/i;
const ENV_LOOKUP_RE = /^(?:process\.env|os\.environ|import\.meta\.env|env\.|ENV\[|getenv|System\.getenv)/i;
const PLACEHOLDER_RE = /^(?:x{4,}|\*+|\.+|changeme|change[-_]me|your[-_ ]|example|placeholder|dummy|sample|redacted|undefined|todo)|<[^>]*>|x{6,}|\*{4,}/i;

const GENERATED_SHAPE_RE = /^[A-Za-z0-9+/=]{16,}$/;
const LONG_NUMBER_RE = /^\d{24,}$/; // 24 digits or more behind a secret-sounding name: a generated number (hex made only of digits is one too)

// shortcut: a heuristic, not entropy analysis; it misses a low-variety password and only sees values that are assigned.
function plausibleValue(value: string): boolean {
  if (value.length < 8 || value.length > 4096 || /\s/.test(value)) return false;
  if (/^[$<{%[(]/.test(value) || value.startsWith("keyref://") || ENV_LOOKUP_RE.test(value) || value.includes("(")) return false;
  // A long mix of letters and digits is a generated value: its first letters can spell `todo` or `xxxx` by chance (r6: about 2 in a million).
  const generated = GENERATED_SHAPE_RE.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);
  if ((!generated && PLACEHOLDER_RE.test(value)) || new Set(value).size < 6) return false;
  const letter = /[A-Za-z]/.test(value);
  const digit = /\d/.test(value);
  const upper = /[A-Z]/.test(value);
  const lower = /[a-z]/.test(value);
  const symbol = /[^A-Za-z0-9\-_.]/.test(value);
  return (letter && digit) || (upper && lower && symbol) || (value.length >= 20 && upper && lower) || LONG_NUMBER_RE.test(value);
}

// D70: a short value made of well-known test words (`password123`, `test-token-123`, `abc12345`, `changeme`) is a fixture, not a
// secret. Only used where a false alarm is costly (the write hook), and only when the value was judged by its name: a key in a
// provider's shape is found by providerHits and never passes through here.
// shortcut: a real short password that contains one of these words is let through by the hook; scan_file still lists it.
const OBVIOUS_TEST_MAX_CHARS = 32;
const OBVIOUS_TEST_RE = /test|example|dummy|fake|sample|demo|placeholder|change[-_]?me|insecure|secret|pass|postgres|mysql|admin|root|default|letmein|qwerty|hunter|foobar|(?:^|[^a-z])dev(?:[^a-z]|$)|1234|abcd|abc1|0000|^abc/;
const LEET: Readonly<Record<string, string>> = { "0": "o", "3": "e", "4": "a", "5": "s", "@": "a", $: "s" };
// r4 (D71): a long run of letters and digits with no separator (hex, base62, base64) is what a generated secret looks like, and its
// letters can spell `abcd` or `1234` by chance: it is never taken for a fixture. Fixtures have words, dashes or are short.
const RANDOM_SHAPE_RE = GENERATED_SHAPE_RE;
const obviousTestValue = (value: string): boolean => {
  if (value.length > OBVIOUS_TEST_MAX_CHARS || RANDOM_SHAPE_RE.test(value)) return false;
  const plain = value.toLowerCase();
  return OBVIOUS_TEST_RE.test(plain) || OBVIOUS_TEST_RE.test(plain.replace(/[0345@$]/g, (c) => LEET[c] ?? c)); // s3cretpass reads as secretpass
};

const overlaps = (hits: readonly Hit[], start: number, end: number): boolean => hits.some((h) => start < h.end && end > h.start);

function providerHits(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const [type, re] of PROVIDERS) {
    for (const m of text.matchAll(re)) {
      if (hits.length >= MAX_HITS) return hits;
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (!overlaps(hits, start, end)) hits.push({ start, end, type, name: null });
    }
  }
  return hits;
}

function assignmentHits(text: string, taken: readonly Hit[], skipTestValues: boolean): Hit[] {
  const hits: Hit[] = [];
  for (const m of text.matchAll(ASSIGNMENT_RE)) {
    if (hits.length >= MAX_HITS) break;
    const name = m[1] as string;
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    const closingQuote = m[4] === undefined ? 1 : 0;
    const end = (m.index ?? 0) + m[0].length - closingQuote;
    const start = end - value.length;
    if (APP_TOKEN_VALUE_RE.test(value)) continue;
    if (skipTestValues && obviousTestValue(value)) continue;
    if (!SECRET_NAME_RE.test(name) || !plausibleValue(value) || overlaps(taken, m.index ?? 0, end) || overlaps(hits, start, end)) continue;
    hits.push({ start, end, type: NAME_PASSWORD_RE.test(name) ? "password" : "generic", name });
  }
  return hits;
}

// The key name just before a provider token on its line (`GITHUB_TOKEN=ghp_…`, `"token": "…"`), or null.
function nameBefore(text: string, start: number): string | null {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const from = Math.max(lineStart, start - NAME_LOOKBACK_CHARS);
  const m = /([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*[:=][ \t]*["']?$/.exec(text.slice(from, start));
  if (m === null || (from > lineStart && m.index === 0)) return null; // a name cut off by the window is not a name
  return m[1] ?? null;
}

// E4, G1: the app's own token (`krt_` + 43 base64url characters, from 32 random bytes) is the link to keyref, not a secret to
// move into it. Only a value of exactly that shape is passed over, whatever its name; a random token can also look like an
// OpenAI key (`sk-` and a digit), so only that provider shape is passed over inside one.
// shortcut: a secret of the OpenAI shape written as `krt_` + 43 characters is not found; the other provider shapes still are.
const APP_TOKEN_VALUE_RE = /^krt_[A-Za-z0-9_-]{43}$/;
const APP_TOKEN_RE = /(?<![A-Za-z0-9_-])krt_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

function withoutAppTokens(text: string, hits: readonly Hit[]): Hit[] {
  if (!hits.some((h) => h.type === "openai")) return [...hits];
  const spans = [...text.matchAll(APP_TOKEN_RE)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const);
  return hits.filter((h) => !(h.type === "openai" && spans.some(([from, to]) => h.start >= from && h.end <= to)));
}

function detect(text: string, skipTestValues: boolean): Hit[] {
  const providers = withoutAppTokens(text, providerHits(text));
  const named = providers.map((h) => ({ ...h, name: nameBefore(text, h.start) }));
  return [...named, ...assignmentHits(text, providers, skipTestValues)].sort((a, b) => a.start - b.start);
}

/** True when the text holds something that looks like a secret value. Keyref references and placeholders do not count. */
export function looksSecret(text: string, options: { skipTestValues?: boolean } = {}): boolean {
  return detect(text, options.skipTestValues === true).length > 0;
}

// S16: only the name of the key, and only if it holds nothing that looks like a value; otherwise the kind of value.
function labelOf(hit: Hit): string {
  const name = hit.name;
  const usable = name !== null && name.length <= MAX_LABEL_CHARS && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) && !looksSecret(name);
  return usable ? name : hit.type;
}

// Hits come in order, so the line of each is counted from the previous one instead of from the top (E3).
function lineCounter(text: string): (offset: number) => number {
  let at = 0;
  let line = 1;
  return (offset) => {
    for (let i = text.indexOf("\n", at); i !== -1 && i < offset; i = text.indexOf("\n", at)) {
      line += 1;
      at = i + 1;
    }
    return line;
  };
}

type Stored = { path: string; value: string; hash: string; expiresAt: number };
type Loaded = { abs: string; text: string; hash: string; stat: Stats };

function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const forbidden = (why: string): KeyrefError => new KeyrefError("forbidden", `cannot use this file: ${why}`);

// The folder, the file's folder and the file itself must all stay inside the real project folder: a link anywhere on
// the way would let the file be somewhere else.
async function locate(root: string, path: string): Promise<string> {
  const base = await fsp.realpath(root).catch(() => {
    throw new KeyrefError("not_found", "project folder not found");
  });
  const abs = resolve(base, path);
  if (abs === base || !isInside(base, abs)) throw forbidden("it is outside the project folder");
  const folder = await fsp.realpath(dirname(abs)).catch(() => {
    throw new KeyrefError("not_found", "file not found");
  });
  if (!isInside(base, folder)) throw forbidden("it is outside the project folder");
  return resolve(folder, abs.slice(dirname(abs).length + 1));
}

async function load(root: string, path: string): Promise<Loaded> {
  const abs = await locate(root, path);
  const link = await fsp.lstat(abs).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ENOENT" ? new KeyrefError("not_found", "file not found") : new KeyrefError("io", "cannot read the file", { cause: err });
  });
  if (link.isSymbolicLink()) throw forbidden("it is a symbolic link");
  const handle = await fsp.open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ELOOP" ? forbidden("it is a symbolic link") : new KeyrefError("io", "cannot read the file", { cause: err });
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new KeyrefError("bad_request", "not a regular file");
    if (stat.nlink > 1) throw forbidden("it has more than one hard link");
    if (stat.size > MAX_FILE_BYTES) throw new KeyrefError("payload_too_large", "file is too large to scan");
    const buf = await handle.readFile();
    const text = buf.toString("utf8");
    if (buf.includes(0) || !Buffer.from(text, "utf8").equals(buf)) throw new KeyrefError("bad_request", "not a UTF-8 text file");
    return { abs, text, hash: createHash("sha256").update(buf).digest("hex"), stat };
  } finally {
    await handle.close();
  }
}

export type ScannerOptions = { now?: () => number; ttlMs?: number; write?: (path: string, data: string) => Promise<void> };

export function createScanner(opts: ScannerOptions = {}): Scanner {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const write = opts.write ?? atomicWrite;
  const stored = new Map<string, Stored>();

  const purge = (): void => {
    for (const [id, s] of stored) if (s.expiresAt <= now()) stored.delete(id);
  };
  const find = (id: string): Stored => {
    purge();
    const found = stored.get(id);
    if (!found) throw new KeyrefError("not_found", "no such candidate: scan the file again");
    return found;
  };

  return {
    async scanFile(root, path, lines) {
      if (lines && !(Number.isInteger(lines[0]) && Number.isInteger(lines[1]) && lines[0] >= 1 && lines[1] >= lines[0])) {
        throw new KeyrefError("bad_request", "lines must be [start, end] with 1 <= start <= end");
      }
      const { abs, text, hash } = await load(root, path);
      purge();
      const seen = new Set<string>();
      const out: Candidate[] = [];
      const lineAt = lineCounter(text);
      for (const hit of detect(text, false)) {
        const value = text.slice(hit.start, hit.end);
        const line = lineAt(hit.start);
        if (seen.has(value) || (lines && (line < lines[0] || line > lines[1]))) continue;
        seen.add(value);
        const id = randomUUID();
        stored.set(id, { path: abs, value, hash, expiresAt: now() + ttlMs });
        out.push({ id, line, label: labelOf(hit), type: hit.type, length: value.length });
        if (out.length >= MAX_CANDIDATES) break;
      }
      return out;
    },

    takeValue: (id) => find(id).value,

    async replaceCandidate(id, ref) {
      const cand = find(id);
      if (!REF_RE.test(ref)) throw new KeyrefError("bad_request", "ref is not a keyref reference");
      const current = await load(dirname(cand.path), cand.path.slice(dirname(cand.path).length + 1));
      if (current.hash !== cand.hash || !current.text.includes(cand.value)) {
        throw new KeyrefError("conflict", "the file changed since the scan: scan it again");
      }
      const next = current.text.split(cand.value).join(ref);
      await write(cand.path, next);
      if (process.platform !== "win32") await fsp.chmod(cand.path, current.stat.mode & 0o7777);
      const nextHash = createHash("sha256").update(next).digest("hex");
      for (const [otherId, other] of stored) {
        if (other.path !== cand.path) continue;
        if (other.value === cand.value) stored.delete(otherId);
        else stored.set(otherId, { ...other, hash: nextHash });
      }
    },
  };
}
