// keyref: where every "see in the guide" link goes (D150). ONE table: a place on the screen → the id of an entry in INSTALL.html
// (the English entry has the same id with -en). test/guide-links.test.ts checks that each id is in the guide in both
// languages. A place with no entry of its own points at the nearest one and is also listed in GUIDE_NEAREST_ONLY.
export const GUIDE_PLACES = Object.freeze({
  top: "start-decide", // the always-visible link in the top bar: the start of the guide
  // first setup, one place per step (and the settings tab, which holds the GitHub lines and the password form)
  "setup.start": "setup-open",
  "setup.join": "backup-newpc", // the card for a new computer that joins the vault that is already there (the closest entry)
  "setup.github": "setup-github",
  "setup.create": "setup-create",
  "setup.key": "setup-write",
  "setup.card": "setup-card",
  "setup.retype": "setup-confirm",
  "setup.restore": "backup-newpc", // an empty computer
  backup: "backup-file",
  restore: "backup-deleted", // a computer in use: what is restored there is a key that was deleted
  "remote.stopped": "github-stop",
  // the screens
  "keys.add": "use-add",
  approvals: "use-approve",
  projects: "use-init",
  "projects.gitignore": "use-gitignore",
  password: "use-lock",
  unlock: "use-lock",
  open: "use-open", // the screen that says to run keyref open
  keycheck: "key-check",
  // the sync chip, by the problem it shows (sync.problem.<name> in ui/text-*.js): one item for all of them
  "sync.offline": "sync-problem",
  "sync.auth": "sync-problem",
  "sync.public-repo": "sync-problem",
  "sync.rollback": "sync-problem",
  "sync.corrupt": "sync-problem",
  "sync.stuck": "sync-problem",
  "keys.conflict": "trouble-28",
  // the help tab: the topics that send the person on to a step-by-step part of the guide.
  // A topic with no entry of its own points at the nearest one.
  "help.run": "use-run",
  "help.copy": "use-add",
  "help.exposed": "use-add",
  "help.sync": "sync-problem",
  "help.lock": "use-lock",
  "help.second": "use-init",
  "help.update": "install-update",
  "help.forgot": "r-pw",
  "help.delete": "remove-steps",
});
// No entry of their own in the guide: they reach the nearest one (the table is the only place to change when one is added).
export const GUIDE_NEAREST_ONLY = Object.freeze([
  "top", "setup.join", "sync.offline", "sync.auth", "sync.public-repo", "sync.rollback", "sync.corrupt", "sync.stuck",
  "help.copy", "help.exposed", "help.sync", "help.lock", "help.second",
]);
const LANG_WORDS = ["ko", "en"];
const THEME_WORDS = ["system", "light", "dark"];
const OS_WORDS = ["mac", "windows"];
/** The address of a guide place in this screen's language and theme, for the system picked there (D181). Throws on a name that is not in the table.
 * @param {string} lang @param {string} theme @param {string} name @param {string | null} [os] */
export function guideAddress(lang, theme, name, os = null) {
  const id = Object.hasOwn(GUIDE_PLACES, name) ? GUIDE_PLACES[name] : null;
  if (id === null) throw new Error(`no guide place named ${name}`);
  if (!LANG_WORDS.includes(lang) || !THEME_WORDS.includes(theme)) throw new Error("the guide takes lang (ko, en) and theme (system, light, dark) only");
  if (os !== null && !OS_WORDS.includes(os)) throw new Error("the guide takes os (mac, windows) only");
  return `/guide?lang=${lang}&theme=${theme}${os ? `&os=${os}` : ""}#${lang === "en" ? `${id}-en` : id}`;
}
// One guide window (S08-2 B). Every guide link opens the window named GUIDE_WINDOW and brings it to the front, so five links
// never make five windows, also after this page was reloaded (the browser keeps the window's name). `opener` is not cleared:
// a cleared opener makes the next window.open with this name miss the window and open a new one. The guide cannot use the
// opener anyway: /guide is sandboxed without allow-same-origin and without allow-top-navigation, and this page has no message
// listener (test/guide-window.test.ts checks both).
export const GUIDE_WINDOW = "keyref-guide";
/** Safari: not checked there yet, so it keeps today's link that opens a new window with no opener (noopener). */
export const isSafari = (userAgent) => /Safari\//.test(userAgent) && !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS|Android/.test(userAgent);
/** The rel of a guide link: only Safari keeps noopener for now (one small place decides; remove this when Safari is checked). */
export const guideRel = (userAgent) => (isSafari(userAgent) ? "noopener noreferrer" : "");
const currentAgent = () => (typeof navigator === "undefined" ? "" : navigator.userAgent);
/** Opens the address in the guide window and brings that window forward. Returns the window, or null when the browser refused. */
export function openGuide(url, win = window) {
  const opened = win.open(url, GUIDE_WINDOW);
  opened?.focus?.();
  return opened ?? null;
}
/**
 * The click of a guide link. Returns true when it opened the guide window; false when the browser should do its own thing:
 * a middle click, a click with a modifier key (new tab, new window), a click already handled, and Safari (plain new window).
 */
export function guideLinkClick(event, win = typeof window === "undefined" ? undefined : window, userAgent = currentAgent()) {
  if (event.defaultPrevented || (event.button ?? 0) !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  if (guideRel(userAgent) !== "" || !win) return false;
  const href = event.currentTarget?.getAttribute?.("href");
  if (!href) return false;
  event.preventDefault();
  return openGuide(href, win) !== null;
}
/**
 * The properties of a link that points into the guide: always an href (middle click and copy address work as for any link).
 * Safari: a new window with noopener. Other browsers: the click goes to the guide window (guideLinkClick).
 */
export function guideAnchorProps(href, userAgent = currentAgent(), win = typeof window === "undefined" ? undefined : window) {
  const rel = guideRel(userAgent);
  return rel === "" ? { href, on: { click: (event) => guideLinkClick(event, win, userAgent) } } : { href, target: "_blank", rel };
}
/**
 * A "see in the guide" link. Its text names what it explains (guide.of.<place>), so two links on one screen differ for the eye
 * and for a screen reader. It opens the one guide window, so the screen that was open (with a key on it) is not lost.
 */
export const guideSeeLink = (el, t, theme, name, cls = "guide-more", userAgent = currentAgent(), os = null) =>
  // data-guide lets app.js make the address current when the theme, the language or the picked system changed after the link was drawn.
  el("a", { class: cls, ...guideAnchorProps(guideAddress(t.lang, theme, name, os), userAgent), "data-guide": name }, t("guide.see", { what: t(`guide.of.${name}`) }));
