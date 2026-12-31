// What app.js hands to a screen of the settings, over the fake DOM: a scripted server, the fields by their label, and the page's
// address and document while a test file runs.
import { afterAll, beforeAll } from "bun:test";
import { el, FakeElement, focused } from "./fake-dom";
import { ko } from "./ui-text";

export type Call = { method: string; path: string; body: any };
export type Answer = (body: any) => unknown;

export class Refusal extends Error {
  constructor(readonly code: string, readonly reason: string | null = null) {
    super(code);
  }
}

/** Puts a document and an address in place for this file, and takes them away after it (other files read them too). */
export function usePage(): { get hash(): string; set hash(v: string) } {
  const real = { document: (globalThis as any).document, location: (globalThis as any).location };
  // Defined, not assigned: some files leave a read-only `location` behind, and which file runs before this one differs per machine.
  const put = (page: typeof real): void => {
    for (const [name, value] of Object.entries(page)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const location = { hash: "" };
  beforeAll(() => put({ document: { get activeElement() { return focused.current; } }, location }));
  afterAll(() => put(real));
  return location;
}

export function screenDeps(answers: Record<string, Answer>, model: Record<string, any>, t: typeof ko = ko) {
  const calls: Call[] = [];
  const notices: string[] = [];
  const fields: { label: string; input: FakeElement }[] = [];
  let count = 0;
  const deps = {
    el, t, model,
    guide: (place: string) => el("a", { href: `guide:${place}` }, "guide"),
    field: (label: string, input: FakeElement, hint?: string) => {
      fields.push({ label, input });
      return el("div", { class: "field" }, el("label", {}, label), input, hint ? el("p", { class: "hint" }, hint) : null);
    },
    secretInput: () => el("textarea", {}),
    accountName: () => null,
    nextFieldId: () => ++count,
    messageOf: (err: { code?: string }) => `fallback:${err.code}`,
    dropSessionOn: (err: { code?: string }) => err?.code === "unauthorized",
    saveBlocked: (err: { reason?: string }) => (err?.reason === "restore-pending" ? el("div", { class: "save-blocked" }, "blocked") : null),
    blockedBox: () => el("div", { class: "save-blocked" }, "blocked"),
    notify: (text: string) => void notices.push(text),
    refLabel: (ref: string) => ref,
    refresh: async () => void calls.push({ method: "", path: "refresh", body: null }),
    async api(method: string, path: string, body?: any) {
      calls.push({ method, path, body });
      const answer = answers[`${method} ${path}`];
      if (!answer) throw new Error(`no answer for ${method} ${path}`);
      return answer(body);
    },
    setRemote: (remote: unknown) => void (model.remote = remote),
    readBackup: async () => void (model.backup = await deps.api("GET", "/web/backup")),
  };
  return { deps, calls, notices, fields };
}

/** Finders over one screen. */
export function reader(node: FakeElement, fields: { label: string; input: FakeElement }[]) {
  const all = () => node.all();
  const pick = (tag: string, text: string): FakeElement => {
    const found = all().find((n) => n.tag === tag && n.textContent.trim() === text);
    if (!found) throw new Error(`no ${tag} "${text}" in: ${node.texts().join("|")}`);
    return found;
  };
  return {
    all,
    text: () => node.textContent,
    button: (text: string) => pick("button", text),
    link: (text: string) => String(pick("a", text).props.href),
    has: (tag: string, text: string) => all().some((n) => n.tag === tag && n.textContent.trim() === text),
    input: (label: string): FakeElement => {
      const found = fields.filter((f) => f.label === label).at(-1);
      if (!found) throw new Error(`no field "${label}"`);
      return found.input;
    },
    byId: (id: string) => all().find((n) => n.props.id === id) as FakeElement,
    form: () => all().find((n) => n.tag === "form") as FakeElement,
    // the panel answers its submit event before the request is done
    submit: async () => {
      await (all().find((n) => n.tag === "form") as FakeElement).fire("submit");
      await Bun.sleep(1);
    },
  };
}
