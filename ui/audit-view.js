// The recent log. app.js hands over the helpers. Values are not in the log and are not drawn.
export const AUDIT_LIMIT = 200;
// An entry's key is its time, action and how many entries with the same time and action come before it, so two uses in
// the same millisecond are two rows, and a newer entry at the top does not change the key of the ones below.
export function auditKeys(items) {
  const seen = new Map();
  return items.map((e) => {
    const base = `${e.at}-${e.action}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}-${n}`;
  });
}
const { deviceLine } = await import(`./device-label.js${new URL(import.meta.url).search}`);
const RELOAD_MS = 5000; // as often as app.js reads the rest; its refresh() does not see a new entry when nothing else changed
export const auditId = (key) => `audit-${key}`;
// What the last visit loaded (R3). A press on a row builds the view again; the list is drawn from this at once, so the place in it
// (scroll, focus) can be put back, and the answer redraws only what differs. The locked screen forgets it (forgetAudit).
let lastItems = null;
export const forgetAudit = () => {
  lastItems = null;
};

// Rows added above the ones being read push them down. This notes the rows in view and gives back what scrolls the first one
// that is still there to where it was. At the very top nothing is held, so a new entry is seen.
function holdPlace(list) {
  const pane = list.closest?.("main");
  if (!pane || pane.scrollTop === 0) return () => {};
  const topOf = (node) => node.getBoundingClientRect().top;
  const edge = topOf(pane);
  const seen = [...list.children].filter((row) => row.getBoundingClientRect().bottom > edge).map((row) => ({ id: row.id, top: topOf(row) }));
  return () => {
    const kept = seen.find((row) => document.getElementById(row.id));
    if (kept) pane.scrollTop += topOf(document.getElementById(kept.id)) - kept.top;
  };
}

export function buildAuditView(deps) {
  const { el, t, model, api, dropSessionOn, notify, messageOf, when, refLabel, reachTarget, selectedId = null, bindListKeys } = deps;
  const at = t.second ?? when;
  const actionName = (action) => (t.has(`action.${action}`) ? t(`action.${action}`) : action);
  const list = el("ul", { class: "rows", role: "listbox", "aria-label": t("view.audit") });
  const empty = el("div", { class: "empty", hidden: true }, t("audit.empty"));
  // The slot is the one app.js puts the back button of a narrow screen in; the facts go in the body, so that stays.
  const detailBody = el("div");
  const detailSlot = el("div", {}, detailBody);
  let drawn = null;
  let drawnPick = null; // the entry the detail shows: it is drawn once, so what is being read there stays
  const draw = (items) => {
    const same = drawn === JSON.stringify(items);
    drawn = JSON.stringify(items);
    if (!same) {
      const names = new Map(model.projects.map((p) => [p.id, p.name]));
      const keys = auditKeys(items);
      const line = (e, index) => el("li", { id: auditId(keys[index]), role: "option", "aria-selected": keys[index] === selectedId ? "true" : "false", tabIndex: -1,
        on: { click: () => { location.hash = `#/audit/${encodeURIComponent(keys[index])}`; } } },
        el("button", { type: "button", class: "rowbtn" },
          el("span", { class: "t" }, `${at(e.at)} · ${actionName(e.action)}`),
          el("span", { class: "s" }, e.ref ? refLabel(e.ref) : "—"),
          el("span", { class: "s" }, deviceLine(el, t, e))));
      const focusedRow = globalThis.document?.activeElement?.closest?.('[role="option"]')?.id ?? null;
      const putBack = holdPlace(list);
      list.replaceChildren(...items.map(line));
      putBack();
      if (focusedRow) globalThis.document.getElementById(focusedRow)?.querySelector?.("button")?.focus({ preventScroll: true });
      const pickedAt = keys.indexOf(selectedId);
      const picked = pickedAt < 0 ? null : items[pickedAt];
      if (drawnPick === null) detailBody.replaceChildren(...(picked ? [el("h2", {}, `${at(picked.at)} · ${actionName(picked.action)}`), el("dl", { class: "facts" },
        el("dt", {}, t("audit.col_at")), el("dd", {}, at(picked.at)),
        el("dt", {}, t("audit.col_action")), el("dd", {}, actionName(picked.action),
          picked.action === "resolve" ? el("p", { class: "hint" }, t("audit.resolve_note")) : null),
        el("dt", {}, t("audit.col_ref")), el("dd", {}, picked.ref ? refLabel(picked.ref) : "—"),
        el("dt", {}, t("audit.col_project")), el("dd", {}, picked.projectId ? (names.get(picked.projectId) ?? t("audit.deleted_project")) : "—"),
        el("dt", {}, t("audit.col_device")), el("dd", {}, deviceLine(el, t, picked)))] : [el("p", { class: "pick-note" }, t("audit.pick"))]));
      drawnPick ??= picked;
    }
    empty.hidden = items.length > 0;
  };
  // An open entry covers the list on a narrow screen: its place cannot be measured then, so the list waits until it shows again.
  const covered = () => drawn !== null && (selectedId === null || drawnPick !== null) && list.getClientRects?.().length === 0;
  const load = async () => {
    const { items } = await api("GET", `/web/audit?limit=${AUDIT_LIMIT}`);
    if (node.isConnected === false || covered()) return; // another screen took over (a locked one keeps no record)
    lastItems = items;
    draw(items);
  };
  const reload = () => load().catch((err) => void dropSessionOn(err)); // quiet, like the polling of app.js
  const node = el("div", {}, el("h1", { tabIndex: -1 }, t("view.audit")),
    el("p", { class: "lede" }, t("audit.lede", { n: t.number(AUDIT_LIMIT) })), list, empty);
  bindListKeys?.(list, (row) => row.click());
  if (lastItems !== null) draw(lastItems);
  load().then(reachTarget).catch((err) => dropSessionOn(err) || notify(messageOf(err), "bad"));
  const timer = setInterval(() => {
    if (!node.isConnected) clearInterval(timer);
    else if (!document.hidden) reload();
  }, RELOAD_MS);
  return { node, detail: detailSlot, update: reload };
}
