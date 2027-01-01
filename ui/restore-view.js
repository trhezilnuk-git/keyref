// keyref: restore from a backup file, on a computer in use (SCR-006) and on an empty one (SCR-010). First a check and the names of the
// keys that would change, never a value; nothing is changed until the person confirms with the password.
const { buildPanel, withCode } = await import(`./shell.js${new URL(import.meta.url).search}`);
const { diskOf, sizeText } = await import(`./backup-view.js${new URL(import.meta.url).search}`);

const DAY_MS = 86_400_000;
const OLD_DAYS = 7;
const OTHER = "";

const daysSince = (iso, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(iso)) / DAY_MS));

/** A sentence for a refusal, or the page's own words. */
function restoreMessage(err, messageOf, t) {
  for (const word of [err?.reason, err?.code]) if (typeof word === "string" && t.has(`restore.error.${word}`)) return t(`restore.error.${word}`);
  return messageOf(err);
}

/** While a restore runs. The title takes the focus: the button that had it is gone or off. */
function workingBox(el, t) {
  const title = el("strong", { tabIndex: -1 }, t("restore.applying"));
  return { node: el("div", { class: "notice", role: "status" }, title, el("p", {}, t("restore.applying_body"))), focus: () => title.focus() };
}
/** The request ended without an answer (the connection was cut): the restore may still be running, so nothing is said about its result. */
const isAnswerLost = (err) => typeof err?.code !== "string";
const lostBox = (el, t, body) => el("div", { class: "notice warn", role: "alert" }, el("strong", {}, t("restore.no_answer")), el("p", {}, t(body)));

/**
 * The files that were found, the newest first, and a box for a path. onPick(): another file was chosen; path() is the chosen one.
 * onEdit(): the path is being typed, so what was said about the last one no longer fits.
 * look: the text of the button beside the path box; without it a typed path counts when the box is left.
 */
function buildFilePicker({ el, t, field, files, none, onPick, onEdit, osGuide = (render) => render(t) }) {
  const path = el("input", { type: "text", autocomplete: "off", spellcheck: "false", maxLength: 4096, on: { input: () => onEdit(), change: () => onPick(), keydown: (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onPick();
  } } });
  const HINT = "restore-path-hint";
  path.setAttribute("aria-describedby", HINT);
  const typed = el("div", {}, field(t("restore.path"), path), osGuide((said) => el("p", { class: "hint", id: HINT }, said("restore.path_hint"))), el("button", { type: "button", class: "btn", on: { click: () => onPick() } }, t("restore.look")));
  const choice = (file, i) => {
    const id = file ? `file-${i}` : "file-other";
    const input = el("input", { type: "radio", name: "backup-file", id, value: file?.path ?? OTHER, checked: file ? i === 0 : files.length === 0, on: { change: () => {
      typed.hidden = choices.at(-1).checked !== true;
      onPick(); // with "another file" and no path yet: what was said about the last file goes
      if (!typed.hidden) path.focus();
    } } });
    const about = file ? [file.disk ? t("restore.disk", { disk: file.disk }) : null, sizeText(t, file.bytes)].filter(Boolean).join(" · ") : null;
    return { input, node: el("div", { class: "field check" }, input, el("label", { htmlFor: id }, file ? t.date(file.at) : t("restore.other"), about ? el("small", {}, ` ${about}`) : null,
      file && !file.thisComputer ? [" ", el("span", { class: "badge" }, t("restore.other_computer"))] : null)) };
  };
  const rows = [...files.map(choice), choice(null, -1)];
  const choices = rows.map((r) => r.input);
  typed.hidden = files.length > 0;
  return {
    node: el("fieldset", { class: "places" }, el("legend", {}, t("restore.file_legend")), files.length === 0 ? el("p", { class: "hint" }, none) : null, rows.map((r) => r.node), typed),
    path: () => (choices.find((c) => c.checked)?.value || path.value.trim()),
    focus: () => (typed.hidden ? choices.find((c) => c.checked) : path)?.focus(),
  };
}

// ---- settings ----

let running = null; // the restore this page asked for, until it is answered. It outlives the view: whoever comes back cannot send another

/** @param {Record<string, any>} deps deps.model.backup.restorePending: a restore that was cut is not undone, so there is nothing to choose */
export function buildRestoreSettings(deps) {
  const { el, t, field, accountName, nextFieldId, api, messageOf, dropSessionOn, saveBlocked, blockedBox, refresh, readBackup, notify, refLabel, guide = () => null, osGuide } = deps;
  const slot = el("div", {});
  const files = el("div", {});
  const said = el("p", { class: "hint", role: "status" });
  const result = el("div", {});
  let turn = 0; // goes up with each file: an answer about the one before is not shown
  let picker = null;
  let pending = null;

  const refused = (err) => el("div", { class: "notice danger", role: "alert" }, el("strong", {}, restoreMessage(err, messageOf, t)), el("p", {}, t("restore.nothing_changed")));

  async function find() {
    said.textContent = t("restore.loading");
    try {
      const { items } = await api("GET", "/web/restore/files");
      said.textContent = "";
      picker = buildFilePicker({ el, t, field, files: items, none: t(deps.model.backup?.folder ? "restore.none_used" : "restore.none"), onPick: preview, onEdit: forget, osGuide });
      files.replaceChildren(picker.node);
      if (items.length > 0) await preview();
    } catch (err) {
      if (!dropSessionOn(err)) said.textContent = restoreMessage(err, messageOf, t);
    }
  }
  const forget = () => {
    turn += 1;
    said.textContent = "";
    result.replaceChildren();
  };
  async function preview() {
    const path = picker.path();
    forget();
    const mine = turn;
    if (path === "") return;
    said.textContent = t("restore.checking");
    try {
      const plan = await api("POST", "/web/restore/preview", { path });
      if (mine !== turn) return;
      said.textContent = "";
      result.replaceChildren(...planNodes(plan));
    } catch (err) {
      if (mine !== turn || dropSessionOn(err)) return;
      said.textContent = "";
      result.replaceChildren(refused(err));
    }
  }

  function planNodes(plan) {
    const n = (list) => t.number(list.length);
    const ref = (name) => el("span", { class: "ident" }, refLabel(name));
    const group = (title, list, line, note = null) => (list.length === 0 ? null : el("section", { class: "preview-group" }, el("h3", {}, title), note ? el("p", { class: "hint" }, note) : null, line === null ? null : el("ul", {}, list.map(line))));
    const revive = plan.deletedHere.map((gone, i) => {
      const input = el("input", { type: "checkbox", id: `revive-${i}`, on: { change: () => follow() } });
      return { ref: gone.ref, input, node: el("div", { class: "field check" }, input, el("label", { htmlFor: `revive-${i}` }, ref(gone.ref), ` ${t("restore.revive")} `, el("small", {}, t("restore.deleted_at", { day: t.day(gone.deletedAt) })))) };
    });
    const changes = plan.add.length + plan.change.length + plan.conflict.length + plan.remove.length;
    const days = daysSince(plan.createdAt);
    const apply = applyPanel(plan, () => revive.filter((r) => r.input.checked).map((r) => r.ref));
    const follow = () => { apply.submit.disabled = changes === 0 && !revive.some((r) => r.input.checked); };
    follow();
    const changed = [...plan.change.map((name) => ({ name, both: false })), ...plan.conflict.map((name) => ({ name, both: true }))];
    return [
      el("div", { class: "notice" }, el("strong", {}, t("restore.made", { when: t.date(plan.createdAt), ago: days === 0 ? t("restore.today") : t("restore.days_ago", { n: t.number(days) }) })), el("p", {}, t("restore.passed"))),
      days > OLD_DAYS ? el("div", { class: "notice warn" }, el("p", {}, t("restore.old"))) : null,
      changes === 0 ? el("div", { class: "notice" }, el("p", {}, t(revive.length > 0 ? "restore.nothing" : "restore.same_vault"))) : null,
      group(t("restore.add", { n: n(plan.add) }), plan.add, (name) => el("li", {}, ref(name))),
      group(t("restore.change", { n: n(changed) }), changed, ({ name, both }) => el("li", {}, ref(name), both ? [" ", el("span", { class: "badge warn" }, t("restore.conflict")), ` ${t("restore.conflict_note")}`] : null)),
      revive.length === 0 ? null : el("section", { class: "preview-group" }, el("h3", {}, t("restore.deleted", { n: n(revive) })), el("p", { class: "hint" }, t("restore.deleted_note")), revive.map((r) => r.node)),
      group(t("restore.remove", { n: n(plan.remove) }), plan.remove, (name) => el("li", {}, ref(name)), t("restore.remove_note")),
      plan.same > 0 ? el("section", { class: "preview-group" }, el("h3", {}, t("restore.same", { n: t.number(plan.same) }))) : null,
      apply.form,
    ].filter(Boolean);
  }

  function applyPanel(plan, chosen) {
    return buildPanel({
      el, t, field, accountName, nextFieldId, messageOf, saveBlocked,
      title: t("restore.apply_title"),
      intro: [el("p", {}, t("restore.apply_lede")), deps.model.remote?.mode === "off" ? null : el("p", {}, t("restore.apply_sends"))].filter(Boolean),
      confirm: t("restore.apply"),
      onCancel: () => { location.hash = "#/settings/backup"; },
      focusFirst: () => {}, // the plan above is read first
      onError: (err) => {
        if (dropSessionOn(err)) return true;
        if (isAnswerLost(err)) return result.replaceChildren(lostBox(el, t, "restore.no_answer_body")), true;
        if (saveBlocked?.(err) || !["preview-over", "restore-undone", "not-kept", "no-space"].includes(err?.reason)) return false;
        result.replaceChildren(refused(err)); // the plan is over: a file is chosen again
        return true;
      },
      async onSubmit(password) {
        const asked = api("POST", "/web/restore/apply", { password, token: plan.token, revive: chosen() });
        const ended = asked.then(() => {}, () => {}).then(() => { running = null; });
        running = ended;
        const box = workingBox(el, t);
        slot.replaceChildren(el("h2", {}, t("restore.title")), box.node);
        box.focus();
        await ended;
        showAll();
        const done = await asked;
        await Promise.all([refresh(), readBackup()]);
        notify(t("restore.applied"));
        const count = Object.fromEntries(["added", "changed", "conflicts", "revived", "removed"].map((k) => [k, t.number(done[k])]));
        const title = el("strong", { tabIndex: -1 }, t("restore.applied"));
        result.replaceChildren(el("div", { class: "notice" }, title, el("p", {}, t("restore.applied_body", count)),
          done.problem ? el("p", {}, t("restore.applied_problem")) : null,
          el("p", {}, t("restore.kept"), " ", el("span", { class: "ident" }, done.keptAt))));
        files.replaceChildren();
        title.focus();
      },
    });
  }

  const showAll = () => slot.replaceChildren(...[el("h2", {}, t("restore.title")), guide("restore"), files, said, result].filter(Boolean));

  function draw() {
    pending = deps.model.backup?.restorePending === true;
    const title = el("h2", {}, t("restore.title"));
    if (running) {
      slot.replaceChildren(title, workingBox(el, t).node);
      return void running.then(draw);
    }
    if (pending) return slot.replaceChildren(title, blockedBox());
    showAll();
    void find();
  }
  draw();
  return { node: slot, update: () => { if (!running && (deps.model.backup?.restorePending === true) !== pending) draw(); } };
}

// ---- an empty computer ----

/**
 * The first setup from a backup file. passwords: the two boxes of ui/setup.js with their rule; onDone(reply) gets the session.
 * @param {Record<string, any>} deps
 */
export function buildEmptyRestore({ el, t, field, secretInput, api, messageOf, passwords, errorBox, onDone, onBack, guide = () => null, osGuide }) {
  const key = secretInput();
  const files = el("div", {});
  const said = el("p", { class: "hint", role: "status" });
  const result = el("div", {});
  const button = el("button", { type: "submit", class: "btn primary" }, t("restore.empty_button"));
  const back = el("button", { type: "button", class: "btn", on: { click: onBack } }, t("setup.back"));
  const working = el("div", {});
  let picker = null;
  let turn = 0;
  let checked = null; // { path, initialKey, token }: what the last check was about

  const refuse = (err) => result.replaceChildren(el("div", { class: "notice danger", role: "alert" }, el("strong", {}, restoreMessage(err, messageOf, t)), el("p", {}, t("restore.nothing_made"))));
  const showError = (text) => {
    errorBox.textContent = text;
    errorBox.hidden = false;
  };

  // True when the file and the key belong together and the server holds the file.
  async function check() {
    const path = picker?.path() ?? "";
    const initialKey = key.value;
    if (path === "" || initialKey.trim() === "") return false;
    if (checked?.path === path && checked.initialKey === initialKey) return true;
    const mine = ++turn;
    checked = null;
    result.replaceChildren();
    said.textContent = t("restore.checking");
    try {
      const plan = await api("POST", "/web/setup/restore/preview", { path, initialKey });
      if (mine !== turn) return false;
      checked = { path, initialKey, token: plan.token };
      said.textContent = "";
      result.replaceChildren(el("div", { class: "notice" }, el("strong", {}, t("restore.empty_made", { when: t.date(plan.createdAt), n: t.number(plan.keys) })), el("p", {}, t("restore.empty_passed")),
        plan.unreadable > 0 ? el("p", {}, t("restore.empty_unreadable", { n: t.number(plan.unreadable) })) : null));
      return true;
    } catch (err) {
      if (mine !== turn) return false;
      said.textContent = "";
      refuse(err);
      return false;
    }
  }
  const forget = () => {
    turn += 1;
    checked = null;
    said.textContent = "";
    result.replaceChildren();
  };
  key.addEventListener("input", forget);
  key.addEventListener("change", () => void check());

  const form = el("form", {}, files, field(t("keycheck.field"), key, t("restore.key_hint")), said, result, ...passwords.nodes, errorBox,
    el("p", { class: "hint" }, withCode(el, t("restore.empty_after"))),
    el("div", { class: "dialog-actions" }, back, button));
  const hold = (on) => {
    form.inert = on;
    button.disabled = on;
    back.disabled = on;
    if (on) return;
    form.hidden = false;
    working.replaceChildren();
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    errorBox.hidden = true;
    if (!picker?.path()) return showError(t("restore.file_missing")), picker?.focus();
    if (key.value.trim() === "") return showError(t("restore.key_missing")), key.focus();
    const password = passwords.read();
    if (password === null) return;
    hold(true);
    try {
      if (!(await check())) return;
      const box = workingBox(el, t);
      form.hidden = true;
      working.replaceChildren(box.node);
      box.focus();
      const { token, initialKey } = checked;
      await onDone(await api("POST", "/web/setup/restore", { token, initialKey, password }));
    } catch (err) {
      checked = null; // the server's copy of the file goes with a failed try
      passwords.clear();
      if (isAnswerLost(err)) result.replaceChildren(lostBox(el, t, "restore.no_answer_empty"));
      else refuse(err);
    } finally {
      said.textContent = "";
      hold(false);
    }
  });

  const showFiles = (items) => {
    picker = buildFilePicker({ el, t, field, files: items, none: t("restore.none"), onPick: () => (forget(), void check()), onEdit: () => forget(), osGuide });
    files.replaceChildren(picker.node);
  };
  said.textContent = t("restore.loading");
  const loaded = api("GET", "/web/setup/restore/files").then(({ items }) => {
    said.textContent = "";
    showFiles(items);
  }, (err) => {
    showFiles([]); // a path can still be typed
    said.textContent = messageOf(err);
  });
  return { nodes: [el("h1", { tabIndex: -1 }, t("restore.title")), el("p", { class: "lede" }, t("restore.empty_lede")), guide("setup.restore"), form, working].filter(Boolean), loaded };
}
