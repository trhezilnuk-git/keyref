import { describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  deriveKeys,
  formatInitialKey,
  generateInitialKey,
  open,
  openCheck,
  parseInitialKey,
  seal,
  sealCheck,
  unwrapKey,
  wrapKey,
  type Keys,
  type RecordHeader,
  type WrappedKey,
} from "../src/crypto";
import { KeyrefError, type ErrorCode } from "../src/errors";
import type { RecordFile, Secret } from "../src/types";

const VAULT_1 = "0123456789abcdef0123456789abcdef";
const VAULT_2 = "fedcba9876543210fedcba9876543210";

function makeSecret(overrides: Partial<Secret> = {}): Secret {
  const now = new Date().toISOString();
  return {
    ref: "keyref://openai/main?mcp=keyref",
    value: `fake_${randomBytes(16).toString("hex")}`,
    envName: "OPENAI_API_KEY",
    service: "openai",
    description: "테스트용 키",
    exposed: false,
    deleted: false,
    createdAt: now,
    updatedAt: now,
    deviceId: "dev-test",
    conflicts: [],
    ...overrides,
  };
}

function flipOneByteBase64(b64: string, index = 0): string {
  const buf = Buffer.from(b64, "base64");
  const pos = Math.min(index, buf.length - 1);
  buf[pos] = (buf[pos] ?? 0) ^ 0x01;
  return buf.toString("base64");
}

function expectKeyrefError(fn: () => unknown, code: ErrorCode, forbidden: string[] = []): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(KeyrefError);
  expect((caught as KeyrefError).code).toBe(code);
  const msg = String((caught as KeyrefError).message);
  for (const leak of forbidden) {
    if (leak.length > 0) expect(msg).not.toContain(leak);
  }
}

async function expectAsyncKeyrefError(
  promise: Promise<unknown>,
  code: ErrorCode,
  forbidden: string[] = [],
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(KeyrefError);
  expect((caught as KeyrefError).code).toBe(code);
  const msg = String((caught as KeyrefError).message);
  for (const leak of forbidden) {
    if (leak.length > 0) expect(msg).not.toContain(leak);
  }
}

// AEAD-valid record with an arbitrary header string and plaintext, for malformed-but-authentic inputs.
function forgeRecord(keys: Keys, header: string, plaintext: string): RecordFile {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.record, nonce);
  cipher.setAAD(Buffer.from(header, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  return {
    header,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function expectNoLeak(err: unknown, code: ErrorCode, sentinel: string): void {
  expect(err).toBeInstanceOf(KeyrefError);
  const e = err as KeyrefError;
  expect(e.code).toBe(code);
  expect(e.message).not.toContain(sentinel);
  expect(e.cause).toBeUndefined();
}

function catchSync(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("initial key generation, formatting, and parsing", () => {
  test("generates 32-byte key and round-trips formatted string ignoring case and whitespace", () => {
    const key = generateInitialKey();
    expect(key.length).toBe(32);
    const formatted = formatInitialKey(key);
    expect(parseInitialKey(formatted).equals(key)).toBe(true);
    expect(parseInitialKey(`  ${formatted.toLowerCase().replaceAll("-", " ")} \n`).equals(key)).toBe(true);
  });

  // What a person's paste brings from the screen: the key box copied by dragging, a chat, a note. Only blanks, line ends,
  // dashes and case differ; nothing else is dropped, so the check is not looser than the key itself.
  test("takes the key the way it arrives from a paste, and refuses text that holds more than the key", () => {
    const key = generateInitialKey();
    const groups = formatInitialKey(key).split("-");
    const arrives = [
      groups.join("-"),
      groups.join(" "),
      groups.join("\n"),
      groups.join("\r\n"),
      groups.join("\t"),
      groups.join("\u00a0"),
      groups.map((g, i) => g + (i % 3 === 2 ? "\n" : "-")).join(""),
      `\n  ${groups.join("-")}  \r\n`,
      groups.join("").toLowerCase(),
      groups.join(" - ").toLowerCase(),
    ];
    for (const text of arrives) expect(parseInitialKey(text).equals(key)).toBe(true);
    const more = [groups.map((g, i) => `${i + 1}. ${g}`).join("\n"), `"${groups.join("-")}"`, `key: ${groups.join("-")}`, groups.join("\u2011")];
    for (const text of more) expectKeyrefError(() => parseInitialKey(text), "wrong_initial_key", [groups.join("-")]);
  });
  test("rejects typos, wrong checksum, and wrong length without leaking input", () => {
    const key = generateInitialKey();
    const formatted = formatInitialKey(key);
    const flippedChar = formatted[0] === "A" ? "B" : "A";
    const typo = `${flippedChar}${formatted.slice(1)}`;
    expectKeyrefError(() => parseInitialKey(typo), "wrong_initial_key", [typo, formatted]);
    expectKeyrefError(() => parseInitialKey("ABC"), "wrong_initial_key", ["ABC"]);
    expectKeyrefError(() => parseInitialKey(`${formatted}A`), "wrong_initial_key", [formatted]);
  });
});

describe("deriveKeys, seal, and open", () => {
  test("round-trips secret and never repeats nonces", () => {
    const key = generateInitialKey();
    const keys = deriveKeys(key, VAULT_1);
    const secret = makeSecret();
    const header: RecordHeader = { format: 1, vaultId: VAULT_1, id: "rec-1", rev: 1 };

    const a = seal(secret, keys, header);
    const b = seal(secret, keys, header);
    expect(a.nonce).not.toBe(b.nonce);

    const opened = open(a, keys);
    expect(opened.header).toEqual(header);
    expect(opened.secret).toEqual(secret);
  });

  test("rejects 1-byte tampering of header, nonce, ciphertext, and tag", () => {
    const key = generateInitialKey();
    const keys = deriveKeys(key, VAULT_1);
    const secret = makeSecret();
    const header: RecordHeader = { format: 1, vaultId: VAULT_1, id: "rec-1", rev: 1 };
    const sealed = seal(secret, keys, header);

    const tamperedHeader = sealed.header.replace('"rev":1', '"rev":2');
    const wsTamperedHeader = `${sealed.header} `;
    expectKeyrefError(() => open({ ...sealed, header: tamperedHeader }, keys), "integrity", [secret.value]);
    expectKeyrefError(() => open({ ...sealed, header: wsTamperedHeader }, keys), "integrity", [secret.value]);
    expectKeyrefError(
      () => open({ ...sealed, nonce: flipOneByteBase64(sealed.nonce, 0) }, keys),
      "integrity",
      [secret.value],
    );
    expectKeyrefError(
      () => open({ ...sealed, ciphertext: flipOneByteBase64(sealed.ciphertext, 0) }, keys),
      "integrity",
      [secret.value],
    );
    expectKeyrefError(
      () => open({ ...sealed, tag: flipOneByteBase64(sealed.tag, 0) }, keys),
      "integrity",
      [secret.value],
    );
  });

  test("rejects swapping header with another record or wrong vaultId", () => {
    const key = generateInitialKey();
    const keys1 = deriveKeys(key, VAULT_1);
    const keys2 = deriveKeys(key, VAULT_2);
    const s1 = makeSecret({ ref: "keyref://svc/one?mcp=keyref" });
    const s2 = makeSecret({ ref: "keyref://svc/two?mcp=keyref" });
    const f1 = seal(s1, keys1, { format: 1, vaultId: VAULT_1, id: "id-1", rev: 1 });
    const f2 = seal(s2, keys1, { format: 1, vaultId: VAULT_1, id: "id-2", rev: 1 });

    expectKeyrefError(() => open({ ...f1, header: f2.header }, keys1), "integrity", [s1.value, s2.value]);
    expectKeyrefError(() => open(f1, keys2), "integrity", [s1.value]);
  });

  test("sealCheck and openCheck accept matching key and reject wrong key", () => {
    const k1 = generateInitialKey();
    const k2 = generateInitialKey();
    const formatted1 = formatInitialKey(k1);
    const formatted2 = formatInitialKey(k2);
    const keys1 = deriveKeys(k1, VAULT_1);
    const keys2 = deriveKeys(k2, VAULT_1);
    const check = sealCheck(keys1);

    expect(() => openCheck(check, keys1)).not.toThrow();
    expectKeyrefError(() => openCheck(check, keys2), "wrong_initial_key", [formatted1, formatted2]);
    expectKeyrefError(() => openCheck("not-json", keys1), "wrong_initial_key", [formatted1]);
  });
});

describe("security hardening (S3-3, S5, S6)", () => {
  const SENTINEL = "FAKEsentinel123";

  test("open rejects a header whose rev is not a positive safe integer", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const plain = JSON.stringify(makeSecret());
    const revs = ["0", "-1", "1.5", '"1"', "null", "1e300", "9007199254740992", "true"];
    for (const rev of revs) {
      const header = `{"format":1,"vaultId":"${VAULT_1}","id":"rec-1","rev":${rev}}`;
      expectKeyrefError(() => open(forgeRecord(keys, header, plain), keys), "integrity");
    }
    const good = `{"format":1,"vaultId":"${VAULT_1}","id":"rec-1","rev":9007199254740991}`;
    expect(open(forgeRecord(keys, good, plain), keys).header.rev).toBe(Number.MAX_SAFE_INTEGER);
  });

  test("seal rejects a rev that is not a positive safe integer", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    for (const rev of [0, -1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectKeyrefError(() => seal(makeSecret(), keys, { format: 1, vaultId: VAULT_1, id: "rec-1", rev }), "bad_request");
    }
  });

  test("deriveKeys accepts only a 32-character lowercase hex vaultId", () => {
    const k = generateInitialKey();
    expect(deriveKeys(k, VAULT_1).vaultId).toBe(VAULT_1);
    const bad = ["", "vault-1", VAULT_1.toUpperCase(), VAULT_1.slice(1), `${VAULT_1}0`, `${VAULT_1.slice(0, 31)}g`, ` ${VAULT_1.slice(1)}`];
    for (const vaultId of bad) {
      expectKeyrefError(() => deriveKeys(k, vaultId), "bad_request");
    }
  });

  test("sealCheck is domain separated from record envelopes in both directions", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const secret = makeSecret();
    const rec = seal(secret, keys, { format: 1, vaultId: VAULT_1, id: "rec-1", rev: 1 });
    const asCheck = JSON.stringify({ v: 1, nonce: rec.nonce, ciphertext: rec.ciphertext, tag: rec.tag });
    expectKeyrefError(() => openCheck(asCheck, keys), "wrong_initial_key", [secret.value]);

    const check = JSON.parse(sealCheck(keys)) as { nonce: string; ciphertext: string; tag: string };
    const header = `{"format":1,"vaultId":"${VAULT_1}","id":"rec-1","rev":1}`;
    expectKeyrefError(() => open({ header, nonce: check.nonce, ciphertext: check.ciphertext, tag: check.tag }, keys), "integrity");
  });

  test("malformed record and check JSON errors carry no input fragment or cause", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const goodHeader = `{"format":1,"vaultId":"${VAULT_1}","id":"rec-1","rev":1}`;
    const brokenHeader = `{"format":1,"vaultId":"${VAULT_1}","id":${SENTINEL}`;
    expectNoLeak(catchSync(() => open(forgeRecord(keys, brokenHeader, "{}"), keys)), "integrity", SENTINEL);
    const brokenPlain = `{"value":${SENTINEL}}`;
    expectNoLeak(catchSync(() => open(forgeRecord(keys, goodHeader, brokenPlain), keys)), "integrity", SENTINEL);
    expectNoLeak(catchSync(() => openCheck(`{"v":1,${SENTINEL}`, keys)), "wrong_initial_key", SENTINEL);
  });
});

describe("timestamp format and vaultId binding (rework 3, 4)", () => {
  const header = (vaultId = VAULT_1) => `{"format":1,"vaultId":"${vaultId}","id":"rec-1","rev":1}`;
  const badStamps = ["2026-01-01T00:00:00Z", "2026-01-01T09:00:00+09:00", "2026-01-01", "not a date", ""];

  test("seal rejects createdAt, updatedAt, and conflict timestamps that are not toISOString() output", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const h: RecordHeader = { format: 1, vaultId: VAULT_1, id: "rec-1", rev: 1 };
    const ok = new Date().toISOString();
    expect(() => seal(makeSecret({ createdAt: ok, updatedAt: ok }), keys, h)).not.toThrow();
    for (const bad of badStamps) {
      expectKeyrefError(() => seal(makeSecret({ createdAt: bad }), keys, h), "bad_request");
      expectKeyrefError(() => seal(makeSecret({ updatedAt: bad }), keys, h), "bad_request");
      const conflicts = [{ value: "c", updatedAt: bad, deviceId: "dev-x" }];
      expectKeyrefError(() => seal(makeSecret({ conflicts }), keys, h), "bad_request");
    }
  });

  test("open rejects an authentic record whose timestamps are not toISOString() output", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    for (const bad of badStamps) {
      for (const secret of [
        makeSecret({ createdAt: bad }),
        makeSecret({ updatedAt: bad }),
        makeSecret({ conflicts: [{ value: "c", updatedAt: bad, deviceId: "dev-x" }] }),
      ]) {
        expectKeyrefError(() => open(forgeRecord(keys, header(), JSON.stringify(secret)), keys), "integrity", [secret.value]);
      }
    }
  });

  test("open rejects an authentic record whose header vaultId differs from the key's vaultId", () => {
    const keys = deriveKeys(generateInitialKey(), VAULT_1);
    const secret = makeSecret();
    const forged = forgeRecord(keys, header(VAULT_2), JSON.stringify(secret));
    expectKeyrefError(() => open(forged, keys), "integrity", [secret.value]);
    expect(open(forgeRecord(keys, header(), JSON.stringify(secret)), keys).secret).toEqual(secret);
  });
});

describe("wrapKey and unwrapKey", () => {
  test("wraps and unwraps key with scrypt N=131072 r=8 p=1 without blocking event loop", async () => {
    const key = generateInitialKey();
    const password = `pw_${randomBytes(12).toString("hex")}`;
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 5);

    const wrapped = await wrapKey(key, password);
    clearTimeout(timer);
    expect(wrapped.kdf).toBe("scrypt");
    expect(wrapped.N).toBe(131072);
    expect(wrapped.r).toBe(8);
    expect(wrapped.p).toBe(1);
    expect(timerFired).toBe(true);

    const unwrapped = await unwrapKey(wrapped, password);
    expect(unwrapped.equals(key)).toBe(true);
  }, 30_000);

  test("rejects short password, wrong password, and weak scrypt params without leaking secrets", async () => {
    const key = generateInitialKey();
    const formatted = formatInitialKey(key);
    const password = `pw_${randomBytes(12).toString("hex")}`;
    const shortPw = "short12345";
    await expectAsyncKeyrefError(wrapKey(key, shortPw), "bad_request", [shortPw, formatted]);

    const wrapped = await wrapKey(key, password);
    const wrongPw = `wrong_${randomBytes(12).toString("hex")}`;
    await expectAsyncKeyrefError(unwrapKey(wrapped, wrongPw), "wrong_password", [wrongPw, password, formatted]);

    const weakN: WrappedKey = { ...wrapped, N: 16384 };
    const weakR: WrappedKey = { ...wrapped, r: 4 };
    const weakP: WrappedKey = { ...wrapped, p: 0 };
    await expectAsyncKeyrefError(unwrapKey(weakN, password), "weak_params", [password, formatted]);
    await expectAsyncKeyrefError(unwrapKey(weakR, password), "weak_params", [password, formatted]);
    await expectAsyncKeyrefError(unwrapKey(weakP, password), "weak_params", [password, formatted]);
  }, 30_000);
});

describe("password and wrapped-key limits (S4, S6)", () => {
  const key = generateInitialKey();

  test("wrapKey and unwrapKey reject passwords above 1024 UTF-8 bytes before running scrypt", async () => {
    const tooLongAscii = "a".repeat(1025);
    const tooLongMultibyte = "가".repeat(342);
    expect(Buffer.byteLength(tooLongMultibyte, "utf8")).toBe(1026);
    const fakeWrapped = { kdf: "scrypt", N: 131072, r: 8, p: 1, salt: "AAAAAAAAAAAAAAAAAAAAAA==", nonce: "", ciphertext: "", tag: "" } as WrappedKey;
    const started = performance.now();
    for (const pw of [tooLongAscii, tooLongMultibyte]) {
      await expectAsyncKeyrefError(wrapKey(key, pw), "bad_request", [pw]);
      await expectAsyncKeyrefError(unwrapKey(fakeWrapped, pw), "bad_request", [pw]);
    }
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("a password of exactly 1024 UTF-8 bytes is accepted", async () => {
    const exact = "가".repeat(341) + "a";
    expect(Buffer.byteLength(exact, "utf8")).toBe(1024);
    const wrapped = await wrapKey(key, exact);
    expect((await unwrapKey(wrapped, exact)).equals(key)).toBe(true);
  }, 30_000);

  test("unwrapKey rejects oversized scrypt parameters and field lengths without evaluating them", async () => {
    const password = `pw_${randomBytes(12).toString("hex")}`;
    const wrapped = await wrapKey(key, password);
    const started = performance.now();
    const weak: Array<[string, WrappedKey, ErrorCode]> = [
      ["huge N", { ...wrapped, N: 2 ** 20 }, "weak_params"],
      ["huge r", { ...wrapped, r: 64 }, "weak_params"],
      ["huge p", { ...wrapped, p: 1000 }, "weak_params"],
      ["long salt", { ...wrapped, salt: Buffer.alloc(1024).toString("base64") }, "weak_params"],
      ["short salt", { ...wrapped, salt: Buffer.alloc(8).toString("base64") }, "weak_params"],
      ["short nonce", { ...wrapped, nonce: Buffer.alloc(8).toString("base64") }, "integrity"],
      ["long tag", { ...wrapped, tag: Buffer.alloc(32).toString("base64") }, "integrity"],
      ["long ciphertext", { ...wrapped, ciphertext: Buffer.alloc(4096).toString("base64") }, "integrity"],
      ["bad base64", { ...wrapped, ciphertext: "not base64!" }, "integrity"],
      ["non-string nonce", { ...wrapped, nonce: 7 as unknown as string }, "integrity"],
    ];
    for (const [label, w, code] of weak) {
      await expectAsyncKeyrefError(unwrapKey(w, password), code, [password]).catch((e) => {
        throw new Error(`${label}: ${String(e)}`);
      });
    }
    await expectAsyncKeyrefError(unwrapKey(null as unknown as WrappedKey, password), "integrity", [password]);
    expect(performance.now() - started).toBeLessThan(1000);
  }, 30_000);

  test("unwrapKey still reports a wrong password for an untouched envelope", async () => {
    const wrapped = await wrapKey(key, "correct horse battery");
    await expectAsyncKeyrefError(unwrapKey(wrapped, "wrong horse battery"), "wrong_password");
  }, 30_000);
});
