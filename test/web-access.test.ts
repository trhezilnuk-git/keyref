// D55: the web access key file and the one-time codes that hand the key to a browser.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCESS_KEY_FILE, CODE_TTL_MS, MAX_PENDING_CODES, createAccessGate, loadAccessKey, rotateAccessKey } from "../src/web-access";
import { removeDir } from "./helpers/remove-dir";

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "kr-access-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
});

describe("access key file", () => {
  test("is made with 32 random bytes and owner-only permissions", async () => {
    const home = tmp();
    const key = await loadAccessKey(home);
    expect(Buffer.from(key, "base64url")).toHaveLength(32);
    expect(readFileSync(join(home, ACCESS_KEY_FILE), "utf8")).toBe(key);
    if (process.platform !== "win32") expect(statSync(join(home, ACCESS_KEY_FILE)).mode & 0o777).toBe(0o600);
  });

  test("stays the same across starts and gets its permissions back", async () => {
    const home = tmp();
    const first = await loadAccessKey(home);
    if (process.platform !== "win32") (await import("node:fs")).chmodSync(join(home, ACCESS_KEY_FILE), 0o644);
    expect(await loadAccessKey(home)).toBe(first);
    if (process.platform !== "win32") expect(statSync(join(home, ACCESS_KEY_FILE)).mode & 0o777).toBe(0o600);
  });

  test.each([["empty", ""], ["too short", "abc"], ["wrong characters", "!".repeat(43)], ["too long", "a".repeat(44)]])(
    "a damaged file (%s) is replaced with a new key",
    async (_name, content) => {
      const home = tmp();
      writeFileSync(join(home, ACCESS_KEY_FILE), content);
      const key = await loadAccessKey(home);
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(readFileSync(join(home, ACCESS_KEY_FILE), "utf8")).toBe(key);
    },
  );

  test("two homes get different keys", async () => {
    expect(await loadAccessKey(tmp())).not.toBe(await loadAccessKey(tmp()));
  });
});

describe("access gate", () => {
  const KEY = "k".repeat(43);

  test("check accepts only the key", () => {
    const gate = createAccessGate(KEY);
    expect(gate.check(KEY)).toBe(true);
    for (const bad of [null, "", "k".repeat(42), "k".repeat(44), "K".repeat(43), `${KEY} `]) expect(gate.check(bad)).toBe(false);
  });

  test("a code gives the key once", () => {
    const gate = createAccessGate(KEY);
    const code = gate.issueCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(code).not.toBe(KEY);
    expect(gate.redeem(code)).toBe(KEY);
    expect(gate.redeem(code)).toBeNull();
  });

  test("a code dies after 60 seconds", () => {
    let clock = 1_000;
    const gate = createAccessGate(KEY, () => clock);
    const code = gate.issueCode();
    clock += CODE_TTL_MS - 1;
    expect(gate.redeem(code)).toBe(KEY);
    const late = gate.issueCode();
    clock += CODE_TTL_MS;
    expect(gate.redeem(late)).toBeNull();
  });

  test("wrong codes change nothing: another pending code still works", () => {
    const gate = createAccessGate(KEY);
    const good = gate.issueCode();
    for (let i = 0; i < 200; i++) expect(gate.redeem(`wrong-${i}`)).toBeNull();
    expect(gate.redeem(good)).toBe(KEY);
  });

  test("codes are all different", () => {
    const gate = createAccessGate(KEY);
    expect(new Set(Array.from({ length: 10 }, () => gate.issueCode())).size).toBe(10);
  });

  test("the list of waiting codes has a limit: the oldest goes first", () => {
    const gate = createAccessGate(KEY);
    const codes = Array.from({ length: MAX_PENDING_CODES + 1 }, () => gate.issueCode());
    expect(gate.redeem(codes[0] as string)).toBeNull();
    for (const code of codes.slice(1)) expect(gate.redeem(code)).toBe(KEY);
  });
});

describe("rotating the key (D72)", () => {
  const KEY = "k".repeat(43);

  test("the gate takes the new key and drops the old key and every unused code", () => {
    const gate = createAccessGate(KEY);
    const waiting = gate.issueCode();
    gate.rotate("n".repeat(43));
    expect(gate.check(KEY)).toBe(false);
    expect(gate.check("n".repeat(43))).toBe(true);
    expect(gate.redeem(waiting)).toBeNull();
    expect(gate.redeem(gate.issueCode())).toBe("n".repeat(43));
  });

  test("rotateAccessKey writes a new key file with owner-only permissions and returns the key", async () => {
    const home = tmp();
    const first = await loadAccessKey(home);
    const next = await rotateAccessKey(home);
    expect(next).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(first);
    expect(readFileSync(join(home, ACCESS_KEY_FILE), "utf8")).toBe(next);
    if (process.platform !== "win32") expect(statSync(join(home, ACCESS_KEY_FILE)).mode & 0o777).toBe(0o600);
  });

  test("when the permission step fails the old key is written back and the error is thrown", async () => {
    const home = tmp();
    const first = await loadAccessKey(home);
    const failure = new Error("acl failed");
    await expect(
      rotateAccessKey(home, {
        restrict: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(readFileSync(join(home, ACCESS_KEY_FILE), "utf8")).toBe(first);
  });
});
