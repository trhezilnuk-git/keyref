// keyref: settings, file backup (design 5.8, screens SCR-004 and 005). The server writes one locked file into the folder the person
// chose and reads it again before it counts as a backup. A folder is only changed with the password.
const { buildPanel, withCode } = await import(`./shell.js${new URL(import.meta.url).search}`);
const { backupChoice, choiceNote } = await import(`./backup-choice.js${new URL(import.meta.url).search}`);

const HOLD = Symbol("the panel stays open"); // thrown by onSubmit when the panel already says what is missing
const DISK_RE = /^\/Volumes\/([^/]+)/;
const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];

export const diskOf = (path) => DISK_RE.exec(path ?? "")?.[1] ?? null;

export function sizeText(t, bytes) {
  let n = bytes;
  let unit = 0;
  while (n >= 1000 && unit < UNITS.length - 1) {
    n /= 1000;
    unit += 1;
  }
  return new Intl.NumberFormat(t.locale, { style: "unit", unit: UNITS[unit], unitDisplay: "short", maximumFractionDigits: n < 10 && unit > 1 ? 1 : 0 }).format(n);
}

/** Why the last backup was not made, in words. */
export function problemText(t, folder) {
  const disk = diskOf(folder.dir);
  if (folder.lastError === "folder-missing") return disk ? t("backup.error.folder-missing", { disk }) : t("backup.error.folder-gone");
  return t.has(`backup.error.${folder.lastError}`) ? t(`backup.error.${folder.lastError}`) : t("backup.error.write-failed");
}

const LINE = {
  unread: "settings.unread", off: "settings.backup_none", failed: "backup.bad", waiting: "backup.first", "same-disk": "settings.backup_same_disk", "no-folder": "settings.backup_gone",
  "no-file": "settings.backup_gone", away: "settings.backup_away", late: "settings.backup_late", unseen: "settings.backup_unseen", checking: "settings.backup_checking",
  uncheckable: "settings.backup_uncheckable",
};
const DONE_LINE = { unplugged: "settings.backup_unplugged", cloud: "settings.backup_cloud", disk: "settings.backup_ok" };
const BADGE = {
  done: ["badge ok", "backup.ok"], failed: ["badge bad", "backup.bad"], waiting: ["badge", "backup.first"], "same-disk": ["badge", "backup.ok"], "no-folder": ["badge bad", "backup.gone"],
  "no-file": ["badge bad", "backup.gone"], away: ["badge", "backup.away"], late: ["badge", "backup.late"], unseen: ["badge", "backup.unseen"], checking: ["badge", "backup.checking"],
  uncheckable: ["badge", "backup.uncheckable"],
};
// What "done" rests on: the disk was there last time, a cloud gets the file, or the file is on a disk that is plugged in.
const doneKind = (folder) => (folder.there === "away" ? "unplugged" : folder.sameDisk && folder.cloudPlace ? "cloud" : "disk");

/** The line under "File backup" in the settings list. */
export function backupLine(t, backup) {
  const state = backupChoice({ backup }).files;
  return state === "done" ? t(DONE_LINE[doneKind(backup.folder)], { when: t.date(backup.folder.lastOkAt) }) : t(LINE[state], { when: t.date(backup?.folder?.lastOkAt) });
}

/**
 * form: null, "folder" or "off". deps.model.backup is the status the page last read; readBackup() reads it again and puts it in place.
 * @param {Record<string, any>} deps
 */
export function buildBackupSettings(deps) {
  const { el, t, field, accountName, nextFieldId, api, messageOf, dropSessionOn, saveBlocked, notify, readBackup, guide = () => null, osGuide = (render) => render(t), form = null } = deps;
  const go = (hash) => { location.hash = hash; };
  const back = () => go("#/settings/backup");
  const slot = el("div", {});
  const status = () => deps.model.backup ?? null;
  const choice = () => backupChoice(deps.model);
  // one backup works already: this page asks for nothing, so no warning colour and no main button
  const enough = () => choice().github === "done";
  const mainButton = () => (enough() ? "btn" : "btn primary");
  const panel = (opts) => buildPanel({ el, t, field, accountName, nextFieldId, messageOf, saveBlocked, ...opts, onCancel: back, onError: (err) => err === HOLD || dropSessionOn(err) || opts.onError?.(err) === true }).form;
  const link = (hash, key, kind = "btn") => el("a", { class: kind, href: hash }, t(key));

  // ---- choose the folder ----
  function folderPanel() {
    const places = status().places;
    const path = el("input", { type: "text", autocomplete: "off", spellcheck: "false", maxLength: 4096 });
    const said = el("p", { class: "error", role: "alert", hidden: true });
    const known = el("input", { type: "checkbox", id: "cloud-ok" });
    const cloud = el("div", { class: "notice warn", hidden: true }, el("strong", {}, t("backup.cloud_title")), el("p", {}, t("backup.cloud_body")),
      el("div", { class: "field check" }, known, el("label", { htmlFor: "cloud-ok" }, t("backup.cloud_ok"))));
    const say = (text) => {
      said.textContent = text;
      said.hidden = false;
    };
    const HINT = "backup-path-hint";
    path.setAttribute("aria-describedby", HINT);
    const other = el("div", { class: "other-folder" }, field(t("backup.path"), path), osGuide((said) => el("p", { class: "hint", id: HINT }, said("backup.path_hint"))));
    // another folder: what was said about the last one goes
    const changed = () => {
      other.hidden = !choices.at(-1).input.checked;
      said.hidden = true;
      cloud.hidden = true;
      known.checked = false;
    };
    const choice = (id, value, checked, name, note) => {
      const input = el("input", { type: "radio", name: "backup-place", id, value, checked, on: { change: changed } });
      return { input, value, node: el("div", { class: "field check" }, input, el("label", { htmlFor: id }, name, note ? el("small", {}, ` ${note}`) : null)) };
    };
    const choices = [
      ...places.map((p, i) => choice(`place-${i}`, p.path, i === 0, p.name, `${t("backup.free", { size: sizeText(t, p.freeBytes) })} · ${p.path}`)),
      choice("place-other", "", places.length === 0, t("backup.other"), null),
    ];
    path.addEventListener("input", changed);
    changed();
    return panel({
      title: t("backup.choose"),
      intro: [el("p", {}, withCode(el, t("backup.form_lede")))],
      fields: [el("fieldset", { class: "places" }, el("legend", {}, t("backup.where")), el("p", { class: "hint" }, t(places.length === 0 ? "backup.no_disks" : "backup.pick_disk")), choices.map((c) => c.node), other), said, cloud],
      confirm: t("backup.confirm"),
      onError: (err) => {
        if (err?.reason === "cloud") {
          cloud.hidden = false;
          known.focus();
          return true;
        }
        if (!t.has(`backup.folder.${err?.reason}`)) return false;
        say(t(`backup.folder.${err.reason}`));
        return true;
      },
      async onSubmit(password) {
        said.hidden = true;
        const picked = choices.find((c) => c.input.checked);
        const chosen = picked.value || path.value.trim();
        if (chosen === "") {
          say(t("backup.folder.not-absolute"));
          path.focus();
          throw HOLD;
        }
        if (!cloud.hidden && !known.checked) {
          say(t("backup.cloud_first"));
          known.focus();
          throw HOLD;
        }
        await api("POST", "/web/backup/folder", { password, path: chosen, acceptCloud: !cloud.hidden && known.checked });
        notify(t("backup.folder_set"));
        await makeOne().catch(() => {}); // the folder is set either way; the status says how the first backup went
        back();
      },
    });
  }

  // ---- off ----
  function offPanel() {
    const alone = !enough();
    return panel({
      title: t("backup.turn_off"),
      intro: [el("p", {}, t("backup.off_lede")), alone ? el("div", { class: "notice warn" }, el("strong", {}, t("backup.off_none")), el("p", {}, t("backup.off_none_body"))) : null],
      confirm: t("backup.turn_off"),
      danger: true,
      async onSubmit(password) {
        await api("POST", "/web/backup/folder/off", { password });
        await readBackup();
        notify(t("backup.off_done"));
        back();
      },
    });
  }

  // Makes a backup now and reads the status again, whatever came of it.
  async function makeOne() {
    try {
      await api("POST", "/web/backup/now", {});
      notify(t("backup.done"));
    } finally {
      await readBackup();
    }
  }

  // ---- how it is now ----
  function noFolder() {
    return [
      el("p", { class: "lede" }, t("backup.lede")), guide("backup"),
      el("div", { class: enough() ? "notice" : "notice warn" }, el("strong", {}, t("backup.none")), el("p", {}, t("backup.none_body"))),
      el("div", { class: "actions" }, link("#/settings/restore", "restore.title"), link("#/settings/backup/folder", "backup.choose", mainButton())),
    ];
  }
  function facts(folder) {
    const state = choice().files;
    const [look, word] = BADGE[state];
    const failed = state === "failed";
    const made = state === "done" || state === "same-disk";
    const gone = state === "no-folder" || state === "no-file";
    const kind = folder.cloudPlace ? "backup.cloud" : folder.sameDisk ? "backup.same_disk" : diskOf(folder.dir) ? "backup.external" : null;
    const hint = (key) => el("p", { class: "hint" }, t(key));
    const row = (key, ...what) => [el("dt", {}, t(key)), el("dd", {}, ...what)];
    return el("dl", { class: "facts" },
      row("backup.status", el("span", { class: look }, t(word)), made ? ` ${t.date(folder.lastOkAt)}` : null,
        failed ? el("p", { class: "error" }, problemText(t, folder)) : null,
        made || state === "waiting" ? null : el("p", { class: "hint" }, folder.lastOkAt ? t("backup.last_ok", { when: t.date(folder.lastOkAt) }) : t("backup.never")),
        state === "done" && folder.there === "away" ? hint("backup.unplugged") : null,
        folder.pendingSince && (made || state === "waiting") ? hint("backup.pending") : null),
      row("backup.auto", t("backup.auto_body")),
      row("backup.folder", el("span", { class: "ident" }, folder.dir), " ", kind ? el("span", { class: folder.cloudPlace ? "badge warn" : "badge" }, t(kind)) : null,
        folder.cloudPlace ? hint("backup.cloud_unknown") : folder.cloud && folder.sameDisk ? hint("backup.cloud_guess") : null),
      folder.lastFile && !gone ? row("backup.last_file", el("span", { class: "ident" }, folder.lastFile), folder.lastBytes ? ` · ${sizeText(t, folder.lastBytes)}` : "", ` · ${t("backup.keeps")}`) : null);
  }
  function withFolder(folder) {
    const said = el("p", { class: "error", role: "alert", hidden: true });
    const blocked = el("div", {});
    const lost = choice().files === "no-folder"; // a backup has nowhere to go: the folder comes first
    const now = el("button", { type: "button", class: lost ? "btn" : mainButton(), "data-fk": "backup-now", on: { click: async () => {
      now.disabled = true;
      now.textContent = t("backup.running");
      said.hidden = true;
      blocked.replaceChildren();
      try {
        await makeOne();
      } catch (err) {
        if (dropSessionOn(err)) return;
        const box = saveBlocked?.(err) ?? null;
        if (box) blocked.replaceChildren(box);
        else if (!t.has(`backup.error.${err?.reason}`)) {
          said.textContent = messageOf(err);
          said.hidden = false;
        } else if (!["failed", "no-folder"].includes(choice().files)) notify(problemText(t, { ...folder, lastError: err.reason }), "bad"); // else the status above says it
      } finally {
        now.disabled = false;
        now.textContent = t("backup.now");
        update();
      }
    } } }, t("backup.now"));
    return [
      el("p", { class: "lede" }, t("backup.lede")), guide("backup"), blocked, facts(folder), said,
      el("div", { class: "actions" }, now, link("#/settings/backup/folder", lost ? "backup.choose_again" : "backup.change", lost ? mainButton() : "btn"), link("#/settings/restore", "backup.restore_from"), link("#/settings/backup/off", "backup.turn_off")),
      el("p", { class: "hint" }, t("backup.now_hint")),
      el("div", { class: "notice warn" }, el("strong", {}, t("backup.key_apart")), el("p", {}, t("backup.key_apart_body"))),
      el("div", { class: "notice" }, el("strong", {}, t("backup.inside")), el("p", {}, t("backup.inside_body")), el("p", {}, withCode(el, t("backup.not_inside")))),
    ];
  }

  const state = () => JSON.stringify([status(), choice()]);
  let shown = "";
  function draw() {
    const now = status();
    shown = state();
    if (now === null) return slot.replaceChildren(el("h2", {}, t("backup.title")), el("p", { class: "error" }, t("backup.unread")));
    if (form === "folder") return slot.replaceChildren(folderPanel());
    if (form === "off" && now.folder) return slot.replaceChildren(offPanel());
    const kept = document.activeElement?.dataset?.fk;
    slot.replaceChildren(el("h2", {}, t("backup.title")), choiceNote({ el, t, choice: choice(), side: "files" }), ...(now.folder ? withFolder(now.folder) : noFolder()).filter(Boolean));
    if (kept) slot.querySelector(`[data-fk="${kept}"]`)?.focus();
  }
  // A panel holds a password: it stays, whatever the poll brings. So does the box that says why nothing was saved.
  function update() {
    if (slot.querySelector("form.panel") || slot.querySelector(".save-blocked") || slot.querySelector("[data-fk=\"backup-now\"]")?.disabled) return;
    if (state() !== shown) draw();
  }
  draw();
  return { node: slot, update };
}
