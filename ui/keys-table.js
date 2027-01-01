// The table in the middle column of the keys screen (D183): its head, its rows, the chips above it, and what they show.
// A value is never here. keys-view.js hands over el, t and the rest.

// What the person looks for and how the list is ordered. keys-view.js keeps it while the screen is built again (a press on a row does that).
export const START = Object.freeze({ find: "", only: "all", sort: null });

export const projectsOf = (secret, projects) => projects.filter((p) => p.grants.includes(secret.ref));
const hasTodo = (secret) => secret.exposed || secret.conflicts.length > 0;

/** From what the screen already has: what has to be done first, then whether a project may use the key. */
export const statusOf = (secret, users) => [
  secret.exposed ? "replace" : null,
  secret.conflicts.length > 0 ? "differ" : null,
  users > 0 ? "used" : "unused",
].filter(Boolean);
const STATUS_CLASS = { replace: "badge warn", differ: "badge warn", used: "badge ok", unused: "badge" };

const CHIPS = {
  all: () => true,
  todo: (secret) => hasTodo(secret),
  used: (secret, projects) => projectsOf(secret, projects).length > 0,
  unused: (secret, projects) => projectsOf(secret, projects).length === 0,
};
const countOf = (only, { secrets, projects }, find = "") => secrets.filter((s) => CHIPS[only](s, projects) && found(s, find)).length;
/** The chosen chip; all when it was "to do" and nothing is left to do, because that chip is not there then. */
export const chosenChip = (state, model) => (state.only === "todo" && countOf("todo", model) === 0 ? "all" : state.only);

const found = (secret, find) => {
  const needle = find.trim().toLowerCase();
  return needle === "" || [secret.ref, secret.service, secret.name, secret.description, secret.envName ?? ""].some((part) => part.toLowerCase().includes(needle));
};

// The first press gives the order one looks for: names from the start, changes from the newest.
const FIRST_DOWN = { name: false, when: true };
const nextSort = (sort, by) => {
  if (sort?.by !== by) return { by, down: FIRST_DOWN[by] };
  return sort.down === FIRST_DOWN[by] ? { by, down: !sort.down } : null;
};
const sorted = (secrets, sort, refLabel) => {
  if (!sort) return secrets;
  const compare = sort.by === "name" ? (a, b) => refLabel(a.ref).localeCompare(refLabel(b.ref)) : (a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
  return [...secrets].sort((a, b) => (sort.down ? compare(b, a) : compare(a, b)));
};

/** The keys to show, in order. */
export function shownKeys(state, model, refLabel) {
  const only = CHIPS[chosenChip(state, model)];
  return sorted(model.secrets.filter((s) => only(s, model.projects) && found(s, state.find)), state.sort, refLabel);
}

/** The text with the words that were looked for in <mark>. Nodes, never HTML: a description may have tags in it. */
export function marked(el, text, find, pieces = (part) => [part]) {
  const needle = find.trim();
  if (needle === "") return pieces(text);
  const parts = text.split(new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "giu"));
  return parts.flatMap((part, i) => (part === "" ? [] : i % 2 === 1 ? [el("mark", {}, pieces(part))] : pieces(part)));
}

/** Copies the stand-in key, which is no secret, so nothing asks for the password. */
export const copyRefButton = ({ el, t, notify, refLabel }, secret, fk) => el("button", {
  type: "button", class: "btn copy-ref", "data-fk": `${fk}:${secret.id}`, "aria-label": `${t("add.copy_ref")}: ${refLabel(secret.ref)}`,
  on: {
    click: (event) => {
      event.stopPropagation(); // the row under it opens the key
      navigator.clipboard.writeText(secret.ref).then(() => notify(t("add.ref_copied")), () => notify(t("common.copy_failed"), "bad"));
    },
    keydown: (event) => { if (event.key === "Enter") event.stopPropagation(); }, // the list takes Enter as "open this row"
  },
}, t("add.copy_ref"));

/** One chip for each part of the list, with how many of the keys that were found are in it. "To do" goes only when the whole list has none. */
export function chipsOf({ el, t, setState }, state, model) {
  if (model.secrets.length === 0) return [];
  const chosen = chosenChip(state, model);
  return Object.keys(CHIPS).filter((only) => only !== "todo" || countOf("todo", model) > 0).map((only) =>
    el("button", { type: "button", class: "only", "data-fk": `only:${only}`, "aria-pressed": only === chosen ? "true" : "false", on: { click: () => setState({ only }) } },
      chipName(t, only), " ", el("span", { class: "n" }, t.number(countOf(only, model, state.find)))));
}
export const chipName = (t, only) => t(only === "all" || only === "todo" ? `keys.only_${only}` : `keys.status_${only}`);

// Roles are written out: on a narrow screen the rows are laid out as blocks, and a browser may then forget that this is a table.
const COLUMNS = ["name", "ref", "env", "projects", "when", "status"];
export function headOf({ el, t, setState }, state) {
  const head = (col) => {
    const text = t(`keys.col_${col}`);
    const props = { scope: "col", role: "columnheader", class: `k-${col}` };
    if (!(col in FIRST_DOWN)) return el("th", props, text);
    const sort = state.sort?.by === col ? state.sort : null;
    return el("th", { ...props, "aria-sort": !sort ? "none" : sort.down ? "descending" : "ascending" },
      el("button", { type: "button", "data-fk": `sort:${col}`, title: t("keys.sort"), on: { click: () => setState({ sort: nextSort(state.sort, col) }) } },
        text, sort ? el("span", { class: "dir", "aria-hidden": "true" }) : null));
  };
  return el("tr", { role: "row" }, COLUMNS.map(head));
}

export function rowOf(deps, state, secret, { selected, users, open }) {
  const { el, t, refLabel } = deps;
  const mark = (text) => marked(el, text, state.find);
  // A name like CLOUDFLARE_DNS_TOKEN turns after an underscore, not inside a word.
  const underscores = (part) => part.match(/[^_]+_*|_+/g).flatMap((word) => (word.endsWith("_") ? [word, el("wbr")] : [word]));
  const cell = (col, ...kids) => el("td", { role: "gridcell", class: `k-${col}`, "data-label": t(`keys.col_${col}`) }, ...kids);
  const [first, ...rest] = refLabel(secret.ref).split(" / "); // each is a .word: the line turns between them, not inside one
  return el("tr", { id: `key-${secret.id}`, role: "row", "aria-selected": selected ? "true" : "false", tabIndex: -1, on: { click: open } },
    cell("name",
      el("button", { type: "button", class: "t", "data-fk": `key:${secret.id}` },
        el("span", { class: "word" }, mark(first), rest.length > 0 ? " /" : null), rest.flatMap((word) => [" ", el("span", { class: "word" }, mark(word))])),
      el("p", { class: "about" }, mark(secret.description))),
    cell("ref", copyRefButton(deps, secret, "ref")),
    el("td", { role: "gridcell", class: secret.envName ? "k-env" : "k-env none", "data-label": t("keys.col_env") }, secret.envName ? marked(el, secret.envName, state.find, underscores) : "—"),
    cell("projects", t.number(users)),
    cell("when", el("time", { datetime: secret.updatedAt }, t.brief(secret.updatedAt))),
    cell("status", statusOf(secret, users).map((status) => el("span", { class: STATUS_CLASS[status] }, t(`keys.status_${status}`)))));
}
