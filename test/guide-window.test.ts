// One guide window (S08-2 B). Every guide link opens the window named keyref-guide and brings it to the front; opener is not
// cleared; the app has no message listener; /guide has neither allow-same-origin nor allow-top-navigation; Safari keeps the
// noopener link until someone has checked it there. The last test runs headless Chrome on the real web server (another port
// than 47653, a temporary home, a fake key): five different links, one guide window, also after the app page reloads.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore } from "../src/core";
import { createSetup, forwardingSetup } from "../src/setup";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { el, type FakeElement } from "./helpers/fake-dom";
import { removeDir } from "./helpers/remove-dir";
import { makeWorld } from "./helpers/sync-world";
import { en } from "./helpers/ui-text";
setDefaultTimeout(120_000);
const root = join(import.meta.dir, "..");
const links = (await import("../ui/guide-links.js?as-module".toString())) as typeof import("../ui/guide-links.js");
const web = readFileSync(join(root, "src/web.ts"), "utf8");
const guide = readFileSync(join(root, "INSTALL.html"), "utf8");
const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
type Opened = { name: string; url: string; focused: number; opener: object | null; focus(): void };
type Win = Window & typeof globalThis;
const fakeWindow = (): { win: Win; opened: Opened[] } => {
  const opened: Opened[] = [];
  const win = {
    open(url: string, name: string) {
      const made: Opened = { name, url, focused: 0, opener: {}, focus() { this.focused += 1; } };
      opened.push(made);
      return made;
    },
  };
  return { win: win as unknown as Win, opened };
};
const click = (init: Partial<{ button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }> = {}, href = "/guide?lang=en&theme=dark#use-add-en") => {
  const state = { prevented: 0 };
  const event = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...init, currentTarget: { getAttribute: (n: string) => (n === "href" ? href : null) }, preventDefault: () => void state.prevented++ };
  return { event, state };
};
describe("openGuide", () => {
  test("every link goes to the window named keyref-guide, which is brought to the front, and opener is not cleared", () => {
    const { win, opened } = fakeWindow();
    for (const place of ["top", "setup.start", "setup.github", "keys.add", "keycheck"]) links.openGuide(links.guideAddress("en", "dark", place), win);
    expect(opened).toHaveLength(5);
    expect(new Set(opened.map((o) => o.name))).toEqual(new Set(["keyref-guide"]));
    expect(opened.map((o) => o.focused)).toEqual([1, 1, 1, 1, 1]);
    for (const o of opened) expect(o.opener).not.toBeNull();
    expect(links.GUIDE_WINDOW).toBe("keyref-guide");
  });
  test("a browser that refuses the window gives null and nothing throws", () => {
    expect(links.openGuide("/guide", { open: () => null } as unknown as Win)).toBeNull();
  });
});
describe("the link", () => {
  test("a drawn link has an address, so middle click and copy address work, and no target: it is not a new window by itself", () => {
    const link = links.guideSeeLink(el, en, "dark", "setup.join", "guide-more", CHROME_UA) as FakeElement;
    expect(link.props.href).toBe("/guide?lang=en&theme=dark#backup-newpc-en");
    expect(link.props["data-guide"]).toBe("setup.join");
    expect(link.props.target).toBeUndefined();
    expect(link.props.rel).toBeUndefined();
    expect(typeof link.props.on?.click).toBe("function");
  });
  test("Safari keeps today's link: a new window with noopener, and no click handler of ours", () => {
    expect(links.guideRel(SAFARI_UA)).toBe("noopener noreferrer");
    expect(links.guideRel(CHROME_UA)).toBe("");
    expect(links.guideRel("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/17 Mobile/15E148 Safari/604.1")).toBe("noopener noreferrer");
    expect(links.guideRel("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/120 Mobile/15E148 Safari/604.1")).toBe("");
    const link = links.guideSeeLink(el, en, "dark", "setup.join", "guide-more", SAFARI_UA) as FakeElement;
    expect(link.props.target).toBe("_blank");
    expect(link.props.rel).toBe("noopener noreferrer");
    expect(link.props.on).toBeUndefined();
    expect(link.props.href).toBe("/guide?lang=en&theme=dark#backup-newpc-en");
  });
  test("a plain click opens the guide window; a middle click, a modified click, a handled click and Safari are the browser's", () => {
    const { win, opened } = fakeWindow();
    const plain = click();
    expect(links.guideLinkClick(plain.event as never, win, CHROME_UA)).toBe(true);
    expect(plain.state.prevented).toBe(1);
    expect(opened.map((o) => [o.name, o.url])).toEqual([["keyref-guide", "/guide?lang=en&theme=dark#use-add-en"]]);
    for (const init of [{ button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }]) {
      const other = click(init);
      expect(links.guideLinkClick(other.event as never, win, CHROME_UA)).toBe(false);
      expect(other.state.prevented).toBe(0);
    }
    const safari = click();
    expect(links.guideLinkClick(safari.event as never, win, SAFARI_UA)).toBe(false);
    expect(safari.state.prevented).toBe(0);
    expect(opened).toHaveLength(1);
  });
  test("the place for a new computer that joins the vault points at the card for it", () => {
    expect(links.GUIDE_PLACES["setup.join"]).toBe("backup-newpc"); // the closest entry on this branch: restoring on a new computer
    expect(guide).toContain('id="backup-newpc"');
    expect(guide).toContain('id="backup-newpc-en"');
  });
});
describe("the app and the guide policy", () => {
  test("the app has no message listener", () => {
    for (const file of readdirSync(join(root, "ui")).filter((f) => f.endsWith(".js") || f === "index.html")) {
      const text = readFileSync(join(root, "ui", file), "utf8");
      expect([file, /addEventListener\(\s*["']message["']/.test(text), /\bonmessage\b/.test(text)]).toEqual([file, false, false]);
    }
  });
  test("the /guide policy has neither allow-same-origin nor allow-top-navigation", () => {
    const csp = /const GUIDE_CSP = \[([\s\S]*?)\]\.join/.exec(web)?.[1] ?? "";
    expect(csp).toContain("sandbox");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("allow-top-navigation");
  });
  test("the guide page has no code that reads the opener", () => {
    expect(guide).not.toMatch(/\bopener\b/);
  });
});
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
describe("Chrome: five links, one guide window", () => {
  test.skipIf(!existsSync(CHROME))("five different links use one window, also after the app page reloads", async () => {
    const world = await makeWorld();
    cleanups.push(() => world.dispose());
    const home = makeHome(null);
    const forwarding = forwardingSetup();
    const idle = { status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null } as const;
    const core = await createCore({ home: home.home, sync: { state: () => idle, syncNow: async () => idle, startPolling: () => () => {} }, setup: forwarding.port, log: () => {} });
    forwarding.use(createSetup({ home: home.home, git: world.gitRaw, core, now: () => Date.now(), computerName: async () => "Test Computer" }));
    const server = await startWeb(core, { port: 0, home: home.home });
    cleanups.push(() => server.close());
    expect(server.url).not.toContain(":47653");
    const accessKey = readFileSync(join(home.home, "web-access.key"), "utf8");
    const profile = mkdtempSync(join(tmpdir(), "kr-gw-chrome-"));
    cleanups.push(() => removeDir(profile));
    const chrome = Bun.spawn([CHROME, "--headless=new", "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => void chrome.kill()); // the one this test started, by its own handle
    let devtools = "";
    for (let i = 0; i < 100 && devtools === ""; i++) {
      await Bun.sleep(100);
      const portFile = join(profile, "DevToolsActivePort");
      if (existsSync(portFile)) {
        const [port, path] = readFileSync(portFile, "utf8").split("\n");
        devtools = `ws://127.0.0.1:${port}${path}`;
      }
    }
    expect(devtools).not.toBe("");
    const ws = new WebSocket(devtools);
    await new Promise((r) => (ws.onopen = r));
    cleanups.push(() => ws.close());
    let next = 1;
    const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
    };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
      new Promise((resolve, reject) => {
        const id = next++;
        waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cmd = (method: string, params: object = {}) => send(method, params, sessionId);
    await cmd("Page.enable");
    await cmd("Runtime.enable");
    const js = async <T,>(expression: string, userGesture = false): Promise<T> => {
      const r = await cmd("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture });
      if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value as T;
    };
    const waitFor = async (expression: string, label: string): Promise<void> => {
      for (let i = 0; i < 80; i++) {
        if (await js<boolean>(`Boolean(${expression})`).catch(() => false)) return;
        await Bun.sleep(100);
      }
      throw new Error(`timeout: ${label}`);
    };
    const guideTargets = async (): Promise<{ url: string; targetId: string }[]> =>
      ((await send("Target.getTargets")).targetInfos as { type: string; url: string; targetId: string }[]).filter((t) => t.type === "page" && t.url.includes("/guide"));
    await cmd("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("keyref.web-key", ${JSON.stringify(accessKey)}); localStorage.setItem("keyref.lang","ko");` });
    await cmd("Page.navigate", { url: server.url });
    await waitFor(`document.querySelectorAll("a.guide-more[data-guide]").length === 3`, "three guide links on the start screen");
    const clickLinks = async (from: number, to: number): Promise<string[]> => {
      const hrefs: string[] = [];
      for (let i = from; i < to; i++) {
        hrefs.push(await js<string>(`(() => { const a = document.querySelectorAll("a.guide-more[data-guide]")[${i}]; const h = a.getAttribute("href"); a.click(); return h; })()`, true));
        await Bun.sleep(400);
      }
      return hrefs;
    };
    const first = await clickLinks(0, 3);
    await js(`[...document.querySelectorAll("#main button")].find((b) => b.textContent === "새 금고 만들기").click()`);
    await waitFor(`document.querySelector(".initial-key") && document.querySelectorAll("a.guide-more[data-guide]").length === 2`, "two more on the key screen");
    first.push(...(await clickLinks(0, 2)));
    expect(new Set(first).size).toBe(5);
    await waitFor(`true`, "settle");
    await Bun.sleep(800);
    let seen = await guideTargets();
    expect(seen).toHaveLength(1); // five links, one window
    expect(seen[0]?.url).toContain(first[4]!.split("#")[1]!); // and it shows the last item
    const guideTarget = seen[0]!.targetId;
    // the links are not new windows by themselves: no target, no rel
    expect(await js<number>(`[...document.querySelectorAll("a.guide-more[data-guide]")].filter((a) => a.hasAttribute("target") || a.hasAttribute("rel")).length`)).toBe(0);
    // the page that holds the links is loaded again; the browser still knows the window's name
    await cmd("Page.reload");
    await waitFor(`document.querySelectorAll("a.guide-more[data-guide]").length === 3`, "start screen again");
    const second = await clickLinks(0, 3);
    await Bun.sleep(800);
    seen = await guideTargets();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.targetId).toBe(guideTarget);
    expect(seen[0]?.url).toContain(second[2]!.split("#")[1]!);
    const pages = ((await send("Target.getTargets")).targetInfos as { type: string; url: string }[]).filter((t) => t.type === "page" && t.url !== "about:blank");
    expect(pages).toHaveLength(2); // the app and the guide
  });
});
