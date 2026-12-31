// A very small stand-in for the DOM, enough to run the screens of ui/*.js without a browser. It keeps the one rule of the
// real DOM that bit us: a value that is not a node and goes into replaceChildren or append becomes a TEXT node of
// String(value), so null shows up on the page as the word "null".
export type Text = { text: string };
export type FakeNode = Text | FakeElement;

export class FakeElement {
  children: FakeNode[] = [];
  listeners = new Map<string, ((event: any) => unknown)[]>();
  value = "";
  checked = false;
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  constructor(readonly tag: string, readonly props: Record<string, any>) {
    this.hidden = props.hidden === true;
    this.value = props.value ?? "";
    this.checked = props.checked === true;
    for (const [name, fn] of Object.entries<any>(props.on ?? {})) this.addEventListener(name, fn);
  }
  get type(): string | undefined {
    return this.props.type;
  }
  // Attributes set after the node is made (aria-expanded and the like) land in props, where the tests read them.
  setAttribute(name: string, value: string): void {
    this.props[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.props[name] === undefined ? null : String(this.props[name]);
  }
  removeAttribute(name: string): void {
    delete this.props[name];
  }
  addEventListener(name: string, fn: (event: any) => unknown): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  private adopt(items: unknown[]): FakeNode[] {
    return items.map((item) => (item instanceof FakeElement ? item : { text: String(item) }));
  }
  append(...items: unknown[]): void {
    this.children = [...this.children, ...this.adopt(items)];
  }
  replaceChildren(...items: unknown[]): void {
    this.children = this.adopt(items);
  }
  get textContent(): string {
    return this.children.map((c) => ("text" in c ? c.text : c.textContent)).join("");
  }
  set textContent(value: string) {
    this.children = value === "" ? [] : [{ text: value }];
  }
  focus(): void {
    focused.current = this;
  }
  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const attr = /^\[([a-z-]+)="([^"]*)"\]$/.exec(part.trim());
      if (attr) return String(this.props[attr[1] as string]) === attr[2];
      const [tag, ...classes] = part.trim().split("."); // "form", ".panel" or "form.panel"
      const has = String(this.props.class ?? "").split(/\s+/);
      return (tag === "" || this.tag === tag) && classes.every((name) => has.includes(name));
    });
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.all().filter((node) => node.matches(selector));
  }
  all(): FakeElement[] {
    return this.children.flatMap((c) => (c instanceof FakeElement ? [c, ...c.all()] : []));
  }
  texts(): string[] {
    return this.children.flatMap((c) => ("text" in c ? [c.text] : c.texts()));
  }
  // Runs every listener of an event and waits for the ones that answer with a promise.
  async fire(name: string, event: Record<string, unknown> = {}): Promise<void> {
    const fixed = { preventDefault() {}, ...event };
    await Promise.all((this.listeners.get(name) ?? []).map((fn) => fn(fixed)));
  }
}

export const focused: { current: FakeElement | null } = { current: null };

// The same shape as el() in ui/app.js: null, undefined and false children are dropped, arrays are flattened.
export function el(tag: string, props: Record<string, any> = {}, ...kids: unknown[]): FakeElement {
  const node = new FakeElement(tag, props);
  node.append(...kids.flat().filter((kid) => kid !== null && kid !== undefined && kid !== false));
  return node;
}
