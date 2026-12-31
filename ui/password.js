// keyref password change form (D74). Loaded by app.js; every helper comes in as an argument, so the form can be tested
// without a browser. All text goes through el() and textContent. The passwords are only in the three boxes and in the
// one request: they are emptied after a success and never written anywhere else.
export const MIN_PASSWORD_LENGTH = 12;

/** @param {Record<string, any> & { guide?: (place: string) => any }} deps guide(place): a link to that place of the guide (D150) */
export function buildPasswordForm({ el, t, field, api, messageOf, dropSessionOn, notify, webdriverNotice, guide = () => null }) {
  const lengthRule = t("pw.length", { n: MIN_PASSWORD_LENGTH });
  const current = el("input", { type: "password", autocomplete: "current-password", required: true });
  const first = el("input", { type: "password", autocomplete: "new-password", required: true });
  const second = el("input", { type: "password", autocomplete: "new-password", required: true });
  const errorBox = el("p", { class: "error", role: "alert", hidden: true });
  const submit = el("button", { type: "submit", class: "btn primary" }, t("pw.submit"));

  const showError = (text, focusOn) => {
    errorBox.textContent = text;
    errorBox.hidden = false;
    focusOn.focus();
  };

  // Answers the text and the box to look at when the input breaks a rule, or null when it is fine.
  const problem = () => {
    if (current.value === "") return [t("pw.current_missing"), current];
    if (first.value.length < MIN_PASSWORD_LENGTH) return [lengthRule, first];
    if (first.value !== second.value) return [t("pw.mismatch"), second];
    return null;
  };

  const fail = (err) => {
    if (dropSessionOn(err)) return;
    if (err?.code === "wrong_password") {
      current.value = "";
      return showError(messageOf(err), current);
    }
    showError(err?.code === "bad_request" ? lengthRule : messageOf(err), current);
  };

  async function onSubmit(event) {
    event.preventDefault();
    if (submit.disabled) return;
    errorBox.hidden = true;
    const wrong = problem();
    if (wrong) return showError(wrong[0], wrong[1]);
    submit.disabled = true;
    try {
      await api("POST", "/web/password", { password: current.value, newPassword: first.value });
      current.value = "";
      first.value = "";
      second.value = "";
      notify(t("pw.done"));
      current.focus();
    } catch (err) {
      fail(err);
    } finally {
      submit.disabled = false;
    }
  }

  // the account name password managers ask for beside a password: hidden, fixed, never sent
  const form = el("form", { on: { submit: onSubmit } },
    el("input", { type: "text", autocomplete: "username", value: "keyref", hidden: true, tabIndex: -1, "aria-hidden": "true", readonly: true }),
    field(t("pw.current"), current),
    field(t("pw.new"), first, t("pw.new_hint", { n: MIN_PASSWORD_LENGTH })),
    field(t("pw.confirm"), second),
    errorBox,
    el("div", { class: "dialog-actions" }, submit));

  const node = el("section", { class: "password-form", "aria-labelledby": "password-title" },
    el("h2", { id: "password-title" }, t("pw.title")),
    el("p", { class: "lede" }, t("pw.lede")),
    el("p", { class: "hint" }, t("pw.hint")),
    guide("password"),
    ...webdriverNotice(),
    form);
  return { node, focus: () => current.focus() };
}
