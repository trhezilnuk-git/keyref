// A8 (D135): the initial key, found by its shape and checksum whatever it is called, so the write hook (hook.ts) refuses to put
// it in a file and `keyref run` (run.ts) hides it in output. The shapes are the ones the setup shows and takes: 55 base32
// characters at once, or 11 groups of 5 split by dashes and blanks of any kind and mix (S1, as parseInitialKey), in any
// case. A match counts only when its checksum holds (one chance in 65536 for text that merely has the shape), and never
// inside a longer token.
import { parseInitialKey } from "./crypto";
import { MASK, type Masker } from "./mask";

const B = "[A-Za-z2-7]";
// shortcut: a gap of more than 8 separator characters is not taken for one, so a held tail stays short; widen if that is seen.
const SEP = "[\\s-]{1,8}";
const SEP_MAX = 8;
const KEY_RE = new RegExp(`(?<![A-Za-z0-9])(?:${B}{55}|${B}{5}(?:${SEP}${B}{5}){10})(?![A-Za-z0-9])`, "g");
const PLAIN_PREFIX_RE = new RegExp(`^${B}{1,55}$`);
const GROUPED_PREFIX_RE = new RegExp(`^(?:${B}{5}${SEP}){1,10}${B}{0,5}$`);
const MAX_KEY_CHARS = 55 + 10 * SEP_MAX;
const isKeyChar = (ch: string): boolean => /^[A-Za-z2-7]$/.test(ch);
const isWordChar = (ch: string): boolean => /^[A-Za-z0-9]$/.test(ch);

export type Found = { index: number; length: number };

function checksumHolds(candidate: string): boolean {
  try {
    parseInitialKey(candidate).fill(0);
    return true;
  } catch {
    return false;
  }
}

export function findInitialKeys(text: string): Found[] {
  return [...text.matchAll(KEY_RE)].filter((m) => checksumHolds(m[0])).map((m) => ({ index: m.index, length: m[0].length }));
}

export const holdsInitialKey = (text: string): boolean => findInitialKeys(text).length > 0;

// Could more text still turn this tail into a key? A complete one too: the next character may make it part of a longer token.
function couldBecomeKey(tail: string): boolean {
  if (tail.length > MAX_KEY_CHARS) return false;
  return PLAIN_PREFIX_RE.test(tail) || GROUPED_PREFIX_RE.test(tail);
}

// Output passes through at once unless its end could be the start of a key; that end waits for the next chunk, the end,
// or idle(): the caller's sign that no output came for a while (S2), so a prompt such as "Enter value" is not kept back.
export function createInitialKeyMasker(): Masker & { idle(): string } {
  let pending = "";
  let before = ""; // the last character already passed on: a key cannot start right after a letter or digit

  // A group start inside a key that is already complete (it ends before the text does) is no new start: holding from there
  // would print the key's first groups.
  const holdFrom = (full: string, offset: number, found: readonly Found[]): number => {
    const insideKey = (p: number): boolean => found.some((m) => m.index < p && p < m.index + m.length && m.index + m.length < full.length);
    for (let p = Math.max(offset, full.length - MAX_KEY_CHARS); p < full.length; p++) {
      if (isKeyChar(full[p] ?? "") && !isWordChar(full[p - 1] ?? "") && !insideKey(p) && couldBecomeKey(full.slice(p))) return p;
    }
    return full.length;
  };

  const scan = (text: string, final: boolean): string => {
    const full = before + text;
    const offset = before.length;
    const found = findInitialKeys(full);
    const hold = final ? full.length : holdFrom(full, offset, found);
    let out = "";
    let at = offset;
    for (const m of found) {
      if (m.index + m.length > hold) break;
      out += full.slice(at, m.index) + MASK;
      at = m.index + m.length;
    }
    out += full.slice(at, hold);
    pending = full.slice(hold);
    if (hold > offset) before = full[hold - 1] ?? "";
    return out;
  };

  return {
    push(chunk) {
      const text = pending + chunk;
      pending = "";
      return scan(text, false);
    },
    flush() {
      const text = pending;
      pending = "";
      const out = scan(text, true);
      before = "";
      return out;
    },
    // Like the end of the output, but what follows is still the same output: `before` stays.
    idle() {
      const text = pending;
      pending = "";
      return scan(text, true);
    },
  };
}

// Two maskers one after the other: the known values first, then the initial key's shape. idle() reaches only the second:
// the values' own held tails keep waiting as before, so no part of a value is ever let out early.
export function chainMaskers(first: Masker, second: Masker & { idle(): string }): Masker & { idle(): string } {
  return {
    push: (chunk) => second.push(first.push(chunk)),
    flush: () => second.push(first.flush()) + second.flush(),
    idle: () => second.idle(),
  };
}
