// keyref: the search in the top bar (D141 C6). One box for keys, projects, the log and help; picking a result goes to
// its place. app.js hands over el(), t() and items(), which answers { items: [{ group, label, words, go }], note }. The
// term stays in the box: it is never kept, sent or logged, and it is emptied when a result is picked or Esc is pressed.
// Key values are not among the words: the page never has them.
export const SEARCH_LIMIT = 30;

const fold = (text) => String(text).normalize("NFKC").toLowerCase();

export function matchItems(items, term) {
  const needle = fold(term).trim();
  if (needle === "") return [];
  return items.filter((item) => fold(`${item.label} ${item.words}`).includes(needle)).slice(0, SEARCH_LIMIT);
}

/** @param {{ el: Function, t: Function, items: () => Promise<{ items: any[], note: string | null }> }} deps */
export function buildSearch({ el, t, items }) {
  let all = { items: [], note: null };
  let loading = null; // the fetch of the list for this opening; a new opening fetches it again
  const load = () => (loading ??= items().then((answer) => void (all = answer)));
  let found = [];
  let active = -1;
  const input = el("input", {
    type: "search", id: "search-input", role: "combobox", "aria-controls": "search-list", "aria-expanded": "false",
    "aria-autocomplete": "list", autocomplete: "off", spellcheck: "false", placeholder: t("search.placeholder"),
  });
  const said = el("p", { class: "search-said", role: "status" });
  const list = el("ul", { id: "search-list", role: "listbox", "aria-label": t("search.label") });
  const pop = el("div", { class: "search-pop", hidden: true }, said, list);

  function setActive(index) {
    active = index;
    [...list.children].forEach((option, i) => option.setAttribute("aria-selected", i === active ? "true" : "false"));
    if (active < 0) input.removeAttribute("aria-activedescendant");
    else input.setAttribute("aria-activedescendant", `search-opt-${active}`);
    list.children[active]?.scrollIntoView?.({ block: "nearest" });
  }

  function close() {
    loading = null;
    input.value = "";
    found = [];
    list.replaceChildren();
    said.textContent = "";
    pop.hidden = true;
    input.setAttribute("aria-expanded", "false");
    setActive(-1);
  }

  function pick(item) {
    close();
    item.go();
  }

  function draw() {
    found = matchItems(all.items, input.value);
    const term = input.value.trim() !== "";
    list.replaceChildren(...found.map((item, i) => el("li", {
      role: "option", id: `search-opt-${i}`, "aria-selected": "false",
      // mousedown would take the focus from the box and close the list before the click lands
      on: { mousedown: (event) => event.preventDefault(), click: () => pick(item) },
    }, el("span", { class: "search-group" }, item.group), el("span", { class: "search-label" }, item.label))));
    const count = !term ? "" : found.length === 0 ? t("search.none") : t("search.count", { n: t.number(found.length) });
    said.textContent = [count, term ? all.note : null].filter(Boolean).join(" ");
    pop.hidden = !term;
    input.setAttribute("aria-expanded", term && found.length > 0 ? "true" : "false");
    setActive(found.length > 0 ? 0 : -1);
  }

  const keys = {
    ArrowDown: () => found.length > 0 && setActive((active + 1) % found.length),
    ArrowUp: () => found.length > 0 && setActive((active - 1 + found.length) % found.length),
    Enter: () => found[active] && pick(found[active]),
    Escape: () => close(),
  };
  // IME_KEYCODE: what a keydown says while an input method (Korean, Japanese, ...) is composing; that Enter ends a syllable
  const IME_KEYCODE = 229;
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === IME_KEYCODE) return;
    const act = keys[event.key];
    if (!act) return;
    event.preventDefault();
    act();
  });
  // typing loads the list too: a box can get the focus without a focus event (a window in the background)
  input.addEventListener("input", async () => {
    await load();
    draw();
  });
  input.addEventListener("focus", async () => {
    loading = null;
    await load();
    if (input.value !== "") draw();
  });

  const label = el("label", { htmlFor: "search-input", class: "sr-only" }, t("search.label"));
  const node = el("div", { class: "search", role: "search" }, label, input, el("kbd", { class: "search-key", "aria-hidden": "true" }, "/"), pop);
  // focusout to a place outside the search closes the list; a click on a result keeps the focus (mousedown above)
  node.addEventListener("focusout", (event) => {
    if (!node.contains?.(event.relatedTarget)) {
      pop.hidden = true;
      input.setAttribute("aria-expanded", "false");
    }
  });
  return { node, focus: () => input.focus() };
}
