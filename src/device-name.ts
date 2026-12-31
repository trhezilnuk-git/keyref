// A computer's name, sealed with the vault key like a record (S08-2 A). Associated data is the path plus the device id,
// so a file moved to another id does not open. "This computer" is a flag, never part of the name. Nothing readable
// about names is written to git: the file on disk is ciphertext.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Keys } from "./crypto";
import { skeleton } from "./folder";
import { isPlainText } from "./protocol";
import type { ToolResult } from "./platform";

export const DEVICE_NAME_MAX = 40;
export const DAY_MS = 86_400_000;
const NONCE_BYTES = 12;
export const MAX_NAME_FILES = 1000; // more computers than a person has; a folder with more is read up to here
export const NAME_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BAD_NAME_RE = /[\\/<>]/;

export type DeviceNameFile = {
  format: 1;
  deviceId: string;
  name: string;
  updatedAt: string;
};

/** What a screen needs beside a device id. `thisDevice` is worked out from the id, never read from a file. `mark`: the first 8 characters of the id when two computers read the same. */
export type DeviceLabel = { name: string | null; thisDevice: boolean; mark: string | null };
export type DeviceNames = ReadonlyMap<string, string>;

type Runner = (argv: readonly string[]) => Promise<Pick<ToolResult, "code" | "stdout" | "stderr">>;

export const deviceNamePath = (deviceId: string): string => `devices/${deviceId}.json`;

/** NFC, 1–40 code points, plain text, no edge spaces, no / \ < >. Null when it cannot be stored. */
export function normalizeDeviceName(raw: string): string | null {
  const name = raw.normalize("NFC").replace(/^ +| +$/g, "").replace(/ {2,}/g, " ");
  if ([...name].length < 1 || [...name].length > DEVICE_NAME_MAX) return null;
  if (!isPlainText(name) || BAD_NAME_RE.test(name) || /[\r\n]/.test(name)) return null;
  return name;
}

/** The computer's own name, cut and cleaned to fit the limits: bad characters out, spaces folded, 40 characters. Null when nothing is left. */
export function cleanDeviceName(raw: string): string | null {
  const kept = [...raw.normalize("NFC")].filter((ch) => !BAD_NAME_RE.test(ch) && isPlainText(ch)).join("");
  return normalizeDeviceName([...kept.replace(/\s+/g, " ").trim()].slice(0, DEVICE_NAME_MAX).join(""));
}
export function defaultDeviceName(raw: string, deviceId: string): string {
  return cleanDeviceName(raw) ?? `Computer ${deviceId.slice(0, 4)}`;
}
// R1: the name of the computer is only a label, so nothing waits for it longer than this.
export const NAME_READ_LIMIT_MS = 2000;
/** What `read` says within the limit; null when it fails or is still running at the limit (its late answer is dropped). */
export async function readNameWithin(read: () => Promise<string>, ms = NAME_READ_LIMIT_MS): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([read().catch(() => null), limit]);
  } finally {
    clearTimeout(timer);
  }
}
// A fixed program or the OS API, never a shell. macOS: ComputerName, else the host name. Windows and the rest: the host
// name (on Windows that is the computer name).
export async function readComputerName(run: Runner, platform: NodeJS.Platform, deviceId: string): Promise<string> {
  if (platform === "darwin") {
    const got = await run(["/usr/sbin/scutil", "--get", "ComputerName"]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    const cleaned = got.code === 0 ? cleanDeviceName(got.stdout) : null;
    if (cleaned !== null) return cleaned;
  }
  return defaultDeviceName(hostname().split(".")[0] ?? "", deviceId);
}
function envelope(plaintext: Buffer, aad: Buffer, key: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return JSON.stringify({ v: 1, nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
}

export function sealDeviceName(file: DeviceNameFile, keys: Keys, path: string): string {
  const aad = Buffer.from(`${path}\0${file.deviceId}`, "utf8");
  return envelope(Buffer.from(JSON.stringify(file), "utf8"), aad, keys.record);
}

function isFile(value: unknown, deviceId: string): value is DeviceNameFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const f = value as Record<string, unknown>;
  return f.format === 1 && f.deviceId === deviceId && typeof f.name === "string" && normalizeDeviceName(f.name) === f.name && typeof f.updatedAt === "string" && Object.keys(f).length === 4;
}

/** Null when the seal, the path, the id or a date more than one day ahead does not hold. */
export function openDeviceName(raw: string, keys: Keys, path: string, deviceId: string, now = Date.now()): DeviceNameFile | null {
  if (!UUID_RE.test(deviceId) || path !== deviceNamePath(deviceId)) return null;
  let env: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    env = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (env.v !== 1 || typeof env.nonce !== "string" || typeof env.ciphertext !== "string" || typeof env.tag !== "string") return null;
  try {
    const nonce = Buffer.from(env.nonce, "base64");
    const tag = Buffer.from(env.tag, "base64");
    const decipher = createDecipheriv("aes-256-gcm", keys.record, nonce);
    decipher.setAAD(Buffer.from(`${path}\0${deviceId}`, "utf8"));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, "base64")), decipher.final()]);
    const parsed = JSON.parse(plain.toString("utf8")) as unknown;
    if (!isFile(parsed, deviceId)) return null;
    const ms = new Date(parsed.updatedAt).getTime();
    if (Number.isNaN(ms) || new Date(ms).toISOString() !== parsed.updatedAt) return null;
    if (ms > now + DAY_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Later updatedAt wins. A tie is won by the larger sealed bytes (the text of the file). A different id is not a merge. */
export function mergeDeviceName(local: DeviceNameFile, remote: DeviceNameFile, localBytes = "", remoteBytes = ""): DeviceNameFile | null {
  if (local.deviceId !== remote.deviceId) return null;
  if (local.updatedAt !== remote.updatedAt) return local.updatedAt > remote.updatedAt ? local : remote;
  return Buffer.from(localBytes).compare(Buffer.from(remoteBytes)) >= 0 ? local : remote;
}
// The words of the "this computer" badge in each screen language (ui/text-*.js device.this), as skeletons.
const THIS_COMPUTER = ["이 컴퓨터", "this computer"].map(skeleton);
/**
 * What a screen shows beside an id. An unknown id has a null name. A look-alike letter, or the same name used twice, asks
 * for the first 8 characters of the id, and so does a name that says "this computer". "This computer" is `thisId === deviceId`: a flag, never part of the name.
 */
export function labelDevice(deviceId: string, names: DeviceNames, thisId: string | null): DeviceLabel {
  const thisDevice = thisId !== null && deviceId === thisId;
  const name = names.get(deviceId);
  if (name === undefined) return { name: null, thisDevice, mark: null };
  const look = skeleton(name);
  const others = [...names.entries()].filter(([id, n]) => id !== deviceId && skeleton(n) === look);
  const saysThisComputer = THIS_COMPUTER.some((words) => look.includes(words)); // N1: a name cannot pass for the badge
  return { name, thisDevice, mark: others.length > 0 || saysThisComputer ? deviceId.slice(0, 8) : null };
}
/** Every name file in the vault folder that opens with this key. A file that does not open is left out, never an error: a name is only a label. */
export function readDeviceNames(vaultDir: string, keys: Keys, now = Date.now()): DeviceNames {
  const found = new Map<string, string>();
  let entries: string[] = [];
  try {
    entries = readdirSync(join(vaultDir, "devices"));
  } catch {
    return found;
  }
  for (const entry of entries.slice(0, MAX_NAME_FILES)) {
    const id = NAME_FILE_RE.exec(entry)?.[1];
    if (id === undefined) continue;
    let raw: string;
    try {
      raw = readFileSync(join(vaultDir, "devices", entry), "utf8");
    } catch {
      continue;
    }
    const opened = openDeviceName(raw, keys, deviceNamePath(id), id, now);
    if (opened !== null) found.set(id, opened.name);
  }
  return found;
}
export const deviceNameOnDisk = (vaultDir: string, deviceId: string): string => join(vaultDir, "devices", `${deviceId}.json`);
