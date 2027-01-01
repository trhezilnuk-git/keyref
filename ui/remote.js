// keyref: the repository of the data (design 4.3 and 5.2, screens SCR-001 to 003, 007, 008, 011). The server's gate decides
// whether a repository may be used; this file shows its answer: the check results, "is this your own account?", and for a
// refusal the reason and what to do. Nothing is sent to a repository before the person said yes.
// The ?query of this file goes to its helper, so a test that loads the view as a module gets a module helper.
const { buildPanel, withCode } = await import(`./shell.js${new URL(import.meta.url).search}`);
const { backupChoice, choiceNote } = await import(`./backup-choice.js${new URL(import.meta.url).search}`);

// These say the same to a person: keyref could not ask GitHub.
const CANNOT_CHECK = ["no-gh", "signed-out", "offline", "no-access", "bad-answer", "git-blocked"];
// Fixed on GitHub, not by typing another address: keyref then goes on with the address it remembers.
const REMEMBERED = ["public", "shared", "invited", "deploy-key", "moved", "account-changed"];
const HOLD = Symbol("the panel stays open"); // thrown by onSubmit when the panel already says what is missing

const reasonKey = (reason) => `remote.reason.${CANNOT_CHECK.includes(reason) ? "cannot-check" : reason}`;
export const isRefusal = (t, reason) => typeof reason === "string" && t.list(reasonKey(reason)).length > 0;

/** The reason as text: the title, what happened, what to do. where: "field" beside an address box, else "settings". */
export function reasonLines(t, { reason, repo, account, where = "settings" }) {
  const [title = String(reason), what = "", ...todo] = t.list(reasonKey(reason), {
    repo: repo || t("remote.this_repo"),
    owner: repo?.split("/")[0] || t("remote.no_account"),
    account: account || t("remote.no_account"),
    put: t(`remote.put_${where}`),
    again: t(`remote.again_${where}`),
  });
  // Where it is known why GitHub could not be asked, that is the title, in the words of the alert band.
  if (t.has(`alert.why.${reason}`)) return { title: t(`alert.why.${reason}`).replace(/\.$/, ""), what: `${title}.`, todo };
  return { title, what, todo };
}

/** Why nothing is sent, in one sentence for the alert band: the title of the settings. */
export function whyStopped(t, { reason, repo, account }) {
  const why = reasonLines(t, { reason, repo, account }).title.replace(/^[^:]*: /, "");
  return `${why[0].toUpperCase()}${why.slice(1)}.`;
}

export function reasonNodes({ el, t, osGuide = (render) => render(t), ...about }) {
  const { title, what } = reasonLines(t, about);
  return [
    el("div", { class: "notice danger", role: "alert" }, el("strong", {}, title), el("p", {}, what)),
    el("h3", {}, t("remote.todo")),
    osGuide((said) => el("ol", { class: "steps reason-todo" }, reasonLines(said, about).todo.map((line) => el("li", {}, withCode(el, line))))),
  ];
}

// The rows of a repository that passed. vault: [badge, note, good], only where the vault in the repository matters.
function stepList({ el, t, account = null, repo = null, vault = null }) {
  const row = (name, badge, { detail = null, note = null, good = true } = {}) => el("li", { class: "github-step" },
    el("span", { class: "github-name" }, name), el("span", { class: good ? "badge ok" : "badge" }, badge),
    detail ? el("span", { class: "ident" }, detail) : null, note ? el("p", { class: "github-fix" }, note) : null);
  const ok = t("remote.ok");
  return el("ul", { class: "github-steps", "aria-label": t("remote.steps") },
    row(t("remote.step_signin"), ok, { detail: account }),
    row(t("remote.step_owner"), ok, { detail: repo }),
    row(t("remote.step_private"), ok),
    row(t("remote.step_alone"), ok, { note: t("remote.step_alone_note") }),
    vault ? row(t("remote.step_vault"), vault[0], { note: vault[1], good: vault[2] }) : null);
}

// The question gets the focus itself, never its "yes": one Enter cannot answer it.
function questionBox({ el, t, account, repo, id }, ...body) {
  const ask = el("strong", { id, tabIndex: -1 }, t("remote.question", { account, repo }));
  return { node: el("div", { class: "notice own-question", role: "group", "aria-labelledby": id }, ask, ...body), focus: () => ask.focus() };
}

const addressInput = (el, t) => el("input", { type: "text", inputmode: "url", autocomplete: "off", spellcheck: "false", maxLength: 512, placeholder: t("remote.address_placeholder") });

// ---- the first setup ----

/**
 * The address box of the start screen. state().kind: empty, typed, checking, refused, asked, mine. choice() is what the setup sends
 * as `remote`: null until the person said "this is my account".
 * @param {Record<string, any>} deps onChange(): the state changed; onLocal(): "store only on this computer and go on"
 */
export function buildAddressCard({ el, t, field, api, messageOf, guide = () => null, osGuide, onChange = () => {}, onLocal = () => {} }) {
  let state = { kind: "empty" };
  let turn = 0; // goes up when the address changes: an answer about the old one is not shown
  const input = addressInput(el, t);
  const hint = el("p", { class: "hint", id: "addr-hint" }, t("remote.address_hint"));
  const rules = el("ul", { class: "addr-rules" }, el("li", {}, t("remote.rule_private")), el("li", {}, t("remote.rule_code")));
  const result = el("div", {});
  const said = el("p", { class: "hint", role: "status" });
  const check = el("button", { type: "submit", class: "btn" }, t("remote.check"));
  const clear = el("button", { type: "button", class: "btn", on: { click: () => (reset(), input.focus()) } }, t("remote.clear"));
  const goOn = el("button", { type: "button", class: "btn primary", on: { click: () => (reset(), onLocal()) } }, t("remote.local_go_on"));
  const question = el("div", {});

  function set(next) {
    state = next;
    const { kind } = state;
    const fresh = kind === "empty" || kind === "typed" || kind === "checking";
    hint.hidden = !fresh;
    rules.hidden = !fresh;
    check.textContent = t(fresh ? "remote.check" : "remote.recheck");
    check.disabled = kind === "checking";
    if (kind === "empty") check.setAttribute("aria-disabled", "true");
    else check.removeAttribute("aria-disabled");
    clear.hidden = kind !== "refused" && kind !== "mine";
    goOn.hidden = kind !== "refused";
    result.replaceChildren(...resultNodes());
    question.replaceChildren();
    onChange();
  }
  function resultNodes() {
    if (state.kind === "refused") return [...reasonNodes({ el, t, osGuide, ...state, where: "field" }), el("p", { class: "hint" }, t("remote.refused_hint"))];
    if (state.kind !== "asked" && state.kind !== "mine") return [];
    const { account, repo, vault } = state.probe;
    const row = vault === "none" ? [t("remote.vault_none"), t("remote.vault_none_note"), false] : [t("remote.vault_found"), t("remote.vault_found_note"), true];
    return [stepList({ el, t, account, repo, vault: row }), state.kind === "mine" ? el("p", { class: "github-said" }, t("remote.mine", { repo })) : null].filter(Boolean);
  }
  function reset() {
    turn += 1;
    input.value = "";
    said.textContent = "";
    set({ kind: "empty" });
  }
  function ask(probe, address) {
    set({ kind: "asked", probe });
    const { account, repo } = probe;
    const box = questionBox({ el, t, account, repo, id: "own-question" }, el("p", {}, t("remote.question_body")),
      el("div", { class: "dialog-actions" },
        el("button", { type: "button", class: "btn", on: { click: () => (reset(), input.focus()) } }, t("remote.no")),
        el("button", { type: "button", class: "btn", on: { click: () => (set({ kind: "mine", probe, address }), clear.focus()) } }, t("remote.yes"))));
    question.replaceChildren(box.node);
    box.focus();
  }
  async function look() {
    const address = input.value.trim();
    if (address === "") return input.focus();
    const before = state.kind === "refused" ? state.reason : null;
    const mine = ++turn;
    set({ kind: "checking" });
    said.textContent = t("remote.checking");
    try {
      const probe = await api("POST", "/web/remote/probe", { address });
      if (mine !== turn) return;
      said.textContent = "";
      if (probe.ok) return ask(probe, address);
      set({ kind: "refused", reason: probe.reason, repo: probe.repo, account: probe.account });
      if (before === probe.reason) said.textContent = t("remote.just_checked", { when: t.second(new Date().toISOString()) });
    } catch (err) {
      if (mine !== turn) return;
      set({ kind: "typed" });
      said.textContent = messageOf(err);
    }
  }
  input.addEventListener("input", () => {
    turn += 1;
    said.textContent = "";
    set({ kind: input.value.trim() === "" ? "empty" : "typed" });
  });
  const form = el("form", { on: { submit: (event) => (event.preventDefault(), look()) } },
    field(t("remote.address"), input), hint, rules, result, said, el("div", { class: "dialog-actions" }, check, clear, goOn));
  input.setAttribute("aria-describedby", "addr-hint");
  const node = el("div", {},
    el("section", { class: "github", "aria-labelledby": "addr-title" },
      el("h2", { id: "addr-title" }, t("remote.address_title"), " ", el("span", { class: "badge" }, t("remote.optional"))), guide("setup.github"), form),
    question);
  set(state);
  return {
    node,
    state: () => state,
    choice: () => (state.kind === "mine" ? { address: state.address, ownerId: state.probe.ownerId } : null),
    repo: () => (state.kind === "mine" ? state.probe.repo : null),
    focus: () => input.focus(),
  };
}

// ---- settings: GitHub backup ----

/** The line under "GitHub backup" in the settings list. */
export function remoteLine(t, remote) {
  if (!remote) return t("settings.unread");
  if (remote.mode === "off") return t("settings.remote_off");
  const about = { repo: remote.repo || t("remote.this_repo") };
  if (remote.mode === "on") return t("settings.remote_on", about);
  return t(remote.reason === "ask" ? "settings.remote_ask" : "settings.remote_stopped", about);
}

/**
 * form: null, "change" (also: turn on) or "off". deps.model.remote is the status the page last read; setRemote(status) puts a new
 * one in place. deps.model.refused: the setup could not connect the address: { reason, repo, account }.
 * @param {Record<string, any>} deps
 */
export function buildRemoteSettings(deps) {
  const { el, t, field, accountName, nextFieldId, api, messageOf, dropSessionOn, saveBlocked, notify, setRemote, guide = () => null, osGuide, form = null } = deps;
  const go = (hash) => { location.hash = hash; };
  const back = () => go("#/settings/github");
  const slot = el("div", {});
  const remote = () => deps.model.remote ?? null;
  const choice = () => backupChoice(deps.model);
  const panel = (opts) => buildPanel({ el, t, field, accountName, nextFieldId, messageOf, saveBlocked, ...opts, onError: (err) => err === HOLD || dropSessionOn(err) || opts.onError?.(err) === true });
  const done = (status, text) => {
    setRemote(status);
    notify(text);
    if (form === null) draw();
    else back();
  };

  // ---- give or change the address ----
  function changePanel() {
    const off = remote()?.mode === "off";
    const input = addressInput(el, t);
    const said = el("p", { class: "hint", role: "status" });
    const result = el("div", {});
    const own = el("input", { type: "checkbox", id: "own-yes" });
    const check = el("button", { type: "button", class: "btn", on: { click: () => look() } }, t("remote.check"));
    let probe = null;
    let turn = 0;
    const forget = () => {
      turn += 1;
      probe = null;
      own.checked = false;
      said.textContent = "";
      result.replaceChildren();
    };
    const refuse = (reason, about) => {
      forget();
      check.textContent = t("remote.recheck");
      result.replaceChildren(...reasonNodes({ el, t, osGuide, reason, ...about, where: "field" }));
    };
    async function look() {
      const address = input.value.trim();
      forget();
      if (address === "") return input.focus();
      const mine = turn;
      check.disabled = true;
      said.textContent = t("remote.checking");
      try {
        const answer = await api("POST", "/web/remote/probe", { address });
        if (mine !== turn) return;
        said.textContent = "";
        if (!answer.ok) return refuse(answer.reason, answer);
        // the server would refuse these two when it connects, so nobody is asked about them
        if (answer.vault === "other") return refuse("other-vault", answer);
        if (answer.vault === "unknown") return refuse("vault-unreadable", answer);
        probe = answer;
        const vault = t(answer.vault === "same" ? "remote.passed_same" : "remote.passed_none");
        const box = questionBox({ el, t, account: answer.account, repo: answer.repo, id: "own-question" }, el("p", {}, t("remote.passed", { vault })),
          el("div", { class: "field check" }, own, el("label", { htmlFor: "own-yes" }, t("remote.yes"))));
        result.replaceChildren(box.node);
        box.focus();
      } catch (err) {
        if (mine === turn && !dropSessionOn(err)) said.textContent = messageOf(err);
      } finally {
        check.disabled = false;
      }
    }
    input.addEventListener("input", forget);
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault(); // Enter in the address checks it; it never sends the panel
      void look();
    });
    return panel({
      title: t(off ? "remote.turn_on" : "remote.change"),
      intro: [el("p", {}, t(off ? "remote.turn_on_lede" : "remote.change_lede")), guide("setup.github")],
      fields: [field(t(off ? "remote.address" : "remote.new_address"), input), el("div", {}, check), said, result],
      confirm: t(off ? "remote.send_confirm" : "remote.change_confirm"),
      onCancel: back,
      onError: (err) => {
        if (!isRefusal(t, err?.reason)) return false;
        refuse(err.reason, { repo: probe?.repo, account: probe?.account });
        return true;
      },
      async onSubmit(password) {
        if (probe === null) await look();
        if (probe === null) throw HOLD;
        if (!own.checked) {
          said.textContent = t("remote.yes_first");
          own.focus();
          throw HOLD;
        }
        const { repo, ownerId } = probe;
        done(await api("POST", "/web/remote/connect", { password, address: input.value.trim(), ownerId }), t("remote.connected", { repo }));
      },
    }).form;
  }

  // ---- off ----
  function offPanel() {
    const other = choice().files;
    const box = (cls, title, body) => el("div", { class: cls }, el("strong", {}, title), el("p", {}, body));
    const files = other === "done"
      ? box("notice", t("remote.off_files_on"), t("remote.off_files_on_body", { folder: deps.model.backup.folder.dir }))
      : other === "off"
        ? box("notice warn", t("remote.off_files_off"), t("remote.off_files_off_body"))
        : box("notice warn", t(other === "unread" ? "backup.unread" : "remote.off_files_weak"), t("remote.off_files_weak_body"));
    return panel({
      title: t("remote.off_title"),
      intro: [el("p", {}, t("remote.off_lede")), files],
      confirm: t("remote.turn_off"),
      danger: true,
      onCancel: back,
      onSubmit: async (password) => done(await api("POST", "/web/remote/off", { password }), t("remote.off_done")),
    }).form;
  }

  // ---- ask again (SCR-011): it passed now, and it did not before, so a person says whose account it is ----
  function askNodes(status) {
    const { repo } = status;
    const account = status.account ?? repo.split("/")[0];
    const own = el("input", { type: "checkbox", id: "own-yes", required: true });
    const said = el("p", { class: "error", role: "alert", hidden: true });
    const say = (text) => {
      said.textContent = text;
      said.hidden = false;
    };
    const box = questionBox({ el, t, account, repo, id: "own-question" }, el("p", {}, t("remote.ask_body", { account })), el("p", {}, t("remote.ask_warn", { account })),
      el("div", { class: "field check" }, own, el("label", { htmlFor: "own-yes" }, t("remote.ask_yes", { account }))));
    const link = (hash, text) => el("a", { class: "btn", href: hash }, text);
    const asked = panel({
      title: t("remote.ask_title"),
      intro: [box.node],
      fields: [said],
      confirm: t("remote.send_confirm"),
      instead: [link("#/settings/github/off", t("remote.ask_no")), link("#/settings/github/change", t("remote.ask_other"))],
      focusFirst: box.focus,
      onCancel: () => { own.checked = false; },
      onError: (err) => {
        if (!isRefusal(t, err?.reason)) return false;
        setRemote({ ...status, mode: "stopped", reason: err.reason });
        draw();
        return true;
      },
      async onSubmit(password) {
        if (!own.checked) {
          say(t("remote.yes_first"));
          throw HOLD;
        }
        const address = `https://github.com/${repo}`;
        const probe = await api("POST", "/web/remote/probe", { address }); // the number of the account the person is looking at
        if (!probe.ok) throw Object.assign(new Error(probe.reason), { code: "conflict", reason: probe.reason });
        if (probe.account !== account) {
          setRemote({ ...status, account: probe.account });
          draw();
          notify(t("remote.ask_changed"), "bad");
          throw HOLD;
        }
        done(await api("POST", "/web/remote/connect", { password, address, ownerId: probe.ownerId }), t("remote.connected", { repo }));
      },
    });
    return [el("p", { class: "lede" }, t("remote.ask_lede")), facts(status, "remote.waiting", "badge warn", "remote.account_now"), asked.form];
  }

  // ---- how it is now ----
  function facts(status, word, badge, accountKey = "remote.account") {
    return el("dl", { class: "facts" },
      el("dt", {}, t("remote.status")), el("dd", {}, el("span", { class: badge }, t(word)), " ", status.checkedAt ? t("remote.last_check", { when: t.date(status.checkedAt) }) : t("remote.not_checked")),
      status.repo ? [el("dt", {}, t("remote.repo")), el("dd", {}, el("span", { class: "ident" }, status.repo))] : null,
      status.account ? [el("dt", {}, t(accountKey)), el("dd", {}, el("span", { class: "ident" }, status.account))] : null);
  }
  function statusNodes(status) {
    const said = el("p", { class: "hint", role: "status" });
    const recheck = el("button", { type: "button", class: "btn", "data-fk": "remote-recheck", on: { click: async () => {
      recheck.disabled = true;
      said.textContent = t("remote.checking");
      try {
        const next = await api("POST", "/web/remote/recheck", {});
        setRemote(next);
        draw(t("remote.just_checked", { when: t.second(new Date().toISOString()) }));
      } catch (err) {
        if (!dropSessionOn(err)) said.textContent = messageOf(err);
      } finally {
        recheck.disabled = false;
      }
    } } }, t("remote.recheck"));
    const link = (form, key) => el("a", { class: "btn", href: `#/settings/github/${form}` }, t(key));
    const on = status.mode === "on";
    return [
      el("p", { class: "lede" }, t("remote.lede")),
      facts(status, on ? "remote.on" : "remote.stopped", on ? "badge ok" : "badge warn"),
      on && status.checkedAt ? stepList({ el, t }) : null,
      on && status.inherited && status.account ? el("div", { class: "notice" }, el("p", {}, t("remote.inherited", status))) : null,
      ...(on ? [] : reasonNodes({ el, t, osGuide, ...status })),
      !on && REMEMBERED.includes(status.reason) ? el("p", { class: "hint" }, t("remote.remembered")) : null,
      on ? null : guide("remote.stopped"),
      said,
      el("div", { class: "actions" }, recheck, link("change", "remote.change"), link("off", status.reason === "address" ? "remote.clear" : "remote.turn_off")),
    ].filter(Boolean);
  }
  function offNodes() {
    const refused = deps.model.refused ?? null;
    return [
      ...(refused ? [el("div", { class: "notice warn" }, el("p", {}, t("setup.remote_failed"))), ...reasonNodes({ el, t, osGuide, ...refused })] : []),
      el("dl", { class: "facts" }, el("dt", {}, t("remote.status")), el("dd", {}, el("span", { class: "badge" }, t("remote.off")))),
      el("p", { class: "lede" }, t("remote.off_note")),
      guide("setup.github"),
      el("div", { class: "actions" }, el("a", { class: choice().files === "done" ? "btn" : "btn primary", href: "#/settings/github/change" }, t("remote.turn_on"))),
    ].filter(Boolean);
  }

  const state = () => JSON.stringify([remote(), choice()]);
  let shown = "";
  function draw(said = null) {
    const status = remote();
    shown = state();
    const title = el("h2", {}, t("remote.title"));
    if (status === null) return slot.replaceChildren(title, el("p", { class: "error" }, t("remote.unread")));
    if (form === "change") return slot.replaceChildren(changePanel());
    if (form === "off" && status.mode !== "off") return slot.replaceChildren(offPanel());
    const kept = document.activeElement?.dataset?.fk;
    slot.replaceChildren(title, choiceNote({ el, t, choice: choice(), side: "github" }), ...(status.mode === "off" ? offNodes() : status.reason === "ask" ? askNodes(status) : statusNodes(status)));
    if (said !== null) for (const line of slot.querySelectorAll(".hint")) if (line.getAttribute?.("role") === "status") line.textContent = said;
    if (kept) slot.querySelector(`[data-fk="${kept}"]`)?.focus();
  }
  // A panel holds an address or a password: it stays, whatever the poll brings.
  const update = () => {
    if (slot.querySelector("form.panel") || state() === shown) return;
    draw();
  };
  draw();
  return { node: slot, update };
}
