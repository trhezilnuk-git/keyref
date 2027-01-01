// keyref screen language and theme (D141 C4, C5). Pure: app.js hands in the dictionary (ui/text-ko.js, ui/text-en.js) and
// passes the t() made here to every screen module, so the modules never load text on their own.
export const LANGS = ["ko", "en"];
export const THEMES = ["system", "light", "dark"];
const LOCALES = { ko: "ko-KR", en: "en-US" };

// saved: what this browser kept, if anything; browserLangs: navigator.languages. The first language we have wins.
export function pickLang(saved, browserLangs = []) {
  if (LANGS.includes(saved)) return saved;
  for (const tag of browserLangs) {
    const base = String(tag).toLowerCase().split("-")[0];
    if (LANGS.includes(base)) return base;
  }
  return "en";
}

/** The screen is a page of this computer, so the browser's system is keyref's system. */
export const isWindows = (userAgent) => /Windows/.test(userAgent);
/** The text for Windows: each [Mac words, Windows words] pair (WINDOWS_WORDS of a text file) replaced, in the order of the list. */
export function windowsText(dict, words) {
  const swap = (text) => words.reduce((said, [mac, windows]) => said.replaceAll(mac, windows), text);
  return Object.fromEntries(Object.entries(dict).map(([key, value]) => [key, Array.isArray(value) ? value.map(swap) : swap(value)]));
}

export const pickTheme = (saved) => (THEMES.includes(saved) ? saved : "system");

const HOLE_RE = /\{(\w+)\}/g;

/** @param {Record<string, string | string[]>} dict @param {string} lang */
export function makeText(dict, lang) {
  const locale = LOCALES[lang] ?? lang;
  const text = (key) => (typeof dict[key] === "string" ? dict[key] : null);
  // An unknown key shows as itself, so a gap is seen on screen and the key test names it.
  const fill = (piece, vars) => piece.replace(HOLE_RE, (all, name) => (name in vars ? String(vars[name]) : all));
  const t = (key, vars = {}) => fill(text(key) ?? key, vars);
  t.has = (key) => text(key) !== null;
  t.list = (key, vars = {}) => (Array.isArray(dict[key]) ? dict[key].map((piece) => fill(piece, vars)) : []);
  // The text split at its holes, with the given parts (nodes or strings) in them: word order stays the language's own.
  t.nodes = (key, parts) => (text(key) ?? key).split(/(\{\w+\})/).filter((piece) => piece !== "")
    .map((piece) => {
      const name = /^\{(\w+)\}$/.exec(piece)?.[1];
      return name !== undefined && name in parts ? parts[name] : piece;
    });
  t.lang = lang;
  t.locale = locale;
  t.date = (iso) => (iso ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "—");
  t.second = (iso) => (iso ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(new Date(iso)) : "—");
  t.day = (iso) => new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(new Date(iso));
  // For a narrow column: the year only when it is not this one.
  t.brief = (iso, now = new Date()) => {
    const day = new Date(iso);
    return new Intl.DateTimeFormat(locale, day.getFullYear() === now.getFullYear() ? { month: t.lang === "ko" ? "long" : "short", day: "numeric" } : { dateStyle: "medium" }).format(day);
  };
  t.number = (n) => new Intl.NumberFormat(locale).format(n);
  return t;
}
