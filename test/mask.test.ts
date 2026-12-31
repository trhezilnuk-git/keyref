import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createMasker, MASK } from "../src/mask";

function maskAll(values: string[], chunks: string[]): string {
  const m = createMasker(values);
  return chunks.map((c) => m.push(c)).join("") + m.flush();
}

// Built at run time: a fixed key-shaped string can trip secret scanners.
const fake = (): string => `FAKE-${randomBytes(12).toString("hex")}`;
const SECRET = fake();

describe("createMasker", () => {
  test("replaces a value inside one chunk", () => {
    expect(maskAll([SECRET], [`key=${SECRET}\n`])).toBe(`key=${MASK}\n`);
  });

  test("passes text through unchanged when there is nothing to hide", () => {
    expect(maskAll([SECRET], ["hello\nworld\n"])).toBe("hello\nworld\n");
    expect(maskAll([], ["abc"])).toBe("abc");
  });

  test("hides the value at every possible chunk split point", () => {
    const text = `xx${SECRET}yy`;
    for (let k = 1; k < text.length; k++) {
      expect(maskAll([SECRET], [text.slice(0, k), text.slice(k)])).toBe(`xx${MASK}yy`);
    }
  });

  test("hides the value when it arrives one character at a time", () => {
    expect(maskAll([SECRET], [...`a${SECRET}b`])).toBe(`a${MASK}b`);
  });

  test("hides every occurrence and several different values", () => {
    const other = "ANOTHER-secret-value-9";
    expect(maskAll([SECRET, other], [`${SECRET} ${other} ${SECRET}`])).toBe(`${MASK} ${MASK} ${MASK}`);
  });

  test("a longer value wins over a shorter one it contains", () => {
    const long = `${SECRET}-and-more`;
    expect(maskAll([SECRET, long], [`<${long}>`])).toBe(`<${MASK}>`);
    expect(maskAll([SECRET, long], [`<${long.slice(0, 30)}`, `${long.slice(30)}>`])).toBe(`<${MASK}>`);
  });

  test("a value that is a prefix of a longer one never leaks the rest of the longer one", () => {
    const long = `${SECRET}-tail-tail`;
    const out = maskAll([SECRET, long], [`${SECRET}-tai`, "l-tail"]);
    expect(out).toBe(MASK);
  });

  test("multi-line values are hidden whole, across chunks, and line by line", () => {
    const [bodyA, bodyB] = [fake(), fake()];
    const pem = ["-----BEGIN FAKE KEY-----", bodyA, bodyB, "-----END FAKE KEY-----"].join("\n");
    expect(maskAll([pem], [`before\n${pem}\nafter`])).toBe(`before\n${MASK}\nafter`);
    expect(maskAll([pem], [`before\n${pem.slice(0, 40)}`, `${pem.slice(40)}\nafter`])).toBe(`before\n${MASK}\nafter`);
    const logged = pem.split("\n").map((l) => `LOG: ${l}`).join("\n");
    const out = maskAll([pem], [logged]);
    expect(out).not.toContain(bodyA);
    expect(out).not.toContain(bodyB);
  });

  test("the same multi-line value with Windows line endings is hidden too", () => {
    const pem = ["line-one-of-secret", "line-two-of-secret"].join("\n");
    expect(maskAll([pem], [pem.replaceAll("\n", "\r\n")])).toBe(MASK);
  });

  test("values shorter than 6 characters cannot be hidden", () => {
    expect(maskAll(["abc12"], ["x abc12 y"])).toBe("x abc12 y");
    expect(maskAll(["abc123"], ["x abc123 y"])).toBe(`x ${MASK} y`);
  });

  test("non-ASCII values and text", () => {
    const v = "비밀값-한글-토큰-1234";
    expect(maskAll([v], [`키=${v}!`])).toBe(`키=${MASK}!`);
  });

  test("flush returns held text that turned out not to be a value", () => {
    const m = createMasker([SECRET]);
    const first = m.push(`ends with ${SECRET.slice(0, 8)}`);
    expect(first + m.flush()).toBe(`ends with ${SECRET.slice(0, 8)}`);
  });

  test("holds back no more than the longest possible partial match", () => {
    const m = createMasker([SECRET]);
    const out = m.push("a".repeat(1000));
    expect(out.length).toBeGreaterThanOrEqual(1000 - SECRET.length);
  });

  test("works again after flush", () => {
    const m = createMasker([SECRET]);
    m.push(SECRET.slice(0, 5));
    m.flush();
    expect(m.push(`${SECRET}!`) + m.flush()).toBe(`${MASK}!`);
  });

  test("a large stream is processed in reasonable time", () => {
    const big = `${"x".repeat(100)}${SECRET}\n`.repeat(5000);
    const start = Date.now();
    const out = maskAll([SECRET], [big]);
    expect(out.includes(SECRET)).toBe(false);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

describe("overlapping values (D47)", () => {
  test("values that overlap are hidden as one block, in one chunk and at every split point", () => {
    const text = "ZZabcdefghijklmnopZZ"; // abcdef and cdefghijklmnop overlap on "cdef"
    expect(maskAll(["abcdef", "cdefghijklmnop"], [text])).toBe(`ZZ${MASK}ZZ`);
    for (let k = 1; k < text.length; k++) {
      expect(maskAll(["abcdef", "cdefghijklmnop"], [text.slice(0, k), text.slice(k)])).toBe(`ZZ${MASK}ZZ`);
    }
  });

  test("values that touch are hidden as one block too, also across a chunk boundary", () => {
    const text = "<abcdefghijkl>";
    expect(maskAll(["abcdef", "ghijkl"], [text])).toBe(`<${MASK}>`);
    for (let k = 1; k < text.length; k++) {
      expect(maskAll(["abcdef", "ghijkl"], [text.slice(0, k), text.slice(k)])).toBe(`<${MASK}>`);
    }
  });

  test("values apart from each other keep their own mask", () => {
    expect(maskAll(["abcdef", "ghijkl"], ["abcdef ghijkl"])).toBe(`${MASK} ${MASK}`);
  });

  // Reference: a character is hidden when any occurrence of any value covers it; each run of hidden characters
  // becomes one mask. The masker has to give exactly this, whatever the chunk sizes.
  function reference(values: string[], text: string): string {
    const covered = new Array<boolean>(text.length).fill(false);
    for (const value of values) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) covered.fill(true, at, at + value.length);
    }
    let out = "";
    for (let i = 0; i < text.length; i++) {
      if (!covered[i]) out += text[i];
      else if (i === 0 || !covered[i - 1]) out += MASK;
    }
    return out;
  }

  function prng(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test("random values with shared prefixes and suffixes, random chunks: same result as the reference, no value left", () => {
    const rand = prng(20261225);
    const pick = (n: number): number => Math.floor(rand() * n);
    const word = (alphabet: string, min: number, max: number): string =>
      Array.from({ length: min + pick(max - min + 1) }, () => alphabet[pick(alphabet.length)]).join("");
    for (let round = 0; round < 3000; round++) {
      const values = Array.from({ length: 1 + pick(3) }, () => word("ab", 6, 9));
      const text = word("ab-", 0, 80);
      const chunks: string[] = [];
      for (let at = 0; at < text.length; ) {
        const size = 1 + pick(7);
        chunks.push(text.slice(at, at + size));
        at += size;
      }
      const got = maskAll(values, chunks);
      expect(got).toBe(reference(values, text));
      for (const value of values) expect(got.includes(value)).toBe(false);
    }
  });
});

// M1 (D52): an unbroken chain of touching values used to be held until it ended. Past maxHeldChars the chain is
// printed as one mask and the rest of it joins that mask, so memory stays bounded and the output does not change.
describe("createMasker with a bounded hold", () => {
  // Small alphabet: values overlap and touch each other a lot, which is the hard case.
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }
  const pick = <T,>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)] as T;

  function randomCase(seed: number): { values: string[]; text: string } {
    const r = rng(seed);
    const values = Array.from({ length: 1 + Math.floor(r() * 3) }, () =>
      Array.from({ length: 6 + Math.floor(r() * 5) }, () => pick(r, ["a", "b"])).join(""),
    );
    const parts = Array.from({ length: 5 + Math.floor(r() * 60) }, () => (r() < 0.75 ? pick(r, values) : pick(r, ["a", "b", "-", "ab", "x"])));
    return { values, text: parts.join("") };
  }

  function chunked(text: string, r: () => number): string[] {
    const out: string[] = [];
    for (let i = 0; i < text.length; ) {
      const n = 1 + Math.floor(r() * 12);
      out.push(text.slice(i, i + n));
      i += n;
    }
    return out;
  }

  function run(values: string[], chunks: string[], maxHeldChars?: number): string {
    const m = createMasker(values, maxHeldChars === undefined ? {} : { maxHeldChars });
    return chunks.map((c) => m.push(c)).join("") + m.flush();
  }

  test("random values, text and chunking: no value leaks and the output equals the unbounded one", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { values, text } = randomCase(seed);
      const reference = run(values, [text]);
      for (const v of values) expect(reference).not.toContain(v);
      const r = rng(seed * 7919);
      const limit = 1 + Math.floor(r() * 40);
      const out = run(values, chunked(text, r), limit);
      for (const v of values) expect(out).not.toContain(v);
      expect(out).toBe(reference);
    }
  });

  test("a chain longer than the limit is printed before it ends, as one mask", () => {
    const value = "abcdef";
    const m = createMasker([value], { maxHeldChars: 64 });
    const first = m.push(value.repeat(200));
    expect(first).toBe(MASK);
    expect(m.push(value.repeat(50))).toBe("");
    expect(m.push(`!${value}`) + m.flush()).toBe(`!${MASK}`);
  });

  test("the default limit is 1 MiB of held text", () => {
    const value = "abcdef";
    const m = createMasker([value]);
    expect(m.push(value.repeat(100_000))).toBe(""); // 600 KB: still held
    expect(m.push(value.repeat(100_000))).toBe(MASK); // 1.2 MB: printed
    expect(m.flush()).toBe("");
  });

  test("a value that starts inside the printed chain is still hidden when it finishes later", () => {
    const [a, b] = ["abcdefgh", "ghijklmn"]; // b starts inside the end of a
    const text = `${a.repeat(30)}ijklmn-end`;
    const out = run([a, b], [text.slice(0, 245), text.slice(245)], 16);
    expect(out).toBe(`${MASK}-end`);
    expect(out).toBe(run([a, b], [text]));
  });
});
