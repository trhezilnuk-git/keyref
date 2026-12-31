// Single-daemon lock (D18, S8, S9). Cooperative: every participant follows these rules, and the
// daemon re-checks ownership before each write and right before listening as the last defence.
import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { uptime } from "node:os";
import { join } from "node:path";
import { KeyrefError } from "./errors";
import { processStartedAt } from "./platform";
import { retryBusy } from "./retry";

export type LockInfo = { pid: number; nonce: string; startedAt: number; bootAt: number };
export type DaemonLock = {
  info: LockInfo;
  release(): Promise<void>; // removes the file only while it holds our nonce
  verify(): Promise<boolean>; // true while the file still holds our nonce
};
export type LockFs = {
  open(path: string, flags: string, mode: number): Promise<fsp.FileHandle>;
  readFile(path: string): Promise<string>;
  stat(path: string): Promise<{ mtimeMs: number }>;
  rm(path: string): Promise<void>; // a missing file is not an error
};
export const nodeLockFs: LockFs = {
  open: (path, flags, mode) => fsp.open(path, flags, mode),
  readFile: (path) => fsp.readFile(path, "utf8"),
  stat: (path) => fsp.stat(path),
  rm: (path) => fsp.rm(path, { force: true }),
};
export type LockDeps = {
  probe(): Promise<string | null>; // /v1/status instance of a running daemon, null when nothing answers
  pidAlive(pid: number): boolean;
  pidStartedAt(pid: number): Promise<number | null>; // null: cannot be told
  now(): number;
  bootAt(): number;
  sleep(ms: number): Promise<void>;
  platform: NodeJS.Platform;
  fs: LockFs;
};

const LOCK_FILE = "daemon.lock";
const TAKEOVER_FILE = "daemon.lock.takeover";
const ACQUIRE_BUDGET_MS = 15_000;
const POLL_MS = 200;
const EMPTY_LOCK_GRACE_MS = 10_000;
const STARTING_GRACE_MS = 10_000;
const BOOT_SKEW_MS = 120_000;
const CLOCK_STEP_MS = 10_000; // the clock may step back between the start of a process and the file it writes
const NONCE_BYTES = 16;
// D102: a file another process is deleting answers these on Windows instead of ENOENT or EEXIST.
const UNSETTLED_ON_WINDOWS: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);
const NO_CODES: ReadonlySet<string> = new Set();

type Verdict = { kind: "wait" } | { kind: "retry" } | { kind: "stale"; raw: string };

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) !== "ESRCH";
  }
}

async function defaultProbe(): Promise<string | null> {
  try {
    const { call } = await import("./client");
    const status = await call("/v1/status", {}, undefined, { autostart: false, timeoutMs: 1000 });
    return status.instance;
  } catch {
    return null;
  }
}

function defaultDeps(): LockDeps {
  return {
    probe: defaultProbe,
    pidAlive: pidIsAlive,
    pidStartedAt: processStartedAt,
    now: () => Date.now(),
    bootAt: () => Date.now() - uptime() * 1000,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    platform: process.platform,
    fs: nodeLockFs,
  };
}

function unsettledCodes(platform: NodeJS.Platform): ReadonlySet<string> {
  return platform === "win32" ? UNSETTLED_ON_WINDOWS : NO_CODES;
}

// "Not known yet": the lock file may be in the middle of being deleted. Never a reason to take the lock.
function isUnsettled(err: unknown, platform: NodeJS.Platform): boolean {
  const code = err instanceof KeyrefError ? errnoCode(err.cause) : errnoCode(err);
  return code !== undefined && unsettledCodes(platform).has(code);
}

function parseInfo(raw: string): LockInfo | null {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof v.pid === "number" &&
      typeof v.nonce === "string" &&
      typeof v.startedAt === "number" &&
      typeof v.bootAt === "number"
    ) {
      return { pid: v.pid, nonce: v.nonce, startedAt: v.startedAt, bootAt: v.bootAt };
    }
  } catch {
    // Not JSON: treated like an empty lock by the caller.
  }
  return null;
}

async function tryCreate(path: string, content: string, fs: LockFs): Promise<boolean> {
  let handle: fsp.FileHandle;
  try {
    handle = await fs.open(path, "wx", 0o600);
  } catch (err) {
    if (errnoCode(err) === "EEXIST") return false;
    throw new KeyrefError("io", "cannot create daemon lock", { cause: err });
  }
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (err) {
    await handle.close();
    await fs.rm(path);
    throw new KeyrefError("io", "cannot write daemon lock", { cause: err });
  }
  await handle.close();
  return true;
}

async function readLock(path: string, fs: LockFs): Promise<{ raw: string; mtimeMs: number } | null> {
  try {
    const [raw, st] = await Promise.all([fs.readFile(path), fs.stat(path)]);
    return { raw, mtimeMs: st.mtimeMs };
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return null;
    throw new KeyrefError("io", "cannot read daemon lock", { cause: err });
  }
}

// The number of a process that ended goes to a new one (soon on Windows): a program that began clearly after the file was written did not write it.
async function beganAfter(pid: number, writtenAt: number, deps: LockDeps): Promise<boolean> {
  const startedAt = await deps.pidStartedAt(pid);
  return startedAt !== null && startedAt - writtenAt > CLOCK_STEP_MS;
}

// probe first: a live daemon wins over any clock or pid reasoning (S8).
// ownNonce: this start's nonce. A lock holding it is what this start wrote and failed to remove (L1); a lock with this
// process's pid but another nonce belongs to another start in the same process and is judged like any other.
async function judge(path: string, deps: LockDeps, ownNonce: string): Promise<Verdict> {
  const found = await readLock(path, deps.fs);
  if (found === null) return { kind: "retry" };
  const info = parseInfo(found.raw);
  if (info === null) {
    return deps.now() - found.mtimeMs < EMPTY_LOCK_GRACE_MS ? { kind: "wait" } : { kind: "stale", raw: found.raw };
  }
  if (info.nonce === ownNonce) return { kind: "stale", raw: found.raw };
  if ((await deps.probe()) !== null) throw new KeyrefError("conflict", "keyref daemon is already running");
  if (!deps.pidAlive(info.pid)) return { kind: "stale", raw: found.raw }; // a dead owner needs no grace period
  const age = deps.now() - info.startedAt;
  if (age >= 0 && age < STARTING_GRACE_MS) return { kind: "wait" };
  if (Math.abs(info.bootAt - deps.bootAt()) > BOOT_SKEW_MS) return { kind: "stale", raw: found.raw };
  if (await beganAfter(info.pid, info.startedAt, deps)) return { kind: "stale", raw: found.raw };
  throw new KeyrefError("unavailable", `keyref daemon pid ${info.pid} does not respond`);
}

async function clearAbandonedTakeover(path: string, deps: LockDeps): Promise<void> {
  const found = await readLock(path, deps.fs);
  if (found === null) return;
  let ownerPid: number | null = null;
  try {
    const v = JSON.parse(found.raw) as { pid?: unknown };
    if (typeof v.pid === "number") ownerPid = v.pid;
  } catch {
    // The owner is still writing; judged by the age fallback below.
  }
  const young = deps.now() - found.mtimeMs < EMPTY_LOCK_GRACE_MS;
  const owned = ownerPid === null ? young : deps.pidAlive(ownerPid) && (young || !(await beganAfter(ownerPid, found.mtimeMs, deps)));
  if (owned) return;
  const again = await readLock(path, deps.fs);
  if (again !== null && again.raw === found.raw) await deps.fs.rm(path);
}

// Only the process that holds the takeover file removes a stale lock, and only if the file still
// holds the content it judged stale.
async function clearStale(dir: string, staleRaw: string, deps: LockDeps): Promise<void> {
  const takeover = join(dir, TAKEOVER_FILE);
  if (!(await tryCreate(takeover, JSON.stringify({ pid: process.pid }), deps.fs))) {
    await clearAbandonedTakeover(takeover, deps);
    return;
  }
  try {
    const current = await readLock(join(dir, LOCK_FILE), deps.fs);
    if (current !== null && current.raw === staleRaw) await deps.fs.rm(join(dir, LOCK_FILE));
  } finally {
    // A takeover file left with our live pid would block every starter, this one included, until the budget ends.
    await retryBusy(() => deps.fs.rm(takeover), { codes: unsettledCodes(deps.platform), stepMs: POLL_MS, sleep: deps.sleep });
  }
}

function makeLock(path: string, info: LockInfo, fs: LockFs): DaemonLock {
  const verify = async (): Promise<boolean> => {
    const found = await readLock(path, fs);
    return found !== null && parseInfo(found.raw)?.nonce === info.nonce;
  };
  return {
    info,
    verify,
    async release() {
      if (await verify()) await fs.rm(path);
    },
  };
}

// Read-only view for tools that must name the running daemon (the installer); null when absent or unreadable.
export async function readLockInfo(dir: string): Promise<LockInfo | null> {
  const found = await readLock(join(dir, LOCK_FILE), nodeLockFs).catch(() => null);
  return found === null ? null : parseInfo(found.raw);
}

export function pidAliveNow(pid: number): boolean {
  return pidIsAlive(pid);
}

export async function acquireDaemonLock(dir: string, partial: Partial<LockDeps> = {}): Promise<DaemonLock> {
  const deps: LockDeps = { ...defaultDeps(), ...partial };
  const path = join(dir, LOCK_FILE);
  const startedWaiting = deps.now();
  const info: LockInfo = {
    pid: process.pid,
    nonce: randomBytes(NONCE_BYTES).toString("hex"),
    startedAt: deps.now(),
    bootAt: deps.bootAt(),
  };
  for (;;) {
    try {
      if (await tryCreate(path, JSON.stringify(info), deps.fs)) return makeLock(path, info, deps.fs);
      const verdict = await judge(path, deps, info.nonce);
      if (verdict.kind === "stale") await clearStale(dir, verdict.raw, deps);
      if (verdict.kind === "retry") continue;
      if (deps.now() - startedWaiting >= ACQUIRE_BUDGET_MS) {
        throw new KeyrefError("unavailable", "could not settle the daemon lock within 15 seconds");
      }
      if (verdict.kind === "wait" || (await readLock(path, deps.fs)) !== null) await deps.sleep(POLL_MS);
    } catch (err) {
      // Windows only (D102): start the whole decision again; at the budget end, io with the original error.
      if (!isUnsettled(err, deps.platform)) throw err;
      if (deps.now() - startedWaiting >= ACQUIRE_BUDGET_MS) {
        throw err instanceof KeyrefError ? err : new KeyrefError("io", "the daemon lock stayed busy", { cause: err });
      }
      await deps.sleep(POLL_MS);
    }
  }
}
