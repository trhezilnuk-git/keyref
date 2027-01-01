// keyref setup screen (plan task 11; the start screen is SCR-001 to 003 of the backup design). Loaded by app.js only while the device is not set up. Everything that is drawn goes
// through el() and textContent. The initial key is only ever in the answer of POST /web/setup/new: it is drawn once, and
// the page forgets it (the variable and the nodes) the moment the person says they wrote it down.
// The ?query of this file goes to its helpers, so a test that loads the view as a module gets module helpers.
const { buildAddressCard, isRefusal, reasonLines } = await import(`./remote.js${new URL(import.meta.url).search}`);
const { buildEmptyRestore } = await import(`./restore-view.js${new URL(import.meta.url).search}`);
const MIN_PASSWORD_LENGTH = 12;

// The text for an error: the server's reason word first (a fixed word, never data), then the error code, then the page's
// own words. Both pick a key setup.error.<word> in the language files.
export function setupMessage(err, messageOf, t) {
  const own = (word) => (typeof word === "string" && t.has(`setup.error.${word}`) ? t(`setup.error.${word}`, { n: MIN_PASSWORD_LENGTH }) : null);
  // the repository was good when it was looked at and is not any more
  const refused = () => (isRefusal(t, err?.reason) ? reasonLines(t, { reason: err.reason }).title : null);
  return own(err?.reason) ?? refused() ?? own(err?.code) ?? messageOf(err);
}

// places: the names of the kinds of place (B, D135), from ui/keycheck.js. printKeyCard(data) and saveKeyCard(data) make the recovery
// card with the key on it (D147), data = { initialKey, repo, places }: they run in the page and nothing here sends the key anywhere.
// The address of a repository is a choice (REQ-001): without one everything stays on this computer. The server checks the repository
// again on its own. onDone(reply, about): about = { repo, account } of the chosen repository, or null.
/** @param {Record<string, any>} deps */
export function buildSetupView(deps) {
  const { el, t, field, secretInput, webdriverNotice, api, messageOf, places, printKeyCard, saveKeyCard, onDone } = deps;
  const clearCard = deps.clearCard ?? (() => {}); // G2: a card with the key in it is taken out of the page whenever this screen changes
  const guide = deps.guide ?? (() => null); // D150: guide(place) is a link that opens that place of the guide in a new window
  const { osGuide } = deps; // D181: ui/os-guide.js
  const root = el("div", {});
  const say = (err) => setupMessage(err, messageOf, t);
  let step = "start"; // start, join, restore, key, retype: the language cannot be changed on the last two
  const heading = (text) => el("h1", { tabIndex: -1 }, text);

  function put(...nodes) {
    clearCard();
    // replaceChildren turns null into the text "null" (el() drops it, this path did not): webdriverNotice() can hand one back
    root.replaceChildren(...nodes.filter((node) => node !== null && node !== undefined && node !== false));
    root.querySelector("h1")?.focus();
  }

  const errorBox = () => el("p", { class: "error", role: "alert", hidden: true });

  function showError(box, text) {
    box.textContent = text;
    box.hidden = false;
  }

  // Two password boxes and the rule for them. read() answers null (after saying why) when the rule is not met.
  function passwordFields(box) {
    const first = el("input", { type: "password", autocomplete: "new-password", required: true });
    const second = el("input", { type: "password", autocomplete: "new-password", required: true });
    const nodes = [
      el("input", { type: "text", autocomplete: "username", value: "keyref", hidden: true, tabIndex: -1, "aria-hidden": "true", readonly: true }), // the account name password managers ask for; never sent
      field(t("pw.new"), first, t("setup.pw_hint", { n: MIN_PASSWORD_LENGTH })),
      field(t("pw.confirm"), second),
    ];
    const read = () => {
      if (first.value.length < MIN_PASSWORD_LENGTH) {
        showError(box, t("setup.error.bad_request", { n: MIN_PASSWORD_LENGTH }));
        first.focus();
        return null;
      }
      if (first.value !== second.value) {
        showError(box, t("setup.pw_mismatch"));
        second.focus();
        return null;
      }
      return first.value;
    };
    const clear = () => {
      first.value = "";
      second.value = "";
    };
    return { nodes, read, clear };
  }

  function keyMissing(key, box) {
    if (key.value.trim() !== "") return false;
    showError(box, t("setup.error.wrong_initial_key"));
    key.focus();
    return true;
  }

  // A form that sends a request: the button waits, a failure is written beside the form, a success goes on.
  function submitting(form, button, box, { prepare, send, fail }) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      box.hidden = true;
      const ready = prepare();
      if (ready === null) return;
      button.disabled = true;
      try {
        onDone(await send(ready), about());
      } catch (err) {
        fail();
        showError(box, say(err));
      } finally {
        button.disabled = false;
      }
    });
  }

  const backButton = () => el("button", { type: "button", class: "btn", on: { click: startNew } }, t("setup.back"));
  const about = () => (card.choice() ? { repo: card.state().probe.repo, account: card.state().probe.account } : null);

  // ---- get the vault that is in the person's own repository ----
  function remoteForm() {
    step = "join";
    const key = secretInput();
    const box = errorBox();
    const passwords = passwordFields(box);
    const button = el("button", { type: "submit", class: "btn primary" }, t("setup.join_button"));
    const form = el("form", {}, field(t("keycheck.field"), key, t("setup.join_hint")), ...passwords.nodes, box, el("div", { class: "dialog-actions" }, backButton(), button));
    submitting(form, button, box, {
      prepare: () => (keyMissing(key, box) ? null : passwords.read()),
      send: (password) => api("POST", "/web/setup/remote", { ...card.choice(), initialKey: key.value, password }),
      fail: passwords.clear,
    });
    put(
      heading(t("setup.join_title")),
      el("p", { class: "lede" }, t("setup.join_lede", { repo: card.repo() })),
      guide("setup.join"),
      ...webdriverNotice(),
      form,
    );
    key.focus();
  }

  // ---- an empty computer and a backup file ----
  function restoreForm() {
    step = "restore";
    const box = errorBox();
    put(...buildEmptyRestore({ el, t, field, secretInput, api, messageOf, passwords: passwordFields(box), errorBox: box, onDone: (reply) => onDone(reply, null), onBack: startNew, guide, osGuide }).nodes);
  }

  // ---- a new vault: show the key once, then ask for it again ----
  function retypeForm(pendingId, chosen) {
    step = "retype";
    const key = secretInput();
    const box = errorBox();
    const passwords = passwordFields(box);
    const button = el("button", { type: "submit", class: "btn primary" }, t("setup.finish"));
    const form = el("form", {}, field(t("setup.retype_field"), key, t("setup.retype_hint")), ...passwords.nodes, box, button);
    submitting(form, button, box, {
      prepare: () => (keyMissing(key, box) ? null : passwords.read()),
      send: (password) => api("POST", "/web/setup/new/confirm", { pendingId, initialKey: key.value, password, places: chosen, remote: card.choice() }),
      fail: passwords.clear,
    });
    put(heading(t("setup.retype_title")), el("p", { class: "lede" }, t("setup.retype_lede")), guide("setup.retype"), ...webdriverNotice(), form);
    key.focus();
  }

  // B (D135): two different kinds of place, so one lost copy is not the end. Kinds only: no free text is kept.
  function placeChoices(box) {
    const boxes = Object.entries(places).map(([kind, name]) => {
      const input = el("input", { type: "checkbox", name: "place", value: kind, id: `place-${kind}` });
      return { kind, input, node: el("div", { class: "field check" }, input, el("label", { htmlFor: `place-${kind}` }, name)) };
    });
    const node = el("fieldset", { class: "places" }, el("legend", {}, t("setup.places_legend")), boxes.map((b) => b.node));
    const picked = () => boxes.filter((b) => b.input.checked).map((b) => places[b.kind]); // names, so far: the card shows them
    const read = () => {
      const chosen = boxes.filter((b) => b.input.checked).map((b) => b.kind);
      if (chosen.length === 2) return chosen;
      showError(box, t("setup.places_error"));
      boxes[0]?.input.focus();
      return null;
    };
    return { node, read, picked };
  }

  function showKey({ pendingId, initialKey }) {
    step = "key";
    const saved = el("input", { type: "checkbox", required: true, id: "saved" });
    const next = el("button", { type: "submit", class: "btn primary" }, t("setup.key_next"));
    const keyBox = el("p", { class: "ident initial-key", tabIndex: 0, "aria-label": t("keycheck.field") }, initialKey);
    const box = errorBox();
    const where = placeChoices(box);
    const cardData = () => ({ initialKey, repo: card.repo(), places: where.picked() });
    const cardSaid = el("p", { class: "hint", role: "status" });
    const print = el("button", { type: "button", class: "btn", on: { click: () => {
      try {
        printKeyCard(cardData());
        cardSaid.textContent = "";
      } catch {
        cardSaid.textContent = t("setup.card_failed");
      }
    } } }, t("setup.card_print"));
    const save = el("button", { type: "button", class: "btn", on: { click: async () => {
      try {
        cardSaid.textContent = t("setup.card_saved", { name: await saveKeyCard(cardData()) });
      } catch {
        cardSaid.textContent = t("setup.card_failed"); // the browser's own words are not shown
      }
    } } }, t("setup.card_save"));
    const risks = el("ul", { class: "card-risks" }, ["file", "where", "pdf", "print", "content", "steps", "name"].map((k) => el("li", {}, t(`setup.card_risk_${k}`))));
    const form = el("form", {}, el("div", { class: "field check" }, saved, el("label", { htmlFor: "saved" }, t("setup.key_saved"))), where.node, box, next);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      box.hidden = true;
      const chosen = where.read();
      if (chosen === null) return;
      keyBox.textContent = ""; // gone from the page: it cannot be shown again
      retypeForm(pendingId, chosen);
    });
    put(
      heading(t("keycheck.field")),
      el("div", { class: "notice warn" },
        el("strong", {}, t("setup.key_once_title")),
        el("p", {}, t("setup.key_once_body"))),
      el("p", { class: "lede" }, t("setup.key_lede")),
      guide("setup.key"),
      keyBox,
      el("div", { class: "print-row" }, el("p", {}, el("strong", {}, t("setup.card_hint"))), risks, el("div", { class: "dialog-actions" }, print, save), guide("setup.card"), cardSaid),
      form,
    );
  }

  // ---- the start: where to keep it, then a new vault, a vault from GitHub, or a backup file ----
  const GATE_ID = "setup-gate";
  // What the buttons wait for, by the state of the address box. aria-disabled, not disabled, keeps them in the tab order, so the
  // reason tied by aria-describedby is read; a press sends nothing.
  function gateOf({ kind, probe }) {
    if (kind === "empty") return { make: true, join: false, why: "setup.gate.empty" };
    if (kind === "asked") return { make: false, join: false, why: "setup.gate.asked" };
    if (kind !== "mine") return { make: false, join: false, why: "setup.gate.typed" };
    return probe.vault === "none" ? { make: true, join: false, why: "setup.gate.no_vault" } : { make: false, join: true, why: "setup.gate.has_vault" };
  }
  const startBox = errorBox();
  const isOff = (button) => button.getAttribute("aria-disabled") === "true";
  async function makeVault() {
    startBox.hidden = true;
    make.disabled = true;
    try {
      showKey(await api("POST", "/web/setup/new", {}));
    } catch (err) {
      showError(startBox, say(err));
    } finally {
      make.disabled = false;
    }
  }
  const restore = el("button", { type: "button", class: "btn", on: { click: restoreForm } }, t("setup.new_restore"));
  const join = el("button", { type: "button", class: "btn", on: { click: () => isOff(join) || remoteForm() } }, t("setup.new_join"));
  const make = el("button", { type: "button", class: "btn primary", on: { click: () => isOff(make) || makeVault() } }, t("setup.new_button"));
  const local = el("p", { class: "local-only" }, el("span", { class: "badge" }, t("setup.local_badge")), " ", t("setup.local_note"));
  const gateNote = el("p", { id: GATE_ID, class: "gate-note" });
  const buttons = el("div", { class: "dialog-actions" }, restore, join, make);
  function followAddress() {
    const state = card.state();
    const gate = gateOf(state);
    for (const [button, open] of [[make, gate.make], [join, gate.join]]) {
      if (open) for (const name of ["aria-disabled", "aria-describedby"]) button.removeAttribute(name);
      else {
        button.setAttribute("aria-disabled", "true");
        button.setAttribute("aria-describedby", GATE_ID);
      }
    }
    gateNote.textContent = t(gate.why);
    local.hidden = state.kind !== "empty";
    buttons.hidden = gateNote.hidden = state.kind === "refused"; // the reason has its own three buttons
  }
  let card = null;
  card = buildAddressCard({ el, t, field, api, messageOf, guide, osGuide, onChange: () => card && followAddress(), onLocal: makeVault });

  function startNew() {
    step = "start";
    startBox.hidden = true;
    followAddress();
    put(
      heading(t("setup.new_title")),
      el("p", { class: "lede" }, t("setup.new_lede")),
      guide("setup.start"),
      card.node,
      local,
      ...webdriverNotice(),
      startBox,
      buttons,
      gateNote,
      guide("setup.create"),
    );
  }

  startNew();
  // A new language is safe to draw again only before the key is on the screen: after that, drawing again would lose it.
  return { node: root, update: () => {}, focus: () => root.querySelector("h1")?.focus(), busy: () => step === "key" || step === "retype" };
}
