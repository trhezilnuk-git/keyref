// The browser side of the daemon (design §4, security S4, S12, S13, S16): headers, sessions, password rules, no values on the wire.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken } from "../src/access";
import type { WebHandle } from "../src/daemon";
import { KeyrefError } from "../src/errors";
import { LOCK_AFTER_MS } from "../src/core-ctx";
import { IPC_SCHEMAS, WEB_PORT, type Approval } from "../src/protocol";
import { writeProjects } from "../src/state-files";
import { writeRecord } from "../src/store";
import { startWeb } from "../src/web";
import { removeDir } from "./helpers/remove-dir";
import { REQUEST_LIMIT_MS, requestTimeoutMessage, timedFetch } from "./helpers/timed-fetch";
import { listenerPid, screenSource } from "./helpers/port-source";
import {
  PASSWORD,
  WRONG_PASSWORD,
  fakeValue,
  makeFixture,
  makeHome,
  openCore,
  registerProject,
  type Fixture,
  type Harness,
} from "./helpers/core-fixture";

// Real servers and several scrypt runs per test: a slow machine (Windows CI) needs more than 5 s (D83). Each request has its own 10 s limit.
setDefaultTimeout(30_000);

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

let fx: Fixture & { dispose(): void };
beforeAll(async () => {
  fx = await makeFixture();
});
afterAll(() => fx.dispose());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

type Booted = { h: Harness; url: string; port: number; host: string; origin: string; home: string; key: string; keyLine: string; web: WebHandle };
const KEY_HEADER = "x-keyref-web-key";

async function boot(over: { device?: boolean; now?: () => number } = {}): Promise<Booted> {
  const home = makeHome(over.device === false ? null : fx);
  cleanups.push(home.dispose);
  const h = await openCore(home.home);
  const web = await startWeb(h.core, { port: 0, home: home.home, ...(over.now ? { now: over.now } : {}) });
  cleanups.push(web.close);
  const port = Number(new URL(web.url).port);
  const key = readFileSync(join(home.home, "web-access.key"), "utf8");
  return { h, url: web.url, port, host: `127.0.0.1:${port}`, origin: web.url, home: home.home, web, key, keyLine: `${KEY_HEADER}: ${key}\r\n` };
}

type Reply = { status: number; headers: Headers; text: string; json: () => any };

async function api(
  b: Booted,
  method: string,
  path: string,
  opts: { body?: unknown; session?: string; origin?: string | null; key?: string | null } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (opts.session) headers.authorization = `Bearer ${opts.session}`;
  const key = opts.key === undefined ? b.key : opts.key;
  if (key !== null) headers[KEY_HEADER] = key;
  const origin = opts.origin === undefined ? (method === "GET" ? null : b.origin) : opts.origin;
  if (origin !== null) headers.origin = origin;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return timedFetch(
    `${b.url}${path}`,
    { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) },
    async (res) => {
      const text = await res.text();
      return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
    },
  );
}

// Sends the request bytes as written, so Host, a missing Origin and odd paths reach the server untouched.
function raw(port: number, request: string): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    const finish = (): void => {
      const [head = "", ...rest] = data.split("\r\n\r\n");
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0), head, body: rest.join("\r\n\r\n") });
      socket.destroy();
    };
    socket.on("data", (d) => {
      data += d.toString("utf8");
      // Bun keeps a connection open after a read request body whatever `Connection: close` says, so stop at the full reply.
      const [head = "", ...rest] = data.split("\r\n\r\n");
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? NaN);
      if (data.includes("\r\n\r\n") && Buffer.byteLength(rest.join("\r\n\r\n")) >= length) finish();
    });
    socket.on("error", reject);
    socket.on("close", () => {
      if (data !== "") finish();
    });
    socket.setTimeout(REQUEST_LIMIT_MS, () => {
      const [method = "", target = ""] = request.split(" ");
      socket.destroy(new Error(requestTimeoutMessage(method, target)));
    });
    socket.write(request);
  });
}

async function login(b: Booted, password = PASSWORD): Promise<string> {
  const r = await api(b, "POST", "/web/session", { body: { password } });
  expect(r.status).toBe(200);
  return r.json().session as string;
}

const storeReq = (name: string, value = fakeValue(), description = "a test key") => ({
  value,
  service: "svc",
  name,
  description,
  envName: null,
  source: "file" as const,
});

async function seed(b: Booted, name = "alpha", value = fakeValue(), description = "a test key") {
  await b.h.core.unlock(PASSWORD);
  const { project } = await registerProject(b.h.core);
  const res = await b.h.core.store(project, storeReq(name, value, description));
  return { ref: res.ref, value, project };
}

const firstId = async (b: Booted, s: string): Promise<string> =>
  ((await api(b, "GET", "/web/secrets", { session: s })).json().items as { id: string }[])[0]!.id;

describe("static files and headers", () => {
  test("serves the page and assets with the full security header set", async () => {
    const b = await boot();
    for (const path of ["/", "/assets/app.js", "/assets/app.css"]) {
      const r = await api(b, "GET", path);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-security-policy")).toBe(CSP);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect((await api(b, "GET", "/")).headers.get("content-type")).toContain("text/html");
    expect((await api(b, "GET", "/assets/app.js")).headers.get("content-type")).toContain("text/javascript");
    expect((await api(b, "GET", "/assets/app.css")).headers.get("content-type")).toContain("text/css");
  });

  test("errors and JSON carry the same headers", async () => {
    const b = await boot();
    const r = await api(b, "GET", "/web/secrets");
    expect(r.status).toBe(401);
    expect(r.headers.get("content-security-policy")).toBe(CSP);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(r.json().error.code).toBe("unauthorized");
  });

  test("S16: only the built-in asset table is served, so paths cannot leave it", async () => {
    const b = await boot();
    const attempts = [
      "/assets/../package.json",
      "/assets/%2e%2e/package.json",
      "/assets/..%2fpackage.json",
      "/assets/app.js/../../package.json",
      "/assets/",
      "/assets/index.html",
      "/assets/app.js%00.png",
      "/src/web.ts",
      "/ui/app.js",
      "/web/setup/new",
    ];
    for (const path of attempts) {
      const r = await raw(b.port, `GET ${path} HTTP/1.1\r\nHost: ${b.host}\r\n${b.keyLine}Connection: close\r\n\r\n`);
      expect([path, r.status]).toEqual([path, 404]);
      expect(r.body).not.toContain('"name": "keyref"');
    }
  });

  test("the page has no inline script, no inline style and no external address", () => {
    const html = readFileSync(join(import.meta.dir, "../ui/index.html"), "utf8");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
  });

  // D62 / security review V1: I, l, 1, 0 and O must differ in what the approval screen shows, so names, folders and keys use the system fixed-width font.
  test("project names, folders and keys use the system fixed-width font and no web font", () => {
    const ui = join(import.meta.dir, "../ui");
    const css = readFileSync(join(ui, "app.css"), "utf8");
    expect(css).toMatch(/\.ident\s*\{[^}]*font-family:\s*var\(--mono\)/);
    expect(css).toMatch(/--mono:\s*ui-monospace,[^;]*monospace;/);
    expect(css).not.toMatch(/@font-face|@import|url\(/);
    const approvals = readFileSync(join(ui, "approvals-view.js"), "utf8");
    // S08-1 step 3: the slip is the right column, so it no longer takes a picked flag.
    const slip = /function slip\(a\) \{[\s\S]*?\n  \}/.exec(approvals)?.[0] ?? "";
    for (const fact of ["slip.project", "slip.folder", "slip.ref"]) expect(slip).toMatch(new RegExp(`\\[t\\("${fact.replace(".", "\\.")}"\\), .*ident\\(`));
    expect(approvals).toMatch(/function projectLine\(p\) \{\s*return el\("li", \{\}, ident\(\.\.\.marked\(p\.nameMarks\)\)/);
  });

  test("the UI code never builds markup from text", () => {
    const dir = join(import.meta.dir, "../ui");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
      const code = readFileSync(join(dir, file), "utf8");
      expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|setAttribute\(\s*["']style|srcdoc/);
    }
  });
});

describe("Host and Origin", () => {
  test("a different Host is refused, even for static files", async () => {
    const b = await boot();
    for (const host of ["localhost:" + b.port, "evil.test", `127.0.0.1:${b.port + 1}`, `127.0.0.1.evil.test:${b.port}`]) {
      const r = await raw(b.port, `GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      expect([host, r.status]).toEqual([host, 403]);
    }
  });

  test("a Host or an address that cannot be read gets the same refusal as a different Host", async () => {
    const b = await boot();
    const other = await raw(b.port, "GET / HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n");
    const plain = (r: { status: number; head: string; body: string }) => ({ ...r, head: r.head.replace(/^date: .*$/im, "") });
    for (const [target, host] of [["/", "[bad"], ["/web/state?q=1", "[bad"], ["/", ""], ["/", "a b"], ["/", "%%"], ["/", "127.0.0.1:99999999"], ["/", "x:y"], ["/", "xn--a.evil.test"], ["http://[bad/", b.host]]) {
      const r = await raw(b.port, `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      expect([target, host, plain(r)]).toEqual([target, host, plain(other)]);
    }
    expect([other.status, JSON.parse(other.body)]).toEqual([403, { error: { code: "forbidden", message: "request is not from this page" } }]);
  });

  test("a request that is not GET needs the exact Origin: wrong or missing is 403", async () => {
    const b = await boot();
    const body = JSON.stringify({ password: PASSWORD });
    const send = (origin: string | null) =>
      raw(
        b.port,
        `POST /web/session HTTP/1.1\r\nHost: ${b.host}\r\n${b.keyLine}${origin === null ? "" : `Origin: ${origin}\r\n`}Content-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
    expect((await send(null)).status).toBe(403);
    expect((await send("http://evil.test")).status).toBe(403);
    expect((await send(`http://localhost:${b.port}`)).status).toBe(403);
    expect((await send("null")).status).toBe(403);
    expect(b.h.core.state()).toBe("locked");
    expect((await send(b.origin)).status).toBe(200);
    expect(b.h.core.state()).toBe("unlocked");
  });

  test("a GET may leave Origin out but a wrong Origin is 403", async () => {
    const b = await boot();
    expect((await api(b, "GET", "/web/state")).status).toBe(200);
    expect((await api(b, "GET", "/web/state", { origin: b.origin })).status).toBe(200);
    expect((await api(b, "GET", "/web/state", { origin: "http://evil.test" })).status).toBe(403);
  });
});

describe("state, unlock and sessions", () => {
  test("/web/state reports the core state without a session", async () => {
    const b = await boot();
    expect((await api(b, "GET", "/web/state")).json()).toEqual({ state: "locked", setup: "done" });
    const none = await boot({ device: false });
    expect((await api(none, "GET", "/web/state")).json().state).toBe("setup-required");
  });

  test("no session or a made-up one is 401 on every protected path", async () => {
    const b = await boot();
    const id = "0".repeat(64);
    const uuid = crypto.randomUUID();
    const calls: [string, string, unknown?][] = [
      ["GET", "/web/secrets"],
      ["POST", `/web/secrets/${id}/reveal`, { password: PASSWORD }],
      ["PATCH", `/web/secrets/${id}`, { password: PASSWORD, description: "x" }],
      ["DELETE", `/web/secrets/${id}`, { password: PASSWORD }],
      ["POST", `/web/secrets/${id}/conflict`, { password: PASSWORD, keep: "current" }],
      ["GET", "/web/approvals"],
      ["POST", `/web/approvals/${uuid}`, { password: PASSWORD, decision: "deny" }],
      ["POST", "/web/approvals/deny", { password: PASSWORD, ids: [uuid] }],
      ["GET", "/web/projects"],
      ["DELETE", `/web/projects/${uuid}`, { password: PASSWORD }],
      ["GET", "/web/audit"],
      ["GET", "/web/sync"],
      ["POST", "/web/sync", {}],
      ["POST", "/web/lock", {}],
    ];
    for (const [method, path, body] of calls) {
      for (const session of [undefined, "made-up-session"]) {
        const r = await api(b, method, path, { ...(body !== undefined ? { body } : {}), ...(session ? { session } : {}) });
        expect([method, path, session, r.status]).toEqual([method, path, session, 401]);
      }
    }
  });

  test("the right password unlocks and returns a 32 byte base64url session that expires in 24 hours", async () => {
    const b = await boot();
    const r = await api(b, "POST", "/web/session", { body: { password: PASSWORD } });
    const { session, expiresAt } = r.json();
    expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(23.9 * 3600_000);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    expect(b.h.core.state()).toBe("unlocked");
    expect((await api(b, "GET", "/web/secrets", { session })).status).toBe(200);
  });

  test("a wrong password is 401 wrong_password and a missing one is 403", async () => {
    const b = await boot();
    const wrong = await api(b, "POST", "/web/session", { body: { password: WRONG_PASSWORD } });
    expect([wrong.status, wrong.json().error.code]).toEqual([401, "wrong_password"]);
    expect((await api(b, "POST", "/web/session", { body: {} })).status).toBe(403);
    expect((await api(b, "POST", "/web/session", { body: { password: 5 } })).status).toBe(403);
    expect(b.h.core.state()).toBe("locked");
  });

  test("a second login while unlocked still needs the password", async () => {
    const b = await boot();
    await login(b);
    expect((await api(b, "POST", "/web/session", { body: { password: WRONG_PASSWORD } })).status).toBe(401);
    expect((await api(b, "POST", "/web/session", { body: { password: PASSWORD } })).status).toBe(200);
  });

  test("setup-required: no session can be made", async () => {
    const b = await boot({ device: false });
    const r = await api(b, "POST", "/web/session", { body: { password: PASSWORD } });
    expect([r.status, r.json().error.code]).toEqual([423, "setup_required"]);
  });

  test("S12: the setup paths do nothing without a setup behind them, and are closed once the device is set up", async () => {
    const none = await boot({ device: false });
    const body = { pendingId: "x", initialKey: "y", password: "z", places: ["paper", "safe"] };
    expect((await api(none, "POST", "/web/setup/new", { body: {} })).status).toBe(423);
    expect((await api(none, "POST", "/web/setup/new/confirm", { body })).status).toBe(404);
    expect((await api(none, "POST", "/web/setup/remote", { body: { address: "https://github.com/me/vault", ownerId: 1, initialKey: "y", password: "z" } })).status).toBe(423);
    const done = await boot();
    const bodies = { "/web/setup/new": {}, "/web/setup/new/confirm": body, "/web/setup/remote": { initialKey: "y", password: "z" } };
    for (const [path, sent] of Object.entries(bodies)) expect([path, (await api(done, "POST", path, { body: sent })).status]).toEqual([path, 409]);
  });

  test("locking by the lock path ends every session", async () => {
    const b = await boot();
    const one = await login(b);
    const two = await login(b);
    expect((await api(b, "POST", "/web/lock", { body: {}, session: one })).status).toBe(200);
    expect(b.h.core.state()).toBe("locked");
    for (const s of [one, two]) expect((await api(b, "GET", "/web/secrets", { session: s })).status).toBe(401);
    const again = await login(b); // unlocking later gives a fresh session; the old ones stay dead
    expect((await api(b, "GET", "/web/secrets", { session: one })).status).toBe(401);
    expect((await api(b, "GET", "/web/secrets", { session: again })).status).toBe(200);
  });

  test("a lock from anywhere else ends sessions too", async () => {
    const b = await boot();
    const s = await login(b);
    b.h.core.lock();
    expect((await api(b, "GET", "/web/secrets", { session: s })).status).toBe(401);
  });

  test("the 24 hour lock of the core ends the session", async () => {
    const b = await boot();
    const s = await login(b);
    b.h.clock.advance(24 * 3600_000 + 1);
    expect((await api(b, "GET", "/web/secrets", { session: s })).status).toBe(401);
    expect(b.h.core.state()).toBe("locked");
  });
});

describe("password rules (S4)", () => {
  async function bootUnlocked() {
    const b = await boot();
    const s = await login(b);
    const seeded = await seed(b);
    return { b, s, seeded, id: await firstId(b, s) };
  }

  test("every action that needs the password is 403 without the field and changes nothing", async () => {
    const { b, s, id } = await bootUnlocked();
    const pending = await b.h.core.init({ name: "other", root: "/tmp/other", global: false });
    if (pending.status !== "pending") throw new Error("pending expected");
    const project = b.h.core.projects()[0]!;
    const cases: [string, string, unknown][] = [
      ["POST", `/web/secrets/${id}/reveal`, {}],
      ["PATCH", `/web/secrets/${id}`, { description: "changed" }],
      ["DELETE", `/web/secrets/${id}`, {}],
      ["POST", `/web/secrets/${id}/conflict`, { keep: "current" }],
      ["POST", `/web/approvals/${pending.approvalId}`, { decision: "approve" }],
      ["POST", "/web/approvals/deny", { ids: [pending.approvalId] }],
      ["DELETE", `/web/projects/${project.id}`, {}],
    ];
    for (const [method, path, body] of cases) {
      const r = await api(b, method, path, { body, session: s });
      expect([method, path, r.status]).toEqual([method, path, 403]);
    }
    expect(b.h.core.list().length).toBe(1);
    expect(b.h.core.list()[0]?.description).toBe("a test key");
    expect(b.h.core.projects().length).toBe(1);
    expect(b.h.core.approvals().length).toBe(1);
  });

  test("a wrong password is 401 and the sixth attempt in a row is 429", async () => {
    const { b, s, id } = await bootUnlocked();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await api(b, "POST", `/web/secrets/${id}/reveal`, { body: { password: WRONG_PASSWORD }, session: s })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    // while the wait lasts even the right password is refused, on every path that takes one
    expect((await api(b, "POST", `/web/secrets/${id}/reveal`, { body: { password: PASSWORD }, session: s })).status).toBe(429);
    expect((await api(b, "POST", "/web/session", { body: { password: PASSWORD } })).status).toBe(429);
  });

  test("twenty parallel guesses end as 401 or 429 only, at most five of them 401", async () => {
    const b = await boot();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => api(b, "POST", "/web/session", { body: { password: WRONG_PASSWORD } })),
    );
    const statuses = replies.map((r) => r.status);
    expect(statuses.every((s) => s === 401 || s === 429)).toBe(true);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(b.h.core.state()).toBe("locked");
  });

  test("a password over 1024 bytes is refused as a bad request", async () => {
    const b = await boot();
    const r = await api(b, "POST", "/web/session", { body: { password: "x".repeat(1025) } });
    expect(r.status).toBe(400);
  });

  test("a body over 64 KiB is 413, with or without a length header", async () => {
    const b = await boot();
    const big = JSON.stringify({ password: "x".repeat(70 * 1024) });
    const declared = await raw(
      b.port,
      `POST /web/session HTTP/1.1\r\nHost: ${b.host}\r\n${b.keyLine}Origin: ${b.origin}\r\nContent-Type: application/json\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n${big}`,
    );
    expect(declared.status).toBe(413);
    const chunk = (s: string) => `${s.length.toString(16)}\r\n${s}\r\n`;
    const chunked = await raw(
      b.port,
      `POST /web/session HTTP/1.1\r\nHost: ${b.host}\r\n${b.keyLine}Origin: ${b.origin}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunk(big.slice(0, 40000))}${chunk(big.slice(40000))}0\r\n\r\n`,
    );
    expect(chunked.status).toBe(413);
    expect(b.h.core.state()).toBe("locked");
  });

  test("a body that is not JSON or has unknown fields is 400", async () => {
    const b = await boot();
    const bad = await raw(
      b.port,
      `POST /web/session HTTP/1.1\r\nHost: ${b.host}\r\n${b.keyLine}Origin: ${b.origin}\r\nContent-Length: 5\r\nConnection: close\r\n\r\n{nope`,
    );
    expect(bad.status).toBe(400);
    const { b: b2, s, id } = await bootUnlocked();
    const extra = await api(b2, "PATCH", `/web/secrets/${id}`, { body: { password: PASSWORD, surprise: 1 }, session: s });
    expect(extra.status).toBe(400);
    for (const description of ["pay\u202Efdp.exe", "pay\u200Bment", "pay\u0007ment"]) {
      const unsafe = await api(b2, "PATCH", `/web/secrets/${id}`, { body: { password: PASSWORD, description }, session: s });
      expect([description, unsafe.status]).toEqual([description, 400]);
    }
  });
});

describe("secrets", () => {
  test("no reply carries a value, in plain text, base64 or hex", async () => {
    const b = await boot();
    const s = await login(b);
    const { value } = await seed(b, "alpha", `${fakeValue()}-!?+/pad`);
    const forms = [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"), Buffer.from(value).toString("hex")];
    const id = await firstId(b, s);
    const replies = [
      await api(b, "GET", "/web/secrets", { session: s }),
      await api(b, "GET", "/web/approvals", { session: s }),
      await api(b, "GET", "/web/projects", { session: s }),
      await api(b, "GET", "/web/audit", { session: s }),
      await api(b, "GET", "/web/sync", { session: s }),
      await api(b, "POST", `/web/secrets/${id}/reveal`, { body: { password: WRONG_PASSWORD }, session: s }),
      await api(b, "POST", `/web/secrets/${id}/reveal`, { body: {}, session: s }),
      await api(b, "PATCH", `/web/secrets/${id}`, { body: { password: PASSWORD, description: "new text" }, session: s }),
      await api(b, "POST", `/web/secrets/${id}/conflict`, { body: { password: PASSWORD, keep: 3 }, session: s }),
      await api(b, "GET", "/"),
      await api(b, "GET", "/assets/app.js"),
      await api(b, "GET", "/assets/app.css"),
    ];
    for (const r of replies) for (const form of forms) expect(r.text).not.toContain(form);
  });

  test("reveal returns the value only with the password and leaves a reveal audit entry", async () => {
    const b = await boot();
    const s = await login(b);
    const { value } = await seed(b);
    const id = await firstId(b, s);
    expect((await api(b, "POST", `/web/secrets/${id}/reveal`, { body: { password: PASSWORD }, session: s })).json()).toEqual({ value });
    const audit = (await api(b, "GET", "/web/audit?limit=10", { session: s })).json().items as { action: string }[];
    expect(audit.map((a) => a.action)).toContain("reveal");
  });

  test("update and delete work with the password, and delete takes the grants with it", async () => {
    const b = await boot();
    const s = await login(b);
    const { ref } = await seed(b);
    const id = await firstId(b, s);
    const patched = await api(b, "PATCH", `/web/secrets/${id}`, {
      body: { password: PASSWORD, description: "edited", envName: "MY_KEY" },
      session: s,
    });
    expect(patched.json().item).toMatchObject({ description: "edited", envName: "MY_KEY", ref });
    const gone = await api(b, "DELETE", `/web/secrets/${id}`, { body: { password: PASSWORD }, session: s });
    expect(gone.status).toBe(200);
    expect((await api(b, "GET", "/web/secrets", { session: s })).json().items).toEqual([]);
    expect(b.h.core.projects()[0]?.grants).toEqual([]);
  });

  test("a description with markup comes back as data and the headers keep it from running", async () => {
    const b = await boot();
    const s = await login(b);
    const xss = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
    await seed(b, "alpha", fakeValue(), xss);
    const r = await api(b, "GET", "/web/secrets", { session: s });
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe(CSP);
    expect(r.json().items[0].description).toBe(xss);
  });
});

describe("adding a key on the screen (D54)", () => {
  const body = (over: object = {}) => ({ service: "svc", name: "added", value: fakeValue(), description: "typed in", envName: null, ...over });
  const forms = (value: string) => [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"), Buffer.from(value).toString("hex")];

  test("needs a session and the exact Origin, and stores nothing otherwise", async () => {
    const b = await boot();
    const s = await login(b);
    expect((await api(b, "POST", "/web/secrets", { body: body() })).status).toBe(401);
    expect((await api(b, "POST", "/web/secrets", { body: body(), session: "made-up-session" })).status).toBe(401);
    expect((await api(b, "POST", "/web/secrets", { body: body(), session: s, origin: "http://evil.test" })).status).toBe(403);
    expect((await api(b, "POST", "/web/secrets", { body: body(), session: s, origin: null })).status).toBe(403);
    expect(b.h.core.list()).toEqual([]);
  });

  test("creates the key without a password: not exposed, no grant, no value in any reply or record", async () => {
    const b = await boot();
    const s = await login(b);
    const { project } = await registerProject(b.h.core);
    const value = `${fakeValue()}-!?+/pad`;
    const r = await api(b, "POST", "/web/secrets", { body: body({ value, envName: "ADDED_KEY" }), session: s });
    expect(r.status).toBe(200);
    expect(r.json().item).toMatchObject({ ref: "keyref://svc/added?mcp=keyref", service: "svc", name: "added", description: "typed in", envName: "ADDED_KEY", exposed: false, conflicts: [] });
    expect(Object.keys(r.json())).toEqual(["item"]);
    expect(b.h.core.projects().find((p) => p.id === project.id)?.grants).toEqual([]);
    const audit = await api(b, "GET", "/web/audit", { session: s });
    expect(audit.json().items.some((e: { action: string; ref: string; projectId: null }) => e.action === "store" && e.ref === r.json().item.ref && e.projectId === null)).toBe(true);
    const replies = [r, audit, await api(b, "GET", "/web/secrets", { session: s }), await api(b, "GET", "/web/projects", { session: s })];
    for (const reply of replies) for (const form of forms(value)) expect(reply.text).not.toContain(form);
    const id = r.json().item.id as string;
    expect((await api(b, "POST", `/web/secrets/${id}/reveal`, { body: { password: PASSWORD }, session: s })).json()).toEqual({ value });
  });

  // T3 changes D54: "same name and same value gives the existing key" let a session tell, without the password, whether
  // a guessed value was the stored one. A taken name is now the same 409 whatever the value.
  test("T3: a taken name is the same 409 with the same words for the same value and for another one, and nothing is overwritten", async () => {
    const b = await boot();
    const s = await login(b);
    const value = fakeValue();
    const first = await api(b, "POST", "/web/secrets", { body: body({ value }), session: s });
    expect(first.status).toBe(200);
    const same = await api(b, "POST", "/web/secrets", { body: body({ value, description: "ignored text" }), session: s });
    const other = fakeValue();
    const different = await api(b, "POST", "/web/secrets", { body: body({ value: other }), session: s });
    expect([same.status, same.json().error.code, different.status, different.json().error.code]).toEqual([409, "conflict", 409, "conflict"]);
    expect(same.text).toBe(different.text);
    for (const form of [...forms(value), ...forms(other)]) expect(same.text).not.toContain(form);
    expect(b.h.core.list().length).toBe(1);
    expect(b.h.core.list()[0]?.description).toBe("typed in");
    const id = first.json().item.id as string;
    expect((await api(b, "POST", `/web/secrets/${id}/reveal`, { body: { password: PASSWORD }, session: s })).json()).toEqual({ value });
  });

  test("bad names, bad env names, missing or extra fields are 400 and store nothing", async () => {
    const b = await boot();
    const s = await login(b);
    const bad: [string, object][] = [
      ["upper case service", { service: "Svc" }],
      ["space in name", { name: "has space" }],
      ["empty name", { name: "" }],
      ["name over 64", { name: "a".repeat(65) }],
      ["forbidden env name", { envName: "PATH" }],
      ["lower case env name", { envName: "my_key" }],
      ["empty value", { value: "" }],
      ["value over 32767 bytes", { value: "x".repeat(32768) }],
      ["empty description", { description: "" }],
      ["description over 500", { description: "d".repeat(501) }],
      ["source field", { source: "chat" }],
      ["hidden character in the description", { description: "pay\u202Efdp.exe" }],
      ["control character in the description", { description: "pay\tment" }],
      ["exposed field", { exposed: true }],
    ];
    for (const [label, over] of bad) {
      const r = await api(b, "POST", "/web/secrets", { body: body(over), session: s });
      expect([label, r.status]).toEqual([label, 400]);
      expect(r.json().error.message).toMatch(/^invalid request: /);
    }
    const missing = await api(b, "POST", "/web/secrets", { body: { service: "svc", name: "x" }, session: s });
    expect(missing.status).toBe(400);
    expect(b.h.core.list()).toEqual([]);
  });
  // A paste into the value box often brings the line end of the line it was copied from. One line end is not part of a key: in an
  // environment variable it breaks a header. A second one, or a key of several lines, stays as typed.
  test("one line end at the end of a pasted value is dropped, on add, on edit and on a typed answer; nothing else is", async () => {
    const b = await boot();
    const s = await login(b);
    const add = async (name: string, value: string): Promise<string> => {
      const r = await api(b, "POST", "/web/secrets", { body: body({ name, value }), session: s });
      expect([name, r.status]).toEqual([name, 200]);
      return b.h.core.reveal(r.json().item.id, PASSWORD);
    };
    const plain = fakeValue();
    expect(await add("with-lf", `${plain}\n`)).toBe(plain);
    expect(await add("with-crlf", `${plain}\r\n`)).toBe(plain);
    expect(await add("with-two", `${plain}\n\n`)).toBe(`${plain}\n`);
    expect(await add("no-end", plain)).toBe(plain);
    expect(await add("lines", `line one ${plain}\nline two\n`)).toBe(`line one ${plain}\nline two`);
    expect(await add("inner", `a${plain}\nb`)).toBe(`a${plain}\nb`);
    expect((await api(b, "POST", "/web/secrets", { body: body({ name: "only-end", value: "\n" }), session: s })).status).toBe(400);
    const id = b.h.core.list().find((i) => i.ref.includes("no-end"))?.id ?? "";
    const next = fakeValue();
    expect((await api(b, "PATCH", `/web/secrets/${id}`, { body: { password: PASSWORD, value: `${next}\n` }, session: s })).status).toBe(200);
    expect(await b.h.core.reveal(id, PASSWORD)).toBe(next);
    const { token } = await registerProject(b.h.core, "typed-app", "/tmp/typed-app");
    const typed = await b.h.core.requestInput(b.h.core.findProject(token) as never, { service: "svc", name: "typed", description: "d", envName: null });
    const answer = fakeValue();
    expect((await api(b, "POST", `/web/approvals/${typed.approvalId}`, { body: { password: PASSWORD, decision: "approve", value: `${answer}\n` }, session: s })).status).toBe(200);
    const stored = b.h.core.list().find((i) => i.ref === typed.ref)?.id ?? "";
    expect(await b.h.core.reveal(stored, PASSWORD)).toBe(answer);
  });
});

describe("approvals, projects, audit and sync", () => {
  test("the approval list tells apart init, global init and a replacing init (D49, B9)", async () => {
    const b = await boot();
    const s = await login(b);
    await registerProject(b.h.core, "same", "/tmp/same");
    await b.h.core.init({ name: "same", root: "/tmp/same", global: false });
    await b.h.core.init({ name: "everywhere", root: null, global: true });
    await b.h.core.init({ name: "fresh", root: "/tmp/fresh", global: false });
    const items = (await api(b, "GET", "/web/approvals", { session: s })).json().items as {
      project: { name: string };
      global: boolean;
      replacesProject: boolean;
    }[];
    const by = (name: string) => items.find((i) => i.project.name === name)!;
    expect([by("same").global, by("same").replacesProject]).toEqual([false, true]);
    expect([by("everywhere").global, by("everywhere").replacesProject]).toEqual([true, false]);
    expect([by("fresh").global, by("fresh").replacesProject]).toEqual([false, false]);
  });

  test("D56: an init for a folder that already has a project is flagged whatever the name, and names that project with its id", async () => {
    const b = await boot();
    const s = await login(b);
    const first = await registerProject(b.h.core, "my-app", "/tmp/work/my-app");
    const korean = await registerProject(b.h.core, "한글", "/tmp/work/한글".normalize("NFC"));
    await b.h.core.init({ name: "another name", root: "/tmp/work/my-app", global: false });
    await b.h.core.init({ name: "decomposed", root: "/tmp/work/한글".normalize("NFD"), global: false });
    await b.h.core.init({ name: "elsewhere", root: "/tmp/work/other", global: false });
    await b.h.core.init({ name: "my-app", root: null, global: false });
    const items = (await api(b, "GET", "/web/approvals", { session: s })).json().items as {
      project: { id: string | null; name: string };
      replacesProject: boolean;
      existingProjects: { id: string; name: string }[];
    }[];
    const by = (name: string) => items.find((i) => i.project.name === name)!;
    expect(by("another name").replacesProject).toBe(true);
    expect(by("another name").existingProjects).toMatchObject([{ id: first.project.id, name: "my-app" }]);
    expect(by("decomposed").replacesProject).toBe(true);
    expect(by("decomposed").existingProjects).toMatchObject([{ id: korean.project.id, name: "한글" }]);
    expect([by("elsewhere").replacesProject, by("elsewhere").existingProjects]).toEqual([false, []]);
    expect(by("another name").project.id).toBeNull(); // a new project: the screen says so
    const rootless = items.filter((i) => i.project.name === "my-app");
    expect(rootless.map((i) => i.replacesProject)).toEqual([false]); // no folder to compare, and the name alone is no match
  });

  // D58 / security review U1: the six inputs that got past D56 with no warning. Each is now refused, or cleaned to the same
  // folder and name (flagged as replacing), or kept and flagged as looking like the project that exists.
  describe("U1: a request that only looks different from a project that exists", () => {
    const ROOT = "/Users/u/work/my-app";
    const sixInputs: [string, string, string][] = [
      ["Cyrillic letter in the folder", "my-app", "/Users/u/work/my-\u0430pp"],
      ["no-break space at the end of the folder", "my-app", `${ROOT}\u00A0`],
      ["U+2010 hyphen in the folder", "my-app", "/Users/u/work/my\u2010app"],
      ["dot segments", "my-app", "/Users/u/work/././my-app"],
      ["space after the name and a slash after the folder", "my-app ", `${ROOT}/`],
      ["space before the name and a double slash", " my-app", "/Users/u/work//my-app"],
    ];

    async function approvalFor(name: string, root: string, kept: readonly [string, string] = ["my-app", ROOT]) {
      const b = await boot();
      const s = await login(b);
      const existing = await registerProject(b.h.core, kept[0], kept[1]);
      const parsed = IPC_SCHEMAS["/v1/init"].req.safeParse({ name, root, global: false });
      if (!parsed.success) return { refused: true as const, existing };
      await b.h.core.init(parsed.data);
      const items = (await api(b, "GET", "/web/approvals", { session: s })).json().items as Approval[];
      return { refused: false as const, existing, view: items[0]! };
    }

    test.each(sixInputs)("%s: refused, or the screen is told", async (_what, name, root) => {
      const r = await approvalFor(name, root);
      if (r.refused) return;
      expect(r.view.replacesProject || r.view.similarProjects.length > 0).toBe(true);
      const named = [...r.view.existingProjects, ...r.view.similarProjects];
      expect(named.map((p) => p.id)).toEqual([r.existing.project.id]);
    });

    test("the five that pass are exactly the ones cleaned or flagged, and the no-break space is refused", async () => {
      const outcomes = await Promise.all(sixInputs.map(async ([, name, root]) => (await approvalFor(name, root)).refused));
      expect(outcomes).toEqual([false, true, false, false, false, false]);
    });

    test("dot segments, slashes and spaces end as the same folder and name: it replaces", async () => {
      for (const [name, root] of [["my-app", "/Users/u/work/././my-app"], ["my-app ", `${ROOT}/`], [" my-app", "/Users/u/work//my-app"]] as const) {
        const r = await approvalFor(name, root);
        if (r.refused) throw new Error("should pass the schema");
        expect([name, r.view.replacesProject, r.view.project?.name, r.view.project?.root]).toEqual([name, true, "my-app", ROOT]);
      }
    });

    test("look-alike letters and other dashes are flagged as similar, not as the same, and the odd character is named", async () => {
      const cyrillic = await approvalFor("my-app", "/Users/u/work/my-\u0430pp");
      if (cyrillic.refused) throw new Error("should pass the schema");
      expect([cyrillic.view.replacesProject, cyrillic.view.similarProjects.length]).toEqual([false, 1]);
      expect(cyrillic.view.oddChars).toEqual(["U+0430 \u0430"]);
      expect(cyrillic.view.marks.root).toEqual([
        { text: "/Users/u/work/my-", odd: false },
        { text: "\u0430", odd: true },
        { text: "pp", odd: false },
      ]);
      expect(cyrillic.view.marks.name).toEqual([{ text: "my-app", odd: false }]);
      const hyphen = await approvalFor("my-app", "/Users/u/work/my\u2010app");
      if (hyphen.refused) throw new Error("should pass the schema");
      expect([hyphen.view.replacesProject, hyphen.view.similarProjects.length, hyphen.view.oddChars]).toEqual([false, 1, ["U+2010 \u2010"]]);
    });

    test("a different name that reads the same is flagged too", async () => {
      const r = await approvalFor("My App", "/Users/u/elsewhere/x");
      if (r.refused) throw new Error("should pass the schema");
      expect([r.view.replacesProject, r.view.similarProjects.map((p) => p.id)]).toEqual([false, [r.existing.project.id]]);
    });

    // D62 / security review V1: letters that look alike in a fixed-width font, written as plain ASCII.
    test.each([
      ["my-Iib", "my-lib"], // capital i for l
      ["my-1ib", "my-lib"], // digit one for l
      ["rnodern", "modern"], // r and n for m
      ["apiO", "api0"], // capital o for zero
      ["vvork", "work"], // two v for w
    ])("%s is flagged as similar to the existing %s", async (asked, kept) => {
      const r = await approvalFor(asked, `/Users/u/elsewhere/${asked}`, [kept, `/Users/u/work/${kept}`]);
      if (r.refused) throw new Error("should pass the schema");
      expect([r.view.replacesProject, r.view.similarProjects.map((p) => p.id)]).toEqual([false, [r.existing.project.id]]);
    });

    test.each([
      ["my-lab", "my-lib"],
      ["moderate", "modern"],
      ["api1", "api0"],
      ["my-rib", "my-lib"],
    ])("%s is not flagged against the existing %s", async (asked, kept) => {
      const r = await approvalFor(asked, `/Users/u/elsewhere/${asked}`, [kept, `/Users/u/work/${kept}`]);
      if (r.refused) throw new Error("should pass the schema");
      expect([r.view.replacesProject, r.view.similarProjects]).toEqual([false, []]);
    });

    test("a plain request for another folder is not flagged", async () => {
      const r = await approvalFor("other", "/Users/u/work/other");
      if (r.refused) throw new Error("should pass the schema");
      expect([r.view.replacesProject, r.view.existingProjects, r.view.similarProjects, r.view.oddChars]).toEqual([false, [], [], []]);
    });

    test("a Windows folder written another way is the same folder, on any system", async () => {
      const b = await boot();
      const s = await login(b);
      await registerProject(b.h.core, "win-app", "C:\\Users\\u\\Work\\App");
      for (const root of ["c:/users/U/work/app/", "C:\\Users\\\\u\\.\\Work\\App\\"]) {
        const parsed = IPC_SCHEMAS["/v1/init"].req.parse({ name: "other-name", root, global: false });
        await b.h.core.init(parsed);
      }
      const items = (await api(b, "GET", "/web/approvals", { session: s })).json().items as Approval[];
      expect(items.map((i) => i.replacesProject)).toEqual([true, true]);
    });

    test("deny by ids: only the listed requests go, a request that came later and an id already settled do not matter, bad lists are 400", async () => {
      const b = await boot();
      const s = await login(b);
      const ask = async (name: string): Promise<string> => {
        const p = await b.h.core.init({ name, root: `/tmp/${name}`, global: false });
        if (p.status !== "pending") throw new Error("pending expected");
        return p.approvalId;
      };
      const one = await ask("deny-one");
      const two = await ask("deny-two");
      const later = await ask("deny-later");
      const ok = await api(b, "POST", "/web/approvals/deny", { body: { password: PASSWORD, ids: [one, two, "no-such-id"] }, session: s });
      expect(ok.status).toBe(200);
      expect(((await api(b, "GET", "/web/approvals", { session: s })).json().items as Approval[]).map((i) => i.id)).toEqual([later]);
      const again = await api(b, "POST", "/web/approvals/deny", { body: { password: PASSWORD, ids: [one] }, session: s });
      expect(again.status).toBe(200);
      for (const body of [{ password: PASSWORD, ids: [] }, { password: PASSWORD }, { password: PASSWORD, ids: ["a/b"] }, { password: PASSWORD, ids: [later], extra: 1 }]) {
        expect((await api(b, "POST", "/web/approvals/deny", { body, session: s })).status).toBe(400);
      }
      expect(((await api(b, "GET", "/web/approvals", { session: s })).json().items as Approval[]).map((i) => i.id)).toEqual([later]);
    });
    test("approving the same name and folder again drops the old project, however the folder was spelled", async () => {
      const b = await boot();
      const s = await login(b);
      const existing = await registerProject(b.h.core, "my-app", ROOT);
      const parsed = IPC_SCHEMAS["/v1/init"].req.parse({ name: "my-app ", root: "/Users/u/work/././my-app/", global: false });
      const pending = await b.h.core.init(parsed);
      if (pending.status !== "pending") throw new Error("pending expected");
      const ok = await api(b, "POST", `/web/approvals/${pending.approvalId}`, { body: { password: PASSWORD, decision: "approve" }, session: s });
      expect(ok.status).toBe(200);
      const projects = (await api(b, "GET", "/web/projects", { session: s })).json().items as { id: string; root: string }[];
      expect(projects.map((p) => p.id)).not.toContain(existing.project.id);
      expect(projects).toHaveLength(1);
      expect(projects[0]?.root).toBe(ROOT);
    });

    test("a project saved before the cleaning (trailing slash, other case on Windows) is still replaced by the same name and folder", async () => {
      for (const [saved, again] of [["/Users/u/work/my-app/", ROOT], ["C:\\Users\\u\\Work\\App", "c:/users/u/work/app/"]] as const) {
        const b = await boot();
        const s = await login(b);
        const old = await registerProject(b.h.core, "my-app", saved);
        const pending = await b.h.core.init(IPC_SCHEMAS["/v1/init"].req.parse({ name: "my-app", root: again, global: false }));
        if (pending.status !== "pending") throw new Error("pending expected");
        await api(b, "POST", `/web/approvals/${pending.approvalId}`, { body: { password: PASSWORD, decision: "approve" }, session: s });
        const ids = ((await api(b, "GET", "/web/projects", { session: s })).json().items as { id: string }[]).map((p) => p.id);
        expect([saved, ids.includes(old.project.id), ids.length]).toEqual([saved, false, 1]);
      }
    });
  });

  test("approve and deny need the password; an input approval takes the value", async () => {
    const b = await boot();
    const s = await login(b);
    const { project } = await registerProject(b.h.core);
    const asked = await b.h.core.requestInput(project, { service: "svc", name: "typed", description: "please", envName: null });
    const denied = await b.h.core.init({ name: "nope", root: null, global: false });
    if (denied.status !== "pending") throw new Error("pending expected");
    const deny = await api(b, "POST", `/web/approvals/${denied.approvalId}`, { body: { password: PASSWORD, decision: "deny" }, session: s });
    expect(deny.status).toBe(200);
    expect((await b.h.core.init({ approvalId: denied.approvalId })).status).toBe("denied");
    const approve = await api(b, "POST", `/web/approvals/${asked.approvalId}`, {
      body: { password: PASSWORD, decision: "approve", value: fakeValue() },
      session: s,
    });
    expect(approve.status).toBe(200);
    expect(b.h.core.list().map((i) => i.ref)).toContain(asked.ref);
  });

  test("projects can be revoked with the password and the audit list honours limit", async () => {
    const b = await boot();
    const s = await login(b);
    const { project } = await registerProject(b.h.core);
    const listed = (await api(b, "GET", "/web/projects", { session: s })).json().items[0];
    expect(Object.keys(listed).sort()).toEqual(["grants", "id", "name", "root"]);
    expect((await api(b, "DELETE", `/web/projects/${project.id}`, { body: { password: PASSWORD }, session: s })).status).toBe(200);
    expect((await api(b, "GET", "/web/projects", { session: s })).json().items).toEqual([]);
    expect((await api(b, "GET", "/web/audit?limit=1", { session: s })).json().items.length).toBe(1);
    for (const limit of ["0", "1001", "abc"]) expect((await api(b, "GET", `/web/audit?limit=${limit}`, { session: s })).status).toBe(400);
  });

  test("sync state is readable and POST asks the core to sync", async () => {
    const b = await boot();
    const s = await login(b);
    expect((await api(b, "GET", "/web/sync", { session: s })).json()).toMatchObject({ status: "pending" });
    expect((await api(b, "POST", "/web/sync", { body: {}, session: s })).json()).toMatchObject({ status: "pending" });
  });
});

describe("the port (R12, B3)", () => {
  test("a port in use is KeyrefError unavailable, and the other program is left alone", async () => {
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
    cleanups.push(() => void other.stop(true));
    const home = makeHome(fx);
    cleanups.push(home.dispose);
    const h = await openCore(home.home);
    let error: unknown;
    try {
      await startWeb(h.core, { port: other.port ?? 0, home: home.home });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(KeyrefError);
    expect((error as KeyrefError).code).toBe("unavailable");
    expect(await (await fetch(`http://127.0.0.1:${other.port}/`)).text()).toBe("other");
  });

  test("close frees the port", async () => {
    const home = makeHome(fx);
    cleanups.push(home.dispose);
    const h = await openCore(home.home);
    const web = await startWeb(h.core, { port: 0, home: home.home });
    const port = Number(new URL(web.url).port);
    await web.close();
    const again = await startWeb(h.core, { port, home: home.home });
    await again.close();
  });
});

// The real thing: a daemon process with its web interface on the fixed port, unlocked through the screen API,
// then `keyref run` in another process gets the value. When the app already on this computer holds the port, the processes run
// from a copy of the source with another port (D146) and every check stays.
describe("real daemon process: unlock on the screen, then keyref run", () => {
  const repoRoot = join(import.meta.dir, "..");
  let source: Awaited<ReturnType<typeof screenSource>>;
  beforeAll(async () => {
    source = await screenSource(repoRoot);
  });
  afterAll(() => source.remove());
  const spawned: Bun.Subprocess[] = [];
  afterEach(async () => {
    for (const p of spawned.splice(0)) {
      p.kill("SIGKILL");
      await p.exited;
    }
  });

  test("a locked daemon refuses run; the screen login unlocks it; lock closes it again", async () => {
    const home = mkdtempSync(join(tmpdir(), "kr-w-"));
    cleanups.push(() => removeDir(home));
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    const value = fakeValue();
    const ref = "keyref://svc/proc?mcp=keyref";
    const stamp = "2026-12-25T00:00:00.000Z";
    await writeRecord(join(home, "vault"), { ref, value, envName: null, service: "svc", description: "d", exposed: false, deleted: false, createdAt: stamp, updatedAt: stamp, deviceId: "dev-test", conflicts: [] }, fx.keys);
    const token = `krt_${crypto.randomUUID()}`;
    await writeProjects(home, [{ id: crypto.randomUUID(), name: "proc", root: null, tokenHash: hashToken(token), grants: [ref] }]);
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", KEYREF_HOME: home, KEYREF_TOKEN: token };
    const start = (cmd: string[]) => {
      const p = Bun.spawn(cmd, { cwd: source.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      spawned.push(p);
      return p;
    };
    const run = async () => {
      const p = start([process.execPath, "src/cli.ts", "run", "--ref", `PROC_KEY=${ref}`, "--", process.execPath, "-e", `console.log(process.env.PROC_KEY === ${JSON.stringify(value)} ? "same" : "different")`]);
      return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
    };
    const daemon = start([process.execPath, "src/cli.ts", "daemon"]);
    const base = `http://127.0.0.1:${source.port}`;
    let key = "";
    const post = (path: string, body: object, session?: string) =>
      fetch(`${base}${path}`, { method: "POST", headers: { origin: base, [KEY_HEADER]: key, "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) }, body: JSON.stringify(body) });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    key = readFileSync(join(home, "web-access.key"), "utf8");
    expect((await (await fetch(`${base}/web/state`, { headers: { [KEY_HEADER]: key } })).json()).state).toBe("locked");

    const locked = await run();
    expect(locked.code).not.toBe(0);
    expect(locked.err).toContain("locked");
    expect(locked.out).not.toContain(value);

    const login = await post("/web/session", { password: PASSWORD });
    expect(login.status).toBe(200);
    const { session } = (await login.json()) as { session: string };
    const opened = await run();
    expect([opened.code, opened.out.trim(), opened.err]).toEqual([0, "same", ""]);

    expect((await post("/web/lock", {}, session)).status).toBe(200);
    expect((await run()).code).not.toBe(0);
    daemon.kill("SIGKILL");
    await daemon.exited;
    if (source.holderPid !== "") expect(listenerPid(WEB_PORT)).toBe(source.holderPid); // the app already on this computer is untouched
  }, 90_000);
});

describe("web access key (T1, D55)", () => {
  const codeOf = (b: Booted, target = `${b.url}/`): string => /#c=([A-Za-z0-9_-]{43})/.exec(b.web.withCode?.(target) ?? "")?.[1] ?? "";
  const redeem = (b: Booted, code: unknown, over: { origin?: string | null } = {}) =>
    api(b, "POST", "/web/access", { body: { code }, key: null, ...(over.origin !== undefined ? { origin: over.origin } : {}) });
  const MISSING = { code: "forbidden", reason: "web_access_key" };

  test("every /web/ path but /web/access is 403 without the key or with a wrong one, before the password is looked at", async () => {
    const b = await boot();
    const paths: [string, string][] = [
      ["GET", "/web/state"], ["POST", "/web/session"], ["POST", "/web/password"], ["POST", "/web/lock"], ["GET", "/web/secrets"], ["POST", "/web/secrets"],
      ["POST", "/web/secrets/abc/reveal"], ["PATCH", "/web/secrets/abc"], ["DELETE", "/web/secrets/abc"], ["GET", "/web/approvals"],
      ["POST", "/web/approvals/abc"], ["GET", "/web/projects"], ["DELETE", "/web/projects/abc"], ["GET", "/web/audit"],
      ["GET", "/web/sync"], ["POST", "/web/sync"], ["GET", "/web/setup/new"], ["GET", "/web/nothing-here"],
    ];
    for (const key of [null, "", "x".repeat(43), b.key.toUpperCase()]) {
      for (const [method, path] of paths) {
        const r = await api(b, method, path, { key, body: method === "GET" ? undefined : { password: PASSWORD } });
        expect([key, method, path, r.status]).toEqual([key, method, path, 403]);
        expect(r.json().error).toMatchObject(MISSING);
      }
    }
    expect(b.h.core.state()).toBe("locked"); // the right password in those requests was never used
  });

  test("the page and its assets need no key", async () => {
    const b = await boot();
    const files = ["/", "/assets/app.js", "/assets/app.css", "/assets/bar.css", "/assets/setup.js", "/assets/password.js", "/assets/keycheck.js", "/assets/help.js", "/assets/boot.js",
      "/assets/i18n.js", "/assets/text-ko.js", "/assets/text-en.js", "/assets/search.js", "/assets/remote.js", "/assets/backup-view.js", "/assets/restore-view.js", "/assets/alerts.js", "/assets/backup-choice.js", "/assets/os-guide.js", "/assets/guide-links.js", "/assets/card.js",
      "/assets/keys-view.js", "/assets/keys-table.js", "/assets/approvals-view.js", "/assets/projects-view.js", "/assets/audit-view.js", "/assets/settings-view.js",
      "/assets/shell.js", "/assets/columns.css", "/assets/keys-table.css"];
    for (const path of files) expect([path, (await api(b, "GET", path, { key: null })).status]).toEqual([path, 200]);
    expect((await api(b, "GET", "/assets/sync-text.js", { key: null })).status).toBe(404); // its words are in the language files now
  });

  // S08-4: the check that looked at the app folder's repository is gone; the address the person gives is what counts
  test("GET /web/github is no longer there", async () => {
    const b = await boot();
    expect((await api(b, "GET", "/web/github")).status).toBe(404);
  });

  test("a caller without the key cannot lock the owner out: 100 wrong passwords later the owner still logs in", async () => {
    const b = await boot();
    for (let i = 0; i < 100; i++) expect((await api(b, "POST", "/web/session", { body: { password: `guess-${i}` }, key: null })).status).toBe(403);
    expect((await api(b, "POST", "/web/session", { body: { password: WRONG_PASSWORD } })).status).toBe(401);
    expect((await api(b, "POST", "/web/session", { body: { password: WRONG_PASSWORD } })).status).toBe(401);
    for (let i = 0; i < 100; i++) await api(b, "POST", "/web/session", { body: { password: `guess-${i}` }, key: "wrong" });
    expect((await api(b, "POST", "/web/session", { body: { password: PASSWORD } })).status).toBe(200);
  });

  test("with the key the password rules are unchanged: five wrong passwords, then 429", async () => {
    const b = await boot();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await api(b, "POST", "/web/session", { body: { password: WRONG_PASSWORD } })).status);
    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
  });

  test("the key is checked before the body is read: a 70 KiB body without the key is 403, not 413", async () => {
    const b = await boot();
    const big = JSON.stringify({ password: "x".repeat(70 * 1024) });
    const r = await raw(b.port, `POST /web/session HTTP/1.1\r\nHost: ${b.host}\r\nOrigin: ${b.origin}\r\nContent-Type: application/json\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n${big}`);
    expect(r.status).toBe(403);
  });

  test("a good code gives the key once", async () => {
    const b = await boot();
    const code = codeOf(b);
    const first = await redeem(b, code);
    expect(first.status).toBe(200);
    expect(first.json()).toEqual({ key: b.key });
    expect((await redeem(b, code)).status).toBe(403);
    expect((await api(b, "GET", "/web/state", { key: first.json().key })).status).toBe(200);
  });

  test("a wrong code is 403 and neither spends another waiting code nor counts against the password", async () => {
    const b = await boot();
    const good = codeOf(b);
    for (let i = 0; i < 100; i++) expect((await redeem(b, `wrong-${i}`)).status).toBe(403);
    for (const bad of [undefined, null, 5, "", {}, ["x"], "x".repeat(300)]) expect((await redeem(b, bad)).status).toBe(403);
    expect((await api(b, "POST", "/web/access", { body: { code: good, extra: 1 }, key: null })).status).toBe(403);
    expect((await redeem(b, good)).status).toBe(200);
    expect((await api(b, "POST", "/web/session", { body: { password: PASSWORD } })).status).toBe(200);
  });

  test("/web/access still needs the page's own Origin and POST", async () => {
    const b = await boot();
    const code = codeOf(b);
    for (const origin of [null, "http://evil.test", `http://localhost:${b.port}`]) expect((await redeem(b, code, { origin })).status).toBe(403);
    expect((await api(b, "GET", "/web/access", { key: null })).status).toBe(404);
    expect((await redeem(b, code)).status).toBe(200); // the refused tries did not spend it
  });

  test("a code is good for 60 seconds", async () => {
    let clock = Date.now();
    const b = await boot({ now: () => clock });
    const code = codeOf(b);
    clock += 61_000;
    expect((await redeem(b, code)).status).toBe(403);
    const fresh = codeOf(b);
    clock += 59_000;
    expect((await redeem(b, fresh)).status).toBe(200);
  });

  test("withCode puts the code in the fragment, ahead of the route, and never the key", async () => {
    const b = await boot();
    const home = new URL(b.web.withCode?.(`${b.url}/`) ?? "");
    expect(home.pathname + home.search).toBe("/");
    expect(home.hash).toMatch(/^#c=[A-Za-z0-9_-]{43}$/);
    const approve = new URL(b.web.withCode?.(`${b.url}/#/approve/abc123`) ?? "");
    expect(approve.hash).toMatch(/^#c=[A-Za-z0-9_-]{43}&\/approve\/abc123$/);
    expect(home.href + approve.href).not.toContain(b.key);
    expect(home.hash).not.toBe(approve.hash.split("&")[0]); // a new code each time
  });

  test("the key is not in any reply except the one /web/access gives for a good code", async () => {
    const b = await boot();
    const { session } = (await (await api(b, "POST", "/web/session", { body: { password: PASSWORD } })).json()) as { session: string };
    for (const path of ["/web/state", "/web/secrets", "/web/approvals", "/web/projects", "/web/audit", "/web/sync", "/", "/assets/app.js"]) {
      const r = await api(b, "GET", path, { session });
      expect([path, r.text.includes(b.key)]).toEqual([path, false]);
      for (const [k, v] of r.headers) expect(`${k}: ${v}`).not.toContain(b.key);
    }
    expect((await api(b, "GET", "/web/nothing", { key: "wrong" })).text).not.toContain(b.key);
  });
});

describe("reset access (D72)", () => {
  const oldCodeOf = (b: Booted): string => /#c=([A-Za-z0-9_-]{43})/.exec(b.web.withCode?.(`${b.url}/`) ?? "")?.[1] ?? "";
  const rotate = (b: Booted): Promise<void> => (b.web.resetAccess ? b.web.resetAccess() : Promise.reject(new Error("no resetAccess")));

  test("the old key, every session and every unused code die at once; the new key works", async () => {
    const b = await boot();
    const session = await login(b);
    const unusedCode = oldCodeOf(b);
    await rotate(b);
    const fresh = readFileSync(join(b.home, "web-access.key"), "utf8");
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fresh).not.toBe(b.key);
    expect((await api(b, "GET", "/web/state", { key: b.key })).status).toBe(403);
    expect((await api(b, "GET", "/web/secrets", { session, key: fresh })).status).toBe(401);
    const spent = await api(b, "POST", "/web/access", { body: { code: unusedCode }, key: null });
    expect(spent.status).not.toBe(200);
    expect(spent.text).not.toContain(fresh);
    expect((await api(b, "GET", "/web/state", { key: fresh })).status).toBe(200);
    expect((await api(b, "POST", "/web/session", { body: { password: PASSWORD }, key: fresh })).status).toBe(200);
  });

  test("a code issued after the reset gives the new key", async () => {
    const b = await boot();
    await rotate(b);
    const fresh = readFileSync(join(b.home, "web-access.key"), "utf8");
    const reply = await api(b, "POST", "/web/access", { body: { code: oldCodeOf(b) }, key: null });
    expect(reply.status).toBe(200);
    expect(JSON.stringify(reply.json())).toContain(fresh);
  });

  test("the new key file has the same owner-only permissions", async () => {
    const b = await boot();
    await rotate(b);
    if (process.platform !== "win32") expect(statSync(join(b.home, "web-access.key")).mode & 0o777).toBe(0o600);
  });

  test.skipIf(process.platform === "win32")("when the new key file cannot be written, the old key and sessions keep working and the error comes back", async () => {
    const b = await boot();
    const session = await login(b);
    chmodSync(b.home, 0o500);
    try {
      await expect(rotate(b)).rejects.toBeInstanceOf(KeyrefError);
    } finally {
      chmodSync(b.home, 0o700);
    }
    expect(readFileSync(join(b.home, "web-access.key"), "utf8")).toBe(b.key);
    expect((await api(b, "GET", "/web/secrets", { session })).status).toBe(200);
    expect((await api(b, "GET", "/web/state")).status).toBe(200);
  });
});

// D57: gaps the verification found in the tests, each closed with a mutation that makes the new test fail.
describe("web server edges (D57)", () => {
  test("an Origin that only starts like the page's is refused, for reads and for writes", async () => {
    const b = await boot();
    const lookalikes = [`${b.origin}.evil.test`, `${b.origin}0`, `${b.origin}/`, `${b.origin}@evil.test`, `${b.origin}:80`, b.origin.toUpperCase()];
    for (const origin of lookalikes) {
      const write = await api(b, "POST", "/web/session", { body: { password: PASSWORD }, origin });
      expect([origin, write.status]).toEqual([origin, 403]);
      const read = await api(b, "GET", "/web/state", { origin });
      expect([origin, read.status]).toEqual([origin, 403]);
    }
    expect(b.h.core.state()).toBe("locked");
  });

  test("an error nobody planned for is 500 'internal error': its words reach neither the reply nor the log", async () => {
    const b = await boot();
    const s = await login(b);
    const secretWords = "database password hunter2 at /Users/someone/vault";
    (b.h.core as unknown as { list: () => never }).list = () => {
      throw new Error(secretWords);
    };
    const written: string[] = [];
    const real = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stderr.write;
    let r: Reply;
    try {
      r = await api(b, "GET", "/web/secrets", { session: s });
    } finally {
      process.stderr.write = real;
    }
    expect([r.status, r.json().error]).toEqual([500, { code: "internal", message: "internal error" }]);
    expect(r.text).not.toContain("hunter2");
    expect(written.join("")).toBe("keyref: web /web/secrets 500 internal\n");
  });

  // Bun answers an error that leaves the request handler with a page of its own: the source around it, folders and the address asked.
  test("an error that leaves the request handler shows nothing of itself, and is logged without its words", async () => {
    const b = await boot();
    const s = await login(b);
    (b.h.core as unknown as { list: () => never }).list = () => {
      throw new Error("planned");
    };
    const written: string[] = [];
    let first = true;
    const real = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      const cannotWrite = first;
      first = false;
      if (cannotWrite) throw new Error("hunter2 in the error"); // the log line of the planned error fails, and that leaves the handler
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let r: Awaited<ReturnType<typeof raw>>;
    try {
      r = await raw(b.port, `GET /web/secrets?q=asked HTTP/1.1\r\nHost: ${b.host}\r\n${b.keyLine}Authorization: Bearer ${s}\r\nConnection: close\r\n\r\n`);
    } finally {
      process.stderr.write = real;
    }
    expect([r.status, r.body]).toEqual([500, '{"error":{"code":"internal","message":"internal error"}}']);
    expect(r.head.toLowerCase()).toContain("x-content-type-options: nosniff");
    expect(written.join("")).toBe("keyref: web - 500 internal\n");
  });

  test("a session ends 24 hours after login, to the millisecond", async () => {
    let clock = Date.now();
    const b = await boot({ now: () => clock });
    const s = await login(b);
    const start = clock;
    clock = start + LOCK_AFTER_MS - 1;
    expect((await api(b, "GET", "/web/secrets", { session: s })).status).toBe(200);
    clock = start + LOCK_AFTER_MS;
    const r = await api(b, "GET", "/web/secrets", { session: s });
    expect([r.status, r.json().error.code]).toEqual([401, "unauthorized"]);
  });

  test("adding a key while keyref is locked is refused and stores nothing, with an old session or with the core directly", async () => {
    const b = await boot();
    const s = await login(b);
    b.h.core.lock();
    const fields = { service: "svc", name: "late", value: fakeValue(), description: "d", envName: null };
    const r = await api(b, "POST", "/web/secrets", { body: fields, session: s });
    expect([r.status, r.json().error.code]).toEqual([401, "unauthorized"]);
    await expect(b.h.core.create(fields)).rejects.toMatchObject({ code: "locked" });
    await b.h.core.unlock(PASSWORD);
    expect(b.h.core.list()).toEqual([]);
  });

  test("/favicon.ico is an empty 204 that needs no key, and nothing else answers there", async () => {
    const b = await boot();
    const r = await api(b, "GET", "/favicon.ico", { key: null });
    expect([r.status, r.text]).toEqual([204, ""]);
    expect(r.headers.get("content-security-policy")).toBe(CSP);
    expect((await api(b, "POST", "/favicon.ico", { body: {} })).status).toBe(404);
    expect((await api(b, "GET", "/favicon.ico", { key: null, origin: "http://evil.test" })).status).toBe(403);
  });
});
