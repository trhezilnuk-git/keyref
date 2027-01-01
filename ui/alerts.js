// keyref: what is wrong with the backups, above every screen (design 5.7, SCR-009 and SCR-012). A band has no close button: it
// goes when its cause is gone. Pure words and nodes; app.js reads the states and does what the buttons ask.
const { whyStopped } = await import(`./remote.js${new URL(import.meta.url).search}`);
const { problemText } = await import(`./backup-view.js${new URL(import.meta.url).search}`);
const { backupChoice, PASSING } = await import(`./backup-choice.js${new URL(import.meta.url).search}`);

const STALE_DAYS = 7;
const DAY_MS = 86_400_000;
// What the band about GitHub adds about the other backup, by its state.
const FILES_TAIL = { done: "done", off: "off", unread: "unread", unseen: "unread", checking: "unread", uncheckable: "unread" };

// Nobody has to do anything about the PASSING reasons: keyref tries again by itself, and the chip says it as before.
const isStopped = (remote) => remote?.mode === "stopped" && !PASSING.includes(remote.reason);

/**
 * The bands, the most urgent first: { kind, text, overdue, actions: [{ key, href | run }] }. A state that could not be read
 * (null) says nothing.
 * @param {{ t: any, remote: any, backup: any, sync?: any, now: number }} state
 */
export function alertsOf({ t, remote, backup, sync, now }) {
  const { github, files } = backupChoice({ remote, backup, sync }, now);
  const folder = backup?.folder ?? null;
  const open = { key: "alert.open_backup", href: "#/settings/backup" };
  const found = [];
  if (backup?.restorePending) found.push({ kind: "undo", overdue: true, text: t("alert.undo"), actions: [{ key: "alert.retry", run: "recover" }, { key: "alert.todo", href: "#/settings/restore" }] });
  if (github === "off" && files === "off") {
    found.push({ kind: "none", overdue: true, text: t("alert.none"), actions: [{ key: "alert.files_on", href: "#/settings/backup/folder" }, { key: "remote.turn_on", href: "#/settings/github/change" }] });
  }
  if (github === "off" && files === "same-disk") {
    found.push({ kind: "same-disk", overdue: true, text: t("alert.same_disk"), actions: [{ key: "backup.change", href: "#/settings/backup/folder" }, { key: "remote.turn_on", href: "#/settings/github/change" }] });
  }
  if (isStopped(remote)) {
    const tail = FILES_TAIL[files] ?? "weak";
    const asked = remote.reason === "ask";
    const said = asked ? t("alert.ask", { account: remote.account ?? remote.repo.split("/")[0] }) : t("alert.stopped", { why: whyStopped(t, remote) });
    found.push({ kind: asked ? "ask" : "stopped", overdue: tail === "off" || tail === "weak", text: `${said} ${t(`alert.files.${tail}`)}`, actions: [{ key: asked ? "alert.answer" : "alert.why_and_todo", href: "#/settings/github" }] });
  }
  const gone = files === "no-folder" || files === "no-file";
  if (gone) {
    const act = files === "no-folder" ? { key: "backup.choose_again", href: "#/settings/backup/folder" } : { key: "backup.now", run: "backup" };
    found.push({ kind: "gone", overdue: github !== "done", text: t(`alert.${files}`), actions: [act, open] });
  }
  if (folder && !gone) {
    const late = folder.pendingSince ? Math.floor((now - Date.parse(folder.pendingSince)) / DAY_MS) : 0;
    const why = folder.lastError ? problemText(t, folder) : "";
    // a disk that is not plugged in is no failure until it has been away for a week
    if (late >= STALE_DAYS) found.push({ kind: "stale", overdue: false, text: t("alert.stale", { n: t.number(late), why }).trim(), actions: [open] });
    else if (folder.lastError && folder.lastError !== "folder-missing") found.push({ kind: "failed", overdue: false, text: t("alert.failed", { why }), actions: [{ key: "alert.retry", run: "backup" }, open] });
  }
  return found;
}

/** run(name): "recover" or "backup", a promise; the button waits for it. */
export function buildAlertBands({ el, t, alerts, run }) {
  return alerts.map((alert) => el("div", { class: `keycheck-band backup-band${alert.overdue ? " overdue" : ""}`, "data-alert": alert.kind },
    el("p", {}, alert.text),
    el("div", { class: "band-actions" }, alert.actions.map((action) => {
      if (action.href) return el("a", { class: "btn", href: action.href }, t(action.key));
      const button = el("button", { type: "button", class: "btn", "data-fk": `alert-${action.run}`, on: { click: async () => {
        button.disabled = true;
        button.textContent = t(action.run === "recover" ? "alert.undoing" : "backup.running");
        await run(action.run);
        button.disabled = false;
        button.textContent = t(action.key);
      } } }, t(action.key));
      return button;
    }))));
}

/**
 * What the chip in the bar says in place of the sync state, or null: { text, kind, href }.
 * @param {{ t: any, remote: any, backup: any, sync?: any }} state
 */
export function chipOf({ t, remote, backup, sync }) {
  if (backup?.restorePending) return { text: t("chip.undo"), kind: "problem", href: "#/settings/restore" };
  const { github, files } = backupChoice({ remote, backup, sync });
  if (remote?.mode === "off" && files === "done") return { text: t("chip.files"), kind: "synced", href: "#/settings/backup" };
  if (remote?.mode === "off" && files === "checking") return { text: t("chip.checking"), kind: "pending", href: "#/settings/backup" };
  if (remote?.mode === "off" && files === "uncheckable") return { text: t("chip.uncheckable"), kind: "off", href: "#/settings/backup" };
  if (remote?.mode === "off") return { text: t("chip.off"), kind: "off", href: "#/settings/github" };
  if (isStopped(remote)) return { text: t("chip.stopped"), kind: "problem", href: "#/settings/github" };
  if (github === "old") return { text: t("chip.old"), kind: "pending", href: "#/settings/github" };
  return null;
}

export const isRestorePending = (err) => err?.reason === "restore-pending";

/**
 * SCR-012: a restore that was cut is not undone yet, so nothing can be saved. recover(): tries again; true when it is undone.
 * tried: "save" when a person just pressed a save button, else the screen that only tells about it.
 */
export function buildBlockedBox({ el, t, recover, messageOf, tried = "save" }) {
  const said = el("p", { class: "hint", role: "status" });
  const retry = el("button", { type: "button", class: "btn", on: { click: async () => {
    retry.disabled = true;
    retry.textContent = t("alert.undoing");
    try {
      if (!(await recover())) said.textContent = t("blocked.tried", { when: t.second(new Date().toISOString()) });
    } catch (err) {
      said.textContent = messageOf(err);
    } finally {
      retry.disabled = false;
      retry.textContent = t("alert.retry");
    }
  } } }, t("alert.retry"));
  const box = el("div", { class: "save-blocked", tabIndex: -1 },
    el("div", { class: "notice danger", role: "alert" },
      el("strong", {}, t(tried === "save" ? "blocked.title" : "blocked.idle_title")), el("p", {}, t(tried === "save" ? "blocked.body" : "blocked.idle_body"))),
    el("h3", {}, t("remote.todo")),
    el("ol", { class: "steps reason-todo" }, t.list("blocked.steps").map((line) => el("li", {}, line))),
    el("p", { class: "hint" }, t("blocked.retry_hint")), said, el("div", { class: "actions" }, retry));
  return box;
}
