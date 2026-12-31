// D58: folders and project names are cleaned and compared in one place, on the server. A request that only looks
// different from a project that exists (a dot, a double slash, a look-alike letter) is still seen as that project, and
// letters outside plain ASCII and Hangul are marked so the screen can point at them.
import { posix, win32 } from "node:path";

const WINDOWS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const isWindowsPath = (root: string): boolean => WINDOWS_PATH_RE.test(root);

/** The folder as one spelling: composed (NFC), no `.`, `..`, doubled or trailing separators; Windows paths use `\`. */
export function normalizeRoot(raw: string): string {
  const text = raw.normalize("NFC");
  const flavour = isWindowsPath(text) ? win32 : posix;
  const trailing = flavour === win32 ? /[\\/]$/ : /\/$/;
  let out = flavour.normalize(text);
  const rootLength = flavour.parse(out).root.length;
  while (out.length > rootLength && trailing.test(out)) out = out.slice(0, -1);
  return out;
}

// Case does not tell folders apart on Windows or (by default) macOS, and a Windows path is a Windows path wherever
// the daemon runs, because a project can be registered by a request from another machine's spelling.
function folderKey(root: string, platform: NodeJS.Platform): string {
  const clean = normalizeRoot(root);
  return isWindowsPath(clean) || platform === "darwin" || platform === "win32" ? clean.toLowerCase() : clean;
}

export function sameFolder(a: string | null, b: string | null, platform: NodeJS.Platform = process.platform): boolean {
  if (a === null || b === null) return a === b;
  return folderKey(a, platform) === folderKey(b, platform);
}

// Letters of other scripts that read as a Latin letter. Not complete: it covers what a person typing a name by hand
// is likely to get past a glance. Both cases map to the lower Latin letter.
const LOOKALIKES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    a: "аАαΑ", b: "вВΒ", c: "сС", d: "ԁ", e: "еЕεΕ", h: "нНһΗ", i: "іІιΙ", j: "јЈ", k: "кКκΚ", l: "ӏ", m: "мМΜ",
    n: "Ν", o: "оОοΟ", p: "рРρΡ", q: "ԛ", s: "ѕЅ", t: "тТτΤ", u: "υ", v: "ν", w: "ԝ", x: "хХχΧ", y: "уУΥ", z: "Ζ",
  }).flatMap(([latin, chars]) => [...chars].map((ch) => [ch, latin] as const)),
);

/**
 * What a name or folder looks like once the tricks are removed: NFKD without accents, look-alike letters as Latin,
 * lower case, no spaces, dashes, dots or underscores, `\` as `/`. Two texts with the same skeleton read the same.
 * D62: also the pairs a fixed-width font draws almost alike in plain ASCII: i I l 1 |, 0 and O, rn and m, vv and w.
 */
export function skeleton(text: string): string {
  return [...text.normalize("NFKD").replaceAll("\\", "/")]
    .map((ch) => LOOKALIKES[ch] ?? ch)
    .join("")
    .toLowerCase()
    .replace(/[\p{M}\p{Z}\p{Pd}_.\u2212]/gu, "")
    .replace(/[i1|]/g, "l")
    .replaceAll("0", "o")
    .replaceAll("rn", "m")
    .replaceAll("vv", "w");
}

export type Mark = { text: string; odd: boolean };

const isPlain = (cp: number): boolean => (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xac00 && cp <= 0xd7a3);

/** The text in runs, each marked odd when it is not plain ASCII or a Hangul syllable. */
export function markOdd(text: string): Mark[] {
  const marks: Mark[] = [];
  for (const ch of text) {
    const odd = !isPlain(ch.codePointAt(0) ?? 0);
    const last = marks[marks.length - 1];
    if (last?.odd === odd) last.text += ch;
    else marks.push({ text: ch, odd });
  }
  return marks;
}

/** Each odd character once, in order of appearance, as `U+0430 а`. */
export function oddCodePoints(...texts: readonly (string | null)[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const mark of markOdd(text ?? "")) {
      if (!mark.odd) continue;
      for (const ch of mark.text) found.add(`U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")} ${ch}`);
    }
  }
  return [...found];
}
