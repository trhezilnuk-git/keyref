import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  scrypt as nodeScrypt,
} from "node:crypto";
import { KeyrefError } from "./errors";
import type { RecordFile, Secret } from "./types";

export type Keys = { readonly record: Buffer; readonly id: Buffer; readonly vaultId: string };
export type RecordHeader = { format: 1; vaultId: string; id: string; rev: number };
export type WrappedKey = {
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  nonce: string;
  ciphertext: string;
  tag: string;
};

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const KEY_BYTES = 32;
const CHECKSUM_BYTES = 2;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const SCRYPT_N = 131072;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const MIN_PASSWORD_LEN = 12;
const MAX_PASSWORD_BYTES = 1024;
const MAX_SCRYPT_P = 4;
const MAX_SALT_BYTES = 64;
const VAULT_ID_RE = /^[0-9a-f]{32}$/;
const CHECK_PLAIN = "keyref/vault/v1";
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function initialKeyChecksum(k: Buffer): Buffer {
  return createHash("sha256")
    .update("keyref/initial-key/v1")
    .update(k)
    .digest()
    .subarray(0, CHECKSUM_BYTES);
}

function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(raw: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of raw) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new KeyrefError("wrong_initial_key", "invalid initial key character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new KeyrefError("wrong_initial_key", "invalid initial key padding bits");
  }
  return Buffer.from(out);
}

function decodeBase64Strict(b64: string, code: "integrity" | "wrong_password"): Buffer {
  if (typeof b64 !== "string" || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
    throw new KeyrefError(code, "invalid base64 encoding");
  }
  return Buffer.from(b64, "base64");
}

function parseHeader(headerStr: string): RecordHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerStr);
  } catch {
    throw new KeyrefError("integrity", "invalid record header JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new KeyrefError("integrity", "invalid record header shape");
  }
  const h = parsed as Record<string, unknown>;
  if (
    h.format !== 1 ||
    typeof h.vaultId !== "string" ||
    h.vaultId.length === 0 ||
    typeof h.id !== "string" ||
    h.id.length === 0 ||
    typeof h.rev !== "number" ||
    !isPositiveSafeInteger(h.rev)
  ) {
    throw new KeyrefError("integrity", "invalid record header fields");
  }
  return { format: 1, vaultId: h.vaultId, id: h.id, rev: h.rev };
}

function isPositiveSafeInteger(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 1;
}

function checkPasswordSize(password: string): void {
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throw new KeyrefError("bad_request", `password must be at most ${MAX_PASSWORD_BYTES} bytes`);
  }
}

function aesGcmEncrypt(
  key: Buffer,
  plaintext: Buffer,
  aad: Buffer,
): { nonce: string; ciphertext: string; tag: string } {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: tag.toString("base64"),
  };
}

function aesGcmDecrypt(
  key: Buffer,
  nonceB64: string,
  ciphertextB64: string,
  tagB64: string,
  aad: Buffer,
  code: "integrity" | "wrong_password",
): Buffer {
  const nonce = decodeBase64Strict(nonceB64, code);
  const ciphertext = decodeBase64Strict(ciphertextB64, code);
  const tag = decodeBase64Strict(tagB64, code);
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new KeyrefError(code, "invalid ciphertext envelope length");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new KeyrefError(code, code === "wrong_password" ? "invalid password" : "record authentication failed");
  }
}

function deriveScrypt(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    nodeScrypt(password, salt, KEY_BYTES, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, derived) => {
      if (err) reject(err);
      else resolve(Buffer.from(derived));
    });
  });
}

// Canonical form only: merge compares timestamps as strings, so "…Z" vs "….000Z" or "+09:00" must not exist.
function isIsoTimestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const ms = new Date(value).getTime();
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

function hasValidConflicts(conflicts: unknown[]): boolean {
  return conflicts.every((c) => {
    if (!c || typeof c !== "object") return false;
    const e = c as Record<string, unknown>;
    return typeof e.value === "string" && typeof e.deviceId === "string" && isIsoTimestamp(e.updatedAt);
  });
}

function isValidSecret(value: unknown): value is Secret {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.ref === "string" &&
    typeof s.value === "string" &&
    (s.envName === null || typeof s.envName === "string") &&
    typeof s.service === "string" &&
    typeof s.description === "string" &&
    typeof s.exposed === "boolean" &&
    typeof s.deleted === "boolean" &&
    isIsoTimestamp(s.createdAt) &&
    isIsoTimestamp(s.updatedAt) &&
    typeof s.deviceId === "string" &&
    Array.isArray(s.conflicts) &&
    hasValidConflicts(s.conflicts)
  );
}

export function generateInitialKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

export function formatInitialKey(k: Buffer): string {
  if (k.length !== KEY_BYTES) {
    throw new KeyrefError("wrong_initial_key", "initial key must be 32 bytes");
  }
  const combined = Buffer.concat([k, initialKeyChecksum(k)]);
  const encoded = encodeBase32(combined);
  return encoded.match(/.{1,5}/g)?.join("-") ?? encoded;
}

export function parseInitialKey(s: string): Buffer {
  const normalized = s.toUpperCase().replace(/[\s-]+/g, "");
  if (normalized.length !== 55) {
    throw new KeyrefError("wrong_initial_key", "invalid initial key length");
  }
  const bytes = decodeBase32(normalized);
  if (bytes.length !== KEY_BYTES + CHECKSUM_BYTES) {
    throw new KeyrefError("wrong_initial_key", "invalid initial key byte length");
  }
  const key = bytes.subarray(0, KEY_BYTES);
  const checksum = bytes.subarray(KEY_BYTES);
  if (!checksum.equals(initialKeyChecksum(key))) {
    throw new KeyrefError("wrong_initial_key", "initial key checksum mismatch");
  }
  return Buffer.from(key);
}

export function deriveKeys(k: Buffer, vaultId: string): Keys {
  if (k.length !== KEY_BYTES) {
    throw new KeyrefError("wrong_initial_key", "initial key must be 32 bytes");
  }
  // last defence: an all-zero key is a wiped one, never a generated one; nothing may be sealed or opened with it (N1)
  if (k.every((byte) => byte === 0)) throw new KeyrefError("internal", "the initial key was wiped before use");
  if (!VAULT_ID_RE.test(vaultId)) {
    throw new KeyrefError("bad_request", "vaultId must be 32 lowercase hex characters");
  }
  const salt = Buffer.from(vaultId, "utf8");
  const record = Buffer.from(hkdfSync("sha256", k, salt, Buffer.from("keyref/record/v1"), KEY_BYTES));
  const id = Buffer.from(hkdfSync("sha256", k, salt, Buffer.from("keyref/id/v1"), KEY_BYTES));
  return Object.freeze({ record, id, vaultId });
}

// Signs a backup file (design 3). Made from the record key, so whoever has the initial key can check one and nobody else can make one.
export const deriveBackupKey = (keys: Keys): Buffer =>
  Buffer.from(hkdfSync("sha256", keys.record, Buffer.from(keys.vaultId, "utf8"), Buffer.from("keyref/backup/v1"), KEY_BYTES));

export function seal(secret: Secret, keys: Keys, header: RecordHeader): RecordFile {
  if (header.format !== 1 || header.vaultId !== keys.vaultId || !header.id || !isPositiveSafeInteger(header.rev)) {
    throw new KeyrefError("bad_request", "invalid record header");
  }
  if (!isValidSecret(secret)) {
    throw new KeyrefError("bad_request", "invalid secret fields or timestamp format");
  }
  const headerStr = JSON.stringify({
    format: 1,
    vaultId: header.vaultId,
    id: header.id,
    rev: header.rev,
  });
  const env = aesGcmEncrypt(keys.record, Buffer.from(JSON.stringify(secret), "utf8"), Buffer.from(headerStr, "utf8"));
  return { header: headerStr, ...env };
}

export function open(file: RecordFile, keys: Keys): { header: RecordHeader; secret: Secret } {
  if (!file || typeof file.header !== "string") {
    throw new KeyrefError("integrity", "missing record header");
  }
  const header = parseHeader(file.header);
  if (header.vaultId !== keys.vaultId) {
    throw new KeyrefError("integrity", "record vaultId mismatch");
  }
  const plain = aesGcmDecrypt(
    keys.record,
    file.nonce,
    file.ciphertext,
    file.tag,
    Buffer.from(file.header, "utf8"),
    "integrity",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new KeyrefError("integrity", "invalid decrypted record JSON");
  }
  if (!isValidSecret(parsed)) {
    throw new KeyrefError("integrity", "invalid decrypted record shape");
  }
  return { header, secret: parsed };
}

export function sealCheck(keys: Keys): string {
  const aad = Buffer.from(`keyref/check/v1:${keys.vaultId}`, "utf8");
  const plaintext = Buffer.from(JSON.stringify({ check: CHECK_PLAIN, vaultId: keys.vaultId }), "utf8");
  return JSON.stringify({ v: 1, ...aesGcmEncrypt(keys.record, plaintext, aad) });
}

export function openCheck(check: string, keys: Keys): void {
  let env: Record<string, unknown>;
  try {
    const parsed = JSON.parse(check) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
    env = parsed as Record<string, unknown>;
  } catch {
    throw new KeyrefError("wrong_initial_key", "invalid vault check payload");
  }
  if (env.v !== 1 || typeof env.nonce !== "string" || typeof env.ciphertext !== "string" || typeof env.tag !== "string") {
    throw new KeyrefError("wrong_initial_key", "invalid vault check envelope");
  }
  try {
    const aad = Buffer.from(`keyref/check/v1:${keys.vaultId}`, "utf8");
    const plain = aesGcmDecrypt(keys.record, env.nonce, env.ciphertext, env.tag, aad, "integrity");
    const parsed = JSON.parse(plain.toString("utf8")) as { check?: unknown; vaultId?: unknown };
    if (parsed.check !== CHECK_PLAIN || parsed.vaultId !== keys.vaultId) throw new Error("mismatch");
  } catch {
    throw new KeyrefError("wrong_initial_key", "initial key verification failed");
  }
}

export async function wrapKey(k: Buffer, password: string): Promise<WrappedKey> {
  if (k.length !== KEY_BYTES) {
    throw new KeyrefError("bad_request", "initial key must be 32 bytes");
  }
  checkPasswordSize(password);
  if (password.length < MIN_PASSWORD_LEN) {
    throw new KeyrefError("bad_request", `password must be at least ${MIN_PASSWORD_LEN} characters`);
  }
  const salt = randomBytes(SALT_BYTES);
  const saltB64 = salt.toString("base64");
  const dk = await deriveScrypt(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  const aad = Buffer.from(
    JSON.stringify({ kdf: "scrypt", N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: saltB64 }),
    "utf8",
  );
  const env = aesGcmEncrypt(dk, k, aad);
  return { kdf: "scrypt", N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: saltB64, ...env };
}

function isWeakOrOversized(w: WrappedKey): boolean {
  return (
    w.kdf !== "scrypt" ||
    !Number.isInteger(w.N) ||
    !Number.isInteger(w.r) ||
    !Number.isInteger(w.p) ||
    w.N < SCRYPT_N ||
    (w.N & (w.N - 1)) !== 0 ||
    w.r < SCRYPT_R ||
    w.p < SCRYPT_P
  );
}

function exceedsScryptBudget(w: WrappedKey): boolean {
  return 128 * w.N * w.r > SCRYPT_MAXMEM / 2 || w.p > MAX_SCRYPT_P;
}

// Every field is checked before scrypt runs, so a hostile device file cannot buy CPU or memory.
export async function unwrapKey(w: WrappedKey, password: string): Promise<Buffer> {
  checkPasswordSize(password);
  if (!w || typeof w !== "object") {
    throw new KeyrefError("integrity", "invalid wrapped key");
  }
  if (isWeakOrOversized(w)) {
    throw new KeyrefError("weak_params", "scrypt parameters are weaker than required");
  }
  if (exceedsScryptBudget(w)) {
    throw new KeyrefError("weak_params", "scrypt parameters exceed the allowed cost");
  }
  const salt = decodeBase64Strict(w.salt, "integrity");
  if (salt.length < SALT_BYTES || salt.length > MAX_SALT_BYTES) {
    throw new KeyrefError("weak_params", "scrypt salt length is not allowed");
  }
  const nonce = decodeBase64Strict(w.nonce, "integrity");
  const tag = decodeBase64Strict(w.tag, "integrity");
  const ciphertext = decodeBase64Strict(w.ciphertext, "integrity");
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES || ciphertext.length !== KEY_BYTES) {
    throw new KeyrefError("integrity", "invalid wrapped key envelope length");
  }
  let dk: Buffer;
  try {
    dk = await deriveScrypt(password, salt, w.N, w.r, w.p);
  } catch {
    throw new KeyrefError("weak_params", "scrypt parameters cannot be evaluated");
  }
  const aad = Buffer.from(
    JSON.stringify({ kdf: w.kdf, N: w.N, r: w.r, p: w.p, salt: w.salt }),
    "utf8",
  );
  const key = aesGcmDecrypt(dk, w.nonce, w.ciphertext, w.tag, aad, "wrong_password");
  if (key.length !== KEY_BYTES) {
    throw new KeyrefError("wrong_password", "invalid unwrapped key length");
  }
  return key;
}
