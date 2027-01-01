// keyref: the initial key check screen (D135, D137), the band under the header while a check is wanted, and the lines on the
// settings tab. app.js loads this file and hands over the helpers it draws with. The typed key goes to the server once and
// the box is emptied before the answer comes (K3); nothing here keeps it.
// B (D135): the kinds of place the initial key can be kept in. Their names are place.<kind> in the language files.
export const PLACE_KINDS = ["paper", "password-manager", "safe", "trusted-person", "other"];
export const placeNames = (t) => Object.fromEntries(PLACE_KINDS.map((kind) => [kind, t(`place.${kind}`)]));

// A6: the way that was tried for real: while this vault still
// opens, move to a new one. Short here (keycheck.lost_steps); the full guide has every command.
export const lostKeySteps = (t) => t.list("keycheck.lost_steps");

export const needsCheck = (check) => check !== null && check !== undefined && check.stage !== "ok";
export const opensByItself = (check) => needsCheck(check) && !check.snoozedUntil;

const placesLine = (t, places) => (places ? t("keycheck.places", { places: places.map((p) => (t.has(`place.${p}`) ? t(`place.${p}`) : p)).join(", ") }) : null);

function stageLine(t, check) {
  if (check.stage === "overdue") return t("keycheck.stage_overdue", { date: t.day(check.dueAt) });
  if (check.stage === "due") return t("keycheck.stage_due", { date: t.day(check.overdueAt) });
  return t("keycheck.stage_ok", { date: t.day(check.dueAt) });
}

// onSkip: only before adding a key while overdue (D137); left out otherwise.
/** @param {Record<string, any>} deps */
export function buildKeyCheckView(deps) {
  const { el, t, field, api, messageOf, dropSessionOn, webdriverNotice, check, onPassed, onLater, onSkip, guideHref, printBlankCard } = deps;
  const guide = deps.guide ?? (() => null); // D150
  const osGuide = deps.osGuide ?? ((render) => render(t)); // D181
  // The link to the whole guide opens the one guide window (S08-2 B): app.js hands over guideAnchorProps. Without it, today's link.
  const guideAnchor = deps.guideAnchor ?? ((href) => ({ href, target: "_blank", rel: "noopener noreferrer" }));
  const root = el("div", {});
  const put = (...nodes) => {
    root.replaceChildren(...nodes.filter((n) => n !== null && n !== undefined && n !== false));
    root.querySelector("h1")?.focus();
  };
  const error = el("p", { class: "error", role: "alert", hidden: true });
  const fail = (err, focusOn) => {
    if (dropSessionOn(err)) return;
    error.textContent = t.has(`keycheck.error.${err?.code}`) ? t(`keycheck.error.${err?.code}`) : messageOf(err);
    error.hidden = false;
    focusOn?.focus();
  };

  const box = el("input", { type: "password", autocomplete: "off", spellcheck: "false", required: true, maxLength: 256 });
  const confirm = el("button", { type: "submit", class: "btn primary" }, t("keycheck.confirm"));
  const later = check.stage === "due"
    ? el("button", { type: "button", class: "btn", on: { click: () => api("POST", "/web/keycheck/snooze", {}).then((r) => onLater(r.check), (err) => fail(err)) } }, t("keycheck.later"))
    : null;
  const lost = el("button", { type: "button", class: "btn", on: { click: () => showLost() } }, t("keycheck.lost"));
  const skip = onSkip ? el("button", { type: "button", class: "btn", on: { click: onSkip } }, t("keycheck.skip")) : null;
  const form = el("form", { class: "keycheck-form" },
    field(t("keycheck.field"), box, t("keycheck.field_hint")),
    error,
    el("div", { class: "dialog-actions" }, lost, later, skip, confirm));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.hidden = true;
    const typed = box.value;
    box.value = ""; // K3: gone from the page before the answer, whatever it is
    confirm.disabled = true;
    try {
      onPassed((await api("POST", "/web/keycheck", { initialKey: typed })).check);
    } catch (err) {
      fail(err, box);
    } finally {
      confirm.disabled = false;
    }
  });

  function showCheck() {
    put(
      el("h1", { tabIndex: -1 }, t("keycheck.title")),
      el("p", { class: "lede" }, t("keycheck.lede")),
      el("p", {}, t("keycheck.why")),
      guide("keycheck"),
      check.places ? el("p", { class: "keycheck-places" }, placesLine(t, check.places)) : null,
      el("p", { class: "hint" }, stageLine(t, check)),
      el("div", { class: "notice warn" }, el("strong", {}, t("keycheck.chat"))),
      printBlankCard ? el("div", { class: "print-row" }, el("button", { type: "button", class: "btn", on: { click: () => printBlankCard() } }, t("keycheck.blank_print")), el("p", { class: "hint" }, t("keycheck.blank_hint"))) : null,
      ...webdriverNotice(),
      form,
    );
  }

  function showLost() {
    const back = el("button", { type: "button", class: "btn", on: { click: () => (showCheck(), box.focus()) } }, t("keycheck.back"));
    put(
      el("h1", { tabIndex: -1 }, t("keycheck.lost_title")),
      el("p", { class: "lede" }, t("keycheck.lost_lede")),
      el("p", {}, t("keycheck.lost_body")),
      osGuide((said) => el("ol", { class: "steps" }, lostKeySteps(said).map((step) => el("li", {}, step)))),
      el("p", { class: "hint" }, t("keycheck.lost_hint"),
        el("a", guideAnchor(guideHref ?? "/guide"), t("help.guide"))),
      el("div", { class: "dialog-actions" }, back),
    );
  }

  showCheck();
  return { node: root, update: () => {}, focus: () => root.querySelector("h1")?.focus() };
}

// The band under the header: on every tab while a check is wanted, with a way to it.
export function buildKeyCheckBand({ el, t, check }) {
  if (!needsCheck(check)) return null;
  const text = check.stage === "overdue"
    ? t("keycheck.band_overdue")
    : check.snoozedUntil
      ? t("keycheck.band_snoozed", { date: t.day(check.snoozedUntil) })
      : t("keycheck.band_due");
  return el("div", { class: `keycheck-band ${check.stage}` }, el("p", {}, text), el("a", { class: "btn", href: "#/keycheck" }, t("keycheck.now")));
}

// The settings tab: when the next check is, when the last one passed, and a way to check now.
/** @param {{ el: Function, t: Function, check: any, guide?: (place: string) => any }} deps guide(place): a link to that place of the guide (D150) */
export function buildKeyCheckSettings({ el, t, check, guide = () => null }) {
  const next = needsCheck(check) ? t("keycheck.settings_needed") : t("keycheck.settings_next", { date: t.day(check.dueAt) });
  return el("section", { class: "keycheck-settings", "aria-labelledby": "keycheck-settings-title" },
    el("h2", { id: "keycheck-settings-title" }, t("keycheck.title")),
    el("p", {}, next),
    el("p", { class: "hint" }, check.lastCheckAt ? t("keycheck.settings_last", { date: t.day(check.lastCheckAt) }) : t("keycheck.settings_never")),
    el("a", { class: "btn", href: "#/keycheck" }, t("keycheck.now")),
    guide("keycheck"));
}
