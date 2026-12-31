// A8 (D135): the initial key is found by its shape and its checksum, whatever it is called, so the write hook can refuse it
// and `keyref run` can hide it. Nothing that is not one may be taken for one. Hook and run sides: test/hook.test.ts,
// test/run.test.ts.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatInitialKey, generateInitialKey, parseInitialKey } from "../src/crypto";
import { createInitialKeyMasker, findInitialKeys, holdsInitialKey } from "../src/initial-key-shape";
import { MASK } from "../src/mask";

const KEY = formatInitialKey(generateInitialKey());
const plain = KEY.replaceAll("-", "");

// The key with one character changed so its checksum no longer holds.
function broken(): string {
  for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567") {
    const candidate = ch + KEY.slice(1);
    if (candidate === KEY) continue;
    try {
      parseInitialKey(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error("no broken form found");
}

describe("finding it", () => {
  test("in the forms the setup shows and takes: dashes, blanks, none, any case, inside other text", () => {
    const forms = [KEY, KEY.toLowerCase(), plain, KEY.replaceAll("-", " ")];
    for (const form of forms) {
      const text = `note: ${form}.\n`;
      expect(findInitialKeys(text)).toEqual([{ index: 6, length: form.length }]);
      expect(holdsInitialKey(text)).toBe(true);
    }
    expect(holdsInitialKey(`INITIAL_KEY="${KEY}"`)).toBe(true);
  });

  test("S1: with any separators the setup takes between the groups: tabs, line breaks, several blanks, mixed", () => {
    const groups = KEY.split("-");
    const seps = ["\t", "\n", "  ", " - ", "\r\n", "-", " ", "\t-\n"];
    const forms = [groups.join("\t"), groups.join("\n"), groups.join("   "), groups.map((g, i) => (i === 0 ? g : seps[i % seps.length] + g)).join("")];
    for (const form of forms) {
      expect(parseInitialKey(form).length).toBeGreaterThan(0); // the setup takes it, so it must be found
      expect([form, findInitialKeys(`note:\n${form}\n`)]).toEqual([form, [{ index: 6, length: form.length }]]);
    }
    expect(holdsInitialKey(`{"anything":"${plain}"}`)).toBe(true);
  });

  test("not with a wrong checksum, a character short or over, a group cut wrong, or as part of a longer token", () => {
    const groups = KEY.split("-");
    for (const text of [
      broken(),
      KEY.slice(0, -1),
      `${KEY}A`,
      `A${plain}`,
      `${plain.slice(0, 7)}-${plain.slice(7)}`,
      `x${KEY}`,
      `${plain}9`,
    ]) {
      expect([text, holdsInitialKey(text)]).toEqual([text, false]);
    }
  });

  test("not in ordinary text that has the same rhythm: eleven five-letter words, hashes, base64, the project's own files", () => {
    expect(holdsInitialKey("about above actor acute admit adopt adult after again agent agree")).toBe(false);
    expect(holdsInitialKey("ABOUT-ABOVE-ACTOR-ACUTE-ADMIT-ADOPT-ADULT-AFTER-AGAIN-AGENT-AGREE")).toBe(false);
    expect(holdsInitialKey("about\tabove\nactor  acute - admit\tadopt adult\n\nafter again agent agree")).toBe(false);
    expect(holdsInitialKey("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")).toBe(false);
    expect(holdsInitialKey(Buffer.alloc(300, 7).toString("base64"))).toBe(false);
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? files(p) : /\.(ts|js|css|html|md|json)$/.test(name) ? [p] : [];
      });
    const own = [...files("src"), ...files("ui"), ...files("scripts"), "README.md", "package.json"];
    for (const file of own) expect([file, holdsInitialKey(readFileSync(file, "utf8"))]).toEqual([file, false]);
  });
});

test("S1: a large input is searched and passed through in bounded time", () => {
  const LIMIT_MS = 2000; // measured well under this; the bound only catches a regex that goes quadratic
  const words = "ABCDE \t-\n ".repeat(200_000); // 2.2 MB of almost-keys with every separator
  const base32 = Buffer.alloc(1_500_000, 0x5a).toString("latin1"); // 1.5 MB of one key character
  for (const text of [words, base32, `${words}${KEY}`]) {
    const t0 = performance.now();
    findInitialKeys(text);
    const m = createInitialKeyMasker();
    for (let i = 0; i < text.length; i += 65_536) m.push(text.slice(i, i + 65_536));
    m.flush();
    expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
  }
});

describe("hiding it in output", () => {
  const through = (chunks: string[]): string => {
    const m = createInitialKeyMasker();
    return chunks.map((c) => m.push(c)).join("") + m.flush();
  };

  test("whole, or cut anywhere between chunks, the key becomes one mask and the rest stays as it was", () => {
    const text = `before ${KEY} after\n`;
    expect(through([text])).toBe(`before ${MASK} after\n`);
    for (let cut = 1; cut < text.length; cut += 3) expect(through([text.slice(0, cut), text.slice(cut)])).toBe(`before ${MASK} after\n`);
    expect(through([...text])).toBe(`before ${MASK} after\n`);
  });

  test("text that cannot start a key is not held back; text that could is held only until it cannot", () => {
    const m = createInitialKeyMasker();
    expect(m.push("Continue? ")).toBe("Continue? ");
    expect(m.push("value: 42\n")).toBe("value: 42\n");
    expect(m.push("ABCDE")).toBe("");
    expect(m.push("!\n")).toBe("ABCDE!\n");
    expect(m.push("tail")).toBe("");
    expect(m.flush()).toBe("tail");
  });

  test("S2: idle() gives back a held tail as it is, but still hides a whole key that sits in it", () => {
    const m = createInitialKeyMasker();
    expect(m.push("Enter value")).toBe(""); // five letters, a blank, more letters: it could still become a key
    expect(m.idle()).toBe("Enter value");
    expect(m.idle()).toBe("");
    expect(m.push(`: ok ${KEY}`)).toBe(": ok ");
    expect(m.idle()).toBe(MASK);
    expect(m.push(` and ${KEY.replaceAll("-", "\t")}\n`)).toBe(` and ${MASK}\n`);
    expect(m.flush()).toBe("");
  });

  test("a near miss is printed as it was", () => {
    const near = broken();
    expect(through([`${near}\n`])).toBe(`${near}\n`);
  });
});
