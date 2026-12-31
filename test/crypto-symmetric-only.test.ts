// TC-025 (D167): keys are protected with symmetric ciphers of 256 bits only. Public-key crypto (RSA, elliptic curves) falls to a
// quantum computer, and so would everything already sent to a repository or copied to a backup.
// The rule is a list of what is allowed, not of what is forbidden: anything new in the source fails here until a person adds it.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { deriveBackupKey, deriveKeys, generateInitialKey } from "../src/crypto";

const ROOT = join(import.meta.dir, "..");
const CODE_RE = /\.[cm]?[jt]sx?$/;
type Source = readonly [name: string, text: string];
const sources: Source[] = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" })
  .filter((n) => CODE_RE.test(n))
  .map((n) => [n, readFileSync(join(ROOT, "src", n), "utf8")]);
const packages = Object.keys((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies);

const PACKAGES = ["@modelcontextprotocol/sdk", "zod"]; // neither encrypts anything
const FROM_CRYPTO = new Set(["createCipheriv", "createDecipheriv", "createHash", "createHmac", "hkdfSync", "randomBytes", "randomUUID", "scrypt", "scrypt as nodeScrypt", "timingSafeEqual"]);
// Where an HMAC key comes from. All are 32 bytes: the key of the local socket (platform.ts), and two that HKDF makes in crypto.ts.
const HMAC_KEYS = new Set(["ipc-line.ts: key", "store.ts: keys.id", "backup-file.ts: key"]);
const KEY_LENGTH = "KEY_BYTES";
// Two places are allowed word for word, in their file only: git's own name for a blob (an address, no protection), and the
// Windows system call that starts the app. Written the way Bun prints them (codeOf).
const EXCEPTIONS: Readonly<Record<string, string>> = {
  "sync.ts": '["sha1", "sha256"].map((algo) => createHash(algo).update(`blob ${bytes.length}\\x00`)',
  "win-spawn-ffi.ts": 'await import("bun:ffi")',
};
// The function, and what each of its arguments that matters must be, word for word.
const CALLS: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  createCipheriv: { 0: '"aes-256-gcm"' },
  createDecipheriv: { 0: '"aes-256-gcm"' },
  createHash: { 0: '"sha256"' },
  createHmac: { 0: '"sha256"' },
  hkdfSync: { 0: '"sha256"', 4: KEY_LENGTH },
  nodeScrypt: { 2: KEY_LENGTH },
};

const IMPORT = /\b(?:import|export)\s*([^;"'`]*?)\s*from\s*["'`]([^"'`]+)["'`](?:\s*with\s*\{\s*type:\s*"(\w+)"\s*\})?/g;
const NOT_CODE = new Set(["text", "json", "file"]); // imported this way a file is read, not run
// Ways to cryptography that no import shows, and names under which another module could be loaded.
const HIDDEN = /\bsubtle\b|\bwebcrypto\b|CryptoHasher|\bCryptoKey\b|\bcreateRequire\b|\brequire\s*\(|getBuiltinModule|\bimport\s*["'`]|\bimport\s*\(\s*(?!["'`]\.\/[\w-]+(?:\.\w+)?["'`]\s*\))|\bopenssl\b|\bBun\s*\.\s*password\b|\bcrypto\s*\[|\bcrypto\s*\.\s*(?!randomUUID\b)\w/g;
// The code without its comments and types, printed by Bun's own parser: it knows a comment from a string that looks like one.
function codeOf(name: string, text: string): string {
  const loader = /\.[cm]?js$/.test(name) ? "js" : name.endsWith("x") ? "tsx" : "ts";
  return new Bun.Transpiler({ loader, target: "bun", trimUnusedImports: false }).transformSync(text);
}

// The arguments of a call, from the text right after its bracket.
function argumentsOf(text: string): string[] {
  const args = [""];
  let depth = 0;
  let quote = "";
  for (const c of text) {
    if (quote !== "") quote = c === quote ? "" : quote;
    else if (/["'`]/.test(c)) quote = c;
    else if (/[([{]/.test(c)) depth += 1;
    else if (/[)\]}]/.test(c) && depth-- === 0) break;
    else if (c === "," && depth === 0) {
      args.push("");
      continue;
    }
    args[args.length - 1] += c;
  }
  return args.map((a) => a.trim());
}

function wrongImports(name: string, text: string): string[] {
  return [...text.matchAll(IMPORT)].flatMap(([, names = "", from = "", type = ""]) => {
    if (/^(?:node:)?crypto$/.test(from)) {
      if (!/^\{[^}]*\}$/.test(names)) return [`${names} from ${from}`]; // everything at once: no list could check its use
      return names.slice(1, -1).split(",").map((n) => n.trim().replace(/\s+/g, " ")).filter((n) => n !== "" && !FROM_CRYPTO.has(n));
    }
    const inside = from.startsWith(".") && (posix.join("src", posix.dirname(name.replaceAll("\\", "/")), from).startsWith("src/") || NOT_CODE.has(type));
    const known = inside || from.startsWith("node:") || PACKAGES.some((p) => from === p || from.startsWith(`${p}/`));
    return known ? [] : [`package ${from}`];
  });
}

function wrongCalls(name: string, text: string): string[] {
  const body = text.replace(IMPORT, "");
  return Object.entries(CALLS).flatMap(([fn, rules]) =>
    [...body.matchAll(new RegExp(`\\b${fn}\\b\\s*(\\(?)`, "g"))].flatMap((m) => {
      if (m[1] === "") return [`${fn} is not called here: it could get another name`];
      const args = argumentsOf(body.slice(m.index + m[0].length));
      const wrong = Object.entries(rules).filter(([at, must]) => args[Number(at)] !== must).map(([at]) => `${fn}: ${args[Number(at)] ?? "no argument"}`);
      return fn === "createHmac" && !HMAC_KEYS.has(`${name}: ${args[1]}`) ? [...wrong, `createHmac with the key ${args[1]}`] : wrong;
    }),
  );
}

// The key length has one meaning: the number that crypto.ts gives it, once.
function wrongLengths(name: string, text: string): string[] {
  if (name !== "crypto.ts") return text.match(/\bKEY_BYTES\b/g) ?? [];
  const given = [...text.matchAll(/\bKEY_BYTES\s*=(?!=)\s*([^,;\n]+)/g)].map((m) => m[1]?.trim());
  const renamed = text.match(/\bas\s+KEY_BYTES\b|(?<!\b(?:if|while)\s*)\([^()]*\bKEY_BYTES\b[^()]*\)\s*(?:=>|\{)/g) ?? [];
  return [...(given.length > 1 || given.some((g) => g !== "32") ? [`KEY_BYTES is ${given.join(" and ")}`] : []), ...renamed];
}

function problems([name, raw]: Source): string[] {
  const text = codeOf(name, raw).replace(EXCEPTIONS[name] ?? "", "");
  return [...wrongImports(name, text), ...wrongCalls(name, text), ...(text.match(HIDDEN) ?? []), ...wrongLengths(name, text)].map((p) => `${name}: ${p}`);
}

test("src/ uses only the allowed cryptography, and package.json no other package", () => {
  expect(sources.length).toBeGreaterThan(30);
  expect(sources.flatMap(problems)).toEqual([]);
  expect(packages.sort()).toEqual([...PACKAGES].sort());
});

test("the keys that are made are 32 bytes long", () => {
  const initial = generateInitialKey();
  const keys = deriveKeys(initial, "0".repeat(32));
  expect([initial.length, keys.record.length, keys.id.length, deriveBackupKey(keys).length]).toEqual([32, 32, 32, 32]);
  // The allowed "backup-file.ts: key" is this one and no other.
  expect((sources.find(([name]) => name === "backup-file.ts")?.[1] ?? "").match(/\bkey\s*=(?!=)[^;]*/g)).toEqual(["key = deriveBackupKey(keys)"]);
  expect(sources.find(([name]) => name === "crypto.ts")?.[1]).toContain("const KEY_BYTES = 32;");
  expect(sources.find(([name]) => name === "platform.ts")?.[1]).toContain("const IPC_KEY_BYTES = 32;");
});

const NODE = 'import * as c from "node:crypto"; ';
test.each([
  ["an RSA key pair", `${NODE}c.generateKeyPairSync("rsa", { modulusLength: 2048 });`],
  ["an x25519 key pair", `${NODE}c.generateKeyPairSync("x25519");`],
  ["web crypto", "crypto.subtle.generateKey(a, b, c);"],
  ["AES with 128 bits", 'createCipheriv("aes-128-gcm", k, n);'],
  ["a cipher name in a variable", "createCipheriv(ALG, k, n);"],
  ["another cipher", 'createCipheriv("chacha20-poly1305", k, n);'],
  ["shorter keys everywhere", "const KEY_BYTES = 16;"],
  ["tweetnacl", 'import nacl from "tweetnacl"; nacl.box(m, n, pk, sk);'],
  ["libsodium", 'import s from "libsodium-wrappers"; s.crypto_box_seal(m, pk);'],
  ["a signature with a key object", 'import { sign } from "node:crypto"; sign(null, data, key);'],
  ["openpgp", 'import * as openpgp from "openpgp"; openpgp.encrypt({ message, encryptionKeys });'],
  ["a cipher under another name", 'import { createCipheriv as enc } from "node:crypto"; enc(ALG, k, n);'],
  ["HKDF with 16 bytes", 'import { hkdfSync } from "node:crypto"; hkdfSync("sha256", k, s, "x", 16);'],
  ["HMAC with a 16 byte key", 'import { createHmac, randomBytes } from "node:crypto"; createHmac("sha256", randomBytes(16));'],
  ["a cipher given another name later", 'import { createCipheriv } from "node:crypto"; const enc = createCipheriv; enc(ALG, k, n);'],
  ["crypto loaded while it runs", 'const c = await import("node:crypto"); c.generateKeyPairSync("rsa");'],
  ["crypto through require", 'const c = require("crypto"); c.createECDH("secp256k1");'],
  ["crypto passed on by another file", 'export { createECDH } from "node:crypto";'],
  ["the global crypto by name", 'crypto["sub" + "tle"].generateKey(a, b, c);'],
  ["Bun's own hashes", 'new Bun.CryptoHasher("md5");'],
  ["the hash of git's names in another file", 'import { createHash } from "node:crypto"; ["sha1"].map((algo) => createHash(algo));'],
  ["scrypt with 16 bytes", "nodeScrypt(password, salt, 16, {}, done);"],
  // The third check of the security found these ways around the list. What is hidden on purpose is left to a review.
  ["a library copied beside src/", 'import nacl from "../vendor/nacl.js"; nacl.box(m, n, pk, sk);'],
  ["the same with a path that goes round", 'import nacl from "./../vendor/nacl.js"; nacl.box(m, n, pk, sk);'],
  ["a library beside src/ loaded while it runs", 'const nacl = await import("../vendor/nacl.js"); nacl.box(m, n, pk, sk);'],
  ["an import without spaces", 'import{createSign}from"node:crypto";createSign("RSA-SHA256");'],
  ["an import without spaces, under another name", 'import{createCipheriv as e}from"node:crypto";e("aes-128-gcm",k,n);'],
  ["code between two strings that look like a comment", 'const a = "records/*"; import("node:crypto").then((c) => c.generateKeyPairSync("rsa")); const b = "*/x";'],
  ["code after a string that looks like a comment", 'const a = "see //"; const c = await import("node:crypto"); c.generateKeyPairSync("rsa");'],
  ["openssl started", 'import { spawn } from "node:child_process"; spawn("openssl", ["genrsa", "2048"]);'],
  ["Bun's own password hashes", 'await Bun.password.hash(p, "bcrypt");'],
  ["the key length as a parameter", 'import { hkdfSync } from "node:crypto"; const f = (KEY_BYTES: number) => hkdfSync("sha256", k, s, "x", KEY_BYTES); f(16);'],
  ["another number under the name of the key length", 'import { hkdfSync } from "node:crypto"; import { SIXTEEN as KEY_BYTES } from "./sizes"; hkdfSync("sha256", k, s, "x", KEY_BYTES);'],
])("caught: %s", (_what, line) => {
  expect(problems(["new.ts", line])).not.toEqual([]);
});

test.each([
  ["as a parameter", "const f = (KEY_BYTES: number) => hkdfSync(\"sha256\", k, s, \"x\", KEY_BYTES); f(16);"],
  ["from another file", 'import { SIXTEEN as KEY_BYTES } from "./sizes";'],
  ["a second time", "const KEY_BYTES = 32; { const KEY_BYTES = 16; use(KEY_BYTES); }"],
])("caught in crypto.ts itself: the key length %s", (_what, line) => {
  expect(problems(["crypto.ts", line])).not.toEqual([]);
});

test.each(["cts", "mts", "cjs", "tsx", "jsx"])("a .%s file is looked at too", (ending) => {
  expect(CODE_RE.test(`new.${ending}`)).toBe(true);
});

test("allowed: the signature of a backup file (S08-3), a comment that names a cipher, an ordinary file", () => {
  const signature = 'import { createHmac } from "node:crypto";\nexport const sign = (key: Buffer, lines: string) => createHmac("sha256", key).update(lines).digest();';
  expect(problems(["backup-file.ts", signature])).toEqual([]);
  const derived = 'import { hkdfSync } from "node:crypto";\nconst KEY_BYTES = 32;\nBuffer.from(hkdfSync("sha256", keys.record, Buffer.from(keys.vaultId, "utf8"), Buffer.from("keyref/backup/v1"), KEY_BYTES));';
  expect(problems(["crypto.ts", derived])).toEqual([]);
  expect(problems(["new.ts", "// not createCipheriv(ALG), and no RSA\nexport const nothing = 1;"])).toEqual([]);
});
