// keyref admin screen. Text that comes from outside (names, descriptions, AI requests) only enters the page through
// textContent. Secret values are never drawn: they go from the reply straight to the clipboard.
import { buildKeyCheckBand, buildKeyCheckSettings, buildKeyCheckView, opensByItself, placeNames } from "/assets/keycheck.js";
import { buildGettingStarted, buildHelpView, guideHref, HELP_TOPIC_IDS, helpTopics } from "/assets/help.js";
import { buildPasswordForm } from "/assets/password.js";
import { backupChoice } from "/assets/backup-choice.js";
import { alertsOf, buildAlertBands, buildBlockedBox, chipOf, isRestorePending } from "/assets/alerts.js";
import { buildBackupSettings, problemText } from "/assets/backup-view.js";
import { buildRemoteSettings } from "/assets/remote.js";
import { buildRestoreSettings } from "/assets/restore-view.js";
import { buildKeysView } from "/assets/keys-view.js";
import { buildApprovalsView } from "/assets/approvals-view.js";
import { buildProjectsView } from "/assets/projects-view.js";
import { AUDIT_LIMIT, auditId, auditKeys, buildAuditView, forgetAudit } from "/assets/audit-view.js";
import { buildSettingsView } from "/assets/settings-view.js";
import { buildComputerForm, LOCK_EVENT } from "/assets/computer-name.js";
import { bindListKeys, cancelHash, confirmLeave, dirtyFields, itemHash, listPlace, paneFor, parseRoute, restorePlace } from "/assets/shell.js";
import { buildSearch } from "/assets/search.js";
import { makeOsGuide } from "/assets/os-guide.js";
import { GUIDE_PLACES, guideAddress, guideAnchorProps, guideLinkClick, guideSeeLink } from "/assets/guide-links.js";
import { blankCardModel, clearPrintCard, keyCardModel, printCard, saveCardImage } from "/assets/card.js";
import { isWindows, LANGS, makeText, pickLang, pickTheme, windowsText } from "/assets/i18n.js";
import { TEXT as KO, WINDOWS_WORDS as KO_WINDOWS } from "/assets/text-ko.js";
import { TEXT as EN, WINDOWS_WORDS as EN_WINDOWS } from "/assets/text-en.js";

const SESSION_KEY = "keyref.session";
const ACCESS_KEY = "keyref.web-key"; // D55: stays in this browser until the daemon refuses it
// D141 C4: the choices of this browser only; /assets/boot.js reads the same two before the first paint
const LANG_KEY = "keyref.lang";
const THEME_KEY = "keyref.theme";
const OS_KEY = "keyref.os"; // D181: which system the explanations are for
const ACCESS_HEADER = "x-keyref-web-key";
const ACCESS_REASON = "web_access_key";
const CODE_HASH_RE = /^#c=([A-Za-z0-9_-]{43})(?:&(.*))?$/;
// Item 8: the approval a link came for, in the old and the new form; and any address of the app itself.
const APPROVAL_HASH_RE = /^#\/approv(?:e|als)\/[^/]+/;
const APP_HASH_RE = /^#\/[a-z]/;
const POLL_MS = 5000;
const BACKUPS_MS = 30_000; // the backup states: reading them starts a gh process, so not at every poll
const RECOVERED_KEY = "keyref.told-recovered"; // this window said once that a restore was cut and undone
const CLIPBOARD_CLEAR_MS = 30_000;
const REF_RE = /^keyref:\/\/([a-z0-9-]+)\/([a-z0-9-]+)\?mcp=keyref$/;
const SET_AS_PROPERTY = new Set(["type", "value", "hidden", "disabled", "id", "name", "htmlFor", "autocomplete", "maxLength", "placeholder", "required", "checked", "rows", "tabIndex"]);
const OWN_OS = isWindows(navigator.userAgent) ? "windows" : "mac";
const DICTS = { mac: { ko: KO, en: EN }, windows: { ko: windowsText(KO, KO_WINDOWS), en: windowsText(EN, EN_WINDOWS) } };
const VIEWS = ["keys", "approvals", "projects", "audit", "settings", "help"];

let session = sessionStorage.getItem(SESSION_KEY);
let t = makeText(DICTS[OWN_OS].ko, "ko"); // set from this browser's choice in boot()
let theme = pickTheme(localStorage.getItem(THEME_KEY));
let accessKey = localStorage.getItem(ACCESS_KEY);
let model = { appState: "locked", secrets: [], approvals: [], projects: [], sync: null, keyCheck: null, remote: null, backup: null, refused: null };
let view = null; // { node, update(), busy?() } for what main shows now
let redrawView = null; // draws what main shows again, in a new language
let timer = null;
let fieldCount = 0;

const main = document.getElementById("main");
const detail = document.getElementById("detail");
const tabs = document.getElementById("tabs");
const statusLine = document.getElementById("status");
const syncChip = document.getElementById("sync");
const lockButton = document.getElementById("lock");
const helpButton = document.getElementById("help");
const guideButton = document.getElementById("guide");
const syncGuide = document.getElementById("sync-guide");
const backupBand = document.getElementById("backup-band");
const keyCheckBand = document.getElementById("keycheck-band");
const searchSlot = document.getElementById("search");
const langGroup = document.getElementById("lang");
const themeGroup = document.getElementById("theme");
const langSelect = { get value() { return langGroup.querySelector('[aria-pressed="true"]')?.dataset.value ?? "ko"; } };
const themeSelect = { get value() { return themeGroup.querySelector('[aria-pressed="true"]')?.dataset.value ?? "system"; } };
const press = (group, value) => {
  for (const button of group.querySelectorAll("button")) button.setAttribute("aria-pressed", button.dataset.value === value ? "true" : "false");
};

class ApiError extends Error {
  constructor(status, code, detail = "", reason = null) {
    super(code);
    this.status = status;
    this.code = code;
    this.reason = reason; // a fixed word from the server that picks a more exact text; null when there is none
    this.detail = detail; // the server's rule text: field paths and rule names, never a value
  }
}

// ---------- small helpers ----------
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined || val === null || val === false) continue;
    if (key === "class") node.className = val;
    else if (key === "on") for (const [name, fn] of Object.entries(val)) node.addEventListener(name, fn);
    else if (SET_AS_PROPERTY.has(key)) node[key] = val;
    else node.setAttribute(key, val === true ? "" : String(val));
  }
  node.append(...kids.flat().filter((kid) => kid !== null && kid !== undefined && kid !== false));
  return node;
}

const when = (iso) => t.date(iso);
// D181: one pick for every explanation that differs per system; t() itself stays with this computer.
const osGuide = makeOsGuide({
  el, own: OWN_OS, saved: localStorage.getItem(OS_KEY),
  textOf: (os) => makeText(DICTS[os][t.lang], t.lang),
  onPick: (os) => {
    localStorage.setItem(OS_KEY, os);
    // every link into the guide on the screen, also the ones outside the place that was pressed
    for (const link of document.querySelectorAll('a[href^="/guide?"]')) link.setAttribute("href", link.getAttribute("href").replace(/&os=\w+/, `&os=${os}`));
  },
});
const placeAddress = (place) => guideAddress(t.lang, theme, place, osGuide.os());
// D150: a "see in the guide" link for a place of the table in ui/guide-links.js; it opens in a new window.
const guide = (place) => guideSeeLink(el, t, theme, place, undefined, undefined, osGuide.os());
const refLabel = (ref) => {
  const m = REF_RE.exec(ref ?? "");
  return m ? `${m[1]} / ${m[2]}` : (ref ?? "—");
};

function notify(text, kind = "ok") {
  statusLine.className = kind === "bad" ? "bad" : "";
  statusLine.textContent = text;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => (statusLine.textContent = ""), 7000);
}

function messageOf(err) {
  if (!(err instanceof ApiError)) return t("error.daemon");
  if (isRestorePending(err)) return t("blocked.idle_body");
  return t.has(`error.${err.code}`) ? t(`error.${err.code}`) : t("error.other", { code: err.code });
}

async function api(method, path, body) {
  const headers = {};
  if (accessKey) headers[ACCESS_HEADER] = accessKey;
  if (session) headers.authorization = `Bearer ${session}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = data?.error?.reason === ACCESS_REASON ? "no_access_key" : (data?.error?.code ?? "internal");
    throw new ApiError(res.status, code, data?.error?.message ?? "", data?.error?.reason ?? null);
  }
  return data;
}

// D55: a link from the daemon carries a one-time code in its fragment. The fragment is wiped at once, the code is
// traded for this browser's access key, and the key stays here.
async function takeCodeFromAddress() {
  const found = CODE_HASH_RE.exec(location.hash);
  if (!found) return null;
  history.replaceState(null, "", `${location.pathname}${found[2] ? `#${found[2]}` : ""}`);
  try {
    const { key } = await api("POST", "/web/access", { code: found[1] });
    accessKey = key;
    localStorage.setItem(ACCESS_KEY, key);
    return null;
  } catch (err) {
    return err instanceof ApiError ? "link" : "daemon";
  }
}

function forgetAccessKey() {
  accessKey = null;
  localStorage.removeItem(ACCESS_KEY);
}

function noAccessView(why) {
  const problem = { link: t("access.link"), daemon: t("error.daemon") }[why];
  return {
    node: el("div", {}, el("h1", { tabIndex: -1 }, t("access.title")),
      problem ? el("div", { class: "notice danger", role: "alert" }, el("strong", {}, problem)) : null,
      osGuide((said) => [
        el("p", { class: "lede" }, ...said.nodes("access.lede", { cmd: el("code", {}, "keyref open") })),
        el("p", { class: "hint" }, said("access.other_browser")),
        el("p", { class: "hint" }, said("access.hint")),
      ]), guide("open")),
    update: () => {},
  };
}

function showNoAccess(why = null) {
  tabs.hidden = true;
  show(noAccessView(why), () => showNoAccess(why));
}

// Session gone or keyref locked: back to the unlock screen. Returns true when it handled the error.
function dropSessionOn(err) {
  if (!(err instanceof ApiError)) return false;
  if (err.code === "no_access_key") {
    forgetAccessKey();
    endSession();
    showNoAccess();
    return true;
  }
  if (err.code !== "unauthorized" && err.code !== "locked") return false;
  endSession();
  showUnlock();
  return true;
}

function endSession() {
  document.dispatchEvent(new Event(LOCK_EVENT)); // a typed password goes with the session
  session = null;
  forgetAudit(); // the record of a locked screen is not kept in the page
  sessionStorage.removeItem(SESSION_KEY);
  clearInterval(timer);
  timer = null;
  model = { ...model, appState: "locked", secrets: [], approvals: [], projects: [], sync: null, keyCheck: null, remote: null, backup: null, refused: null };
  tabs.hidden = true;
  helpButton.hidden = false;
  keyCheckBand.hidden = true;
  backupBand.hidden = true;
  lockButton.hidden = true;
  syncChip.hidden = true;
  syncGuide.hidden = true;
  document.title = "keyref";
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Keeps keyboard focus on the same button when a list is drawn again.
function redraw(container, build) {
  const kept = document.activeElement?.dataset?.fk;
  container.replaceChildren(...build().filter((node) => node !== null && node !== undefined && node !== false)); // a null would be drawn as the text "null"
  if (kept) container.querySelector(`[data-fk="${CSS.escape(kept)}"]`)?.focus();
}

function field(labelText, input, hint) {
  const id = `f${++fieldCount}`;
  input.id = id;
  const hintNode = hint ? el("p", { class: "hint", id: `${id}-hint` }, hint) : null;
  if (hintNode) input.setAttribute("aria-describedby", hintNode.id);
  return el("div", { class: "field" }, el("label", { htmlFor: id }, labelText), input, hintNode);
}

// A masked box that also takes several lines. Browsers without text masking get a one-line password box instead.
function secretInput() {
  if (CSS.supports("-webkit-text-security", "disc")) {
    return el("textarea", { class: "masked", rows: 3, autocomplete: "off", spellcheck: "false" });
  }
  return el("input", { type: "password", autocomplete: "off" });
}

// The account name password managers ask for beside a password (Chrome logs a form without one): hidden, fixed, never sent.
const accountName = () => el("input", { type: "text", autocomplete: "username", value: "keyref", hidden: true, tabIndex: -1, "aria-hidden": "true", readonly: true });
const badge = (text, warn = false) => el("span", { class: warn ? "badge warn" : "badge" }, text);
const aiText = (text) => el("div", { class: "ai-text" }, el("span", { class: "tag" }, t("common.ai_wrote")), el("p", {}, text));

const webdriverNotice = () => [
  el("div", { class: "notice warn" },
    el("strong", {}, t("browser.warn_title")),
    el("p", {}, t("browser.warn_body"))),
  navigator.webdriver
    ? el("div", { class: "notice danger", role: "alert" },
        el("strong", {}, t("browser.driven_title")),
        el("p", {}, t("browser.driven_body")))
    : null,
];

const nextFieldId = () => ++fieldCount;
// t is a let: each draw reads the current one.
// model is a getter: every update puts a new model object in place, and a view reads the one of now (item 7).
function currentDeps(extra = {}) {
  return {
    get model() {
      return model;
    },
    el, t, guide, osGuide, field, secretInput, accountName, badge, aiText, webdriverNotice, notify, messageOf,
    dropSessionOn, api, refresh, redraw, when, refLabel, copyValue, nextFieldId, startAdd, bindListKeys, gettingStarted: (args) => buildGettingStarted({ ...args, osGuide }),
    ApiError, reachTarget, buildPasswordForm, buildKeyCheckSettings, buildComputerForm, buildRemoteSettings, buildBackupSettings, buildRestoreSettings,
    setRemote, readBackup, saveBlocked, blockedBox: () => blockedBox("look"), ...extra,
  };
}

// ---------- clipboard ----------
function clearClipboardLater(mark) {
  setTimeout(async function attempt(retry = true) {
    try {
      const now = await navigator.clipboard.readText();
      if ((await sha256(now)) !== mark) return; // something else was copied since: leave it alone
      await navigator.clipboard.writeText("");
      notify(t("clip.cleared"));
    } catch {
      if (retry && !document.hasFocus()) window.addEventListener("focus", () => attempt(false), { once: true });
      else notify(t("clip.not_cleared"), "bad");
    }
  }, CLIPBOARD_CLEAR_MS);
}

// The clipboard write starts now and takes the value when the reply arrives; Safari only allows that inside the click.
async function copyValue(id, password, conflict) {
  const revealed = api("POST", `/web/secrets/${encodeURIComponent(id)}/reveal`, { password, ...(conflict === undefined ? {} : { conflict }) }).then((r) => r.value);
  const written = typeof ClipboardItem === "undefined"
    ? revealed.then((value) => navigator.clipboard.writeText(value))
    : navigator.clipboard.write([new ClipboardItem({ "text/plain": revealed.then((v) => new Blob([v], { type: "text/plain" })) })]);
  written.catch(() => {});
  const value = await revealed; // a wrong password ends here, before the clipboard error can hide it
  try {
    await written;
  } catch {
    throw new ApiError(0, "clipboard");
  }
  clearClipboardLater(await sha256(value));
  notify(t("clip.copied"));
}

// ---------- views (their own files; this step only moves them) ----------
let keysShown; // what is looked for on the keys screen, and its order: kept while that screen is built again, gone with it
const keysView = (id, form, query) => buildKeysView(currentDeps({ selectedId: id, form, query, keysShown, keepKeysShown: (state) => { keysShown = state; } }));
const approvalsView = (pick, form) => buildApprovalsView(currentDeps({ pick, form }));
const projectsView = (id, form) => buildProjectsView(currentDeps({ selectedId: id, form }));
const auditView = (id) => buildAuditView(currentDeps({ selectedId: id }));
const settingsView = (id, form) => buildSettingsView(currentDeps({ selectedId: id, form }));
const loadAudit = async () => (await api("GET", `/web/audit?limit=${AUDIT_LIMIT}`)).items;
const actionName = (action) => (t.has(`action.${action}`) ? t(`action.${action}`) : action);

function unlockView() {
  const pw = el("input", { type: "password", autocomplete: "current-password", required: true });
  const error = el("p", { class: "error", role: "alert", hidden: true });
  const button = el("button", { type: "submit", class: "btn primary" }, t("unlock.button"));
  const form = el("form", {}, accountName(), field(t("common.password"), pw), error, button);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.hidden = true;
    button.disabled = true;
    try {
      const reply = await api("POST", "/web/session", { password: pw.value });
      session = reply.session;
      sessionStorage.setItem(SESSION_KEY, session);
      pw.value = "";
      await start(true);
    } catch (err) {
      if (dropSessionOn(err)) return;
      error.textContent = messageOf(err);
      error.hidden = false;
      pw.value = "";
      pw.focus();
    } finally {
      button.disabled = false;
    }
  });
  const opened = model.appState === "unlocked";
  const node = el("div", {}, el("h1", { tabIndex: -1 }, t("unlock.title")),
    el("p", { class: "lede" }, opened ? t("unlock.opened") : t("unlock.locked")),
    guide("unlock"), ...webdriverNotice(), form);
  return { node, update: () => {}, focus: () => pw.focus() };
}

// The setup screen is its own file, loaded only when it is needed; it gets the helpers it draws with.
async function showSetup() {
  tabs.hidden = true;
  try {
    const { buildSetupView } = await import("/assets/setup.js");
    show(buildSetupView({
      el, t, guide, osGuide, field, secretInput, webdriverNotice, api, messageOf, places: placeNames(t), printKeyCard, saveKeyCard, clearCard: clearPrintCard, onDone: finishSetup,
    }), showSetup);
  } catch {
    main.replaceChildren(el("div", { class: "notice danger", role: "alert" }, el("strong", {}, t("card.load_failed"))));
  }
}

// D147: the recovery card. With the key on it only where the key is on the screen (the setup); the blank card, with empty
// boxes, is for the screens where it is not. ui/card.js makes both in this page and takes them away after use.
const pad2 = (n) => String(n).padStart(2, "0");
const localDay = () => {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
};
const printKeyCard = (data) => printCard({ el, document, window, model: keyCardModel({ t, ...data, date: localDay() }) });
const saveKeyCard = (data) =>
  saveCardImage({ document, URL, setTimeout: (fn, ms) => window.setTimeout(fn, ms), model: keyCardModel({ t, ...data, date: localDay() }) });
const printBlankCard = () => printCard({ el, document, window, model: blankCardModel({ t }) });
// Setup logs in as its last step: the reply is a session like the unlock screen's. The vault is made even when the repository
// refused it at the last moment; then the GitHub page says why.
async function finishSetup(reply, chosen = null) {
  clearPrintCard();
  session = reply.session;
  sessionStorage.setItem(SESSION_KEY, session);
  if (reply.remote?.ok === false) {
    model = { ...model, refused: { reason: reply.remote.reason ?? "bad-answer", ...chosen } };
    history.replaceState(null, "", "#/settings/github");
  }
  await start();
}

// ---------- the backups (ui/alerts.js, ui/remote.js, ui/backup-view.js) ----------
// null: it could not be read. The app opens all the same, and the settings say so. A session error still goes up.
const readState = (path) => api("GET", path).catch((err) => {
  if (err instanceof ApiError && ["unauthorized", "locked", "no_access_key"].includes(err.code)) throw err;
  return null;
});
let backupsReadAt = 0;
let choiceShown = ""; // what the page says about the two backups: time alone can change it
async function loadBackups() {
  const [remote, backup] = await Promise.all([readState("/web/remote"), readState("/web/backup")]);
  backupsReadAt = Date.now();
  return { remote, backup };
}

// Puts a new state in place, says what changed by itself, and draws what shows it.
function takeBackups(next) {
  const before = model;
  model = { ...model, ...next };
  if (before.remote?.mode === "stopped" && next.remote?.mode === "on") notify(t("remote.resumed"));
  if (before.backup?.restorePending && next.backup && !next.backup.restorePending) {
    for (const box of document.querySelectorAll(".save-blocked")) box.remove();
    notify(t("blocked.done"));
  }
  if (model.remote?.mode !== "off") model = { ...model, refused: null };
  if (JSON.stringify([before.remote, before.backup]) === JSON.stringify([model.remote, model.backup])) return;
  drawBackupBand();
  drawSync();
  view?.update();
}
const setRemote = (remote) => {
  // The sync state on the screen was read while the check refused. That refusal is over; the next poll brings the new state.
  if (remote.mode === "on" && model.remote?.mode === "stopped" && model.sync) model = { ...model, sync: { ...model.sync, problem: null } };
  takeBackups({ remote });
};
const readBackup = async () => takeBackups({ backup: await readState("/web/backup") });

function drawBackupBand() {
  choiceShown = JSON.stringify(backupChoice(model));
  const alerts = alertsOf({ t, ...model, now: Date.now() });
  const kept = document.activeElement?.closest?.("#backup-band") ? document.activeElement.dataset.fk : null;
  backupBand.replaceChildren(...buildAlertBands({ el, t, alerts, run: runAlert }));
  backupBand.hidden = alerts.length === 0;
  if (kept) backupBand.querySelector(`[data-fk="${CSS.escape(kept)}"]`)?.focus();
}
async function runAlert(name) {
  try {
    if (name === "recover") {
      if (!(await recover())) notify(t("blocked.tried", { when: t.second(new Date().toISOString()) }), "bad");
      return;
    }
    await api("POST", "/web/backup/now", {});
    notify(t("backup.done"));
  } catch (err) {
    if (dropSessionOn(err)) return;
    notify(isRestorePending(err) ? t("blocked.idle_body") : t.has(`backup.error.${err.reason}`) ? problemText(t, { ...model.backup?.folder, lastError: err.reason }) : messageOf(err), "bad");
  }
  await readBackup().catch((err) => void dropSessionOn(err));
}

// SCR-012: true when the restore that was cut is undone (or there was none).
async function recover() {
  const { result } = await api("POST", "/web/restore/recover", {});
  if (result !== "pending") sessionStorage.setItem(RECOVERED_KEY, "1"); // takeBackups() says it
  await readBackup();
  return result !== "pending";
}
const blockedBox = (tried) => buildBlockedBox({ el, t, recover, messageOf, tried });
function saveBlocked(err) {
  if (!isRestorePending(err)) return null;
  readBackup().catch((failed) => void dropSessionOn(failed)); // the band and the chip say it too
  return blockedBox("save");
}

// ---------- the initial key check (ui/keycheck.js) ----------
function drawKeyCheckBand() {
  const band = buildKeyCheckBand({ el, t, check: model.keyCheck });
  keyCheckBand.replaceChildren(...(band ? [band] : []));
  keyCheckBand.hidden = band === null;
}

// then: what comes after the check, passed or put off (default: the keys). onSkip only before adding a key.
// afterCheck: the app address the person came with when the check opened by itself at unlock (item 8).
let afterCheck = null;
function keyCheckView({ then = () => {
  const back = afterCheck ?? "#/keys";
  afterCheck = null;
  location.hash = back;
}, onSkip } = {}) {
  const settle = (check, text) => {
    model = { ...model, keyCheck: check };
    drawKeyCheckBand();
    notify(text);
    then();
  };
  return buildKeyCheckView({
    el, t, guide, osGuide, guideAnchor: guideAnchorProps, field, api, messageOf, dropSessionOn, webdriverNotice, onSkip, printBlankCard, guideHref: guideHref(t, theme, osGuide.os()),
    check: model.keyCheck ?? { stage: "ok", dueAt: new Date().toISOString(), places: null, snoozedUntil: null },
    onPassed: (check) => settle(check, t("keycheck.passed", { date: t.day(check.dueAt) })),
    onLater: (check) => settle(check, t("keycheck.put_off")),
  });
}

// D137: past the due date adding a key is not blocked, but the check comes first every time and can be skipped.
function startAdd(openAdd) {
  if (model.keyCheck?.stage !== "overdue") return openAdd();
  const goOn = () => {
    route();
    openAdd();
  };
  show(keyCheckView({ then: goOn, onSkip: goOn }), () => startAdd(openAdd));
}

// ---------- shell ----------
// redraw: draws the same screen again in a new language (D141 C5). Where it is left out, the screen stays as it is.
// The title of the open item gets the focus (the back button when it has none): what a press on a row on a narrow screen opens.
function focusDetailTitle() {
  const title = detail.querySelector("h2, h3");
  if (title) {
    title.tabIndex = -1;
    title.focus();
  } else detail.querySelector("a.back")?.focus();
}
// place: the place in the list that was drawn before, when this is the same list again (item 7).
function show(next, redraw = null, place = null) {
  clearPrintCard(); // a card with a key in it does not stay in the page behind another screen
  view = next;
  redrawView = redraw;
  main.replaceChildren(next.node);
  const single = tabs.hidden;
  if (single) { // no menu and no detail: the one column shows at every width, whatever was open before
    document.body.dataset.pane = "single";
    document.body.removeAttribute("data-cols");
  }
  if (next.detail && !single) {
    detail.hidden = false;
    detail.replaceChildren(next.detail);
  } else if (!single) {
    detail.hidden = false;
    detail.replaceChildren(el("p", { class: "pick-note" }, t("keys.pick")));
  } else {
    detail.replaceChildren();
    detail.hidden = true;
  }
  if (next.focus) next.focus();
  else if (!place) main.querySelector("h1")?.focus();
  else if (!detail.hidden && main.offsetParent === null) focusDetailTitle(); // a narrow screen: the open item covers the list
  else if (!restorePlace(main, place, document)) main.querySelector("h1")?.focus({ preventScroll: true });
  reachTarget();
}

function showUnlock() {
  shownName = null;
  keysShown = undefined;
  tabs.hidden = true;
  show(unlockView(), showUnlock);
}

// Help without a session covers the screen for a while and gives it back as it was (C3).
function showHelpOver(open) {
  const back = view?.node.classList.contains("help") ? null : view;
  const backRedraw = redrawView;
  const draw = () => show(buildHelpView({ el, t, theme, guide, osGuide, guideAnchor: guideAnchorProps, open, onClose: back ? () => show(back, backRedraw) : undefined }), draw);
  draw();
}

function currentRoute() {
  const route = parseRoute(location.hash, HELP_TOPIC_IDS);
  if (route.legacy) history.replaceState(null, "", itemHash("approvals", route.id));
  return { name: route.name, pick: route.id, id: route.id, form: route.form, query: route.query };
}

function narrow() {
  return window.matchMedia("(max-width: 767px)").matches;
}

function applyPane(route) {
  const single = route.name === "keycheck" || tabs.hidden;
  const pane = paneFor({ name: route.name, id: route.id, form: route.form });
  document.body.dataset.pane = single ? "single" : pane;
  detail.hidden = single;
  if (single) document.body.removeAttribute("data-cols");
  else document.body.dataset.cols = narrow() ? "1" : window.matchMedia("(max-width: 1199px)").matches ? "2" : "3";
  // --bar-h follows the bar's real height (two or three rows below 768). The stored value is dropped before measuring:
  // the wide bar is var(--bar-h) high, so keeping the narrow value would hold the wide bar at that height.
  const bar = document.querySelector(".kr-bar");
  document.documentElement.style.removeProperty("--bar-h");
  if (bar) document.documentElement.style.setProperty("--bar-h", `${bar.getBoundingClientRect().height}px`);
}

function drawTabs() {
  const active = currentRoute().name;
  const n = model.approvals.length;
  tabs.replaceChildren(...VIEWS.map((name) =>
    el("a", { href: `#/${name}`, "aria-current": name === active ? "page" : false }, t(`view.${name}`),
      name === "approvals" && n > 0 ? el("span", { class: "count", "aria-label": t("nav.count", { n: t.number(n) }) }, t.number(n)) : null)));
  tabs.hidden = false;
  helpButton.hidden = true; // the help tab is there now
  document.title = n > 0 ? `(${n}) keyref` : "keyref";
}

// D150: beside the chip, a link to the place of the problem it shows; no link while all is well.
function drawSyncGuide(s) {
  const place = s.problem ? `sync.${s.problem}` : null;
  syncGuide.hidden = place === null || !Object.hasOwn(GUIDE_PLACES, place);
  if (syncGuide.hidden) return;
  syncGuide.textContent = t("guide.see", { what: t(`guide.of.${place}`) });
  syncGuide.setAttribute("data-guide", place);
  syncGuide.href = placeAddress(place);
}
function drawSync() {
  const s = model.sync;
  syncChip.hidden = s === null;
  if (s === null) {
    syncGuide.hidden = true;
    return;
  }
  const own = chipOf({ t, ...model });
  if (own) {
    syncGuide.hidden = true;
    syncChip.className = `chip ${own.kind}`;
    syncChip.title = "";
    syncChip.replaceChildren(el("span", { class: "dot", "aria-hidden": "true" }), el("span", { class: "chip-text" }, own.text));
    syncChip.setAttribute("aria-label", t("chip.open", { text: own.text }));
    return;
  }
  drawSyncGuide(s);
  const problem = s.problem && t.has(`sync.problem.${s.problem}`) ? t(`sync.problem.${s.problem}`) : s.problem;
  const text = s.problem ? t("sync.problem", { problem }) : s.status === "synced" ? t("sync.synced", { when: when(s.lastSyncedAt) }) : t("sync.pending");
  syncChip.className = `chip ${s.problem ? "problem" : s.status}`;
  syncChip.replaceChildren(el("span", { class: "dot", "aria-hidden": "true" }), el("span", { class: "chip-text" }, text));
  const help = s.problem && t.has(`sync.help.${s.problem}`) ? t(`sync.help.${s.problem}`) : "";
  syncChip.title = help;
  syncChip.setAttribute("aria-label", t("sync.label", { text, help }).replace("  ", " "));
}

let shownName = null; // the list that main shows: a press on a row in it keeps its place (item 7)
let listTop = 0; // how far that list was scrolled when it was last on show; a narrow screen hides it while an item is open
let shownHash = null; // the address the drawn view belongs to; a typed panel keeps it until its question is answered
let openerFk = null; // the data-fk of the button last pressed: a panel it opened gives the focus back to it (13)
document.addEventListener("click", (event) => {
  const pressed = event.target.closest?.("[data-fk]");
  if (pressed) openerFk = pressed.dataset.fk;
}, true);

// After a panel closes (cancel, Esc, close, done), the focus goes back to what opened it: the link to that panel's address,
// else the pressed button (add has no address link), else the chosen row of the list. Only when none is drawn does it stay on the heading.
function focusOpener(panelHash) {
  const shown = (node) => node && node.isConnected && node.getClientRects().length > 0;
  const byFk = openerFk ? [...document.querySelectorAll(`[data-fk="${CSS.escape(openerFk)}"]`)].find(shown) : null;
  const byHref = [...document.querySelectorAll("#main a[href], #detail a[href]")].find((a) => a.getAttribute("href") === panelHash && shown(a));
  const row = document.querySelector('#main [aria-selected="true"]');
  const to = byHref ?? byFk ?? row?.querySelector("a, button") ?? null;
  to?.focus();
}

function route() {
  if (session === null) return;
  const before = shownHash;
  shownHash = location.hash;
  const r = currentRoute();
  drawTabs();
  applyPane(r);
  const builders = {
    keys: () => keysView(r.id, r.form, r.query), approvals: () => approvalsView(r.id, r.form), projects: () => projectsView(r.id, r.form), audit: () => auditView(r.id),
    settings: () => settingsView(r.id, r.form), keycheck: () => keyCheckView(),
    help: () => {
      const topics = helpTopics(t);
      const open = topics.some((topic) => topic.id === r.id) ? r.id : "ai";
      const list = el("ul", { class: "rows", role: "listbox", "aria-label": t("view.help") },
        ...topics.map((topic) => el("li", { id: `help-${topic.id}`, role: "option", "aria-selected": topic.id === open ? "true" : "false", tabIndex: -1 },
          el("a", { href: `#/help/${topic.id}`, class: "rowbtn" }, el("span", { class: "t" }, topic.title)))));
      bindListKeys(list, (line) => line.querySelector("a")?.click());
      const built = buildHelpView({ el, t, theme, guide, osGuide, guideAnchor: guideAnchorProps, open });
      const topic = built.node.querySelector(`#help-${open}`) ?? el("p", { class: "pick-note" }, t("help.pick"));
      return { node: el("div", {}, el("h1", { tabIndex: -1 }, t("view.help")), list), detail: topic, update: () => {} };
    },
  };
  const built = builders[r.name]();
  const listHref = `#/${r.name === "keycheck" ? "keys" : r.name}`;
  if (built.detail?.prepend) built.detail.prepend(el("a", { href: r.form ? cancelHash(r) : listHref, class: "btn back" }, t("shell.back")));
  if (built.node?.prepend) built.node.prepend(el("button", { type: "button", class: "btn menu-back", on: { click: () => { document.body.dataset.pane = "menu"; } } }, t("shell.menu")));
  // The same list again (a row was pressed, or the person comes back from the open item): its place in it stays (item 7).
  const place = shownName === r.name && !tabs.hidden ? listPlace(main, document.activeElement, listTop) : null;
  if (shownName !== r.name) listTop = 0;
  if (r.name !== "keys") keysShown = undefined;
  shownName = r.name;
  show(built, route, place);
  if (before && before !== location.hash && parseRoute(before, HELP_TOPIC_IDS).form && !r.form) focusOpener(before);
}

// ---------- search (ui/search.js): picking a result goes to its place ----------
let target = null; // the id of the row a search result points at, until it is drawn
let search = null;

// "/" opens the search from anywhere but a box being typed in or a right-column panel (D141 C6).
function slashOpensSearch(event) {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.closest?.("input, textarea, select, [contenteditable]") || document.querySelector("form.panel")) return;
  event.preventDefault();
  search?.focus();
}

// A panel with a typed value or password asks inside itself before the address changes. Lock does not ask: it clears and locks.
function openPanel() {
  return document.querySelector("#detail form.panel");
}

function guardLeave(go) {
  const form = openPanel();
  if (form && dirtyFields(form).length > 0) return confirmLeave({ el, t, form, go });
  go();
}

function reachTarget() {
  const found = target && document.getElementById(target);
  if (!found) return;
  target = null;
  found.classList.add("found");
  found.scrollIntoView({ block: "center" });
  found.focus();
}

function goTo(hash, id = null) {
  target = id;
  if (session === null) return showHelpOver(hash.split("/")[2]); // only help is searched without a session
  guardLeave(() => {
    if (location.hash === hash) route();
    else location.hash = hash;
  });
}

// What the search goes through: names and words only, never a value. The log is fetched when the search opens.
async function searchItems() {
  const topics = helpTopics(t).map((topic) => ({ group: t("view.help"), label: topic.title, words: topic.lines.join(" "), go: () => goTo(`#/help/${topic.id}`) }));
  if (session === null) return { items: topics, note: t("search.locked") };
  const names = new Map(model.projects.map((p) => [p.id, p.name]));
  const keys = model.secrets.map((s) => ({
    group: t("view.keys"), label: refLabel(s.ref), words: [s.ref, s.service, s.name, s.description, s.envName ?? ""].join(" "), go: () => {
      keysShown = undefined; // the row it points at is there whatever the keys screen was narrowed to
      goTo(itemHash("keys", s.id), `key-${s.id}`);
    },
  }));
  const projects = model.projects.map((p) => ({ group: t("view.projects"), label: p.name, words: [p.root ?? "", ...p.grants].join(" "), go: () => goTo(itemHash("projects", p.id), `project-${p.id}`) }));
  const entries = await loadAudit().catch(() => []);
  const auditKeyOf = auditKeys(entries);
  const audit = entries.map((e, i) => ({
    group: t("view.audit"), label: `${actionName(e.action)} · ${when(e.at)}`,
    words: [e.ref ? refLabel(e.ref) : "", e.projectId ? (names.get(e.projectId) ?? "") : "", e.deviceName ?? "", e.deviceId].join(" "), go: () => goTo(itemHash("audit", auditKeyOf[i]), auditId(auditKeyOf[i])),
  }));
  return { items: [...keys, ...projects, ...audit, ...topics], note: null };
}

// ---------- language and theme (D141 C4, C5): kept in this browser only ----------
function applyTheme(choice) {
  theme = choice;
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
}

// D150: the always-visible link in the top bar, in this screen's language and theme.
function drawGuideLink() {
  guideButton.textContent = t("shell.guide");
  guideButton.href = placeAddress("top");
}
function drawShell() {
  document.documentElement.lang = t.lang;
  document.getElementById("skip").textContent = t("shell.skip");
  document.getElementById("brand-sub").textContent = t("shell.brand");
  document.getElementById("lang-label").textContent = t("shell.lang");
  document.getElementById("theme-label").textContent = t("shell.theme");
  for (const button of themeGroup.querySelectorAll("button")) button.textContent = t(`theme.${button.dataset.value}`);
  press(langGroup, t.lang);
  press(themeGroup, theme);
  lockButton.textContent = t("shell.lock");
  helpButton.textContent = t("shell.help");
  drawGuideLink();
  tabs.setAttribute("aria-label", t("shell.nav"));
  main.setAttribute("aria-label", t("shell.list"));
  detail.setAttribute("aria-label", t("shell.detail"));
  search = buildSearch({ el, t, items: searchItems });
  searchSlot.replaceChildren(search.node);
}

function setLanguage(lang) {
  t = makeText(DICTS[OWN_OS][lang], lang);
  drawShell();
  if (session !== null) {
    drawTabs();
    drawSync();
    drawBackupBand();
    drawKeyCheckBand();
  }
  if (view?.busy?.()) return notify(t("shell.lang_later"));
  const kept = document.activeElement;
  redrawView?.();
  if (kept?.isConnected) kept.focus(); // the select that changed it keeps the focus
}

async function load() {
  const [secrets, approvals, projects, sync, keyCheck] = await Promise.all([
    api("GET", "/web/secrets"), api("GET", "/web/approvals"), api("GET", "/web/projects"), api("GET", "/web/sync"), api("GET", "/web/keycheck"),
  ]);
  return { secrets: secrets.items, approvals: approvals.items, projects: projects.items, sync, keyCheck: keyCheck.check };
}

// Draws again only what changed, so a list the user is reading or a field they are typing in stays as it is.
async function refresh() {
  const next = await load();
  // the first upload after a change, a stop, a repair: the sync state moves with them
  if (Date.now() - backupsReadAt > BACKUPS_MS || JSON.stringify(next.sync) !== JSON.stringify(model.sync)) takeBackups(await loadBackups());
  const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(model[k]));
  const more = next.approvals.length > model.approvals.length;
  const countChanged = next.approvals.length !== model.approvals.length;
  model = { ...model, ...next };
  const aged = JSON.stringify(backupChoice(model)) !== choiceShown;
  if (changed.length === 0 && !aged) return;
  if (aged) drawBackupBand();
  drawSync();
  if (changed.includes("keyCheck")) drawKeyCheckBand();
  if (countChanged) drawTabs();
  // A panel holds a password or a value: each view keeps its own open panel and draws only the list around it (10.7).
  view?.update();
  if (more) notify(t("approvals.new"));
}

// The app does not answer: what was true a minute ago is not known to be true now, so the page does not say "done" any longer.
function refreshFailed(err) {
  if (dropSessionOn(err) || Date.now() - backupsReadAt < 2 * BACKUPS_MS) return;
  takeBackups({ remote: null, backup: null });
}
// fromUnlock: right after the password was typed (D135 A4): a check that is due comes first, but never in place of an
// approval link the person came to answer.
async function start(fromUnlock = false) {
  try {
    const [items, backups] = await Promise.all([load(), loadBackups()]);
    model = { ...model, appState: "unlocked", ...items, ...backups };
  } catch (err) {
    if (!dropSessionOn(err)) notify(messageOf(err), "bad");
    return;
  }
  lockButton.hidden = false;
  drawSync();
  drawBackupBand();
  drawKeyCheckBand();
  if (model.backup?.recovered === "undone" && !sessionStorage.getItem(RECOVERED_KEY)) {
    sessionStorage.setItem(RECOVERED_KEY, "1");
    notify(t("restore.cut"));
  }
  const wanted = location.hash;
  if (fromUnlock && opensByItself(model.keyCheck) && !APPROVAL_HASH_RE.test(wanted)) {
    afterCheck = APP_HASH_RE.test(wanted) && wanted !== "#/keycheck" ? wanted : null; // only an address of this app comes back
    history.replaceState(null, "", "#/keycheck");
  }
  shownName = null; // a list drawn before the lock is not this one
  route();
  clearInterval(timer);
  timer = setInterval(() => {
    if (!document.hidden) refresh().catch(refreshFailed);
  }, POLL_MS);
}

// A tab that was hidden skipped its updates; it is brought up to date when it is shown again, not five seconds later.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && session !== null && model.appState === "unlocked") refresh().catch(refreshFailed);
});

async function boot() {
  applyTheme(theme);
  setLanguage(pickLang(localStorage.getItem(LANG_KEY), navigator.languages ?? [navigator.language]));
  document.getElementById("skip").addEventListener("click", (event) => {
    event.preventDefault();
    main.focus();
  });
  // D150: a guide link drawn before the theme or language changed is made current when it is used. Drawing the screen
  // again instead could lose a key that is on it.
  const freshGuide = (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[data-guide]") : null;
    if (link) link.href = placeAddress(link.getAttribute("data-guide"));
  };
  for (const name of ["click", "auxclick", "contextmenu"]) document.addEventListener(name, freshGuide, true);
  // The two links of the page frame open the one guide window like every other guide link (ui/guide-links.js).
  for (const link of [guideButton, syncGuide]) link.addEventListener("click", (event) => guideLinkClick(event));
  lockButton.addEventListener("click", async () => {
    for (const box of dirtyFields(openPanel())) box.value = "";
    try {
      await api("POST", "/web/lock", {});
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "unauthorized")) return notify(messageOf(err), "bad");
    }
    endSession();
    showUnlock();
    notify(t("lock.done"));
  });
  // C3: help is open before setup and while locked too. With no session it covers the screen for a while and gives it back
  // as it was, so a setup half done (the key on the screen) is not lost.
  helpButton.addEventListener("click", () => {
    if (session !== null) return void (location.hash = "#/help");
    showHelpOver();
  });
  document.addEventListener("keydown", slashOpensSearch);
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href^='#/']");
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const form = openPanel();
    // the open menu item again: the address does not change, so the list is shown from here
    if (link.getAttribute("href") === location.hash) return void (session !== null && applyPane(currentRoute()));
    if (!form || dirtyFields(form).length === 0) return;
    event.preventDefault();
    confirmLeave({ el, t, form, go: () => { location.hash = link.getAttribute("href"); } });
  });
  langGroup.addEventListener("click", (event) => {
    const value = event.target.closest?.("button")?.dataset.value;
    if (!LANGS.includes(value)) return;
    press(langGroup, value);
    localStorage.setItem(LANG_KEY, value);
    setLanguage(value);
  });
  themeGroup.addEventListener("click", (event) => {
    const value = event.target.closest?.("button")?.dataset.value;
    if (!value) return;
    const choice = pickTheme(value);
    press(themeGroup, choice);
    localStorage.setItem(THEME_KEY, choice);
    applyTheme(choice);
    drawGuideLink();
    if (view?.node.classList.contains("help")) redrawView?.(); // the guide link carries the theme
  });
  syncChip.addEventListener("click", async () => {
    const own = chipOf({ t, ...model });
    if (own) return goTo(own.href);
    try {
      model = { ...model, sync: await api("POST", "/web/sync", {}) };
      drawSync();
      notify(model.sync.problem ? t("sync.failed") : t("sync.done"));
      takeBackups(await loadBackups()); // the check of the repository before it may have stopped the upload
    } catch (err) {
      if (!dropSessionOn(err)) notify(messageOf(err), "bad");
    }
  });
  // A row, the back button or a typed address change the address without a link: a panel with typed input asks first.
  window.addEventListener("hashchange", () => {
    if (session === null) return;
    const form = openPanel();
    if (form && dirtyFields(form).length > 0 && shownHash !== null && location.hash !== shownHash) {
      const wanted = location.hash;
      history.replaceState(null, "", shownHash);
      confirmLeave({ el, t, form, go: () => { location.hash = wanted; } });
      return;
    }
    route();
  });
  // A press on a menu item reads the state once, at once: the list was last read up to five seconds ago. refresh() draws only
  // what changed, so a field being typed in stays as it is.
  tabs.addEventListener("click", (event) => {
    if (!event.target.closest("a") || session === null || model.appState !== "unlocked") return;
    refresh().catch((err) => void dropSessionOn(err));
  });
  main.addEventListener("scroll", () => {
    if (main.offsetParent !== null) listTop = main.scrollTop;
  }, { passive: true });
  window.addEventListener("resize", () => {
    if (session !== null) applyPane(currentRoute());
  });
  const exchange = await takeCodeFromAddress();
  if (accessKey === null) return showNoAccess(exchange);
  let state;
  try {
    state = await api("GET", "/web/state");
  } catch (err) {
    if (dropSessionOn(err)) return;
    main.replaceChildren(el("div", { class: "notice danger", role: "alert" }, el("strong", {}, messageOf(err))));
    return;
  }
  if (state.state === "setup-required") {
    model = { ...model, appState: state.state };
    return showSetup();
  }
  if (state.state !== "unlocked") endSession(); // a session kept from before the lock is dead
  model = { ...model, appState: state.state };
  if (session === null) return showUnlock();
  await start();
}

void boot();
