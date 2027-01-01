// The keys list and the panels that add, copy, edit, delete or resolve a conflict.
// app.js hands over el, t and the rest. A value is never drawn: copy sends it to the clipboard only.
// The ?query of this file goes to its helpers, so a test that loads the view as a module gets module helpers.
const { buildPanel, panelHash } = await import(`./shell.js${new URL(import.meta.url).search}`);
const { START, chipName, chipsOf, chosenChip, copyRefButton, headOf, projectsOf, rowOf, shownKeys } = await import(`./keys-table.js${new URL(import.meta.url).search}`);
const { deviceLine } = await import(`./device-label.js${new URL(import.meta.url).search}`);

export function buildKeysView(deps) {
  const {
    el, t, guide, field, secretInput, accountName, badge, webdriverNotice, notify, messageOf,
    dropSessionOn, api, refresh, redraw, when, refLabel, copyValue, nextFieldId, startAdd, selectedId = null, form = null, query = "", bindListKeys,
  } = deps;
  const ApiError = deps.ApiError;
  const go = (hash) => { location.hash = hash; };
  const backTo = (id) => go(id ? `#/keys/${encodeURIComponent(id)}` : "#/keys");

  function panel(opts) {
    return buildPanel({ el, t, field, accountName, nextFieldId, messageOf, saveBlocked: deps.saveBlocked, ...opts, onError: (err) => dropSessionOn(err) || opts.onError?.(err) });
  }

  function copyPanel(secret, conflict) {
    const which = conflict === undefined ? undefined : Number(conflict);
    return panel({
      title: which === undefined ? t("key.copy") : t("key.copy_other"),
      intro: [el("p", {}, t("key.copy_intro", { ref: refLabel(secret.ref) }))],
      confirm: t("key.copy_confirm"),
      onCancel: () => backTo(secret.id),
      run: undefined,
      async onSubmit(password) {
        await copyValue(secret.id, password, which);
        backTo(secret.id);
      },
    }).form;
  }

  function editPanel(secret) {
    const desc = el("input", { type: "text", maxLength: 500, value: secret.description });
    const env = el("input", { type: "text", maxLength: 128, value: secret.envName ?? "", autocomplete: "off" });
    const value = secretInput();
    return panel({
      title: t("key.edit_title", { ref: refLabel(secret.ref) }),
      intro: secret.exposed ? [el("div", { class: "notice warn" }, el("strong", {}, t("key.exposed_title")), el("p", {}, t("key.exposed_body")))] : [],
      fields: [
        field(t("field.description"), desc),
        field(t("field.env"), env, t("field.env_hint")),
        field(t("key.new_value"), value, t("key.new_value_hint")),
      ],
      confirm: t("common.save"),
      onCancel: () => backTo(secret.id),
      async onSubmit(password) {
        const patch = {};
        if (desc.value !== secret.description) patch.description = desc.value;
        if (env.value !== (secret.envName ?? "")) patch.envName = env.value === "" ? null : env.value;
        if (value.value !== "") patch.value = value.value;
        if (Object.keys(patch).length === 0) throw new ApiError(0, "nochange");
        await api("PATCH", `/web/secrets/${encodeURIComponent(secret.id)}`, { password, ...patch });
        value.value = "";
        await refresh();
        notify(t("common.saved"));
        backTo(secret.id);
      },
    }).form;
  }

  function deletePanel(secret) {
    return panel({
      title: t("key.delete_title", { ref: refLabel(secret.ref) }),
      intro: [
        el("div", { class: "notice danger" }, el("strong", {}, t("key.delete_warn")), el("p", {}, t("key.delete_body"))),
        secret.exposed ? el("p", {}, t("key.delete_exposed")) : null,
      ],
      confirm: t("key.delete"),
      danger: true,
      onCancel: () => backTo(secret.id),
      async onSubmit(password) {
        await api("DELETE", `/web/secrets/${encodeURIComponent(secret.id)}`, { password });
        await refresh();
        notify(t("key.deleted"));
        go("#/keys");
      },
    }).form;
  }

  const FIELD_RULE_KEYS = new Set(["service", "name", "value", "description", "envName"]);

  function addPanel() {
    const text = (maxLength, required) => el("input", { type: "text", maxLength, autocomplete: "off", required });
    const inputs = { service: text(64, true), name: text(64, true), description: text(500, true), envName: text(128, false), value: secretInput() };
    const boxes = {
      service: field(t("field.service"), inputs.service, t("add.service_hint")),
      name: field(t("field.name"), inputs.name, t("add.name_hint")),
      description: field(t("field.description"), inputs.description, t("add.description_hint")),
      envName: field(t("field.env_optional"), inputs.envName, t("add.env_hint")),
      value: field(t("field.value"), inputs.value, t("add.value_hint")),
    };
    const slots = Object.fromEntries(Object.entries(boxes).map(([key, box]) => {
      const slot = el("p", { class: "error", role: "alert", hidden: true });
      box.append(slot);
      return [key, slot];
    }));
    const clearErrors = () => Object.keys(slots).forEach((key) => {
      slots[key].hidden = true;
      inputs[key].removeAttribute("aria-invalid");
    });
    const place = (key, message) => {
      slots[key].textContent = message;
      slots[key].hidden = false;
      inputs[key].setAttribute("aria-invalid", "true");
      inputs[key].setAttribute("aria-describedby", `${inputs[key].id}-error`);
      slots[key].id = `${inputs[key].id}-error`;
    };
    let savedId = null;
    const built = panel({
      title: t("add.title"),
      intro: [...webdriverNotice(), el("p", { class: "hint" }, t("add.hint")), guide("keys.add")],
      fields: Object.values(boxes),
      confirm: t("common.save"),
      askPassword: false,
      onCancel: () => go(savedId ? `#/keys/${encodeURIComponent(savedId)}` : "#/keys"),
      onError(err) {
        if (!(err instanceof ApiError)) return false;
        if (err.code === "conflict") place("name", t("add.conflict"));
        else if (err.code === "bad_request") {
          const keys = [...err.detail.matchAll(/(?:^invalid request: |; )([A-Za-z]+)[.:]/g)].map((m) => m[1]).filter((k) => k in slots && FIELD_RULE_KEYS.has(k));
          if (keys.length === 0) return false;
          keys.forEach((k) => place(k, t(`rule.${k}`)));
        } else return false;
        inputs[Object.keys(slots).find((k) => !slots[k].hidden)].focus();
        return true;
      },
      async onSubmit() {
        clearErrors();
        const trimmed = (key) => inputs[key].value.trim();
        const { item } = await api("POST", "/web/secrets", {
          service: trimmed("service"), name: trimmed("name"), value: inputs.value.value, description: trimmed("description"),
          envName: trimmed("envName") === "" ? null : trimmed("envName"),
        });
        savedId = item.id;
        inputs.value.value = "";
        await refresh();
        return { result: el("div", {},
          el("p", {}, t("common.saved")),
          el("div", { class: "ref" }, item.ref),
          el("p", { class: "hint" }, t("add.ref_hint")),
          el("button", { type: "button", class: "btn", on: { click: () => navigator.clipboard.writeText(item.ref).then(() => notify(t("add.ref_copied")), () => notify(t("common.copy_failed"), "bad")) } }, t("add.copy_ref"))) };
      },
    });
    return built.form;
  }

  function conflictPanel(secret) {
    const group = `keep${nextFieldId()}`;
    const copyOf = (conflict) => go(panelHash("keys", secret.id, "copy", conflict === undefined ? "" : String(conflict)));
    const choice = (label, value, checked, conflict) => el("li", {},
      el("label", {}, el("input", { type: "radio", name: group, value, checked }), label),
      el("button", { type: "button", class: "btn", on: { click: () => copyOf(conflict) } }, t("key.copy")));
    const list = el("ul", { class: "choices" },
      choice(t.nodes("conflict.current", { when: when(secret.updatedAt), device: deviceLine(el, t, secret) }), "current", true, undefined),
      ...secret.conflicts.map((c, i) => choice(t.nodes("conflict.other", { n: t.number(i + 1), when: when(c.updatedAt), device: deviceLine(el, t, c) }), String(i), false, i)));
    return panel({
      title: t("conflict.title", { ref: refLabel(secret.ref) }),
      intro: [el("p", {}, t("conflict.intro")), list, el("p", { class: "hint" }, t("conflict.hint")), guide("keys.conflict")],
      confirm: t("conflict.confirm"),
      onCancel: () => backTo(secret.id),
      async onSubmit(password) {
        const picked = list.querySelector("input:checked")?.value ?? "current";
        await api("POST", `/web/secrets/${encodeURIComponent(secret.id)}/conflict`, { password, keep: picked === "current" ? "current" : Number(picked) });
        await refresh();
        notify(t("conflict.done"));
        backTo(secret.id);
      },
    }).form;
  }

  let state = deps.keysShown ?? START;
  const setState = (patch) => {
    state = { ...state, ...patch };
    deps.keepKeysShown?.(state); // for the next time this screen is built: a press on a row does that
    update();
  };
  const search = el("input", { type: "search", autocomplete: "off", value: state.find });
  const chips = el("div", { class: "onlys", role: "group", "aria-label": t("keys.only") });
  const head = el("thead", { role: "rowgroup" });
  const rows = el("tbody", { role: "rowgroup" });
  const list = el("div", { class: "keys-table" }, el("table", { role: "grid", "aria-label": t("view.keys") }, head, rows));
  const detailSlot = el("div");
  const openAdd = () => startAdd(() => go("#/keys/new"));
  const addButton = (fk) => el("button", { type: "button", class: "btn primary", "data-fk": fk, on: { click: openAdd } }, t("add.title"));
  const toolbarAdd = addButton("add");
  const emptyText = el("p", {});
  const emptyAdd = addButton("add-empty");
  const clear = el("button", { type: "button", class: "btn", "data-fk": "keys-clear", on: { click: () => {
    search.value = "";
    setState({ find: "", only: "all" });
    search.focus(); // this button is gone now
  } } }, t("keys.clear"));
  const empty = el("div", { class: "empty" }, emptyText, emptyAdd, clear);
  const whyEmpty = () => {
    if (deps.model.secrets.length === 0) return t("keys.empty");
    const only = chosenChip(state, deps.model);
    if (only === "all") return t("keys.no_match");
    return t(state.find.trim() === "" ? "keys.none_only" : "keys.none_both", { only: chipName(t, only) });
  };
  const count = el("p", { class: "hint", role: "status" });
  // Getting started sits in the right column while nothing is picked (D161); below 1200 that column is hidden then, so a
  // second copy under the list shows instead. CSS shows one of the two.
  const gettingStarted = el("div", { class: "starter-below" });
  const starter = (idSuffix) => deps.gettingStarted({ el, t, secrets: deps.model.secrets, projects: deps.model.projects, idSuffix });
  const formOf = (picked) => {
    if (form === "new") return addPanel();
    if (!picked) return null;
    if (form === "copy") return copyPanel(picked, query === "" ? undefined : query);
    if (form === "edit") return editPanel(picked);
    if (form === "delete") return deletePanel(picked);
    if (form === "conflict" && picked.conflicts.length > 0) return conflictPanel(picked);
    return null;
  };
  const drawDetail = () => {
    const picked = deps.model.secrets.find((s) => s.id === selectedId) ?? null;
    const open = formOf(picked);
    if (open) {
      detailSlot.replaceChildren(open);
      return;
    }
    if (!picked) {
      detailSlot.replaceChildren(el("p", { class: "pick-note" }, t("keys.pick")), el("div", { class: "starter-side" }, starter("-side")));
      return;
    }
    const label = refLabel(picked.ref);
    const users = projectsOf(picked, deps.model.projects);
    const act = (text, next, extra = "") => el("a", {
      href: panelHash("keys", picked.id, next), class: `btn ${extra}`.trim(), "data-fk": `${text}:${picked.id}`, "aria-label": `${label} ${text}`,
    }, text);
    detailSlot.replaceChildren(el("section", {},
      el("h2", {}, label),
      el("p", { class: "ref-line" }, el("span", { class: "ref" }, picked.ref), copyRefButton(deps, picked, "ref-side")),
      el("p", {}, picked.description),
      el("div", { class: "badges" },
        picked.envName ? badge(t("keys.badge_env", { name: picked.envName })) : null,
        picked.exposed ? badge(t("keys.badge_exposed"), true) : null,
        picked.conflicts.length > 0 ? badge(t("keys.badge_conflicts", { n: t.number(picked.conflicts.length) }), true) : null,
        badge(t("keys.badge_updated", { when: when(picked.updatedAt) }))),
      el("div", { class: "actions" },
        act(t("key.copy"), "copy"),
        act(t("key.edit"), "edit"),
        picked.exposed ? act(t("key.replace"), "edit", "primary") : null,
        picked.conflicts.length > 0 ? act(t("key.resolve"), "conflict", "primary") : null,
        act(t("key.delete"), "delete")),
      el("h3", {}, t("keys.used_by")),
      users.length === 0 ? el("p", { class: "hint" }, t("keys.used_by_none"))
        : el("ul", { class: "plain" }, users.map((p) => el("li", {}, el("a", { href: `#/projects/${encodeURIComponent(p.id)}`, "data-fk": `project:${p.id}` }, p.name))))));
  };
  const update = () => {
    const only = chosenChip(state, deps.model);
    if (only !== state.only) { // the chip is gone: something to do that comes later must not narrow the list by itself
      state = { ...state, only };
      deps.keepKeysShown?.(state);
    }
    const shown = shownKeys(state, deps.model, refLabel);
    const open = (s) => () => go(`#/keys/${encodeURIComponent(s.id)}`);
    redraw(gettingStarted, () => [starter("")].filter(Boolean));
    redraw(chips, () => chipsOf({ el, t, setState }, state, deps.model));
    redraw(head, () => [headOf({ el, t, setState }, state)]);
    redraw(rows, () => shown.map((s) => rowOf(deps, state, s, { selected: s.id === selectedId, users: projectsOf(s, deps.model.projects).length, open: open(s) })));
    count.textContent = deps.model.secrets.length === 0 ? "" : t("keys.count", { total: t.number(deps.model.secrets.length), shown: t.number(shown.length) });
    emptyText.textContent = whyEmpty();
    clear.hidden = deps.model.secrets.length === 0;
    emptyAdd.hidden = deps.model.secrets.length > 0;
    toolbarAdd.hidden = deps.model.secrets.length === 0;
    empty.hidden = shown.length > 0;
    list.hidden = shown.length === 0;
    if (detailSlot.querySelector("form.panel") && form) return;
    drawDetail();
  };
  search.addEventListener("input", () => setState({ find: search.value }));
  bindListKeys?.(rows, (row) => row.click());
  // title, short text, Add key, find, chips, list: the first row is in view at 1440x900
  const node = el("div", {}, el("h1", { tabIndex: -1 }, t("view.keys")),
    el("p", { class: "lede" }, t("keys.lede")),
    el("div", { class: "toolbar" }, toolbarAdd), field(t("keys.filter"), search), chips, count, list, empty, gettingStarted);
  update();
  return { node, detail: detailSlot, update, busy: () => Boolean(detailSlot.querySelector("form.panel")) };
}
