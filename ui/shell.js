// The three-column shell: the menu, the list, the detail, and the address that picks an item or a panel.
// app.js owns the session and hands over el, t and the current model.

export const VIEWS = ["keys", "approvals", "projects", "audit", "settings", "help"];
const SETTINGS = ["keycheck", "github", "backup", "restore", "password", "computer"];
const SETTINGS_FORMS = { github: ["change", "off"], backup: ["folder", "off"] };
const KEY_FORMS = ["copy", "edit", "delete", "conflict"];

// #/keys, #/keys/new, #/keys/<id>, #/keys/<id>/copy|edit|delete|conflict,
// #/approvals, #/approvals/deny-all, #/approvals/<id>, #/approvals/<id>/approve|deny,
// #/projects/<id>, #/projects/<id>/revoke, #/audit/<id>, #/settings/<id>, #/settings/github/change|off,
// #/settings/backup/folder|off, #/help/<id>.
// The old #/approve/<id> opens that approval and the address is replaced.
// N2: a typed or pasted address can hold a broken %-escape; that opens the list of its menu instead of throwing URIError.
const decoded = (part) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
};
export function parseRoute(hash, helpIds = []) {
  const bareHash = hash.split("?")[0];
  if (bareHash.startsWith("#/approve/")) return { name: "approvals", id: bareHash.slice("#/approve/".length), legacy: true, form: null, query: "" };
  const help = /^#\/help\/([a-z-]+)$/.exec(bareHash);
  if (help && helpIds.includes(help[1])) return { name: "help", id: help[1], form: null, query: "" };
  const settings = /^#\/settings\/([a-z]+)(?:\/([a-z]+))?$/.exec(bareHash);
  if (settings && SETTINGS.includes(settings[1])) return { name: "settings", id: settings[1], form: SETTINGS_FORMS[settings[1]]?.includes(settings[2]) ? settings[2] : null, query: "" };
  if (bareHash === "#/keys/new") return { name: "keys", id: null, form: "new", query: "" };
  if (bareHash === "#/approvals/deny-all") return { name: "approvals", id: null, form: "deny-all", query: "" };
  const formed = /^#\/(keys|approvals|projects)\/([^/?]+)\/(copy|edit|delete|conflict|approve|deny|revoke)$/.exec(bareHash);
  if (formed) {
    const id = decoded(formed[2]);
    if (id === null) return { name: formed[1], id: null, form: null, query: "" };
    const query = new URLSearchParams(hash.split("?")[1] ?? "").get("conflict") ?? "";
    return { name: formed[1], id, form: formed[3], query };
  }
  const item = /^#\/(keys|approvals|projects|audit)\/([^/?]+)/.exec(bareHash);
  if (item) return { name: item[1], id: decoded(item[2]), form: null, query: "" };
  const bare = /^#\/(keys|approvals|projects|audit|settings|keycheck|help)$/.exec(bareHash);
  if (bare?.[1] === "keycheck") return { name: "keycheck", id: null, form: null, query: "" };
  return { name: bare ? bare[1] : "keys", id: null, form: null, query: "" };
}

// A panel address, or the item it belongs to. #/keys/new cancels to #/keys. #/approvals/deny-all cancels to #/approvals.
export function panelHash(name, id, form, query = "") {
  if (name === "keys" && form === "new") return "#/keys/new";
  if (name === "approvals" && form === "deny-all") return "#/approvals/deny-all";
  if (!id) return `#/${name}`;
  if (!form) return itemHash(name, id);
  if (name === "settings") return `${itemHash(name, id)}/${form}`;
  const extra = form === "copy" && query !== "" ? `?conflict=${encodeURIComponent(query)}` : "";
  return `#/${name}/${encodeURIComponent(id)}/${form}${extra}`;
}

export function cancelHash(route) {
  if (route.form === "new" || route.form === "deny-all" || !route.id) return `#/${route.name}`;
  return itemHash(route.name, route.id);
}

export function itemHash(name, id) {
  if (name === "help") return `#/help/${id ?? "ai"}`;
  if (name === "settings") return id ? `#/settings/${id}` : "#/settings";
  if (!id) return `#/${name}`;
  return `#/${name}/${encodeURIComponent(id)}`;
}

export function paneFor(route) {
  if (route.name === "keycheck") return "list";
  return route.id || route.form ? "detail" : "list";
}

// One panel in the right column. There is no dialog. Esc and cancel both close it at once: the password and a typed key value
// are emptied, and a field that started filled (edit) goes back to how it started, so leaving finds nothing unsaved (11).
// instead: links in place of the cancel button. focusFirst: what gets the focus when it is not the first box. saveBlocked(err): the
// box for "nothing can be saved now" (design SCR-012), or null; then everything typed stays, the password too.
export function buildPanel({ el, t, title, intro = [], fields = [], confirm, danger = false, askPassword = true, field, accountName, nextFieldId, onCancel, onSubmit, onError, messageOf, instead = null, focusFirst = null, saveBlocked = null }) {
  const titleId = `panel${nextFieldId()}`;
  const errorBox = el("p", { class: "error", role: "alert", hidden: true });
  const pw = el("input", { type: "password", autocomplete: "current-password", required: askPassword });
  const submit = el("button", { type: "submit", class: danger ? "btn danger" : "btn primary" }, confirm);
  const boxesOf = (node) => {
    if (!node) return [];
    const own = node.tagName === "INPUT" || node.tagName === "TEXTAREA" || node.tag === "input" || node.tag === "textarea" ? [node] : [];
    const kids = node.querySelectorAll ? [...node.querySelectorAll("input, textarea")] : [];
    return [...own, ...kids];
  };
  const typed = () => [pw, ...[...intro, ...fields].flatMap(boxesOf)];
  for (const box of typed()) startValue.set(box, box.value); // a field that starts filled (edit) is not unsaved input
  const clearTyped = () => {
    for (const box of typed()) {
      if (box.type === "radio") continue;
      if (box.type === "checkbox") box.checked = false; // a ticked box would be asked about as unsaved
      else box.value = box === pw ? "" : startValue.get(box) ?? "";
    }
  };
  const cancel = el("button", { type: "button", class: "btn", on: { click: () => { clearTyped(); onCancel(); } } }, t("common.cancel"));
  const blockedSlot = el("div", {});
  const form = el("form", { class: "panel", "aria-labelledby": titleId },
    el("h2", { id: titleId }, title), blockedSlot, accountName?.() ?? null, ...intro, ...fields,
    askPassword ? field(t("common.password_check"), pw) : null, errorBox,
    el("div", { class: "panel-actions" }, instead ?? cancel, submit));
  const fail = (err) => {
    if (onError?.(err)) return;
    const blocked = saveBlocked?.(err) ?? null;
    if (blocked) {
      blockedSlot.replaceChildren(blocked);
      return blocked.focus();
    }
    errorBox.textContent = messageOf(err);
    errorBox.hidden = false;
    if (askPassword) {
      pw.value = "";
      pw.focus();
    }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    blockedSlot.replaceChildren();
    submit.disabled = true;
    // while it is sent the typed input is not "unsaved": the panel may move on by itself when it is done
    form.dataset.sending = "true";
    // run starts inside the click or Enter that sent the form, so the clipboard still counts it as the user's action
    Promise.resolve(onSubmit(pw.value)).then((done) => {
      pw.value = "";
      form.dataset.sent = "true"; // done: the address the panel moves to next is not asked about
      if (done?.result) showResult(done.result);
    }, fail).finally(() => {
      delete form.dataset.sending;
      submit.disabled = false;
    });
  });
  form.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    clearTyped();
    onCancel();
  });
  const showResult = (node) => {
    const close = el("button", { type: "button", class: "btn primary", on: { click: onCancel } }, t("common.close"));
    form.replaceChildren(el("h2", { id: titleId }, title), node, el("div", { class: "panel-actions" }, close));
    (node.querySelector("button") ?? close).focus();
  };
  queueMicrotask(() => (focusFirst ? focusFirst() : form.querySelector("input:not([hidden]), textarea")?.focus()));
  return { form, submit, clearTyped, showResult };
}

// A typed value or password that would be lost. The question stays in the panel; the window is not asked.
const startValue = new WeakMap();
export function dirtyFields(root) {
  if (root?.dataset?.sending || root?.dataset?.sent) return [];
  return [...(root?.querySelectorAll?.("input, textarea") ?? [])].filter((box) => {
    if (box.hidden || box.type === "hidden" || box.type === "radio" || box.readOnly) return false;
    return box.type === "checkbox" ? box.checked : box.value !== (startValue.get(box) ?? "");
  });
}

export function confirmLeave({ el, t, form, go }) {
  if (form.querySelector(".stay")) return;
  const stay = el("div", { class: "stay", role: "alert" },
    el("p", {}, t("panel.unsaved")),
    el("div", { class: "panel-actions" },
      el("button", { type: "button", class: "btn", on: { click: () => stay.remove() } }, t("panel.stay")),
      el("button", { type: "button", class: "btn danger", on: { click: () => { for (const box of dirtyFields(form)) box.type === "checkbox" ? (box.checked = false) : (box.value = startValue.get(box) ?? ""); go(); } } }, t("panel.discard"))));
  form.append(stay);
  stay.querySelector("button")?.focus();
}

/** @param {{ el: Function, t: Function, active: string, count: number }} deps */
export function buildMenu({ el, t, active, count }) {
  return el("nav", { class: "menu col", id: "tabs", "aria-label": t("shell.nav"), hidden: true },
    ...VIEWS.map((name) => el("a", { href: `#/${name}`, "aria-current": name === active ? "page" : false }, t(`view.${name}`),
      name === "approvals" && count > 0 ? el("span", { class: "count", "aria-label": t("nav.count", { n: t.number(count) }) }, t.number(count)) : null)));
}

/** Text with `commands` in it, as nodes. */
export const withCode = (el, text) => text.split("`").map((part, i) => (i % 2 === 1 ? el("code", {}, part) : part)).filter((part) => part !== "");

// A row that can be picked: an option of a list, or a row of the table of keys. The head of the table has no aria-selected.
const ROW = "[aria-selected]";
const OPEN_ROW = '[aria-selected="true"]';

// Arrow keys move only while focus is in that list. Enter picks the row.
export function bindListKeys(list, onPick) {
  list.addEventListener("keydown", (event) => {
    const rows = [...list.querySelectorAll(ROW)];
    const at = rows.indexOf(document.activeElement?.closest?.(ROW) ?? document.activeElement);
    if (at < 0 && event.key !== "Home" && event.key !== "End") return;
    const go = (index) => {
      event.preventDefault();
      const row = rows[Math.max(0, Math.min(rows.length - 1, index))];
      (row?.querySelector("button, a") ?? row)?.focus();
    };
    if (event.key === "ArrowDown") go(at < 0 ? 0 : at + 1);
    else if (event.key === "ArrowUp") go(at < 0 ? rows.length - 1 : at - 1);
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(rows.length - 1);
    else if (event.key === "Enter" && at >= 0) {
      event.preventDefault();
      onPick(rows[at]);
    }
  });
}

// Item 7: a press on a row builds the list again. Its place is kept: how far it was scrolled, and the row that had the focus (or was
// open) gets the focus back, so the list does not jump to the top and the focus does not go to the heading.
export function listPlace(main, active, top) {
  const row = active?.closest?.(ROW) ?? main.querySelector(OPEN_ROW);
  return { top, rowId: row?.id || null };
}
// On the list that was just built. The open row, else the row of the place, gets the focus; false when there is none.
export function restorePlace(main, place, doc) {
  main.scrollTop = place.top;
  const row = main.querySelector(OPEN_ROW) ?? (place.rowId ? doc.getElementById(place.rowId) : null);
  const target = row?.querySelector?.("button, a") ?? row;
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}

export { KEY_FORMS, SETTINGS };
