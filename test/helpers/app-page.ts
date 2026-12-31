// The real admin page in a headless Chrome of its own, for what a fake DOM cannot measure: scroll, focus and which pane shows.
// Temporary data folder, a free port, made-up requests. Only the Chrome started here is ended, by its own handle.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Core } from "../../src/core";
import { createSetup, forwardingSetup } from "../../src/setup";
import { startWeb } from "../../src/web";
import { makeFixture, makeHome, openCore, PASSWORD } from "./core-fixture";
import { removeDir } from "./remove-dir";
import { makeWorld } from "./sync-world";

export const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const POLL_MS = 50;
const WAIT_MS = 10_000;

export type AppPage = {
  core: Core;
  js<T>(expression: string): Promise<T>;
  waitFor(expression: string, label: string): Promise<void>;
  size(width: number, height: number): Promise<void>;
  go(hash: string): Promise<void>;
  /** A real mouse press in the middle of the part of the element that is on screen. */
  press(expression: string): Promise<void>;
  /** Changes what the page is told for a request, from now on and after a reload. */
  answer(replies: Replies): Promise<void>;
  shot(): Promise<Uint8Array>;
  close(): Promise<void>;
};
export type Replies = Record<string, unknown>; // "GET /web/backup": the answer
export const refuse = (code: string, reason?: string) => ({ __status: 409, error: { code, message: "", ...(reason ? { reason } : {}) } });

const FAKE_FETCH = (first: Replies): string => `(() => {
  window.__replies = { ...${JSON.stringify(first)}, ...JSON.parse(sessionStorage.getItem("test.replies") ?? "{}") };
  const real = window.fetch.bind(window);
  window.fetch = (path, options = {}) => {
    const answer = window.__replies[(options.method ?? "GET") + " " + path];
    if (answer === undefined) return real(path, options);
    return Promise.resolve(new Response(JSON.stringify(answer), { status: answer?.__status ?? 200, headers: { "content-type": "application/json" } }));
  };
})();`;

// state: "open" (unlocked), "locked", or "setup" (no vault yet). replies: answers the page gets in place of the server's, for a
// server part that is not here (the file backup) or must not be asked (GitHub).
export async function openAppPage({ state = "open", replies = {}, lang = "ko" }: { state?: "open" | "locked" | "setup"; replies?: Replies; lang?: "ko" | "en" } = {}): Promise<AppPage> {
  const undo: (() => unknown)[] = [];
  const close = async (): Promise<void> => {
    for (const fn of undo.splice(0).reverse()) await fn();
  };
  try {
    const fixture = state === "setup" ? null : await makeFixture();
    if (fixture) undo.push(fixture.dispose);
    const home = makeHome(fixture);
    undo.push(home.dispose);
    const setup = forwardingSetup();
    const { core } = await openCore(home.home, { now: () => Date.now(), ...(state === "setup" ? { setup: setup.port } : {}) });
    if (state === "setup") {
      const world = await makeWorld();
      undo.push(() => world.dispose());
      setup.use(createSetup({ home: home.home, git: world.gitRaw, core, now: () => Date.now(), computerName: async () => "Test Computer" }));
    }
    const server = await startWeb(core, { port: 0, home: home.home, ghInstalled: async () => true });
    undo.push(() => server.close());
    const accessKey = readFileSync(join(home.home, "web-access.key"), "utf8");
    const profile = mkdtempSync(join(tmpdir(), "kr-app-chrome-"));
    undo.push(() => removeDir(profile));
    const chrome = Bun.spawn([CHROME, "--headless=new", "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdout: "ignore", stderr: "ignore" });
    undo.push(() => (chrome.kill(), chrome.exited));
    const portFile = join(profile, "DevToolsActivePort");
    const until = async (ready: () => boolean | Promise<boolean>, label: string): Promise<void> => {
      for (let waited = 0; waited < WAIT_MS; waited += POLL_MS) {
        if (await ready()) return;
        await Bun.sleep(POLL_MS);
      }
      throw new Error(`timeout: ${label}`);
    };
    await until(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), "Chrome's port");
    const [port, path] = readFileSync(portFile, "utf8").split("\n");
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    undo.push(() => ws.close());
    let last = 0;
    const waiting = new Map<number, (m: { result?: any; error?: { message: string } }) => void>();
    ws.onmessage = (m) => {
      const reply = JSON.parse(String(m.data));
      waiting.get(reply.id)?.(reply);
      waiting.delete(reply.id);
    };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
      new Promise((resolve, reject) => {
        const id = ++last;
        waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cmd = (method: string, params: object = {}): Promise<any> => send(method, params, sessionId);
    await cmd("Page.enable");
    const js = async <T>(expression: string): Promise<T> => {
      const r = await cmd("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value as T;
    };
    const waitFor = (expression: string, label: string): Promise<void> => until(() => js<boolean>(`Boolean(${expression})`).catch(() => false), label);
    await cmd("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("keyref.web-key", ${JSON.stringify(accessKey)}); if (!localStorage.getItem("keyref.lang")) localStorage.setItem("keyref.lang", "${lang}"); ${FAKE_FETCH(replies)}` });
    await cmd("Page.navigate", { url: server.url });
    if (state === "setup") await waitFor(`document.querySelector("#main .github")`, "the start screen");
    else await waitFor(`document.querySelector("#main input[type=password]")`, "the unlock screen");
    if (state === "open") {
      await js(`(() => { document.querySelector("#main input[type=password]").value = ${JSON.stringify(PASSWORD)}; document.querySelector("#main form button[type=submit]").click(); })()`);
      await waitFor(`!document.getElementById("tabs").hidden`, "the unlocked screen");
    }
    return {
      core, js, waitFor, close,
      answer: (next) => js(`sessionStorage.setItem("test.replies", JSON.stringify(Object.assign(window.__replies, ${JSON.stringify(next)})))`),
      shot: async () => Buffer.from((await cmd("Page.captureScreenshot", { format: "png" })).data, "base64"),
      size: (width, height) => cmd("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }),
      go: (hash) => js(`(async () => { location.hash = ${JSON.stringify(hash)}; await new Promise((r) => setTimeout(r, 200)); })()`),
      async press(expression) {
        const at = await js<{ x: number; y: number }>(`(() => {
          const r = (${expression}).getBoundingClientRect(), p = (${expression}).closest(".col").getBoundingClientRect();
          return { x: (r.left + r.right) / 2, y: (Math.max(r.top, p.top) + Math.min(r.bottom, p.bottom)) / 2 };
        })()`);
        for (const type of ["mousePressed", "mouseReleased"]) await cmd("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
        await Bun.sleep(200);
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}
