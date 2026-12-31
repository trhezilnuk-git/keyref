// C4 (D135, D137): the full guide INSTALL.html is served at /guide under its own sandboxed CSP. Inline scripts and
// styles are allowed by hash only, and the hashes here are made from the file itself, so a change of its text keeps
// this test honest. Neighbour: test/web.test.ts (the CSP of every other path, which must not change).
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCore } from "../src/core";
import { forwardingSetup } from "../src/setup";
import { startWeb } from "../src/web";
import { makeHome } from "./helpers/core-fixture";
import { timedFetch } from "./helpers/timed-fetch";

const GUIDE = readFileSync(join(import.meta.dir, "..", "INSTALL.html"), "utf8");
const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function screen(): Promise<{ url: string; host: string }> {
  const home = makeHome(null);
  cleanups.push(home.dispose);
  const pending = { status: "pending" as const, lastSyncedAt: null, lastSeenRemote: null, problem: null };
  const core = await createCore({ home: home.home, sync: { state: () => pending, syncNow: async () => pending, startPolling: () => () => {} }, setup: forwardingSetup().port, log: () => {} });
  const web = await startWeb(core, { port: 0, home: home.home });
  cleanups.push(web.close);
  return { url: web.url, host: new URL(web.url).host };
}

const get = (url: string, path: string, headers: Record<string, string> = {}, method = "GET") =>
  timedFetch(`${url}${path}`, { method, headers }, async (res) => ({ status: res.status, headers: res.headers, text: await res.text() }));

const hashesOf = (tag: string): string[] =>
  [...GUIDE.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => `'sha256-${createHash("sha256").update(m[1] ?? "").digest("base64")}'`);

const directives = (csp: string): Map<string, string[]> =>
  new Map(csp.split(";").map((d) => d.trim().split(/\s+/)).filter((p) => p[0]).map(([name, ...values]) => [name as string, values]));

test("C4: /guide is INSTALL.html as it is, with no access key needed, like the other fixed files", async () => {
  const s = await screen();
  const r = await get(s.url, "/guide");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(r.text).toBe(GUIDE);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  expect(r.headers.get("referrer-policy")).toBe("no-referrer");
});

test("C4: its CSP is a sandbox without same-origin, nothing by default, and scripts and styles by the hash of the file's own blocks", async () => {
  const s = await screen();
  const csp = (await get(s.url, "/guide")).headers.get("content-security-policy") ?? "";
  const d = directives(csp);
  expect(d.get("sandbox")?.sort()).toEqual(["allow-modals", "allow-popups", "allow-scripts"]); // allow-modals: the guide prints its blank card
  expect(d.get("default-src")).toEqual(["'none'"]);
  expect(d.get("base-uri")).toEqual(["'none'"]);
  expect(d.get("form-action")).toEqual(["'none'"]);
  expect(d.get("frame-ancestors")).toEqual(["'none'"]);
  // the text of the guide can change: nothing here leans on what it says, only on the blocks it has now
  const allowed = (hashes: string[]) => (hashes.length === 0 ? ["'none'"] : [...new Set(hashes)].sort());
  expect(d.get("script-src")?.sort()).toEqual(allowed(hashesOf("script")));
  expect(d.get("style-src")?.sort()).toEqual(allowed(hashesOf("style")));
  expect(csp).not.toContain("unsafe");
  expect(csp).not.toContain("'self'"); // the page cannot reach the app's files, API or storage
  expect(csp).not.toContain("allow-same-origin");
  expect([...d.keys()].sort()).toEqual(["base-uri", "default-src", "form-action", "frame-ancestors", "sandbox", "script-src", "style-src"]);
});

test("C4: the other paths keep the app's CSP, and /guide keeps the same Host and Origin checks", async () => {
  const s = await screen();
  for (const path of ["/", "/assets/app.js"]) expect((await get(s.url, path)).headers.get("content-security-policy")).toBe(APP_CSP);
  expect((await get(s.url, "/guide", { host: "evil.example" })).status).toBe(403);
  expect((await get(s.url, "/guide", { origin: "http://evil.example" })).status).toBe(403);
  for (const path of ["/guide/", "/guide.html", "/INSTALL.html", "/assets/guide"]) expect([path, (await get(s.url, path)).status]).toEqual([path, 404]);
  expect((await get(s.url, "/guide", {}, "POST")).status).not.toBe(200);
});

// D141 C4: the app opens the guide in its own language and theme; the sandboxed guide cannot read the app's storage, so
// they come in the address. Only the fixed words are taken: anything else is refused before the page is sent.
test("C4: /guide takes lang and theme only from the fixed words, and refuses anything else", async () => {
  const s = await screen();
  for (const query of ["", "?lang=ko", "?lang=en&theme=dark", "?theme=light&lang=ko", "?theme=system"]) {
    const r = await get(s.url, `/guide${query}`);
    expect([query, r.status, r.text === GUIDE]).toEqual([query, 200, true]);
  }
  for (const query of ["?lang=fr", "?theme=blue", "?lang=en&lang=ko", "?lang=EN", "?x=1", "?lang=en&theme=dark&x=1", "?lang=%3Cscript%3E", "?theme="]) {
    const r = await get(s.url, `/guide${query}`);
    expect([query, r.status, r.text.includes("<html")]).toEqual([query, 400, false]);
  }
});
