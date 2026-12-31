// The settings screen: six fixed rows. The chosen one fills the right column; each part stays in its own file. The two backup
// rows show the states the page last read, and an open form stays while they change.
const { remoteLine } = await import(`./remote.js${new URL(import.meta.url).search}`);
const { backupLine } = await import(`./backup-view.js${new URL(import.meta.url).search}`);

export function buildSettingsView(deps) {
  const { el, t, guide, field, api, messageOf, dropSessionOn, notify, webdriverNotice, saveBlocked, buildRemoteSettings, buildBackupSettings, buildRestoreSettings, buildPasswordForm, buildKeyCheckSettings, buildComputerForm, selectedId = null, bindListKeys } = deps;
  const check = deps.model.keyCheck;
  const status = (text) => el("span", { class: "s" }, text);
  const nameStatus = status("—"); // the name of this computer, once it is read
  const remoteStatus = status(remoteLine(t, deps.model.remote));
  const backupStatus = status(backupLine(t, deps.model.backup));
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
  const row = (id, title, line) => el("li", { id: `settings-${id}`, role: "option", "aria-selected": id === selectedId ? "true" : "false", tabIndex: -1 },
    el("a", { href: `#/settings/${id}`, class: "rowbtn" }, el("span", { class: "t" }, title), line));
  const rows = el("ul", { class: "rows", role: "listbox", "aria-label": t("view.settings") },
    row("keycheck", t("keycheck.title"), status(check?.dueAt ? t("settings.keycheck_status", { date: t.day(check.dueAt) }) : t("keycheck.settings_never"))),
    row("github", t("remote.title"), remoteStatus),
    row("backup", t("backup.title"), backupStatus),
    row("restore", t("restore.title"), status(t("settings.restore_status"))),
    row("password", t("pw.title"), status(t("settings.password_status"))),
    row("computer", t("settings.computer"), nameStatus));
  bindListKeys?.(rows, (line) => line.querySelector("a")?.click());
  const update = () => {
    remoteStatus.textContent = remoteLine(t, deps.model.remote);
    backupStatus.textContent = backupLine(t, deps.model.backup);
    part?.update?.();
  };
  return { node: el("div", {}, el("h1", { tabIndex: -1 }, t("view.settings")), rows), detail: part ? el("div", {}, part.node) : el("p", { class: "pick-note" }, t("settings.pick")), update };
}
