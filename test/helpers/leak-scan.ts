// A leak finder for the end-to-end test: looks for secrets in bytes, folders, the whole history of git repositories and the
// arguments of running programs, in the forms a value takes when it is copied around: as written, base64 (all three alignments,
// also cut into lines), base64url, hex, URL encoding, JSON escaping, and, for what is not the whole value, the first or last 12
// characters and the value cut in pieces with something put between them (D125).
// A hit names where it was seen, which secret (by label) and which form, never the value itself.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

// exact: the whole value in some form; wrapped: base64 that a text cut into lines; partial: a part of the value (reported only when
// the whole value was not found in that place); split: the value with gaps between its characters (partial as well).
export type NeedleKind = "exact" | "wrapped" | "partial" | "split";
export type Needle = { label: string; form: string; bytes: Buffer; kind: NeedleKind; pattern?: RegExp };
export type Hit = { where: string; label: string; form: string };
export type SecretInput = { label: string; value: string | Buffer };

const MIN_SECRET_BYTES = 6; // a shorter text would match by chance, and no real secret is that short
const PIECE_CHARS = 12;
const MIN_PIECE_CHARS = 16; // a value this short has no first or last 12 that is not nearly all of it
// a gap item is one character that is no letter or digit, or an escaped line break or blank (ps writes \012 for a line break and ^M for a carriage return)
const SPLIT_GAP = "(?:\\\\0(?:12|15|11)|\\^[@-_]|[^A-Za-z0-9]){0,12}";
const BASE64_SKIP = [0, 2, 3] as const; // characters at the start that still hold bits of the k bytes put in front

// base64 of `bytes` when it sits at offset k (0, 1 or 2) inside a longer text: only the characters that do not depend on
// the bytes before or after it.
function base64AtOffset(bytes: Buffer, k: 0 | 1 | 2, url: boolean): string {
  const encoded = Buffer.concat([Buffer.alloc(k), bytes]).toString(url ? "base64url" : "base64").replace(/=+$/, "");
  const total = k + bytes.length;
  const tail = total % 3 === 0 ? 0 : total % 3 === 1 ? 1 : 2; // characters of the last, short group that are fully decided
  const end = ((total - (total % 3)) / 3) * 4 + tail;
  return encoded.slice(BASE64_SKIP[k], end);
}

export function needlesOf(secrets: readonly SecretInput[]): Needle[] {
  const out: Needle[] = [];
  const add = (label: string, form: string, text: string | Buffer, kind: NeedleKind = "exact"): void => {
    out.push({ label, form, bytes: typeof text === "string" ? Buffer.from(text, "utf8") : text, kind });
  };
  for (const { label, value } of secrets) {
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
    if (bytes.length < MIN_SECRET_BYTES) continue;
    add(label, "as written", bytes);
    for (const k of [0, 1, 2] as const) {
      add(label, `base64 offset ${k}`, base64AtOffset(bytes, k, false));
      add(label, `base64url offset ${k}`, base64AtOffset(bytes, k, true));
      add(label, `base64 offset ${k}, cut into lines`, base64AtOffset(bytes, k, false), "wrapped");
      add(label, `base64url offset ${k}, cut into lines`, base64AtOffset(bytes, k, true), "wrapped");
    }
    add(label, "hex", bytes.toString("hex"));
    add(label, "hex upper case", bytes.toString("hex").toUpperCase());
    if (typeof value === "string") {
      const url = encodeURIComponent(value);
      if (url !== value) add(label, "url encoded", url);
      if (url !== value && value.includes(" ")) add(label, "url encoded with +", url.replaceAll("%20", "+"));
      const json = JSON.stringify(value).slice(1, -1);
      if (json !== value) add(label, "JSON escaped", json);
      const ascii = json.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
      if (ascii !== json) add(label, "JSON escaped with \\u", ascii);
      if (value.length >= MIN_PIECE_CHARS) {
        add(label, "first 12 characters", value.slice(0, PIECE_CHARS), "partial");
        add(label, "last 12 characters", value.slice(-PIECE_CHARS), "partial");
        // every character of the value in order, with up to 12 characters that are no letter or digit between two of them: a value
        // cut in two ("abc" + "def", a line break, a comma) or in more; the bytes are read as latin1 on both sides
        const chars = [...bytes.toString("latin1")].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        out.push({ label, form: "cut into pieces", bytes: Buffer.alloc(0), kind: "split", pattern: new RegExp(chars.join(SPLIT_GAP), "s") });
      }
    }
  }
  return out;
}

// Bytes without the line breaks and blanks a text puts into a long base64 value (every 64 or 76 characters), also when the break is
// written as an escape: ps prints a line break in a program argument as \012, JSON as \n. A backslash is no base64 character.
const BREAK_ESCAPES = /\\(?:0(?:12|15|11)|[nrt])|\^[@-_]/g;
const squeeze = (data: Buffer): Buffer => Buffer.from(data.toString("latin1").replace(BREAK_ESCAPES, "").replace(/[\n\r \t]/g, ""), "latin1");
export function findLeaks(where: string, data: Buffer, needles: readonly Needle[]): Hit[] {
  const hits: Hit[] = [];
  const whole = new Set<string>(); // labels whose whole value is here, in some form
  for (const n of needles) {
    if (n.kind === "exact" && data.includes(n.bytes)) {
      hits.push({ where, label: n.label, form: n.form });
      whole.add(n.label);
    }
  }
  const lines = data.includes(0x0a) || data.includes(0x0d) || data.includes(0x5c);
  const joined = lines ? squeeze(data) : null;
  for (const n of needles) {
    if (n.kind === "wrapped" && joined !== null && !whole.has(n.label) && joined.includes(n.bytes)) hits.push({ where, label: n.label, form: n.form });
  }
  for (const n of hits) whole.add(n.label);
  const text = data.length >= 12 ? data.toString("latin1") : "";
  for (const n of needles) {
    if (whole.has(n.label) || (n.kind !== "partial" && n.kind !== "split")) continue;
    const found = n.kind === "split" ? n.pattern?.test(text) === true : data.includes(n.bytes);
    if (found) hits.push({ where, label: n.label, form: n.form });
  }
  return hits;
}
const MAX_FILE_BYTES = 32 * 1024 * 1024;

// Every file under `dir` (links are not followed). `skip` gets the relative path with `/` and may leave a file or folder out.
export function scanFolder(dir: string, needles: readonly Needle[], skip: (rel: string) => boolean = () => false): Hit[] {
  const hits: Hit[] = [];
  const visit = (path: string): void => {
    const rel = relative(dir, path).replaceAll("\\", "/");
    if (rel !== "" && skip(rel)) return;
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
      return;
    }
    if (st.isFile() && st.size <= MAX_FILE_BYTES) hits.push(...findLeaks(`file ${rel}`, readFileSync(path), needles));
  };
  visit(dir);
  return hits;
}

export type GitRun = (args: readonly string[], cwd: string) => Promise<Buffer>;

// Every object git holds for the repository (blobs, commits with their messages, trees, tags; reachable or not), read
// through `git cat-file --batch`, so packed and compressed objects are looked at in plain bytes.
export async function scanRepoHistory(name: string, repo: string, needles: readonly Needle[], git: GitRun): Promise<Hit[]> {
  const out = await git(["cat-file", "--batch-all-objects", "--batch"], repo);
  const hits: Hit[] = [];
  let at = 0;
  let objects = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    if (eol === -1) break;
    const [sha = "", type = "", sizeText = ""] = out.subarray(at, eol).toString("utf8").split(" ");
    const size = Number(sizeText);
    if (!Number.isInteger(size) || sha === "") throw new Error(`${name}: unreadable object header`);
    const body = out.subarray(eol + 1, eol + 1 + size);
    hits.push(...findLeaks(`${name} ${type} ${sha.slice(0, 8)}`, body, needles));
    objects += 1;
    at = eol + 1 + size + 1; // the newline git prints after each body
  }
  if (objects === 0) throw new Error(`${name}: git listed no object, so nothing was looked at`);
  return hits;
}

// A hit for the report: labels and places, no value.
export const describeHits = (hits: readonly Hit[]): string => hits.map((h) => `${h.label} (${h.form}) in ${h.where}`).join("\n");

// ---- the arguments of the programs that run (D125): `ps` shows them to every user of the machine ----
const ARGS_COMMAND: Record<"posix" | "win32", string[]> = {
  posix: ["ps", "-axww", "-o", "command="],
  win32: [
    "powershell", "-NoProfile", "-NonInteractive", "-Command",
    // the bytes are written as UTF-8 here: PowerShell's own output has the code page of the console, where other letters are lost
    "$b = [Text.Encoding]::UTF8.GetBytes(((Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }) -join [char]10)); [Console]::OpenStandardOutput().Write($b, 0, $b.Length)",
  ],
};
/**
 * One command line of Windows as the program reads it. Windows keeps the arguments as one text in which \" stands for a quote and the
 * backslashes before a quote are doubled, so a value with either in it is not there as it was given.
 */
export const readWindowsArgs = (line: string): string => line.replace(/(\\*)"/g, (_, before: string) => "\\".repeat(before.length >> 1) + (before.length % 2 === 1 ? '"' : ""));
/** The command line of every running program, one per line. Fails when the machine cannot list them: no silent empty answer. */
export async function readProcessArgs(): Promise<string> {
  const cmd = ARGS_COMMAND[process.platform === "win32" ? "win32" : "posix"] as string[];
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0 || out.trim() === "") throw new Error(`the list of programs could not be read (exit ${code}): ${err.slice(0, 200)}`);
  return process.platform === "win32" ? `${out}\n${out.split("\n").map(readWindowsArgs).join("\n")}` : out; // both: as listed, and as given
}
/** Looks at the arguments of the running programs every `everyMs` until stopped, so a program that lives a moment is seen too. */
export function watchProcessArgs(everyMs = 150): { stop(): Promise<Buffer>; snapshots(): number } {
  const lines = new Set<string>();
  let taken = 0;
  let busy = false;
  let failure: Error | null = null;
  const take = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      for (const line of (await readProcessArgs()).split("\n")) lines.add(line);
      taken += 1;
    } catch (err) {
      failure = err as Error;
    } finally {
      busy = false;
    }
  };
  void take();
  const timer = setInterval(() => void take(), everyMs);
  return {
    snapshots: () => taken,
    async stop() {
      clearInterval(timer);
      while (busy) await Bun.sleep(20);
      await take(); // one more look at the end
      if (failure !== null && taken === 0) throw failure;
      return Buffer.from([...lines].join("\n"));
    },
  };
}
