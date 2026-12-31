// Streaming output masker: hides secret values even when they are split across chunks.
export const MASK = "***";
export const MIN_MASKABLE_CHARS = 6;

export type Masker = { push(chunk: string): string; flush(): string };

type Match = { index: number; length: number };

// Whole value, its CRLF form, and each long-enough line of a multi-line value.
function patternsFor(values: readonly string[]): readonly string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (value.length < MIN_MASKABLE_CHARS) continue;
    out.add(value);
    if (!value.includes("\n")) continue;
    out.add(value.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
    for (const line of value.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_MASKABLE_CHARS) out.add(trimmed);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// Every occurrence of every pattern, overlapping ones included, with overlapping or touching ones joined: a value
// that overlaps another is hidden together with it, so no part of either is left behind (D47).
function mergedMatches(text: string, patterns: readonly string[], printed: number | null): Match[] {
  const found: Match[] = printed === null ? [] : [{ index: 0, length: printed }]; // a mask already printed counts as a match
  for (const pattern of patterns) {
    for (let at = text.indexOf(pattern); at !== -1; at = text.indexOf(pattern, at + 1)) found.push({ index: at, length: pattern.length });
  }
  found.sort((x, y) => x.index - y.index);
  const merged: Match[] = [];
  for (const m of found) {
    const last = merged[merged.length - 1];
    if (last !== undefined && m.index <= last.index + last.length) {
      last.length = Math.max(last.length, m.index + m.length - last.index);
    } else {
      merged.push({ ...m });
    }
  }
  return merged;
}

function runsToEnd(text: string, start: number, pattern: string): boolean {
  const left = text.length - start;
  if (left >= pattern.length) return false; // a full match, not a partial one
  for (let k = 0; k < left; k++) if (text.charCodeAt(start + k) !== pattern.charCodeAt(k)) return false;
  return true;
}

// Earliest index at which the end of `text` is a proper prefix of some pattern; -1 if none.
function partialStart(text: string, from: number, patterns: readonly string[], maxLength: number): number {
  for (let j = Math.max(from, text.length - maxLength + 1); j < text.length; j++) {
    for (const pattern of patterns) if (runsToEnd(text, j, pattern)) return j;
  }
  return -1;
}

export type MaskerOptions = { maxHeldChars?: number };
export const DEFAULT_MAX_HELD_CHARS = 1_048_576;

// An unbroken chain of touching values can be held back only so long (M1, D52). Past the limit the chain is printed as
// one mask, and what is still held remembers it: a later value that touches or overlaps it joins that mask silently, so
// the output is the same as without a limit.
export function createMasker(values: readonly string[], options: MaskerOptions = {}): Masker {
  const patterns = patternsFor(values);
  const maxLength = patterns.reduce((n, p) => Math.max(n, p.length), 0);
  const maxHeld = options.maxHeldChars ?? DEFAULT_MAX_HELD_CHARS;
  let pending = "";
  // Null: nothing printed for the pending text. A number: the mask of a chain is already printed and covers this many
  // leading characters of `pending` (zero: the chain ended exactly where the pending text starts).
  let printedMask: number | null = null;

  const maskRange = (text: string, matches: readonly Match[], take: (m: Match) => boolean, end: number): string => {
    let out = "";
    let i = 0;
    for (const m of matches) {
      if (!take(m)) break;
      out += text.slice(i, m.index);
      if (!(printedMask !== null && m.index === 0)) out += MASK; // the joined chain's mask was printed already
      i = m.index + m.length;
    }
    return out + text.slice(i, end);
  };

  const heldFrom = (text: string, matches: readonly Match[], partial: number): number => {
    const hold = partial === -1 ? text.length : partial;
    const reaching = matches.find((m) => m.index < hold && m.index + m.length >= hold);
    return reaching === undefined ? hold : reaching.index;
  };

  // Text that later data could still change stays pending: a tail that starts a longer value, and a match that
  // touches the end (the next chunk may begin with another value that joins it).
  const scan = (text: string, final: boolean): string => {
    if (patterns.length === 0) return text;
    const joined = mergedMatches(text, patterns, printedMask);
    if (final) {
      const out = maskRange(text, joined, () => true, text.length);
      pending = "";
      printedMask = null;
      return out;
    }
    const partial = partialStart(text, 0, patterns, maxLength);
    const hold = heldFrom(text, joined, partial);
    if (text.length - hold > maxHeld) return printHeldChain(text, joined, partial);
    const out = maskRange(text, joined, (m) => m.index + m.length <= hold, hold);
    pending = text.slice(hold);
    if (hold > 0) printedMask = null;
    return out;
  };

  // The held text is too long: print everything that cannot change, the chain that reaches the cut as one mask.
  const printHeldChain = (text: string, joined: readonly Match[], partial: number): string => {
    const cut = partial === -1 ? text.length : partial;
    if (cut === 0) {
      pending = text; // nothing can be printed yet; the state stays as it is
      return "";
    }
    const out = maskRange(text, joined, (m) => m.index < cut, cut);
    const reaching = joined.find((m) => m.index < cut && m.index + m.length >= cut);
    pending = text.slice(cut);
    printedMask = reaching === undefined ? null : reaching.index + reaching.length - cut;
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
      return scan(text, true);
    },
  };
}
