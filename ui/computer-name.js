// keyref: the name of this computer (S08-2 A5), one row of the settings screen. Loaded by app.js; every helper comes in as an
// argument. The name goes to the screen only through el() as text, never as markup. The password is in its box and in the one
// request; the box is emptied after a save, after a failed save, on cancel and when keyref locks (app.js sends "keyref-lock").
export const LOCK_EVENT = "keyref-lock";
/** @param {Record<string, any>} deps api(method, path, body), field(label, input, hint), notify(text, kind), saveBlocked(err) is the box for "nothing can be saved now" or null, onName(name, mark) is told the saved name and the id mark it needs, if any (N1) */
export function buildComputerForm({ el, t, field, api, messageOf, dropSessionOn, notify, saveBlocked = () => null, onName = () => {} }) {
  let saved = "";
  const name = el("input", { type: "text", autocomplete: "off", required: true });
  const password = el("input", { type: "password", autocomplete: "current-password", required: true });
  const blocked = el("div", {});
  const errorBox = el("p", { class: "error", role: "alert", hidden: true });
  const submit = el("button", { type: "submit", class: "btn primary" }, t("settings.computer_save"));
  const clearPassword = () => { password.value = ""; };
  const showError = (text, focusOn) => {
    errorBox.textContent = text;
    errorBox.hidden = false;
    focusOn.focus();
  };
  const reset = () => {
    name.value = saved;
    clearPassword();
    errorBox.hidden = true;
  };
  const onLock = () => {
    reset();
    if (!node.isConnected) document.removeEventListener(LOCK_EVENT, onLock);
  };
  document.addEventListener(LOCK_EVENT, onLock);
  const load = async () => {
    try {
      const got = await api("GET", "/web/device-name");
      saved = got.name ?? "";
      name.value = saved;
      onName(saved, got.mark ?? null);
    } catch (err) {
      if (!dropSessionOn(err)) notify(messageOf(err), "bad");
    }
  };
  async function onSubmit(event) {
    event.preventDefault();
    if (submit.disabled) return;
    errorBox.hidden = true;
    blocked.replaceChildren();
    if (password.value === "") return showError(t("pw.current_missing"), password);
    submit.disabled = true;
    try {
      const done = await api("POST", "/web/device-name", { password: password.value, name: name.value });
      saved = done.name;
      name.value = saved;
      onName(saved, done.mark ?? null);
      notify(t("settings.computer_saved"));
    } catch (err) {
      if (dropSessionOn(err)) return;
      const box = saveBlocked(err);
      if (box) { // the typed name stays in its box
        blocked.replaceChildren(box);
        box.focus();
      } else showError(err?.code === "bad_request" ? t("settings.computer_bad") : messageOf(err), err?.code === "wrong_password" ? password : name);
    } finally {
      clearPassword();
      submit.disabled = false;
    }
  }
  const form = el("form", { on: { submit: onSubmit } },
    field(t("settings.computer"), name, t("settings.computer_hint")),
    field(t("common.password"), password),
    errorBox,
    el("div", { class: "dialog-actions" },
      el("button", { type: "button", class: "btn", on: { click: reset } }, t("common.cancel")),
      submit));
  const node = el("section", { class: "computer-form", "aria-labelledby": "computer-title" },
    el("h2", { id: "computer-title" }, t("settings.computer")),
    blocked, form);
  void load();
  return { node, focus: () => name.focus() };
}
