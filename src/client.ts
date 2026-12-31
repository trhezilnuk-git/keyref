// IPC client: verifies the daemon before sending anything secret, starts the daemon when absent.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import { join } from "node:path";
import { KeyrefError, STATUS_OF, type ErrorCode } from "./errors";
import { createLineChannel, proofMatches, writeLine } from "./ipc-line";
import { assertSocketPathFits, ensureDataDir, readIpcEndpoint, type IpcEndpoint } from "./platform";
import { startDetached, type Kernel32 } from "./win-spawn";
import { loadKernel32 } from "./win-spawn-ffi";
import {
  IPC_SCHEMAS,
  IpcResponseSchema,
  MAX_LINE_BYTES,
  PROTOCOL_VERSION,
  type IpcPath,
  type RequestOf,
  type ResponseOf,
} from "./protocol";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_AUTOSTART_WAIT_MS = 30_000; // a first start on Windows took 7 s on a CI runner (folder checks run twice): keep a wide margin
const AUTOSTART_POLL_MS = 200;
const HELLO_REPLY_MAX_BYTES = 4096;
const MESSAGE_MAX_CHARS = 500;
// Only these reach an auto-started daemon: it must not inherit GIT_*, NODE_OPTIONS, KEYREF_TOKEN... (S15).
// APPDATA: on Windows `gh` keeps its login there (B8). ProgramFiles: git and gh are looked for there when PATH has none.
// OneDrive*: a backup folder in a cloud folder gets a warning. SystemDrive: the system disk is no external disk.
const DAEMON_ENV_KEYS = ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)", "OneDrive", "OneDriveConsumer", "OneDriveCommercial", "PATH", "SystemDrive", "SystemRoot", "TEMP", "TMPDIR", "KEYREF_HOME", "KEYREF_NO_BROWSER"] as const;

export type CallOptions = {
  timeoutMs?: number;
  autostart?: boolean;
  spawnDaemon?: () => Promise<void>; // test seam
  autostartWaitMs?: number; // test seam
};

class NotRunning extends KeyrefError {
  constructor() {
    super("unavailable", "the keyref daemon is not running");
  }
}

export function daemonEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of DAEMON_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function isCompiled(): boolean {
  return Bun.main.includes("$bunfs") || Bun.main.includes("~BUN");
}

export function daemonCommand(): string[] {
  return isCompiled() ? [process.execPath, "daemon"] : [process.execPath, join(import.meta.dir, "cli.ts"), "daemon"];
}

// The data folder is created (with its access rules) before the daemon starts in it: spawn fails with ENOENT when the
// working directory is missing. A failed start is reported with its cause instead of surfacing as a 15 second timeout.
// Windows (D91): CreateProcessW with no inherited handle, so the daemon cannot keep the caller's output pipe open. If that
// cannot be used, the old way still starts the daemon, and one line on stderr says the output may stay open.
export async function defaultSpawnDaemon(command: readonly string[] = daemonCommand(), kernel32: () => Promise<Kernel32 | null> = loadKernel32): Promise<void> {
  const [file, ...args] = command;
  const cwd = await ensureDataDir();
  const env = daemonEnv(process.env);
  try {
    const k = await kernel32();
    if (k !== null) {
      startDetached(k, command, env, cwd);
      return;
    }
  } catch (err) {
    process.stderr.write(`keyref: the daemon was started without CreateProcessW (${err instanceof Error ? err.message : "error"}); it may keep this command's output open\n`);
  }
  const child = spawn(file as string, args, { cwd, env, detached: true, stdio: "ignore", windowsHide: true });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (err: NodeJS.ErrnoException) =>
      reject(new KeyrefError("unavailable", `cannot start the keyref daemon (${err.code ?? "error"})`, { cause: err })),
    );
  });
  child.on("error", () => {}); // later errors (e.g. a failed kill) have nobody to tell
  child.unref();
}

function connectTo(path: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new KeyrefError("timeout", "timed out connecting to the keyref daemon"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? new NotRunning() : new KeyrefError("unavailable", "cannot reach the keyref daemon", { cause: err }));
    });
  });
}

function errorFromLine(line: string): KeyrefError {
  try {
    const parsed = IpcResponseSchema.parse(JSON.parse(line));
    const info = (parsed.body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof info?.code === "string" && info.code in STATUS_OF ? (info.code as ErrorCode) : "internal";
    const message = typeof info?.message === "string" ? info.message.slice(0, MESSAGE_MAX_CHARS) : "request failed";
    return new KeyrefError(code, message);
  } catch {
    return new KeyrefError("internal", "the daemon sent an unreadable error");
  }
}

async function handshake(socket: net.Socket, ep: IpcEndpoint, ch: ReturnType<typeof createLineChannel>, timeoutMs: number): Promise<void> {
  const nonce = randomBytes(16).toString("hex");
  await writeLine(socket, { v: PROTOCOL_VERSION, hello: nonce });
  const proof = await ch.nextLine(HELLO_REPLY_MAX_BYTES, timeoutMs);
  if (proof === null) throw new KeyrefError("unavailable", "the keyref daemon closed the connection");
  // e.g. 503 when the daemon is full. Nothing is proven yet, so the line's own words never reach the caller (B4).
  if (proof.startsWith("{")) throw new KeyrefError("unavailable", "the keyref daemon is busy");
  if (!proofMatches(ep.key, nonce, proof)) {
    // Not our daemon: nothing secret was sent and nothing is auto-started (S1).
    throw new KeyrefError("unavailable", "the server on the keyref endpoint failed the identity check");
  }
}

async function exchange<P extends IpcPath>(
  ep: IpcEndpoint,
  path: P,
  body: RequestOf<P>,
  token: string | undefined,
  timeoutMs: number,
): Promise<ResponseOf<P>> {
  const socket = await connectTo(ep.path, timeoutMs);
  try {
    const ch = createLineChannel(socket);
    await handshake(socket, ep, ch, timeoutMs);
    await writeLine(socket, { v: PROTOCOL_VERSION, id: randomUUID(), path, token: token ?? null, body });
    const line = await ch.nextLine(MAX_LINE_BYTES, timeoutMs);
    if (line === null) throw new KeyrefError("unavailable", "the keyref daemon closed the connection");
    return parseResponse(path, line);
  } finally {
    socket.destroy();
  }
}

function parseResponse<P extends IpcPath>(path: P, line: string): ResponseOf<P> {
  let envelope;
  try {
    envelope = IpcResponseSchema.parse(JSON.parse(line));
  } catch {
    throw new KeyrefError("internal", "the daemon sent an unreadable response");
  }
  if (envelope.status !== 200) throw errorFromLine(line);
  const parsed = IPC_SCHEMAS[path].res.safeParse(envelope.body);
  if (!parsed.success) throw new KeyrefError("internal", "the daemon sent an unexpected response shape");
  return parsed.data as ResponseOf<P>;
}

function currentEndpoint(): IpcEndpoint {
  const ep = readIpcEndpoint();
  if (ep === null) throw new NotRunning();
  return ep;
}

async function startAndWait(opts: CallOptions): Promise<void> {
  await (opts.spawnDaemon ?? defaultSpawnDaemon)();
  const deadline = Date.now() + (opts.autostartWaitMs ?? DEFAULT_AUTOSTART_WAIT_MS);
  while (Date.now() < deadline) {
    try {
      await exchange(currentEndpoint(), "/v1/status", {}, undefined, 1000);
      return;
    } catch (err) {
      if (!(err instanceof NotRunning) && !(err instanceof KeyrefError && (err.code === "timeout" || err.message.includes("closed the connection")))) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, AUTOSTART_POLL_MS));
  }
  throw new KeyrefError("unavailable", "the keyref daemon did not start in time");
}

export async function call<P extends IpcPath>(
  path: P,
  body: RequestOf<P>,
  token?: string,
  opts: CallOptions = {},
): Promise<ResponseOf<P>> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    return await exchange(currentEndpoint(), path, body, token, timeoutMs);
  } catch (err) {
    if (!(err instanceof NotRunning) || opts.autostart === false) throw err;
  }
  assertSocketPathFits(); // D128: a path the socket cannot have is told now, not after the wait for a daemon that ended at once
  await startAndWait(opts);
  return exchange(currentEndpoint(), path, body, token, timeoutMs);
}
