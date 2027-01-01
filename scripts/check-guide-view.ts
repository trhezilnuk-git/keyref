// `bun run check:guide` (D150): opens INSTALL.html in its own headless Chrome over the DevTools protocol and, for every card
// id in both languages at 1440 and 390 wide, opens it four ways: straight from the address, after a reload, by going back to
// it, and through the search. The four sets (two sizes, two languages) each get their own Chrome and run at the same time.
// Each time it measures that the page itself did not roll on a wide screen, that the top bar and
// the bottom bar are on screen, that the chosen card is on screen and that the first line of its description is in view.
// On the 1440 sets it also sweeps the top bar from 700 to 900 wide (step 20): the language and theme buttons stay on one row.
// It presses the Mac / Windows buttons (checkOs).
// It also checks the start's "follow the first install" button (opens the second card when the first is open, else the first) and the bottom bar's previous / next. Only the Chromes this script starts are ended, by their handles.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const GUIDE = `file://${join(ROOT, "INSTALL.html")}`;
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SIZES = [[1440, 1000], [390, 844]] as const;
const WIDE_FROM = 1024; // 64rem at the browser's 16px: the layout with the side panel
const SETTLE_MS = 150; // after a same-page move (hash, back, search) the guide's script settles in one task
const LOAD_LIMIT_MS = 10_000;
const WAYS = ["open", "reload", "back", "search"] as const;
const BAR_WIDTHS = Array.from({ length: 11 }, (_, i) => 700 + i * 20); // final-fix 12: 760..840 put the buttons on two rows
const BAR_ONE_ROW_FROM = 768; // below it the search goes to its own row by design (max-width: 767px)
const SEARCH_MIN_PX = 120; // the search box keeps room for a few words when the buttons do not shrink
const SEG_MAX_PX = 40; // a button row is 2.25rem (36px) plus its border: taller means its words broke onto two lines
type Way = (typeof WAYS)[number];
type Reply = { result?: any; error?: { message: string } };

class Cdp {
  private id = 0;
  private readonly waiting = new Map<number, (m: Reply) => void>();
  private readonly listeners = new Map<string, (() => void)[]>();
  constructor(private readonly ws: WebSocket) {
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id) this.waiting.get(m.id)?.(m);
      else for (const f of this.listeners.get(m.method)?.splice(0) ?? []) f();
    };
  }
  async send(method: string, params: object = {}): Promise<any> {
    const n = ++this.id;
    const m = await new Promise<Reply>((r) => {
      this.waiting.set(n, r);
      this.ws.send(JSON.stringify({ id: n, method, params }));
    });
    this.waiting.delete(n);
    if (m.error) throw new Error(`${method}: ${m.error.message}`);
    return m.result;
  }
  next(event: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${event} within ${LOAD_LIMIT_MS} ms`)), LOAD_LIMIT_MS);
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), () => (clearTimeout(timer), resolve())]);
    });
  }
  async run<T>(fn: string, ...args: unknown[]): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }
}

// Runs in the page. Returns what is wrong (empty when all is in view).
const MEASURE = `(id, wide) => {
  const out = [], inner = innerHeight, se = document.scrollingElement;
  const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return r.width || r.height ? r : null; };
  if (wide && se.scrollTop !== 0) out.push("the page rolled " + Math.round(se.scrollTop) + "px");
  if (decodeURIComponent(location.hash) !== "#" + id) out.push("address " + location.hash);
  const bar = box(document.querySelector(".kr-bar")), pager = box(document.querySelector(".pager"));
  if (!bar || bar.top < -0.5 || bar.bottom > inner) out.push("top bar not on screen" + (bar ? " " + Math.round(bar.top) + ".." + Math.round(bar.bottom) : ""));
  if (!pager || pager.top < 0 || pager.bottom > inner + 0.5) out.push("bottom bar not on screen" + (pager ? " " + Math.round(pager.top) + ".." + Math.round(pager.bottom) : ""));
  const top = bar ? Math.max(0, bar.bottom) : 0, bottom = pager ? Math.min(inner, pager.top) : inner;
  const li = document.getElementById(id);
  const link = li && box(li.querySelector(":scope > .entry-link"));
  if (!li || !li.classList.contains("on")) out.push("card not chosen");
  else if (!link || link.top < top - 1 || link.bottom > bottom + 1) out.push("card off screen " + (link ? Math.round(link.top) + ".." + Math.round(link.bottom) : "hidden"));
  const art = document.querySelector('.item[data-home="' + id + '"]');
  const pane = wide ? box(document.getElementById("detail")) : null;
  const walker = art && document.createTreeWalker(art, NodeFilter.SHOW_TEXT, { acceptNode: (t) =>
    t.nodeValue.trim() && !t.parentElement.closest(".item-h, .item-sub, .tags") && box(t.parentElement) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP });
  const text = walker && walker.nextNode();
  const range = text && document.createRange();
  if (range) range.selectNodeContents(text);
  const line = range && range.getClientRects()[0];
  const lo = Math.max(top, pane ? pane.top : top), hi = Math.min(bottom, pane ? pane.bottom : bottom);
  if (!line) out.push("no first line");
  else if (line.top < lo - 1 || line.bottom > hi + 1) out.push("first line off screen " + Math.round(line.top) + ".." + Math.round(line.bottom));
  return out;
}`;

// Runs in the page: types the card's title into the search and clicks the n-th result for that title.
const SEARCH = `async (id, n) => {
  const title = document.getElementById(id).querySelector(".entry-t").textContent.replace(/\\s+/g, " ").trim();
  const inp = document.querySelector(".kr-search input");
  inp.focus(); inp.value = title; inp.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const hits = [...document.querySelectorAll(".results .hit")].filter((b) => (b.querySelector(".hit-sec") || b).textContent.replace(/\\s+/g, " ").trim().endsWith(title));
  if (hits[n]) hits[n].click();
  return { count: hits.length };
}`;

async function openChrome(): Promise<{ cdp: Cdp; close: () => Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), "kr-guide-view-"));
  const chrome = Bun.spawn([CHROME, "--headless=new", "--use-mock-keychain", "--disable-gpu", "--no-first-run", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdout: "ignore", stderr: "pipe" });
  const close = async () => {
    chrome.kill(); // the Chrome this script started, by its handle
    await chrome.exited;
    rmSync(profile, { recursive: true, force: true });
  };
  try {
    const reader = chrome.stderr.getReader();
    let said = "";
    let ws = "";
    while (!ws) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`Chrome did not start: ${said.slice(-300)}`);
      said += new TextDecoder().decode(value);
      ws = /DevTools listening on (ws:\S+)/.exec(said)?.[1] ?? "";
    }
    reader.releaseLock();
    const list = (await (await fetch(`http://127.0.0.1:${new URL(ws).port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const sock = new WebSocket(list.find((t) => t.type === "page")!.webSocketDebuggerUrl);
    await new Promise((r, j) => ((sock.onopen = r), (sock.onerror = j)));
    const cdp = new Cdp(sock);
    await cdp.send("Page.enable");
    return { cdp, close: async () => (sock.close(), await close()) };
  } catch (e) {
    await close();
    throw e;
  }
}

async function load(cdp: Cdp, lang: string, hash: string): Promise<void> {
  const loaded = cdp.next("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${GUIDE}?lang=${lang}&theme=light&n=${crypto.randomUUID()}${hash ? `#${hash}` : ""}` }); // a new query: a new document
  await loaded;
  await Bun.sleep(SETTLE_MS);
}

const atHash = (cdp: Cdp, id: string) => cdp.run<boolean>(`(id) => decodeURIComponent(location.hash) === "#" + id`, id);

// Brings the page to the card one way. Returns a problem when the way itself failed.
async function way(cdp: Cdp, w: Way, lang: string, id: string, other: string): Promise<string | null> {
  if (w === "open") await load(cdp, lang, id);
  if (w === "reload") {
    const loaded = cdp.next("Page.loadEventFired");
    await cdp.send("Page.reload");
    await loaded;
  }
  if (w === "back") {
    await cdp.run(`(o) => { location.hash = o; }`, other);
    await Bun.sleep(SETTLE_MS);
    await cdp.run(`() => history.back()`);
  }
  if (w === "search") {
    for (let n = 0; ; n++) {
      await load(cdp, lang, other);
      const { count } = await cdp.run<{ count: number }>(SEARCH, id, n);
      if (n >= count) return `search: none of ${count} results for its title leads to it`;
      await Bun.sleep(SETTLE_MS);
      if (await atHash(cdp, id)) break;
    }
  }
  await Bun.sleep(SETTLE_MS);
  return null;
}

type Follow = { sit: string | null; id: string | null; pos: string; firsts: number };
// One step of the follow-first check: press the named button (follow = the start's button, prev/next = the bottom bar), then read the state.
const FOLLOW = `(l, which) => {
  const pane = '[lang="' + l + '"]';
  const button = which === "follow" ? document.querySelector(pane + " .js-follow-first") : document.querySelector(which === "prev" ? ".pg-prev" : ".pg-next");
  if (!button) return { sit: null, id: null, pos: "", firsts: 0 };
  button.click();
  const on = document.querySelector("main " + pane + " .entry.on");
  const pressed = document.querySelector('.sitbar [aria-pressed="true"]');
  return { sit: pressed && pressed.getAttribute("data-v"), id: on && on.id, pos: (document.querySelector(".pg-pos") || {}).textContent || "",
    firsts: [...document.querySelectorAll("main > section > " + pane + " .entry")].filter((li) => (" " + li.dataset.sit + " ").includes(" first ")).length };
}`;
// The start opens on its first card. Pressing follow there must show something new (the second first-install card), pressing "previous"
// goes back to the first card, and pressing follow while another card is open starts at the first card.
async function checkFollow(cdp: Cdp, lang: string, wide: boolean): Promise<string[]> {
  await load(cdp, lang, "");
  const suffix = lang === "en" ? "-en" : "";
  const steps = [["follow", 2], ["prev", 1], ["next", 2], ["follow", 1]] as const;
  for (const [which, at] of steps) {
    const f = await cdp.run<Follow>(FOLLOW, lang, which);
    await Bun.sleep(SETTLE_MS);
    if (f.sit !== "first" || !f.id || f.firsts < 2 || f.pos.replace(/\s/g, "") !== `${at}/${f.firsts}`) return [`follow-first ${which}: ${JSON.stringify(f)}`];
    if (at === 1 && f.id !== `start-decide${suffix}`) return [`follow-first ${which}: first card is ${f.id}, not start-decide${suffix}`];
    if (at === 2 && f.id === `start-decide${suffix}`) return [`follow-first ${which}: still on the first card`];
    const seen = (await cdp.run<string[]>(MEASURE, f.id, wide)).map((p) => `follow-first ${which} #${f.id}: ${p}`);
    if (seen.length) return seen;
  }
  return [];
}
// Runs in the page: what the Mac / Windows buttons (D181) and the two sides show now, over every card of the language.
const OS_STATE = `(l) => {
  const cards = [...document.querySelectorAll('.item[lang="' + l + '"]')].filter((a) => a.querySelector("[data-os]"));
  const open = cards.find((a) => a.querySelector(".os-pick").offsetWidth > 0);
  const shows = (e) => getComputedStyle(e).display !== "none";
  return { cards: cards.length, pressed: [...new Set(cards.map((a) => [...a.querySelectorAll('.os-pick [aria-pressed="true"]')].map((b) => b.dataset.v).join()))],
    shown: [...new Set(cards.flatMap((a) => [...a.querySelectorAll("[data-os]")]).filter(shows).map((e) => e.dataset.os))].sort(),
    named: open ? getComputedStyle(open.querySelector("[data-os]"), "::before").content : "", said: open ? open.querySelector(".os-other").textContent : "",
    buttons: open ? [...open.querySelectorAll(".os-pick button")].map((b) => b.textContent) : [], wide: document.scrollingElement.scrollWidth > innerWidth };
}`;
type OsState = { cards: number; pressed: string[]; shown: string[]; named: string; said: string; buttons: string[]; wide: boolean };
// This computer's system comes first; one pick changes every card, stays after a reload, and an address on the other side opens that side.
// In print both sides show with their names and no buttons. The pick of the address (?os=) is read the same way as the one in the browser.
async function checkOs(cdp: Cdp, lang: string): Promise<string[]> {
  const out: string[] = [];
  const end = lang === "en" ? "-en" : "";
  const [own, other] = process.platform === "win32" ? ["windows", "mac"] : ["mac", "windows"];
  const expectSide = async (when: string, os: string): Promise<OsState> => {
    await Bun.sleep(SETTLE_MS);
    const st = await cdp.run<OsState>(OS_STATE, lang);
    const right = st.cards > 5 && st.pressed.join() === os && st.shown.join() === os && st.named === "none" && !st.wide && st.buttons.length === 2 && (st.said !== "") === (os !== own);
    if (!right) out.push(`os ${when}: wanted ${os}, got ${JSON.stringify(st)}`);
    return st;
  };
  const press = async (os: string): Promise<void> => {
    // by the keyboard: the button takes the focus and Enter
    await cdp.run(`(os) => [...document.querySelectorAll('.os-pick [data-v="' + os + '"]')].find((b) => b.offsetWidth > 0).focus()`, os);
    for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
  };
  await load(cdp, lang, `remove-steps${end}`);
  await expectSide("at first", own);
  await press(other);
  await expectSide("after a pick", other);
  await load(cdp, lang, `install-run${end}`);
  await expectSide("in a new page", other);
  await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
  const paper = await cdp.run<OsState>(OS_STATE, lang);
  if (paper.shown.join() !== "mac,windows" || paper.buttons.length) out.push(`os in print: ${JSON.stringify(paper)}`);
  const names = await cdp.run<string[]>(`() => [...new Set([...document.querySelectorAll("div[data-os]")].map((e) => e.dataset.os + getComputedStyle(e, "::before").content))].sort()`);
  if (names.join() !== 'mac"Mac",windows"Windows"') out.push(`os names in print: ${names.join()}`);
  await cdp.send("Emulation.setEmulatedMedia", { media: "" });
  await press(own);
  await expectSide("back to this computer", own);
  await load(cdp, lang, `install-windows${end}`);
  await expectSide("at the address of the Windows side", "windows");
  return out;
}
// One size and one language. Its own Chrome, so the four sets run at the same time.
// Runs in the page: the language and theme groups are one row each and side by side; on a wide bar the bar is one row.
const BAR = `(oneRow, segMax, SEARCH_MIN_PX) => {
  const out = [], bar = document.querySelector(".kr-bar").getBoundingClientRect();
  const segs = [...document.querySelectorAll(".kr-bar .kr-seg")].map((s) => s.getBoundingClientRect());
  for (const r of segs) if (r.height > segMax) out.push("a button group is " + Math.round(r.height) + "px tall");
  if (segs.length === 2 && Math.abs(segs[0].top - segs[1].top) > 1) out.push("the two button groups are not side by side");
  const barH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--bar-h")) * 16;
  if (oneRow && bar.height > barH + 1) out.push("the bar is " + Math.round(bar.height) + "px tall, not one row");
  const search = document.querySelector(".kr-search").getBoundingClientRect();
  if (search.width < SEARCH_MIN_PX) out.push("the search box is only " + Math.round(search.width) + "px wide");
  return out;
}`;
async function checkBar(cdp: Cdp, lang: string, height: number): Promise<string[]> {
  await load(cdp, lang, "");
  const out: string[] = [];
  for (const width of BAR_WIDTHS) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await Bun.sleep(SETTLE_MS);
    out.push(...(await cdp.run<string[]>(BAR, width >= BAR_ONE_ROW_FROM, SEG_MAX_PX, SEARCH_MIN_PX)).map((p) => `bar ${width}: ${p}`));
  }
  return out;
}
async function checkSet(width: number, height: number, lang: string, only: string | undefined): Promise<{ checks: number; problems: string[] }> {
  const { cdp, close } = await openChrome();
  const problems: string[] = [];
  let checks = 0;
  const tag = `${width} ${lang}`;
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    const wide = width >= WIDE_FROM;
    if (width === SIZES[0][0]) {
      checks += BAR_WIDTHS.length;
      problems.push(...(await checkBar(cdp, lang, height)).map((p) => `${tag} ${p}`));
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    }
    checks++;
    problems.push(...(await checkFollow(cdp, lang, wide)).map((p) => `${tag} ${p}`));
    problems.push(...(await checkOs(cdp, lang)).map((p) => `${tag} ${p}`));
    const ids = (await cdp.run<string[]>(`(l) => [...document.querySelectorAll('main > section > [lang="' + l + '"] .entry')].map((li) => li.id)`, lang))
      .filter((id) => only === undefined || id === only || id === `${only}-en`);
    for (const [i, id] of ids.entries()) {
      const other = ids[(i + 1) % ids.length] === id ? "s-top" : ids[(i + 1) % ids.length]!;
      for (const w of WAYS) {
        const failed = await way(cdp, w, lang, id, other);
        const seen = failed ? [failed] : await cdp.run<string[]>(MEASURE, id, wide);
        checks++;
        problems.push(...seen.map((p) => `${tag} ${w} #${id}: ${p}`));
      }
    }
    console.log(`check:guide ${tag}: ${ids.length} cards x ${WAYS.length} ways`);
  } finally {
    await close();
  }
  return { checks, problems };
}

async function main(): Promise<number> {
  const at = process.argv.indexOf("--only");
  const only = at > 0 ? process.argv[at + 1] : undefined;
  const sets = SIZES.flatMap(([width, height]) => (["ko", "en"] as const).map((lang) => checkSet(width, height, lang, only)));
  // four Chromes, one per size and language; wait for all, so each one is closed before the script exits
  const settled = await Promise.allSettled(sets);
  const done = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  const broken = settled.flatMap((s) => (s.status === "rejected" ? [`a set stopped: ${String(s.reason)}`] : []));
  const problems = [...broken, ...done.flatMap((d) => d.problems)];
  const checks = done.reduce((n, d) => n + d.checks, 0);
  for (const p of problems) console.log(`FAIL ${p}`);
  console.log(`check:guide: ${checks} checks, ${problems.length} problems`);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
