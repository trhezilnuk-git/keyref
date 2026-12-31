// The one process that writes keyref data. Startup order is design §6.3; the wire format is §3.
import net from "node:net";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import type { BackupPort } from "./backup";
import { createCore, noBackup, noRemote, noRestore, noSync, type Core, type SetupPort, type SyncPort } from "./core";
import type { RepoGate } from "./repo-gate";
import type { RestorePort } from "./restore";
import { forwardingSetup } from "./setup";
import { KeyrefError, STATUS_OF } from "./errors";
import { createLineChannel, helloProof, writeLine } from "./ipc-line";
import { BROWSER_OPEN_INTERVAL_MS } from "./core-ctx";
import { GONE_CHECK_MS, createGoneWatch, lookAtLock } from "./daemon-gone";
import { acquireDaemonLock, type DaemonLock } from "./lock";
import { createIpcPath, ensureDataDir, openBrowser as platformOpenBrowser, readIpcEndpoint } from "./platform";
import {
  HelloSchema,
  IPC_PATHS,
  IPC_SCHEMAS,
  IpcRequestSchema,
  MAX_LINE_BYTES,
  PROTOCOL_VERSION,
  TOKEN_PATHS,
  describeZodError,
  type IpcPath,
} from "./protocol";
import type { Project } from "./types";

const MAX_CONNECTIONS = 32;
const DEFAULT_IO_TIMEOUT_MS = 5000;
const HELLO_MAX_BYTES = 256;
const SOCKET_PROBE_TIMEOUT_MS = 1000;
const SYNC_SETTLE_MS = 10_000;

// withCode adds a one-time code (D55) to the fragment of an address the daemon is about to open in a browser.
// A sync that can be told the daemon is closing: its git commands end before the lock is given up (D67).
// forgetSeen: another repository has another history, so the last commit that was seen there says nothing any more.
export type ClosableSync = SyncPort & { close?(): Promise<void>; forgetSeen?(): Promise<void> };
export type WebHandle = { url: string; withCode?(url: string): string; resetAccess?(): Promise<void>; close(): Promise<void> };
export type DaemonOptions = {
  web?: (core: Core, home: string) => Promise<WebHandle>;
  sync?: (core: Core) => ClosableSync;
  setup?: (core: Core) => SetupPort; // needs the core's write queue, so it is made after the core
  remote?: (core: Core, forgetSeen: () => Promise<void>) => RepoGate;
  restore?: (core: Core) => RestorePort;
  backup?: (core: Core) => BackupPort;
  now?: () => number;
  openBrowser?: (url: string) => Promise<void>;
  ioTimeoutMs?: number; // test seam
  goneCheckMs?: number; // test seam: how often the daemon looks at its lock (D122)
};
export type DaemonHandle = { instance: string; core: Core; closed: Promise<void>; close(): Promise<void> };

type Runtime = {
  instance: string;
  core: Core;
  key: Buffer;
  ioTimeoutMs: number;
  webUrl: () => string | null;
  openBrowser: (url: string) => Promise<void>;
  retryWeb: () => Promise<void>; // D128: tries the screen again when it is not running
  resetWebAccess: () => Promise<void>; // D72: refuses with unavailable when there is no screen or it cannot replace its key
  now: () => number;
  lastResetAt: number | null;
  active: number;
};

type Handler = (rt: Runtime, project: Project | null, body: unknown) => Promise<unknown>;

const errorResponse = (id: string, code: keyof typeof STATUS_OF, message: string, extra: object = {}) => ({
  v: PROTOCOL_VERSION,
  id,
  status: STATUS_OF[code],
  body: { error: { code, message, ...extra } },
});

function webTarget(rt: Runtime, body: { target: string; id?: string | undefined }): string {
  const base = rt.webUrl();
  if (base === null) throw new KeyrefError("unavailable", "the keyref web interface is not running");
  if (body.target === "approval") {
    if (!body.id) throw new KeyrefError("bad_request", "approval target needs an id");
    return `${base}/#/approve/${body.id}`;
  }
  return body.target === "home" ? `${base}/` : `${base}/#/${body.target}`;
}

// D72: replaces the web access key before the browser opens, so the address it opens carries a code for the new key.
// The browser-open limit (D45) is checked first: a refused request changes nothing. Nothing here is logged or returned.
async function resetWebAccess(rt: Runtime): Promise<void> {
  const at = rt.now();
  if (rt.lastResetAt !== null && at - rt.lastResetAt < BROWSER_OPEN_INTERVAL_MS) {
    throw new KeyrefError("rate_limited", "the access key was replaced a moment ago: wait 10 seconds");
  }
  await rt.resetWebAccess();
  rt.lastResetAt = at;
}

// The state file never stands in the way: a failure here only leaves the line out of keyref status.
async function keyCheckLine(rt: Runtime): Promise<{ stage: "ok" | "due" | "overdue"; dueAt: string } | null> {
  const view = await rt.core.keyCheck().catch(() => null);
  return view === null ? null : { stage: view.stage, dueAt: view.dueAt };
}

const HANDLERS: Readonly<Record<IpcPath, Handler>> = {
  "/v1/status": async (rt) => ({
    protocol: PROTOCOL_VERSION,
    appVersion: pkg.version,
    instance: rt.instance,
    state: rt.core.state(),
    sync: rt.core.syncState(),
    webUrl: rt.webUrl(),
    keyCheck: await keyCheckLine(rt),
  }),
  "/v1/init": (rt, _p, body) => rt.core.init(body as never),
  "/v1/search": (rt, p, body) => rt.core.search(p as Project, body as never),
  "/v1/store": (rt, p, body) => rt.core.store(p as Project, body as never),
  "/v1/request-input": (rt, p, body) => rt.core.requestInput(p as Project, body as never),
  "/v1/use": (rt, p, body) => rt.core.use(p as Project, body as never),
  "/v1/resolve": (rt, p, body) => rt.core.resolve(p as Project, body as never),
  "/v1/open": async (rt, _p, body) => {
    const request = body as { target: string; id?: string; resetAccess?: boolean };
    await rt.retryWeb(); // an old daemon may have held the port when this one started
    const url = webTarget(rt, request);
    if (request.resetAccess === true) await resetWebAccess(rt);
    await rt.openBrowser(url);
    return { url };
  },
};

function parseEnvelope(line: string): { id: string; path: IpcPath; token: string | null; body: unknown } | ReturnType<typeof errorResponse> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return errorResponse("", "bad_request", "request is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return errorResponse("", "bad_request", "request must be a JSON object");
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.slice(0, 64) : "";
  if (obj.v !== PROTOCOL_VERSION) {
    return errorResponse(id, "protocol_mismatch", `this daemon speaks protocol ${PROTOCOL_VERSION}: upgrade keyref`, { protocol: PROTOCOL_VERSION });
  }
  if (typeof obj.path !== "string" || !(IPC_PATHS as readonly string[]).includes(obj.path)) return errorResponse(id, "not_found", "unknown path");
  const parsed = IpcRequestSchema.safeParse(raw);
  if (!parsed.success) return errorResponse(id, "bad_request", describeZodError(parsed.error));
  return parsed.data;
}

function checkState(rt: Runtime, path: IpcPath): void {
  if (path === "/v1/status" || path === "/v1/open") return;
  const state = rt.core.state();
  if (state === "setup-required") throw new KeyrefError("setup_required", "keyref is not set up on this device");
  if (state === "locked") throw new KeyrefError("locked", "keyref is locked: unlock it in the browser");
}

async function dispatch(rt: Runtime, line: string): Promise<object> {
  const envelope = parseEnvelope(line);
  if ("status" in envelope) return envelope;
  const { id, path, token } = envelope;
  try {
    let project: Project | null = null;
    if (TOKEN_PATHS.has(path)) {
      project = token === null ? null : rt.core.findProject(token);
      if (project === null) throw new KeyrefError("unauthorized", "missing or invalid project token");
    }
    checkState(rt, path);
    const parsed = IPC_SCHEMAS[path].req.safeParse(envelope.body);
    if (!parsed.success) throw new KeyrefError("bad_request", describeZodError(parsed.error));
    const body = await HANDLERS[path](rt, project, parsed.data);
    return { v: PROTOCOL_VERSION, id, status: 200, body };
  } catch (err) {
    const code = err instanceof KeyrefError ? err.code : "internal";
    const response = errorResponse(id, code, err instanceof KeyrefError ? err.message : "internal error");
    if (response.status >= 500) process.stderr.write(`keyref: ${path} ${response.status} ${code}\n`); // never the message or body
    return response;
  }
}

async function serve(rt: Runtime, socket: net.Socket): Promise<void> {
  if (rt.active >= MAX_CONNECTIONS) {
    await writeLine(socket, errorResponse("", "unavailable", "too many connections")).catch(() => {});
    socket.end();
    return;
  }
  rt.active += 1;
  const ch = createLineChannel(socket);
  try {
    const hello = await ch.nextLine(HELLO_MAX_BYTES, rt.ioTimeoutMs);
    if (hello === null) return;
    const parsedHello = HelloSchema.safeParse(safeJson(hello));
    if (!parsedHello.success) {
      await writeLine(socket, errorResponse("", "bad_request", "invalid hello"));
      return;
    }
    await writeLine(socket, helloProof(rt.key, parsedHello.data.hello));
    const line = await ch.nextLine(MAX_LINE_BYTES, rt.ioTimeoutMs);
    if (line === null) return;
    ch.noMoreData(); // one request per connection
    await writeLine(socket, await dispatch(rt, line));
  } catch (err) {
    const code = err instanceof KeyrefError ? err.code : null;
    if (code === "payload_too_large") await writeLine(socket, errorResponse("", "payload_too_large", "request line is too large")).catch(() => {});
  } finally {
    rt.active -= 1;
    socket.end();
    socket.destroy();
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function canConnect(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

// Last defence against a second daemon (S8, S9): somebody already answers on this path.
async function assertNobodyListens(path: string): Promise<void> {
  if (await canConnect(path)) throw new KeyrefError("conflict", "another keyref daemon is already listening");
  if (process.platform !== "win32") await fsp.rm(path, { force: true });
}

// G1 (D125): which file is at a path now (device and inode). A daemon writes this down after it listens and removes the socket only
// while the path is still that file: another daemon may have made its own socket there since (the data folder removed and made again).
type FileId = { dev: bigint; ino: bigint };
async function fileIdOf(path: string): Promise<FileId | null> {
  try {
    const st = await fsp.stat(path, { bigint: true });
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}
const sameFile = (a: FileId | null, b: FileId | null): boolean => a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
// The endpoint in ipc-name belongs to the daemon the clients talk to. A missing or unreadable file means nobody does.
async function assertOldEndpointDead(): Promise<void> {
  let old: ReturnType<typeof readIpcEndpoint> = null;
  try {
    old = readIpcEndpoint();
  } catch {
    return;
  }
  if (old !== null && (await canConnect(old.path))) throw new KeyrefError("conflict", "another keyref daemon is already listening");
}

function listen(server: net.Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function forwardingSync(): { port: SyncPort; use(real: ClosableSync): void; forgetSeen(): Promise<void>; settle(): Promise<void> } {
  let real: ClosableSync = noSync;
  return {
    port: { state: () => real.state(), syncNow: () => real.syncNow(), startPolling: () => real.startPolling() },
    use: (next) => void (real = next),
    forgetSeen: async () => real.forgetSeen?.(),
    // Bounded: a git command stuck on the network (it has its own 60 s limit) must not hold the daemon open.
    settle: () => Promise.race([real.close?.().catch(() => {}) ?? Promise.resolve(), new Promise<void>((resolve) => setTimeout(resolve, SYNC_SETTLE_MS).unref())]),
  };
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const home = await ensureDataDir();
  const lock = await acquireDaemonLock(home);
  try {
    return await boot(opts, home, lock);
  } catch (err) {
    await lock.release();
    throw err;
  }
}

async function boot(opts: DaemonOptions, home: string, lock: DaemonLock): Promise<DaemonHandle> {
  await assertOldEndpointDead(); // before createIpcPath replaces ipc-name: a live daemon keeps its name and key (B5)
  const endpoint = await createIpcPath();
  await assertNobodyListens(endpoint.path);
  const sync = forwardingSync();
  const setup = forwardingSetup();
  let remote = noRemote;
  let restore = noRestore;
  let backup = noBackup;
  let closing: Promise<void> | null = null;
  let onClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    onClosed = resolve;
  });
  let web: WebHandle | null = null;
  let goneTimer: ReturnType<typeof setInterval> | undefined; // like stopPolling: close() can run before it exists
  // undefined until the server listens (close() can run before: lock lost while the screen starts); null on Windows
  let ownSocket: FileId | null | undefined;
  // server.close() unlinks its path by itself (Bun and Node both do): when another daemon's socket is at the path now, it is not
  // called, and the listener goes with the process. Returns whether the socket was this daemon's.
  const closeServer = async (): Promise<boolean> => {
    const mine = ownSocket === undefined || process.platform === "win32" || sameFile(await fileIdOf(endpoint.path), ownSocket ?? null);
    if (!mine) {
      server.unref();
      return false;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return ownSocket !== undefined;
  };
  let stopBackups = (): void => {};
  let stopPolling = (): void => {}; // close() can run before polling starts: the lock may be lost while the screen is starting
  // Every address the daemon opens (approval requests and `keyref open`) carries a fresh one-time code (D55).
  const openBrowser = (url: string): Promise<void> => (opts.openBrowser ?? platformOpenBrowser)(web?.withCode?.(url) ?? url);
  const core = await createCore({
    home,
    sync: sync.port,
    // Only when a web interface is asked for: without a web address the core opens no browser (B3).
    ...(opts.web ? { webUrl: () => web?.url ?? null } : {}),
    ...(opts.setup ? { setup: setup.port } : {}),
    remote: () => remote,
    restore: () => restore,
    backup: () => backup,
    ...(opts.now ? { now: opts.now } : {}),
    openBrowser,
    assertLockOwner: async () => {
      if (!(await lock.verify())) throw new KeyrefError("conflict", "this daemon no longer owns the daemon lock");
    },
    onLockLost: () => {
      core.lock(); // a daemon that ends because its lock is gone drops the keys too, whichever write found it out (D122)
      void close();
    },
  });
  if (opts.remote) remote = opts.remote(core, sync.forgetSeen);
  if (opts.restore) restore = opts.restore(core);
  if (opts.backup) backup = opts.backup(core);
  // A restore that was cut is undone before anything else is written (design 5.9); then the address of an older version is taken
  // over, or a stop that was cut is finished (5.5, 5.6). Neither may keep the daemon from starting: the keys are readable without.
  const notDone = (what: string) => (err: unknown) => void process.stderr.write(`keyref: ${what} (${err instanceof KeyrefError ? err.code : "internal"})\n`);
  if (opts.restore) await core.enqueue(() => restore.recover(), { vault: false }).catch(notDone("a cut restore was not looked at"));
  await remote.inherit().catch(notDone("the address of the repository was not looked at"));
  await core.keyCheck().catch(() => null); // A1 (D135): a device set up before this version starts its seven days now
  let webClosing: Promise<void> | null = null; // the screen is closed once, whoever gets there first
  const closeWeb = (): Promise<void> => {
    if (web === null) return Promise.resolve();
    webClosing ??= web.close().catch(() => {});
    return webClosing;
  };
  // D128: a screen that did not start (the port was held by an old daemon) is tried again when a request to open it comes. One try
  // at a time; a screen that is up by the time the daemon ends is closed with it. Another program on the port: nothing changes.
  let webStarting: Promise<void> | null = null;
  const retryWeb = (): Promise<void> => {
    if (web !== null || !opts.web || closing) return Promise.resolve();
    webStarting ??= (async () => {
      const started = await startWeb(opts, core, home);
      if (started === null) return;
      if (closing) await started.close().catch(() => {});
      else web = started;
    })().finally(() => {
      webStarting = null;
    });
    return webStarting;
  };
  const rt: Runtime = {
    instance: lock.info.nonce,
    core,
    key: endpoint.key,
    ioTimeoutMs: opts.ioTimeoutMs ?? DEFAULT_IO_TIMEOUT_MS,
    webUrl: () => web?.url ?? null,
    openBrowser,
    retryWeb: () => retryWeb(),
    resetWebAccess: () => (web?.resetAccess ? web.resetAccess() : Promise.reject(new KeyrefError("unavailable", "the keyref web interface cannot replace its access key"))),
    now: opts.now ?? Date.now,
    lastResetAt: null,
    active: 0,
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void serve(rt, socket);
  });
  // D61: the screen starts first (its key file can take a while to protect on Windows), so the first IPC answer already has webUrl.
  // The core is complete before either opens, so a screen request that arrives early is served like any other.
  if (opts.sync) sync.use(opts.sync(core));
  if (opts.setup) setup.use(opts.setup(core));
  web = await startWeb(opts, core, home);
  try {
    await listen(server, endpoint.path);
  } catch (err) {
    await closeWeb(); // give the port back: no IPC means no daemon
    throw err;
  }
  ownSocket = process.platform === "win32" ? null : await fileIdOf(endpoint.path); // a Windows named pipe is no file
  if (closing) {
    await closing;
    await closeWeb(); // close() may have run while the screen was starting and not seen it
    await closeServer();
    throw new KeyrefError("conflict", "this daemon was closed while starting");
  }
  stopPolling = sync.port.startPolling();
  stopBackups = backup.start();
  // D122: the data folder or the lock is gone (or another daemon holds the lock): drop the keys and end; nothing is made again.
  const watch = createGoneWatch({ look: () => lookAtLock(join(home, "daemon.lock"), lock.info.nonce) });
  goneTimer = setInterval(() => {
    void watch
      .check()
      .then((gone) => {
        if (!gone) return;
        process.stderr.write("keyref: the data folder or the lock of this daemon is gone, ending\n");
        core.lock();
        return close();
      })
      .catch(() => {});
  }, opts.goneCheckMs ?? GONE_CHECK_MS);
  goneTimer.unref();

  function close(): Promise<void> {
    closing ??= (async () => {
      if (goneTimer !== undefined) clearInterval(goneTimer);
      stopPolling();
      stopBackups();
      await sync.settle(); // no git child may outlive the daemon: Windows keeps the data folder busy while one runs
      const ownedSocket = await closeServer();
      for (const s of sockets) s.destroy();
      await webStarting?.catch(() => {}); // a screen that is starting now is closed by its own start
      await closeWeb();
      await core.enqueue(async () => {}, { vault: false }).catch(() => {}); // let the last queued writes finish
      await restore.forget().catch(notDone("the previews of a restore were not removed"));
      if (ownedSocket && process.platform !== "win32" && sameFile(await fileIdOf(endpoint.path), ownSocket ?? null)) await fsp.rm(endpoint.path, { force: true });
      await lock.release();
      onClosed();
    })();
    return closing;
  }
  return { instance: lock.info.nonce, core, closed, close };
}

async function startWeb(opts: DaemonOptions, core: Core, home: string): Promise<WebHandle | null> {
  if (!opts.web) return null;
  try {
    return await opts.web(core, home);
  } catch (err) {
    const code = err instanceof KeyrefError ? err.code : "internal";
    process.stderr.write(`keyref: web interface did not start (${code})\n`);
    return null;
  }
}

export async function main(_argv: readonly string[], opts: DaemonOptions = {}): Promise<number> {
  let handle: DaemonHandle;
  try {
    handle = await startDaemon(opts);
  } catch (err) {
    if (err instanceof KeyrefError && err.code === "conflict") return 0; // another daemon is running: the usual autostart race
    process.stderr.write(`keyref daemon: ${err instanceof KeyrefError ? `${err.code}: ${err.message}` : "failed to start"}\n`);
    return 1;
  }
  const stop = (): void => void handle.close();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await handle.closed;
  return 0;
}
