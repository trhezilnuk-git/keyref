import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyrefError, type ErrorCode } from "../src/errors";
import { makeRef } from "../src/protocol";
import { createScanner, looksSecret } from "../src/scan";
import { removeDir } from "./helpers/remove-dir";

// Fake values are built at run time so no fixed secret-shaped string sits in the repository.
const alnum = (n: number): string => randomBytes(n * 2).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, n);
const hex = (n: number): string => randomBytes(n).toString("hex");
const fake = {
  openai: () => `sk-proj-${alnum(40)}9`,
  anthropic: () => `sk-ant-api03-${alnum(40)}7`,
  github: () => `ghp_${alnum(36)}`,
  aws: () => `AKIA${alnum(16).toUpperCase().padEnd(16, "Q")}`,
  slack: () => `xoxb-${hex(6)}-${hex(6)}-${alnum(24)}`,
  jwt: () => `eyJ${alnum(20)}.eyJ${alnum(30)}.${alnum(30)}`,
  privateKey: () => `-----BEGIN RSA PRIVATE KEY-----\n${alnum(64)}\n${alnum(64)}\n-----END RSA PRIVATE KEY-----`,
  password: () => `Pw${alnum(10)}!4x`,
};
const REF = makeRef("svc", "key");

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kr-scan-"));
});
afterEach(() => removeDir(root));

const put = (name: string, text: string): string => {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
};
const read = (name: string): string => readFileSync(join(root, name), "utf8");
const rejects = async (p: Promise<unknown>, code: ErrorCode): Promise<void> => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(KeyrefError);
  expect((err as KeyrefError).code).toBe(code);
};

describe("looksSecret", () => {
  test.each(Object.entries(fake).filter(([k]) => k !== "password"))("true for a %s value", (_name, make) => {
    expect(looksSecret(`here it is: ${make()} done`)).toBe(true);
  });

  test("true for a password or token assignment with a value", () => {
    expect(looksSecret(`DB_PASSWORD=${fake.password()}`)).toBe(true);
    expect(looksSecret(`{"api_key": "${alnum(32)}"}`)).toBe(true);
  });

  test("false for plain prose, code, placeholders and environment lookups", () => {
    for (const text of [
      "",
      "Never commit a password to git. Use a secret manager for every token.",
      "password: use a strong one",
      "const key = process.env.API_KEY;",
      'password = "changeme"',
      "TOKEN=<your-token-here>",
      "API_KEY=${API_KEY}",
      "the task-runner sk-learn-something-very-long-name is a library",
      "const x = 12345678;",
    ]) {
      expect(looksSecret(text)).toBe(false);
    }
  });

  test("false for text that only holds keyref references", () => {
    expect(looksSecret(`OPENAI_API_KEY="${REF}"\nTOKEN=${REF}\nsecret = '${REF}'`)).toBe(false);
  });

  // r6/D96: the shape rules behind a secret-sounding name. Values are made here, never written out.
  describe("the shape of a value behind a secret-sounding name", () => {
    const digits = (n: number): string => Array.from({ length: n }, (_, i) => String((i * 7 + 3) % 10)).join("");

    test("a number of 24 digits or more is a generated value; 23 digits is not", () => {
      expect(looksSecret(`API_TOKEN=${digits(23)}`)).toBe(false);
      for (const n of [24, 25, 29, 30, 40]) expect(looksSecret(`API_TOKEN=${digits(n)}`)).toBe(true);
    });

    test("letters only are not generated: a placeholder word at the start still makes the value a placeholder", () => {
      // 26 letters, upper and lower case, no digit: shaped like base64 but with no digit it is not judged generated
      for (const word of ["Example", "Placeholder", "Dummy", "Sample", "Redacted"]) {
        const value = `${word}${"KeyValueForDocs".repeat(2)}`;
        expect(value).toMatch(/^[A-Za-z]{20,}$/);
        expect(looksSecret(`API_TOKEN=${value}`)).toBe(false);
      }
    });

    test("the same letters with one digit inside are generated, so the placeholder word no longer excuses them", () => {
      expect(looksSecret(`API_TOKEN=Example7${"KeyValueForDocs".repeat(2)}`)).toBe(true);
    });
  });
});

describe("scanFile", () => {
  test("finds each kind with line, type and length, and never the value", async () => {
    const values = { openai: fake.openai(), anthropic: fake.anthropic(), github: fake.github(), aws: fake.aws(), slack: fake.slack(), jwt: fake.jwt() };
    put("all.txt", Object.entries(values).map(([k, v]) => `${k.toUpperCase()}_TOKEN=${v}`).join("\n") + "\n");
    const found = await createScanner().scanFile(root, "all.txt");
    expect(found.map((c) => c.type as string).sort()).toEqual(Object.keys(values).sort());
    for (const c of found) {
      expect(c.length).toBe(values[c.type as keyof typeof values].length);
      expect(c.line).toBeGreaterThanOrEqual(1);
    }
    const json = JSON.stringify(found);
    for (const v of Object.values(values)) {
      expect(json).not.toContain(v);
      expect(json).not.toContain(v.slice(0, 8)); // S16: no piece of the value either
    }
  });

  test("label is the key name when the line has one, else the type; never value characters (S16)", async () => {
    const token = fake.github();
    put("a.env", `GITHUB_TOKEN=${token}\n# note ${fake.openai()}\n"db_password": "${fake.password()}"\n`);
    const found = await createScanner().scanFile(root, "a.env");
    expect(found.map((c) => c.label)).toEqual(["GITHUB_TOKEN", "openai", "db_password"]);
    expect(found.map((c) => c.line)).toEqual([1, 2, 3]);
  });

  test("a name that is itself secret-shaped is not used as the label", async () => {
    const odd = fake.openai();
    put("odd.txt", `${odd}=${fake.password()}\n`);
    const found = await createScanner().scanFile(root, "odd.txt");
    expect(JSON.stringify(found)).not.toContain(odd.slice(0, 12));
  });

  test("a private key block is one candidate that starts on its first line", async () => {
    put("k.pem", `# key\n${fake.privateKey()}\n`);
    const found = await createScanner().scanFile(root, "k.pem");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ type: "private-key", line: 2 });
  });

  test("the same value in several places is one candidate", async () => {
    const t = fake.github();
    put("dup.txt", `A=${t}\nB=${t}\n`);
    expect(await createScanner().scanFile(root, "dup.txt")).toHaveLength(1);
  });

  test("lines limits the scan to an inclusive range", async () => {
    put("r.txt", `A=${fake.github()}\nB=${fake.aws()}\nC=${fake.slack()}\n`);
    const found = await createScanner().scanFile(root, "r.txt", [2, 2]);
    expect(found.map((c) => c.type)).toEqual(["aws"]);
    await rejects(createScanner().scanFile(root, "r.txt", [3, 2]), "bad_request");
    await rejects(createScanner().scanFile(root, "r.txt", [0, 2]), "bad_request");
  });

  test("a file with nothing secret has no candidates", async () => {
    put("clean.ts", "export const answer = 42;\nconsole.log('hello');\n");
    expect(await createScanner().scanFile(root, "clean.ts")).toEqual([]);
  });

  test("S3 rejects: path outside the root, absolute path elsewhere, `..`, missing file", async () => {
    const outside = mkdtempSync(join(tmpdir(), "kr-out-"));
    try {
      writeFileSync(join(outside, "x.txt"), `A=${fake.github()}`);
      await rejects(createScanner().scanFile(root, join(outside, "x.txt")), "forbidden");
      await rejects(createScanner().scanFile(root, `../${outside.split(/[\\/]/).pop()}/x.txt`), "forbidden");
      await rejects(createScanner().scanFile(root, "nope.txt"), "not_found");
    } finally {
      await removeDir(outside);
    }
  });

  test.skipIf(process.platform === "win32")("rejects a symbolic link, also one inside a linked folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "kr-out-"));
    try {
      writeFileSync(join(outside, "x.txt"), `A=${fake.github()}`);
      symlinkSync(join(outside, "x.txt"), join(root, "link.txt"));
      symlinkSync(outside, join(root, "dir"));
      await rejects(createScanner().scanFile(root, "link.txt"), "forbidden");
      await rejects(createScanner().scanFile(root, "dir/x.txt"), "forbidden");
    } finally {
      await removeDir(outside);
    }
  });

  test("rejects a hard link (nlink > 1)", async () => {
    const path = put("one.txt", `A=${fake.github()}`);
    linkSync(path, join(root, "two.txt"));
    await rejects(createScanner().scanFile(root, "one.txt"), "forbidden");
  });

  test("rejects a folder, a binary file and a file over the size limit", async () => {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(root, "big.txt"), "a".repeat(2 * 1024 * 1024));
    await rejects(createScanner().scanFile(root, "sub"), "bad_request");
    await rejects(createScanner().scanFile(root, "bin.dat"), "bad_request");
    await rejects(createScanner().scanFile(root, "big.txt"), "payload_too_large");
  });
});

describe("takeValue", () => {
  test("returns the value for a live candidate; unknown or expired ids are not_found", async () => {
    const token = fake.github();
    put("t.txt", `A=${token}`);
    let now = 1_000;
    const scanner = createScanner({ now: () => now, ttlMs: 600_000 });
    const [c] = await scanner.scanFile(root, "t.txt");
    expect(scanner.takeValue((c as { id: string }).id)).toBe(token);
    expect(() => scanner.takeValue("00000000-0000-4000-8000-000000000000")).toThrow(KeyrefError);
    now += 600_001;
    expect(() => scanner.takeValue((c as { id: string }).id)).toThrow(KeyrefError);
    await rejects(scanner.replaceCandidate((c as { id: string }).id, REF), "not_found");
  });
});

describe("replaceCandidate", () => {
  test("replaces every occurrence, keeps line endings, other text and the file mode", async () => {
    const t = fake.github();
    const text = `# head\r\nA=${t}\r\nB="${t}"\r\nkeep=1\r\n`;
    const path = put("r.env", text);
    if (process.platform !== "win32") chmodSync(path, 0o640);
    const scanner = createScanner();
    const [c] = await scanner.scanFile(root, "r.env");
    await scanner.replaceCandidate((c as { id: string }).id, REF);
    expect(read("r.env")).toBe(`# head\r\nA=${REF}\r\nB="${REF}"\r\nkeep=1\r\n`);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o640);
    await rejects(scanner.replaceCandidate((c as { id: string }).id, REF), "not_found"); // used up
  });

  test("two candidates in one file can both be replaced in turn", async () => {
    const a = fake.github();
    const b = fake.aws();
    put("two.env", `A=${a}\nB=${b}\n`);
    const scanner = createScanner();
    const found = await scanner.scanFile(root, "two.env");
    for (const c of found) await scanner.replaceCandidate(c.id, REF);
    expect(read("two.env")).toBe(`A=${REF}\nB=${REF}\n`);
  });

  test("a file that changed after the scan is not touched (conflict)", async () => {
    put("c.env", `A=${fake.github()}\n`);
    const scanner = createScanner();
    const [c] = await scanner.scanFile(root, "c.env");
    const changed = `A=${fake.github()}\n# edited\n`;
    put("c.env", changed);
    await rejects(scanner.replaceCandidate((c as { id: string }).id, REF), "conflict");
    expect(read("c.env")).toBe(changed);
  });

  test("a link made after the scan is refused", async () => {
    const path = put("l.env", `A=${fake.github()}\n`);
    const scanner = createScanner();
    const [c] = await scanner.scanFile(root, "l.env");
    linkSync(path, join(root, "l2.env"));
    await rejects(scanner.replaceCandidate((c as { id: string }).id, REF), "forbidden");
  });

  test("a failed write leaves the original file as it was", async () => {
    const original = `A=${fake.github()}\n`;
    put("w.env", original);
    const scanner = createScanner({
      write: async () => {
        throw new KeyrefError("io", "atomic write failed");
      },
    });
    const [c] = await scanner.scanFile(root, "w.env");
    await rejects(scanner.replaceCandidate((c as { id: string }).id, REF), "io");
    expect(read("w.env")).toBe(original);
    expect(scanner.takeValue((c as { id: string }).id).length).toBeGreaterThan(10); // still usable after the failure
  });

  test("rejects a reference that is not a keyref reference", async () => {
    put("bad.env", `A=${fake.github()}\n`);
    const scanner = createScanner();
    const [c] = await scanner.scanFile(root, "bad.env");
    await rejects(scanner.replaceCandidate((c as { id: string }).id, "not-a-ref"), "bad_request");
  });
});

describe("E4: the app's own token is not a secret to move", () => {
  const appToken = (): string => `krt_${randomBytes(32).toString("base64url")}`;

  test("a value of exactly the app token shape is not a candidate, whatever the line looks like", async () => {
    const t = appToken();
    put(".env", `KEYREF_TOKEN=${t}\nexport KEYREF_TOKEN="${t}"\nOTHER_TOKEN=${appToken()}\nkeyref_token: '${t}'\nOTHER=1\n`);
    expect(await createScanner().scanFile(root, ".env")).toEqual([]);
    expect(looksSecret(`KEYREF_TOKEN=${t}`)).toBe(false);
  });

  test("a random app token that happens to look like an OpenAI key is still not a candidate", async () => {
    const t = `krt_sk-${"a1".repeat(20)}`; // 4 + 3 + 40: the app shape, and also sk- + digits
    expect(t).toHaveLength(47);
    put(".env", `KEYREF_TOKEN=${t}\nnote ${t} here\n`);
    expect(await createScanner().scanFile(root, ".env")).toEqual([]);
    expect(looksSecret(t)).toBe(false);
  });

  // G1 (security review): the exception must not hide a real secret behind the name KEYREF_TOKEN or a krt_ prefix.
  test("a secret is found when it is not of the exact app token shape", async () => {
    const gh = fake.github();
    const ant = `sk-ant-api03-${alnum(40)}`;
    const aws = `AKIA${"Q7".repeat(8)}`;
    const cases: Record<string, string> = {
      "KEYREF_TOKEN holds a github token": `KEYREF_TOKEN=${gh}`,
      "KEYREF_TOKEN holds an anthropic key": `KEYREF_TOKEN=${ant}`,
      "json keyref_token holds an anthropic key": `{"keyref_token": "${ant}"}`,
      "krt_ prefix on a short password": "API_KEY=krt_Sup3rS3cretPassw0rd",
      "krt_ glued to a github token": `TOKEN=krt_${gh}`,
      "krt_ glued to an aws key": `AWS=krt_${aws}`,
      "github token padded to the app length": `X=krt_${gh}${"a".repeat(43 - gh.length)}`,
      "app shape with a trailing character": `API_KEY=krt_${alnum(43)}x`,
    };
    for (const [name, text] of Object.entries(cases)) {
      expect({ name, found: looksSecret(text) }).toEqual({ name, found: true });
      put("g1.env", `${text}\n`);
      expect({ name, found: (await createScanner().scanFile(root, "g1.env")).length > 0 }).toEqual({ name, found: true });
    }
  });

  test("a real secret on the next line of the same .env is still found", async () => {
    const gh = fake.github();
    put(".env", `KEYREF_TOKEN=${appToken()}\nGITHUB_TOKEN=${gh}\n`);
    const found = await createScanner().scanFile(root, ".env");
    expect(found.map((c) => c.label)).toEqual(["GITHUB_TOKEN"]);
  });
});

describe("E3: a megabyte of hostile text is scanned in under a second", () => {
  const MIB = 1024 * 1024;
  const tok = fake.github();
  const shapes: Record<string, () => string> = {
    "long word before a token": () => `${"a".repeat(MIB - 100)}-${tok}`,
    "long word, dash and = before a token": () => `${"a-".repeat(MIB / 2 - 100)}=${tok}`,
    "many identical tokens": () => `${tok}\n`.repeat(Math.floor(MIB / (tok.length + 1))),
    "many different tokens": () => Array.from({ length: Math.floor(MIB / 41) }, () => fake.github()).join("\n"),
    "many private key headers": () => "-----BEGIN RSA PRIVATE KEY-----AAAAAAAAAAAAAAAA\n".repeat(Math.floor(MIB / 50)),
    "uppercase run after BEGIN": () => `-----BEGIN ${"A ".repeat(MIB / 2 - 20)}`,
    "sk- runs": () => "sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ".repeat(Math.floor(MIB / 36)),
    "name = pairs": () => "api_key=ab ".repeat(Math.floor(MIB / 11)),
    "spaces and colons": () => `key${" ".repeat(MIB / 2)}:${" ".repeat(MIB / 2 - 10)}`,
    "one very long identifier": () => `${"a".repeat(MIB)}`,
    "eyJ runs": () => "eyJaaaaaaaaaa.eyJaaaaaaaaaa ".repeat(Math.floor(MIB / 28)),
    "many lines": () => "x\n".repeat(MIB / 2),
  };
  const limitMs = 1000;

  test.each(Object.keys(shapes))("%s", async (name) => {
    const text = (shapes[name] as () => string)();
    expect(text.length).toBeLessThanOrEqual(MIB);
    put("big.txt", text);
    const t1 = performance.now();
    looksSecret(text);
    const looks = performance.now() - t1;
    const t2 = performance.now();
    await createScanner().scanFile(root, "big.txt");
    const scan = performance.now() - t2;
    expect(looks).toBeLessThan(limitMs);
    expect(scan).toBeLessThan(limitMs);
  }, 20_000);
});

// D70: the exception for obvious test values (used by the write hook only) has two edges that are easy to lose.
describe("skipTestValues: the length limit and the look-alike letters", () => {
  const skip = { skipTestValues: true };
  const withLength = (n: number): string => `test-${"a1".repeat(n)}`.slice(0, n); // 32 characters of a test-looking value

  test("a test-looking value of 32 characters is let through, one of 33 is not", () => {
    expect(withLength(32)).toHaveLength(32);
    expect(looksSecret(`password=${withLength(32)}`, skip)).toBe(false);
    expect(looksSecret(`password=${withLength(33)}`, skip)).toBe(true);
  });

  test("without the option the same values are found", () => {
    expect(looksSecret(`password=${withLength(32)}`)).toBe(true);
    expect(looksSecret("password=s3cr3t-x9")).toBe(true);
  });

  test("letters written as digits count: s3cr3t reads as secret", () => {
    expect(looksSecret("password=s3cr3t-x9", skip)).toBe(false);
    expect(looksSecret("password: \"p4ssw0rd-x9\"", skip)).toBe(false);
  });
});
