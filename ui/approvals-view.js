// The approval list and the panels that approve, deny or deny all. app.js hands over the helpers.
const { buildPanel, panelHash } = await import(`./shell.js${new URL(import.meta.url).search}`);

export function buildApprovalsView(deps) {
  const {
    el, t, guide, field, secretInput, accountName, aiText, webdriverNotice, notify, messageOf,
    dropSessionOn, api, refresh, redraw, when, refLabel, nextFieldId, pick, form = null, bindListKeys,
  } = deps;
  const ID_PREFIX = 8;
  const go = (hash) => { location.hash = hash; };

  function panel(opts) {
    return buildPanel({ el, t, field, accountName, nextFieldId, messageOf, saveBlocked: deps.saveBlocked, ...opts, onError: (err) => dropSessionOn(err) || opts.onError?.(err) }).form;
  }

  function approvalTitle(a) {
    if (a.kind === "init") return a.global ? t("approval.global") : t("approval.init");
    return a.kind === "use" ? t("approval.use") : t("approval.input");
  }

  // D56: a name alone can be copied by another request, so the screen adds what cannot: the id of a project that exists.
  const projectTag = (project) => (project.id ? project.id.slice(0, ID_PREFIX) : t("approval.new_project"));

  // D58: the server splits text into runs and says which are not plain ASCII or Hangul. Those get a box, bold type and
  // words for screen readers, so they stand out without relying on colour.
  function marked(runs) {
    return runs.map((run) => run.odd
      ? el("mark", { class: "odd" }, el("span", { class: "sr-only" }, t("approval.odd_open")), run.text, el("span", { class: "sr-only" }, t("approval.odd_close")))
      : run.text);
  }

  // D62: names, folders and keys are set in the system fixed-width font, where I, l, 1, 0 and O differ. No web font.
  const ident = (...children) => el("span", { class: "ident" }, ...children);

  function projectLine(p) {
    return el("li", {}, ident(...marked(p.nameMarks)), " ", el("span", { class: "idtag" }, p.id.slice(0, ID_PREFIX)),
      p.rootMarks ? el("div", { class: "ref" }, ...marked(p.rootMarks)) : null);
  }

  function lookalikeNotice(a) {
    return el("div", { class: "notice warn" },
      el("strong", {}, t("approval.lookalike_title")),
      el("p", {}, t("approval.lookalike_body")),
      el("ul", { class: "plain" }, a.similarProjects.map(projectLine)));
  }

  function oddCharsNotice(a) {
    return el("div", { class: "notice warn" },
      el("strong", {}, t("approval.odd_title")),
      el("p", {}, t("approval.odd_body")),
      el("p", { class: "ref" }, a.oddChars.join(", ")));
  }

  function replaceNotice(a, project) {
    const same = a.existingProjects.some((p) => p.name === project.name);
    return el("div", { class: "notice warn" },
      el("strong", {}, same ? t("approval.same_title") : t("approval.other_title")),
      el("p", {}, same ? t("approval.same_body") : t("approval.other_body")),
      el("ul", { class: "plain" }, a.existingProjects.map(projectLine)));
  }

  function afterDecision() {
    const left = deps.model.approvals.filter((item) => item.id !== pick);
    go(left[0] ? `#/approvals/${encodeURIComponent(left[0].id)}` : "#/approvals");
  }

  function decisionPanel(a, decision) {
    const approve = decision === "approve";
    const value = a.kind === "input" && approve ? secretInput() : null;
    return panel({
      title: t("decision.title", { title: approvalTitle(a), decision: approve ? t("approval.approve") : t("approval.deny") }),
      intro: [...webdriverNotice(), el("p", { class: "ident" }, `${a.project ? `${a.project.name} (${projectTag(a.project)})` : ""}${a.ref ? ` · ${refLabel(a.ref)}` : ""}`)],
      fields: value ? [field(t("field.value"), value, t("decision.value_hint"))] : [],
      confirm: approve ? t("approval.approve") : t("approval.deny"),
      danger: approve && (a.global || a.replacesProject),
      onCancel: () => go(`#/approvals/${encodeURIComponent(a.id)}`),
      async onSubmit(password) {
        await api("POST", `/web/approvals/${encodeURIComponent(a.id)}`, { password, decision, ...(value ? { value: value.value } : {}) });
        if (value) value.value = "";
        await refresh();
        notify(approve ? t("decision.approved") : t("decision.denied"));
        afterDecision();
      },
    });
  }

  // The name starts with the visible words and then says what they are about, so several requests are told apart by ear.
  function decisionButton(a, decision, target) {
    const approve = decision === "approve";
    const text = approve ? (a.kind === "input" ? t("approval.approve_input") : t("approval.approve")) : t("approval.deny");
    return el("a", {
      href: panelHash("approvals", a.id, decision), class: approve ? "btn primary" : "btn", "data-fk": `${approve ? "ok" : "no"}:${a.id}`,
      "aria-label": `${text}: ${target}`,
    }, text);
  }

  function slip(a) {
    const project = a.project ?? { name: "—", root: null, id: null };
    // An init has no id yet, so two requests can share a name: the folder tells them apart.
    const target = [project.name, a.kind === "init" ? (a.global ? t("approval.global_word") : project.root) : null, a.ref ? refLabel(a.ref) : null].filter(Boolean).join(", ");
    const facts = [
      [t("slip.project"), [ident(...(a.marks ? marked(a.marks.name) : [project.name])), " ", el("span", { class: "idtag" }, projectTag(project))]],
      [t("slip.folder"), a.global ? t("slip.no_folder") : ident(...(a.marks?.root ? marked(a.marks.root) : [project.root ?? "—"]))],
      a.ref ? [t("slip.ref"), ident(refLabel(a.ref))] : null,
      [t("slip.when"), when(a.createdAt)],
    ].filter(Boolean);
    return el("article", { class: `slip${a.global ? " global" : ""}`, "aria-labelledby": `a-${a.id}` },
      el("h2", { id: `a-${a.id}` }, approvalTitle(a)),
      a.global ? el("div", { class: "notice danger" }, el("strong", {}, t("slip.global_title")), el("p", {}, t("slip.global_body"))) : null,
      a.replacesProject ? replaceNotice(a, project) : null,
      a.similarProjects.length > 0 ? lookalikeNotice(a) : null,
      a.oddChars.length > 0 ? oddCharsNotice(a) : null,
      el("dl", { class: "facts" }, facts.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, ...[v].flat())])),
      a.kind === "init" ? el("p", { class: "hint" }, t("slip.init_hint")) : null,
      a.purpose ? aiText(a.purpose) : null,
      a.description ? aiText(a.description) : null,
      el("div", { class: "slip-actions" },
        decisionButton(a, "approve", target),
        decisionButton(a, "deny", target)));
  }

  // R2: the panel denies the requests that were on the screen when it opened. A request that comes in meanwhile stays, and the
  // panel says so (showDenyMore); the number in the question is the number it will deny.
  let denySeen = new Set();
  const denyMore = el("p", { class: "hint", role: "status" });
  function showDenyMore() {
    const more = deps.model.approvals.filter((a) => !denySeen.has(a.id)).length;
    denyMore.replaceChildren(...(more > 0 ? [t("denyall.more", { n: t.number(more) })] : []));
  }
  function denyAllPanel() {
    const seen = deps.model.approvals.map((a) => a.id);
    denySeen = new Set(seen);
    showDenyMore();
    return panel({
      title: t("denyall.title"),
      intro: [...webdriverNotice(), el("p", {}, t("denyall.intro", { n: t.number(seen.length) })), denyMore],
      confirm: t("denyall.title"),
      danger: true,
      onCancel: () => go("#/approvals"),
      async onSubmit(password) {
        await api("POST", "/web/approvals/deny", { password, ids: seen });
        await refresh();
        const left = deps.model.approvals.filter((a) => !denySeen.has(a.id)).length; // came in while the panel was open
        notify(left > 0 ? t("denyall.done_more", { n: t.number(seen.length), m: t.number(left) }) : t("denyall.done"));
        go("#/approvals");
      },
    });
  }
  const slips = el("ul", { class: "slips rows", role: "listbox", "aria-label": t("view.approvals") });
  const bulk = el("div", { class: "bulk" });
  const empty = el("div", { class: "empty" }, t("approvals.empty"));
  const detailSlot = el("div");
  const line = (a) => {
    const project = a.project ?? { name: "—" };
    const tag = a.id.slice(0, ID_PREFIX);
    return el("li", { id: `approval-${a.id}`, role: "option", "aria-selected": a.id === pick ? "true" : "false", tabIndex: -1,
      on: { click: () => { location.hash = `#/approvals/${encodeURIComponent(a.id)}`; } } },
      el("button", { type: "button", class: "rowbtn" },
        el("span", { class: "t" }, approvalTitle(a)),
        el("span", { class: "s" }, `${project.name} · ${tag}${a.ref ? ` · ${refLabel(a.ref)}` : ""}`),
        el("span", { class: "s" }, when(a.createdAt))));
  };
  const update = () => {
    const n = deps.model.approvals.length;
    empty.hidden = n > 0;
    bulk.hidden = n === 0;
    redraw(bulk, () => [el("p", {}, t("approvals.waiting", { n: t.number(n) })), el("a", { href: "#/approvals/deny-all", class: "btn danger", "data-fk": "deny-all" }, t("denyall.title"))]);
    redraw(slips, () => deps.model.approvals.map(line));
    const chosen = deps.model.approvals.find((a) => a.id === pick) ?? null;
    showDenyMore();
    if (detailSlot.querySelector("form.panel") && form) return;
    if (form === "deny-all") detailSlot.replaceChildren(denyAllPanel());
    else if (chosen && (form === "approve" || form === "deny")) detailSlot.replaceChildren(decisionPanel(chosen, form));
    else detailSlot.replaceChildren(chosen ? slip(chosen) : el("p", { class: "pick-note" }, t("approvals.pick")));
  };
  const node = el("div", {}, el("h1", { tabIndex: -1 }, t("view.approvals")),
    el("p", { class: "lede" }, t("approvals.lede")), guide("approvals"), bulk, slips, empty);
  update();
  bindListKeys?.(slips, (row) => row.click());
  // A link can open a request whose row is out of view: that row is brought in. A pressed row is in view, so the list stays still.
  if (pick) queueMicrotask(() => {
    const row = globalThis.document?.getElementById(`approval-${pick}`);
    const pane = row?.closest("main")?.getBoundingClientRect();
    if (!pane) return;
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom <= pane.top || top >= pane.bottom) row.scrollIntoView({ block: "center" });
  });
  return { node, detail: detailSlot, update, busy: () => Boolean(detailSlot.querySelector("form.panel")) };
}
