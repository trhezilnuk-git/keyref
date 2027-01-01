// The project list and the panel that takes a project's grants back. app.js hands over the helpers.
const { buildPanel } = await import(`./shell.js${new URL(import.meta.url).search}`);

export function buildProjectsView(deps) {
  const { el, t, guide, osGuide = (render) => render(t), field, accountName, notify, messageOf, dropSessionOn, api, refresh, redraw, nextFieldId, selectedId = null, form = null, bindListKeys } = deps;
  const go = (hash) => { location.hash = hash; };

  function revokePanel(p) {
    return buildPanel({
      el, t, field, accountName, nextFieldId, messageOf, saveBlocked: deps.saveBlocked,
      title: t("revoke.title", { name: p.name }),
      intro: [el("p", {}, t("revoke.intro", { n: t.number(p.grants.length) }))],
      confirm: t("revoke.confirm"),
      danger: true,
      onCancel: () => go(`#/projects/${encodeURIComponent(p.id)}`),
      onError: (err) => dropSessionOn(err),
      async onSubmit(password) {
        await api("DELETE", `/web/projects/${encodeURIComponent(p.id)}`, { password });
        await refresh();
        notify(t("revoke.done"));
        go("#/projects");
      },
    }).form;
  }

  const list = el("ul", { class: "rows", role: "listbox", "aria-label": t("view.projects") });
  const empty = el("div", { class: "empty" }, el("p", {}, t("projects.empty")),
    osGuide((said) => el("p", { class: "hint" }, ...said.nodes("projects.hint", { cmd: el("code", {}, "keyref init") }))), guide("projects"), guide("projects.gitignore"));
  const detailSlot = el("div");
  const row = (p) => el("li", { id: `project-${p.id}`, role: "option", "aria-selected": p.id === selectedId ? "true" : "false", tabIndex: -1, on: { click: () => go(`#/projects/${encodeURIComponent(p.id)}`) } },
    el("button", { type: "button", class: "rowbtn" },
      el("span", { class: "t" }, p.name),
      el("span", { class: "s" }, p.root ?? t("projects.no_folder")),
      el("span", { class: "s" }, t("projects.grants", { n: t.number(p.grants.length) }))));
  const drawDetail = () => {
    const picked = deps.model.projects.find((p) => p.id === selectedId) ?? null;
    if (form === "revoke" && picked) {
      detailSlot.replaceChildren(revokePanel(picked));
      return;
    }
    if (!picked) {
      detailSlot.replaceChildren(el("p", { class: "pick-note" }, t("projects.pick")));
      return;
    }
    detailSlot.replaceChildren(el("section", {},
      el("h2", {}, picked.name),
      el("dl", { class: "facts" },
        el("dt", {}, t("projects.id")), el("dd", { class: "ref" }, picked.id),
        el("dt", {}, t("slip.folder")), el("dd", { class: "ref" }, picked.root ?? t("projects.no_folder"))),
      picked.grants.length === 0 ? el("p", {}, t("projects.no_grants")) : el("ul", { class: "plain" }, picked.grants.map((g) => el("li", { class: "ref" }, g))),
      el("div", { class: "actions" }, el("a", { href: `#/projects/${encodeURIComponent(picked.id)}/revoke`, class: "btn danger", "data-fk": `revoke:${picked.id}`, "aria-label": t("revoke.label", { name: picked.name }) }, t("revoke.confirm")))));
  };
  const update = () => {
    empty.hidden = deps.model.projects.length > 0;
    list.hidden = deps.model.projects.length === 0;
    redraw(list, () => deps.model.projects.map(row));
    if (detailSlot.querySelector("form.panel") && form) return;
    drawDetail();
  };
  const node = el("div", {}, el("h1", { tabIndex: -1 }, t("view.projects")),
    el("p", { class: "lede" }, t("projects.lede")), list, empty);
  update();
  bindListKeys?.(list, (row) => row.click());
  return { node, detail: detailSlot, update, busy: () => Boolean(detailSlot.querySelector("form.panel")) };
}
