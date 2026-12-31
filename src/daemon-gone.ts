// D122: a daemon whose data folder or lock is gone must not live on holding the web port and the vault key in memory (pid 19927
// kept port 47653 for 40 minutes after its folder was removed). The daemon looks at its lock file now and then (src/daemon.ts):
// only a lock that is missing (ENOENT) or another daemon's, seen GONE_CONFIRMATIONS times in a row, ends it. A busy, refused or
// unreadable file (EPERM, EACCES, EBUSY, EIO ...), an empty or half-written file all mean "unsure" and start the count again.
// Nothing here writes, removes or makes a file or folder: the lock of another daemon stays as it is (the daemon's own release
// removes a lock only when it holds its nonce).
import { promises as fsp } from "node:fs";

export const GONE_CHECK_MS = 30_000;
export const GONE_CONFIRMATIONS = 3;

export type LockSight = "mine" | "missing" | "other" | "unsure";

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

export async function lookAtLock(path: string, myNonce: string, read: (path: string) => Promise<string> = (p) => fsp.readFile(p, "utf8")): Promise<LockSight> {
  let raw: string;
  try {
    raw = await read(path);
  } catch (err) {
    return errnoCode(err) === "ENOENT" ? "missing" : "unsure";
  }
  try {
    const nonce: unknown = (JSON.parse(raw) as { nonce?: unknown } | null)?.nonce;
    if (typeof nonce !== "string" || nonce === "") return "unsure";
    return nonce === myNonce ? "mine" : "other";
  } catch {
    return "unsure"; // empty or half written: a daemon is writing its lock right now
  }
}

export function createGoneWatch(deps: { look: () => Promise<LockSight>; confirmations?: number }): { check(): Promise<boolean> } {
  const needed = deps.confirmations ?? GONE_CONFIRMATIONS;
  let streak: "missing" | "other" | null = null;
  let count = 0;
  let looking = false;
  return {
    // true when the daemon should end now
    async check() {
      if (looking) return false; // a slow look is not counted twice
      looking = true;
      try {
        const sight = await deps.look();
        if (sight !== "missing" && sight !== "other") {
          streak = null;
          count = 0;
          return false;
        }
        count = sight === streak ? count + 1 : 1;
        streak = sight;
        return count >= needed;
      } finally {
        looking = false;
      }
    },
  };
}
