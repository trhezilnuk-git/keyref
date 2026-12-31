// `keyref run`: resolve substitute keys through the daemon, start the command with the values in
// its environment, and hide them in its output.
import { constants as osConstants } from "node:os";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { call } from "./client";
import { readDotEnv } from "./dot-env";
import { KeyrefError } from "./errors";
import { systemLanguage, type Language } from "./language";
import { chainMaskers, createInitialKeyMasker } from "./initial-key-shape";
import { MIN_MASKABLE_CHARS, createMasker, type Masker } from "./mask";
import { MAX_RESOLVE_REFS, isAllowedEnvName } from "./protocol";
import { findRoot, readToken } from "./project";

const MAX_REFS_FILE_BYTES = 1024 * 1024;
const REF_RE = /^keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref$/;
const BINDING_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
const EXIT_NOT_FOUND = 127;
const EXIT_USAGE = 2;
const EXIT_APPROVAL = 3; // the command was not started: an approval was requested and has to be given on the screen first
const RUN_PURPOSE = "keyref run";
const EXIT_SIGPIPE = 141; // 128 + SIGPIPE, the shell convention for a closed output pipe
const PIPE_KILL_GRACE_MS = 2000;
const BROKEN_PIPE_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);
const SIGNAL_BASE = 128;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const USAGE = 'usage: keyref run [--ref "ENV=REF"]... -- <command> [args...]';

export type RefBinding = { envName: string; ref: string };
export type RunDeps = {
  resolve?: (refs: readonly RefBinding[]) => Promise<ReadonlyMap<string, string>>;
  stdout?: (chunk: Uint8Array) => void;
  stderr?: (chunk: Uint8Array) => void;
  cwd?: string;
  platform?: string; // test seam, defaults to process.platform
  language?: () => Promise<Language>;
};
const NO_KEYS: Readonly<Record<Language, string>> = {
  en: "keyref: no key was given to this command. Write NAME=keyref://... lines in .env.refs in the project folder to give it keys.",
  ko: "keyref: 이 명령에 키를 하나도 주지 않았습니다. 프로젝트 폴더의 .env.refs에 이름=keyref://... 줄을 적으면 줍니다.",
};

// R17, B6, D48: cmd.exe runs `.cmd` and `.bat` files and reads these characters in arguments as commands, whatever
// quoting the caller used. They cannot be escaped reliably, so such arguments are refused before anything starts.
// The double quote is allowed: with none of the others present, a quote can only change how arguments are split.
// Limit: a batch file that reads `%1`, `%2` itself (not `%*`) can see an argument with quotes as several.
const CMD_SPECIAL_RE = /[&|<>^%!\r\n]/;
const BATCH_FILE_RE = /\.(cmd|bat)$/i;

function refuseUnsafeBatchArgs(file: string, args: readonly string[], platform: string): void {
  if (platform !== "win32" || !BATCH_FILE_RE.test(file)) return;
  const at = args.findIndex((arg) => CMD_SPECIAL_RE.test(arg));
  if (at === -1) return;
  throw new KeyrefError(
    "bad_request",
    `argument ${at + 1} has a character that cmd.exe would run as a command (& | < > ^ % ! or a line break): use an .exe or leave it out`,
  );
}

// Messages carry the line number and a rule, never the text of the line (S5).
function parseBinding(text: string, where: string): RefBinding {
  const found = BINDING_RE.exec(text);
  if (!found) throw new KeyrefError("bad_request", `${where}: expected NAME=keyref://service/name?mcp=keyref`);
  const [, envName = "", rawValue = ""] = found;
  const quoted = rawValue.startsWith('"');
  if (quoted && !(rawValue.length >= 2 && rawValue.endsWith('"'))) throw new KeyrefError("bad_request", `${where}: unbalanced quote`);
  const ref = quoted ? rawValue.slice(1, -1) : rawValue;
  if (!isAllowedEnvName(envName)) throw new KeyrefError("bad_request", `${where}: environment variable name is not allowed`);
  if (!REF_RE.test(ref)) throw new KeyrefError("bad_request", `${where}: value is not a keyref reference`);
  return { envName, ref };
}

export function parseRefs(text: string): RefBinding[] {
  const bindings: RefBinding[] = [];
  text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) return;
      bindings.push(parseBinding(trimmed, `line ${index + 1}`));
    });
  return bindings;
}

async function resolveChunk(refs: readonly RefBinding[], token: string): Promise<{ envName: string; value: string }[]> {
  try {
    return (await call("/v1/resolve", { refs: [...refs] }, token)).values;
  } catch (err) {
    if (!(err instanceof KeyrefError) || err.code !== "payload_too_large" || refs.length < 2) throw err;
    const half = Math.ceil(refs.length / 2);
    return [...(await resolveChunk(refs.slice(0, half), token)), ...(await resolveChunk(refs.slice(half), token))];
  }
}

export async function resolveBindings(refs: readonly RefBinding[], token: string): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  for (let i = 0; i < refs.length; i += MAX_RESOLVE_REFS) {
    for (const { envName, value } of await resolveChunk(refs.slice(i, i + MAX_RESOLVE_REFS), token)) values.set(envName, value);
  }
  return values;
}

// D128: the refs a project may not use yet. Not an error of the daemon: the approval was asked for and has to be given on the screen.
export class ApprovalNeeded extends Error {
  constructor(readonly refs: readonly RefBinding[]) {
    super("approval needed");
    this.name = "ApprovalNeeded";
  }
}
// Asks for the missing approvals the way the AI does (/v1/use): one request for each ref, a request that is already waiting is
// reused, and the daemon opens the browser once for all of them. Nothing here holds a value or a token in its words.
async function requestApprovals(refs: readonly RefBinding[], token: string, refused: KeyrefError): Promise<Map<string, string>> {
  const waiting: RefBinding[] = [];
  let denied = false;
  for (const binding of new Map(refs.map((r) => [r.ref, r])).values()) {
    const answer = await call("/v1/use", { ref: binding.ref, purpose: RUN_PURPOSE, envName: binding.envName, addToProject: false }, token);
    if (answer.status === "pending") waiting.push(binding);
    if (answer.status === "denied") denied = true;
  }
  if (denied) throw refused; // refused on the screen: the old answer, the command does not start
  if (waiting.length === 0) return resolveBindings(refs, token); // approved in the meantime
  throw new ApprovalNeeded(waiting);
}
async function defaultResolve(refs: readonly RefBinding[], cwd: string): Promise<Map<string, string>> {
  const token = readToken(cwd, process.env, "use");
  if (token === null) throw new KeyrefError("unauthorized", "no keyref token found: run `keyref init` in the project folder");
  try {
    return await resolveBindings(refs, token);
  } catch (err) {
    if (!(err instanceof KeyrefError) || err.code !== "forbidden") throw err;
    return requestApprovals(refs, token, err);
  }
}
const approvalMessage = (refs: readonly RefBinding[]): string =>
  [
    `keyref: this project has no grant yet. An approval was requested for:`,
    ...refs.map((r) => `keyref:   ${r.ref} (${r.envName})`),
    "keyref: open the keyref screen with `keyref open`, approve the request there, and run the same command again. The command was not started.",
    "",
  ].join("\n");

const toLatin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

function childEnv(values: ReadonlyMap<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith("KEYREF_")) env[key] = value;
  }
  for (const [key, value] of values) env[key] = value;
  return env;
}

// S2: after this long with no new output, the tail held for the initial key's shape is let out, so a prompt shows while the
// command waits for input. An initial key printed in parts further apart than this is not hidden; that is accepted.
export const IDLE_RELEASE_MS = 100;

async function pump(stream: ReadableStream<Uint8Array>, masker: Masker & { idle(): string }, write: (chunk: Uint8Array) => void): Promise<void> {
  const emit = (out: string): void => {
    if (out !== "") write(Buffer.from(out, "latin1"));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // latin1 maps bytes to characters one to one, so binary output survives and values match byte for byte.
    for await (const chunk of stream) {
      clearTimeout(timer);
      emit(masker.push(Buffer.from(chunk).toString("latin1")));
      timer = setTimeout(() => emit(masker.idle()), IDLE_RELEASE_MS);
    }
  } finally {
    clearTimeout(timer);
  }
  emit(masker.flush());
}

function locateCommand(argv0: string, env: Record<string, string>, cwd: string): string | null {
  if (argv0.includes("/") || argv0.includes("\\")) return argv0;
  return Bun.which(argv0, { PATH: env.PATH ?? env.Path ?? "", cwd });
}

function exitCodeOf(proc: { exitCode: number | null; signalCode: number | string | null }): number {
  if (proc.exitCode !== null) return proc.exitCode;
  const { signalCode } = proc;
  const number = typeof signalCode === "string" ? (osConstants.signals as Record<string, number>)[signalCode] : signalCode;
  return SIGNAL_BASE + (number ?? 0);
}

function warnShortValues(values: ReadonlyMap<string, string>, write: (chunk: Uint8Array) => void): void {
  for (const [envName, value] of values) {
    if (Buffer.byteLength(value, "utf8") < MIN_MASKABLE_CHARS) {
      write(Buffer.from(`keyref: warning: ${envName} is shorter than ${MIN_MASKABLE_CHARS} characters and cannot be masked in the output\n`));
    }
  }
}

export async function runCommand(
  opts: { argv: readonly string[]; refs: readonly RefBinding[]; cwd: string },
  deps: RunDeps = {},
): Promise<number> {
  const writeOut = deps.stdout ?? ((b: Uint8Array) => void process.stdout.write(b));
  const writeErr = deps.stderr ?? ((b: Uint8Array) => void process.stderr.write(b));
  const [argv0 = "", ...args] = opts.argv;
  const file = locateCommand(argv0, childEnv(new Map()), opts.cwd);
  if (file === null) {
    writeErr(Buffer.from(`keyref: command not found: ${argv0}\n`));
    return EXIT_NOT_FOUND;
  }
  refuseUnsafeBatchArgs(file, args, deps.platform ?? process.platform);
  let values: ReadonlyMap<string, string>;
  try {
    values = opts.refs.length === 0 ? new Map<string, string>() : await (deps.resolve ?? ((r) => defaultResolve(r, opts.cwd)))(opts.refs);
  } catch (err) {
    if (!(err instanceof ApprovalNeeded)) throw err;
    writeErr(Buffer.from(approvalMessage(err.refs)));
    return EXIT_APPROVAL;
  }
  warnShortValues(values, writeErr);
  const env = { ...readDotEnv(opts.cwd, process.env), ...childEnv(values) };
  let proc;
  try {
    proc = Bun.spawn([file, ...args], { cwd: opts.cwd, env, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  } catch {
    writeErr(Buffer.from(`keyref: cannot start command: ${argv0}\n`));
    return EXIT_NOT_FOUND;
  }
  const patterns = [...values.values()].map(toLatin1);
  const forward = (signal: NodeJS.Signals) => () => void proc.kill(signal);
  const handlers = FORWARDED_SIGNALS.map((sig) => [sig, forward(sig)] as const);
  for (const [sig, handler] of handlers) process.on(sig, handler);
  const pipe = watchOutputPipe(proc, deps.stdout === undefined || deps.stderr === undefined);
  try {
    await Promise.all([
      // the values given, then the initial key by its shape (A8, D135)
      pump(proc.stdout, chainMaskers(createMasker(patterns), createInitialKeyMasker()), pipe.guard(writeOut)),
      pump(proc.stderr, chainMaskers(createMasker(patterns), createInitialKeyMasker()), pipe.guard(writeErr)),
      proc.exited,
    ]);
  } catch (err) {
    proc.kill("SIGKILL"); // never leave the child running behind an error
    throw err;
  } finally {
    for (const [sig, handler] of handlers) process.off(sig, handler);
    pipe.stop();
  }
  return pipe.broken() ? EXIT_SIGPIPE : exitCodeOf(proc);
}

type OutputPipe = { guard(write: (chunk: Uint8Array) => void): (chunk: Uint8Array) => void; broken(): boolean; stop(): void };

// D47: when our own stdout or stderr is gone (`keyref run -- cmd | head -1`), end the child (SIGTERM, then SIGKILL
// after a short grace) and finish quietly. Output after that point is read and dropped so the child can exit.
function watchOutputPipe(proc: { kill(signal?: NodeJS.Signals): void }, ownStreams: boolean): OutputPipe {
  let broken = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const onBroken = (): void => {
    if (broken) return;
    broken = true;
    proc.kill("SIGTERM");
    killer = setTimeout(() => proc.kill("SIGKILL"), PIPE_KILL_GRACE_MS);
  };
  const onStreamError = (err: Error): void => {
    if (!BROKEN_PIPE_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    onBroken();
  };
  const streams = ownStreams ? [process.stdout, process.stderr] : [];
  for (const stream of streams) stream.on("error", onStreamError);
  return {
    guard: (write) => (chunk) => {
      if (broken) return;
      try {
        write(chunk);
      } catch (err) {
        if (!BROKEN_PIPE_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
        onBroken();
      }
    },
    broken: () => broken,
    stop() {
      clearTimeout(killer);
      for (const stream of streams) stream.off("error", onStreamError);
    },
  };
}

type Parsed = { cliRefs: RefBinding[]; command: string[] } | null;

function parseArgs(argv: readonly string[]): Parsed {
  const cliRefs: RefBinding[] = [];
  let i = 0;
  while (i < argv.length && argv[i] !== "--") {
    if (argv[i] !== "--ref" || i + 1 >= argv.length) return null;
    cliRefs.push(parseBinding(argv[i + 1] as string, "--ref"));
    i += 2;
  }
  const command = argv.slice(i + 1);
  return i >= argv.length || command.length === 0 ? null : { cliRefs, command };
}

function readRefsFile(root: string | null): RefBinding[] {
  if (root === null) return [];
  const path = join(root, ".env.refs");
  try {
    if (statSync(path).size > MAX_REFS_FILE_BYTES) throw new KeyrefError("bad_request", ".env.refs is too large");
    return parseRefs(readFileSync(path, "utf8"));
  } catch (err) {
    if (err instanceof KeyrefError) throw err;
    return []; // no .env.refs in this root
  }
}

export async function main(argv: readonly string[], deps: RunDeps = {}): Promise<number> {
  const writeErr = deps.stderr ?? ((b: Uint8Array) => void process.stderr.write(b));
  const parsed = parseArgs(argv);
  if (parsed === null) {
    writeErr(Buffer.from(`${USAGE}\n`));
    return EXIT_USAGE;
  }
  const cwd = deps.cwd ?? process.cwd();
  const merged = new Map<string, RefBinding>();
  for (const binding of [...readRefsFile(findRoot(cwd)), ...parsed.cliRefs]) merged.set(binding.envName, binding);
  if (merged.size === 0) writeErr(Buffer.from(`${NO_KEYS[await (deps.language ?? systemLanguage)()]}\n`));
  return runCommand({ argv: parsed.command, refs: [...merged.values()], cwd }, deps);
}
