// D55: the web access key. A file in the data folder holds 32 random bytes. Whoever can read that folder can open the
// screen; every other local caller never reaches the password check. The browser gets the key once, in exchange for a
// one-time code that only the daemon hands out (in the address of the page it opens).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { KeyrefError } from "./errors";
import { atomicWrite, restrictAccess } from "./platform";

export const ACCESS_KEY_FILE = "web-access.key";
export const ACCESS_KEY_HEADER = "x-keyref-web-key";
export const CODE_TTL_MS = 60_000;
export const MAX_PENDING_CODES = 16;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

// Reads the key file, or makes a new one when it is missing or damaged. Writing it again each start keeps the
// owner-only permissions right even if something loosened them.
export async function loadAccessKey(home: string): Promise<string> {
  const path = join(home, ACCESS_KEY_FILE);
  let key: string | null = null;
  try {
    const found = (await fsp.readFile(path, "utf8")).trim();
    if (KEY_RE.test(found)) key = found;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new KeyrefError("io", "cannot read the web access key", { cause: err });
  }
  key ??= randomBytes(32).toString("base64url");
  await atomicWrite(path, key);
  await restrictAccess(path);
  return key;
}

// D72: a new key replaces the old one on disk. Only after it is fully written (and protected) does the caller switch the
// running gate over; if any step fails the old key is put back and the error is thrown, so the old key keeps working.
export async function rotateAccessKey(home: string, deps: { restrict?: (path: string) => Promise<void> } = {}): Promise<string> {
  const path = join(home, ACCESS_KEY_FILE);
  const restrict = deps.restrict ?? restrictAccess;
  const previous = await fsp.readFile(path, "utf8").catch(() => null);
  const next = randomBytes(32).toString("base64url");
  try {
    await atomicWrite(path, next);
    await restrict(path);
  } catch (err) {
    if (previous !== null) await atomicWrite(path, previous.trim()).then(() => restrict(path)).catch(() => {});
    throw err;
  }
  return next;
}

export type AccessGate = {
  /** True when the header value is the access key. Constant time. */
  check(value: string | null): boolean;
  /** A code the browser can trade for the key once, within CODE_TTL_MS. */
  issueCode(): string;
  /** The key for a good code (and the code is spent), null for any other. A wrong code changes nothing. */
  redeem(code: string): string | null;
  /** D72: from now on only `key` is the key; the old key and every code not yet redeemed stop working. */
  rotate(key: string): void;
};

export function createAccessGate(initialKey: string, now: () => number = Date.now): AccessGate {
  let key = initialKey;
  let keyDigest = sha256(key);
  const codes = new Map<string, number>(); // sha256(code) → expiry in ms; memory only
  const dropExpired = (): void => {
    const at = now();
    for (const [digest, expires] of codes) if (expires <= at) codes.delete(digest);
  };
  return {
    check: (value) => value !== null && timingSafeEqual(sha256(value), keyDigest),
    issueCode() {
      dropExpired();
      // Only this daemon issues codes, so a full list means opens piled up: the oldest one goes.
      if (codes.size >= MAX_PENDING_CODES) codes.delete(codes.keys().next().value as string);
      const code = randomBytes(32).toString("base64url");
      codes.set(sha256(code).toString("hex"), now() + CODE_TTL_MS);
      return code;
    },
    redeem(code) {
      dropExpired();
      return codes.delete(sha256(code).toString("hex")) ? key : null;
    },
    rotate(next) {
      key = next;
      keyDigest = sha256(next);
      codes.clear();
    },
  };
}
