// keyref: the help tab (D135 C3) and the getting-started steps above the keys (C1). app.js loads this file and hands over
// el() and t(). Fixed text only: nothing here reads or shows a value. The long answers are in the full guide at /guide (C4).

// Each topic is the short form of a section of INSTALL.html; the guide has the rest. Its text is help.topic.<id>: the
// title, then the answer. Order is the order a new user meets the work, then the recovery topics.
export const HELP_TOPIC_IDS = [
  "list", "add", "connect", "gitignore", "approve", "run", "copy", "exposed", "conflict", "sync", "backup", "lock", "keycheck",
  "second", "update", "new-computer", "forgot", "delete", "caution",
];

// A topic whose steps are in the guide gets a link to that item (the table: ui/guide-links.js), not a section number.
const TOPIC_GUIDE = Object.freeze({
  list: "top",
  add: "keys.add",
  connect: "projects",
  gitignore: "projects.gitignore",
  approve: "approvals",
  run: "help.run",
  copy: "help.copy",
  exposed: "help.exposed",
  conflict: "keys.conflict",
  sync: "help.sync",
  backup: "backup",
  lock: "help.lock",
  keycheck: "keycheck",
  second: "help.second",
  update: "help.update",
  forgot: "help.forgot",
  delete: "help.delete",
});
// The topics as plain text, for the search in the top bar.
export const helpTopics = (t) => HELP_TOPIC_IDS.map((id) => {
  const [title = id, ...lines] = t.list(`help.topic.${id}`);
  return { id, title, lines };
});

// The full guide in the language and theme of this screen (D141 C4): it runs in a sandbox and cannot read this browser's
// storage. No opener: it gets no handle back to this tab.
export const guideHref = (t, theme = "system", os = null) => `/guide?lang=${t.lang}&theme=${theme}${os ? `&os=${os}` : ""}`;
// guideAnchor (app.js passes guideAnchorProps of ui/guide-links.js) decides how the link opens: the one guide window.
const newWindowLink = (href) => ({ href, target: "_blank", rel: "noopener noreferrer" });
export const guideLink = (el, t, theme, cls = "btn primary", guideAnchor = newWindowLink, os = null) =>
  el("a", { class: cls, ...guideAnchor(guideHref(t, theme, os)) }, t("help.guide"));

/** @param {{ el: Function, t: Function, theme?: string, onClose?: () => void, open?: string, guide?: (place: string) => unknown, osGuide?: Function, guideAnchor?: any }} deps guide(place): the "see in the guide" link of ui/guide-links.js; osGuide: ui/os-guide.js */
export function buildHelpView({ el, t, theme, onClose, open, guide = () => null, osGuide = (render) => render(t), guideAnchor }) {
  const topics = helpTopics(t).map(({ id, title }) =>
    el("details", { class: "help-topic", id: `help-${id}`, open: id === open }, el("summary", {}, title), osGuide((said) => said.list(`help.topic.${id}`).slice(1).map((line) => el("p", {}, line))),
      Object.hasOwn(TOPIC_GUIDE, id) ? el("p", {}, guide(TOPIC_GUIDE[id])) : null));
  const back = onClose ? el("button", { type: "button", class: "btn", on: { click: onClose } }, t("help.back")) : null;
  const node = el("div", { class: "help" }, el("h1", { tabIndex: -1 }, t("help.title")), guideLink(el, t, theme, "btn primary", guideAnchor, osGuide.os?.()),
    el("p", { class: "lede" }, t("help.lede")), ...topics, back);
  return { node, update: () => {} };
}

// C1: shown until a project is connected, a key is kept and some project may use a key. Each done step says so in words.
/** @param {{ el: Function, t: Function, secrets: readonly unknown[], projects: readonly { grants: readonly string[] }[], idSuffix?: string, osGuide?: Function }} deps */
export function buildGettingStarted({ el, t, secrets, projects, idSuffix = "", osGuide = (render) => render(t) }) {
  const steps = [
    [projects.length > 0, t("start.connect_title"), [osGuide((said) => el("p", {}, ...said.nodes("start.connect_body", { cmd: el("code", {}, "keyref init") })))]],
    [secrets.length > 0, t("start.add_title"), [el("p", {}, t("start.add_body_top"))]],
    [projects.some((p) => p.grants.length > 0), t("start.ai_title"), [el("p", {}, t("start.ai_body"))]],
  ];
  if (steps.every(([done]) => done)) return null;
  const titleId = `getting-started-title${idSuffix}`;
  return el("section", { class: "getting-started", "aria-labelledby": titleId },
    el("h2", { id: titleId }, t("start.title")),
    el("ol", {}, steps.map(([done, title, body]) => el("li", done ? { class: "done" } : {},
      el("strong", {}, title), done ? el("span", { class: "badge" }, t("start.done")) : null, ...body))));
}
