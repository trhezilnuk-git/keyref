// The settings screen: six fixed rows in three groups (D179), each with one mark in words. The chosen one fills the right column;
// each part stays in its own file. The rows show the states the page last read, and an open form stays while they change.
const { remoteLine } = await import(`./remote.js${new URL(import.meta.url).search}`);
const { backupLine } = await import(`./backup-view.js${new URL(import.meta.url).search}`);
const { backupChoice, groupLine, markOf } = await import(`./backup-choice.js${new URL(import.meta.url).search}`);
const { needsCheck } = await import(`./keycheck.js${new URL(import.meta.url).search}`);

const MARK_CLASS = { "mark.done": "badge ok", "mark.one": "badge warn", "mark.required": "badge warn" };

export function buildSettingsView(deps) {
  const { el, t, guide, field, api, messageOf, dropSessionOn, notify, webdriverNotice, saveBlocked, buildRemoteSettings, buildBackupSettings, buildRestoreSettings, buildPasswordForm, buildKeyCheckSettings, buildComputerForm, selectedId = null, bindListKeys } = deps;
  const check = deps.model.keyCheck;
  const status = (text) => el("span", { class: "s" }, text);
  const nameStatus = status("—"); // the name of this computer, once it is read
  const lines = { github: status(""), backup: status(""), keycheck: status("") };
  const marks = { github: el("span", {}), backup: el("span", {}), keycheck: el("span", {}) };
  const backupNote = el("li", { id: "settings-group-backup-note", role: "presentation", class: "group-note" });
  const badge = (key) => el("span", { class: MARK_CLASS[key] ?? "badge" }, t(key));
  // Read for its row on every visit, and shown when it is the chosen one.
  const computer = buildComputerForm({ el, t, field, api, messageOf, dropSessionOn, saveBlocked, notify, onName: (name, mark) => { nameStatus.textContent = name === "" ? "—" : mark ? `${name} · ${mark}` : name; } });
  const builders = {
    keycheck: () => ({ node: check ? buildKeyCheckSettings({ el, t, guide, check }) : el("p", {}, t("settings.pick")) }),
    github: () => buildRemoteSettings(deps),
    backup: () => buildBackupSettings(deps),
    restore: () => buildRestoreSettings(deps),
    password: () => buildPasswordForm({ el, t, guide, field, api, messageOf, dropSessionOn, notify, webdriverNotice }),
    computer: () => computer,
  };
  // The page puts "List" at the top of the detail. A part draws itself again as a whole, so it has a box of its own inside.
  const part = builders[selectedId]?.() ?? null;
  const row = (id, title, line, mark) => el("li", { id: `settings-${id}`, role: "option", "aria-selected": id === selectedId ? "true" : "false", tabIndex: -1 },
    el("a", { href: `#/settings/${id}`, class: "rowbtn" }, el("span", { class: "badges" }, el("span", { class: "t" }, title), " ", mark), " ", line));
  const group = (id, note, ...items) => el("ul", { class: "rows", role: "group", "aria-labelledby": `settings-group-${id}`, ...(note ? { "aria-describedby": `settings-group-${id}-note` } : {}) },
    el("li", { id: `settings-group-${id}`, role: "presentation", class: "group-title" }, t(`settings.group.${id}`)), note, ...items);
  const rows = el("div", { class: "row-groups", role: "listbox", "aria-label": t("view.settings") },
    group("backup", backupNote,
      row("github", t("remote.title"), lines.github, marks.github),
      row("backup", t("backup.title"), lines.backup, marks.backup),
      row("restore", t("restore.title"), status(t("settings.restore_status")), badge("mark.when_needed"))),
    group("key", null,
      row("password", t("settings.password"), status(t("settings.password_status")), badge("mark.done")),
      row("keycheck", t("keycheck.title"), lines.keycheck, marks.keycheck)),
    group("computer", null, row("computer", t("settings.computer"), nameStatus, badge("mark.optional"))));
  bindListKeys?.(rows, (line) => line.querySelector("a")?.click());
  function drawRows() {
    const { remote, backup, keyCheck } = deps.model;
    const choice = backupChoice(deps.model);
    const put = (id, text, key) => {
      lines[id].textContent = text;
      marks[id].replaceChildren(...(key ? [badge(key)] : []));
    };
    backupNote.textContent = groupLine(t, choice);
    put("github", remoteLine(t, remote), markOf(choice, "github"));
    put("backup", backupLine(t, backup), markOf(choice, "files"));
    if (!keyCheck?.dueAt) return put("keycheck", t("keycheck.settings_never"), null);
    const due = needsCheck(keyCheck);
    put("keycheck", due ? t("settings.keycheck_now") : t("settings.keycheck_status", { date: t.day(keyCheck.dueAt) }), due ? "mark.required" : "mark.done");
  }
  drawRows();
  const update = () => {
    drawRows();
    part?.update?.();
  };
  return { node: el("div", {}, el("h1", { tabIndex: -1 }, t("view.settings")), rows), detail: part ? el("div", {}, part.node) : el("p", { class: "pick-note" }, t("settings.pick")), update };
}
