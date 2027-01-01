// The browser side of the daemon: 127.0.0.1 only, one bearer session per login (design §4, S4, S12, S13).
// Every route is a thin call into Core. Values leave only through POST /web/secrets/:id/reveal.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import appCss from "../ui/app.css" with { type: "text" };
import barCss from "../ui/bar.css" with { type: "text" };
import columnsCss from "../ui/columns.css" with { type: "text" };
import shellJs from "../ui/shell.js" with { type: "text" };
import appJs from "../ui/app.js" with { type: "text" };
import bootJs from "../ui/boot.js" with { type: "text" };
import alertsJs from "../ui/alerts.js" with { type: "text" };
import backupChoiceJs from "../ui/backup-choice.js" with { type: "text" };
import backupViewJs from "../ui/backup-view.js" with { type: "text" };
import remoteJs from "../ui/remote.js" with { type: "text" };
import restoreViewJs from "../ui/restore-view.js" with { type: "text" };
import cardJs from "../ui/card.js" with { type: "text" };
import guideLinksJs from "../ui/guide-links.js" with { type: "text" };
import i18nJs from "../ui/i18n.js" with { type: "text" };
import searchJs from "../ui/search.js" with { type: "text" };
import textEnJs from "../ui/text-en.js" with { type: "text" };
import textKoJs from "../ui/text-ko.js" with { type: "text" };
import guideHtml from "../INSTALL.html" with { type: "text" };
import helpJs from "../ui/help.js" with { type: "text" };
import indexHtml from "../ui/index.html" with { type: "text" };
import keyCheckJs from "../ui/keycheck.js" with { type: "text" };
import osGuideJs from "../ui/os-guide.js" with { type: "text" };
import passwordJs from "../ui/password.js" with { type: "text" };
import setupJs from "../ui/setup.js" with { type: "text" };
import keysTableCss from "../ui/keys-table.css" with { type: "text" };
import keysTableJs from "../ui/keys-table.js" with { type: "text" };
import keysViewJs from "../ui/keys-view.js" with { type: "text" };
import approvalsViewJs from "../ui/approvals-view.js" with { type: "text" };
import projectsViewJs from "../ui/projects-view.js" with { type: "text" };
import auditViewJs from "../ui/audit-view.js" with { type: "text" };
import settingsViewJs from "../ui/settings-view.js" with { type: "text" };
import computerNameJs from "../ui/computer-name.js" with { type: "text" };
import deviceLabelJs from "../ui/device-label.js" with { type: "text" };
import type { Core, PendingSetup } from "./core";
import type { SetupDone } from "./core-ctx";
import { LOCK_AFTER_MS } from "./core-ctx";
import type { WebHandle } from "./daemon";
import { KeyrefError, STATUS_OF, type ErrorCode } from "./errors";
import { isPlacePair, type PlacePair } from "./keycheck";
import { normalizeDeviceName } from "./device-name";
import { IPC_SCHEMAS, WEB_PORT, describeZodError } from "./protocol";
import { ACCESS_KEY_HEADER, createAccessGate, loadAccessKey, rotateAccessKey } from "./web-access";
import { BACKUP_ROUTES } from "./web-backup";
import { parse } from "./web-body";
import { ghInstalledHere, REMOTE_ROUTES, remoteChoice } from "./web-remote";
import type { SyncState } from "./types";

const MAX_BODY_BYTES = 64 * 1024; // S4
const TRANSPORT_LIMIT_BYTES = 2 * 1024 * 1024; // Bun's own guard, above every limit here: the check below answers first and with our headers
const ANSWER_LIMIT_S = 150; // a look at the repository takes 10 s of gh and up to 60 s of git; Bun alone ends a request after 10 s
const DEFAULT_AUDIT_LIMIT = 100;
const MAX_AUDIT_LIMIT = 1000;
const SESSION_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

// C4 (D137): the full guide is a fixed page in a sandbox without same-origin, so it cannot reach the app's storage,
// access key or API. Its own inline blocks are let in by hash, made from the file, so the text can change freely.
// allow-modals: the guide prints its blank card with window.print().
const inlineHashes = (html: string, tag: string): string[] => [
  ...new Set([...html.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => `'sha256-${createHash("sha256").update(m[1] ?? "").digest("base64")}'`)),
];
const GUIDE_CSP = [
  "sandbox allow-scripts allow-modals allow-popups",
  "default-src 'none'",
  `script-src ${inlineHashes(guideHtml, "script").join(" ") || "'none'"}`,
  `style-src ${inlineHashes(guideHtml, "style").join(" ") || "'none'"}`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

// S16: the only static files there are. A path that is not a key here is 404, so no file name is ever built from input.
const STATIC_FILES: ReadonlyMap<string, { body: string; type: string; csp?: string }> = new Map([
  ["/", { body: indexHtml, type: "text/html; charset=utf-8" }],
  ["/assets/app.js", { body: appJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/app.css", { body: appCss, type: "text/css; charset=utf-8" }],
  ["/assets/bar.css", { body: barCss, type: "text/css; charset=utf-8" }],
  ["/assets/columns.css", { body: columnsCss, type: "text/css; charset=utf-8" }],
  ["/assets/keys-table.css", { body: keysTableCss, type: "text/css; charset=utf-8" }],
  ["/assets/shell.js", { body: shellJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/setup.js", { body: setupJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/password.js", { body: passwordJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/keycheck.js", { body: keyCheckJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/help.js", { body: helpJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/boot.js", { body: bootJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/i18n.js", { body: i18nJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/text-ko.js", { body: textKoJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/text-en.js", { body: textEnJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/search.js", { body: searchJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/alerts.js", { body: alertsJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/backup-choice.js", { body: backupChoiceJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/backup-view.js", { body: backupViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/remote.js", { body: remoteJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/restore-view.js", { body: restoreViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/os-guide.js", { body: osGuideJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/guide-links.js", { body: guideLinksJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/card.js", { body: cardJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/keys-table.js", { body: keysTableJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/keys-view.js", { body: keysViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/approvals-view.js", { body: approvalsViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/projects-view.js", { body: projectsViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/audit-view.js", { body: auditViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/settings-view.js", { body: settingsViewJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/computer-name.js", { body: computerNameJs, type: "text/javascript; charset=utf-8" }],
  ["/assets/device-label.js", { body: deviceLabelJs, type: "text/javascript; charset=utf-8" }],
  ["/guide", { body: guideHtml, type: "text/html; charset=utf-8", csp: GUIDE_CSP }],
]);

// D141 C4, D181: the guide is opened in the app's language and theme, for the system that was picked there. Only these words are taken, each at most once, and no
// other name: the guide reads them itself and nothing from the address reaches the page any other way.
const GUIDE_QUERY: Readonly<Record<string, readonly string[]>> = { lang: ["ko", "en"], theme: ["system", "light", "dark"], os: ["mac", "windows"] };
function guideQueryOk(url: URL): boolean {
  const names = [...url.searchParams.keys()];
  if (new Set(names).size !== names.length) return false;
  return names.every((name) => GUIDE_QUERY[name]?.includes(url.searchParams.get(name) ?? "") === true);
}

const password = z.string();
// A paste into the value box often brings the line end of the line it was copied from. One is not part of a key (in an
// environment variable it breaks a header); a second one, and the lines of a multi-line key, stay as they were.
export const withoutOneLineEnd = (value: string): string => value.replace(/\r?\n$/, "");
const pastedValue = z.string().transform(withoutOneLineEnd);
const MAX_DENY_IDS = 100; // the queue never holds more than 25 pending requests (approvals.ts)
const schemas = {
  create: IPC_SCHEMAS["/v1/store"].req.omit({ source: true }), // the same field rules as /v1/store
  access: z.strictObject({ code: z.string().max(256) }),
  login: z.strictObject({ password }),
  confirm: z.strictObject({ password }),
  reveal: z.strictObject({ password, conflict: z.number().int().min(0).optional() }),
  patch: z.strictObject({
    password,
    value: pastedValue.optional(),
    description: z.string().optional(),
    envName: z.string().nullable().optional(),
  }),
  conflict: z.strictObject({ password, keep: z.union([z.literal("current"), z.number().int().min(0)]) }),
  setupNew: z.strictObject({}),
  // B (D135): the two different kinds of place the initial key is kept in; kinds only, never a free text
  setupConfirm: z.strictObject({ pendingId: z.string().max(128), initialKey: z.string().max(256), password, places: z.custom<PlacePair>(isPlacePair), remote: z.strictObject(remoteChoice).nullable().optional() }),
  keyCheck: z.strictObject({ initialKey: z.string().max(256) }),
  empty: z.strictObject({}),
  setupRemote: z.strictObject({ ...remoteChoice, initialKey: z.string().max(256), password }),
  changePassword: z.strictObject({ password, newPassword: password }),
  deviceName: z.strictObject({ password, name: z.string().min(1).max(80) }),
  decide: z.strictObject({ password, decision: z.enum(["approve", "deny"]), value: pastedValue.optional() }),
  denyMany: z.strictObject({ password, ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1).max(MAX_DENY_IDS) }),
};

export type Call = {
  core: Core;
  match: RegExpExecArray;
  url: URL;
  body: unknown;
  newSession(): { session: string; expiresAt: string };
  endOtherSessions(): void; // D77: every web session but the one that made this request
  setupSlot: SetupSlot;
  redeem(code: string): string | null;
  ghInstalled(): Promise<boolean>;
};
// S12: the one setup that is waiting for its confirm. Only the digest of its id is kept; the id itself went out once.
type SetupSlot = { current: { idDigest: Buffer; pending: PendingSetup } | null };
// session "after-setup": open before the device is set up (the setup screen has no session yet), a session once it is.
// maxBody: only for a route whose body is a long list; every other one has MAX_BODY_BYTES.
export type Route = { method: string; pattern: RegExp; session: boolean | "after-setup"; maxBody?: number; run(call: Call): Promise<unknown> | unknown };
// D55: every /web/ path but this one needs the access key header before anything else is looked at.
const ACCESS_PATH = "/web/access";

const ID = "([A-Za-z0-9_-]{1,128})";
const at = (match: RegExpExecArray): string => match[1] ?? "";

// The sync button. A person who presses it wants to know how things are now, and the answer of GitHub that the polls use can be
// ten minutes old. Presses during a run share it, so they ask GitHub nothing more.
const pressed = new WeakMap<Core, Promise<SyncState>>();
function checkAndSync(core: Core): Promise<SyncState> {
  const running = pressed.get(core);
  if (running !== undefined) return running;
  const run = (async () => {
    await core.remote.recheck();
    return core.syncNow();
  })().finally(() => pressed.delete(core));
  pressed.set(core, run);
  return run;
}

const ROUTES: readonly Route[] = [
  {
    method: "POST",
    pattern: /^\/web\/access$/,
    session: false,
    run({ body, redeem }) {
      const parsed = schemas.access.safeParse(body);
      const key = parsed.success ? redeem(parsed.data.code) : null;
      if (key === null) throw new KeyrefError("forbidden", "this link is not valid any more: run keyref open in the terminal");
      return { key };
    },
  },
  { method: "GET", pattern: /^\/web\/state$/, session: false, run: ({ core }) => stateReply(core) },
  {
    method: "POST",
    pattern: /^\/web\/session$/,
    session: false,
    async run({ core, body, newSession }) {
      const { password: given } = parse(schemas.login, body);
      if (core.state() === "unlocked") await core.verifyPassword(given);
      else await core.unlock(given);
      return newSession();
    },
  },
  { method: "POST", pattern: /^\/web\/lock$/, session: true, run: ({ core }) => (core.lock(), {}) },
  {
    // D74: this device's password only (no git, no remote); the current one is asked through the shared password gate (S4).
    method: "POST",
    pattern: /^\/web\/password$/,
    session: true,
    async run({ core, body, endOtherSessions }) {
      const b = parse(schemas.changePassword, body);
      await core.setup.changePassword(b.password, b.newPassword);
      endOtherSessions(); // only after the change went through: a failed attempt ends nothing
      return {};
    },
  },
  { method: "GET", pattern: /^\/web\/device-name$/, session: true, run: ({ core }) => ({ name: core.deviceName(), mark: core.deviceMark() }) },
  {
    // The name of this computer. Same protection as the other settings: session, access key, password again (S08-2 A5).
    method: "POST",
    pattern: /^\/web\/device-name$/,
    session: true,
    async run({ core, body }) {
      const b = parse(schemas.deviceName, body);
      const name = normalizeDeviceName(b.name);
      if (name === null) throw new KeyrefError("bad_request", "the computer name cannot be stored as written");
      await core.verifyPassword(b.password);
      await core.setDeviceName(name);
      return { name, mark: core.deviceMark() };
    },
  },
  { method: "GET", pattern: /^\/web\/secrets$/, session: true, run: ({ core }) => ({ items: core.list() }) },
  {
    method: "POST",
    pattern: /^\/web\/secrets$/,
    session: true,
    async run({ core, body }) {
      const given = (body ?? {}) as { value?: unknown };
      const pasted = typeof given.value === "string" ? { ...given, value: withoutOneLineEnd(given.value) } : body;
      const parsed = schemas.create.safeParse(pasted); // no password here: the session is the proof, and the value goes in, not out
      if (!parsed.success) throw new KeyrefError("bad_request", describeZodError(parsed.error));
      return { item: await core.create(parsed.data) };
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/web/secrets/${ID}/reveal$`),
    session: true,
    async run({ core, match, body }) {
      const b = parse(schemas.reveal, body);
      return { value: await core.reveal(at(match), b.password, b.conflict) };
    },
  },
  {
    method: "PATCH",
    pattern: new RegExp(`^/web/secrets/${ID}$`),
    session: true,
    async run({ core, match, body }) {
      const { password: given, ...patch } = parse(schemas.patch, body);
      return { item: await core.update(at(match), patch, given) };
    },
  },
  {
    method: "DELETE",
    pattern: new RegExp(`^/web/secrets/${ID}$`),
    session: true,
    async run({ core, match, body }) {
      await core.remove(at(match), parse(schemas.confirm, body).password);
      return {};
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/web/secrets/${ID}/conflict$`),
    session: true,
    async run({ core, match, body }) {
      const b = parse(schemas.conflict, body);
      return { item: await core.resolveConflict(at(match), b.keep, b.password) };
    },
  },
  { method: "GET", pattern: /^\/web\/approvals$/, session: true, run: ({ core }) => ({ items: core.approvals() }) },
  {
    method: "POST",
    pattern: /^\/web\/approvals\/deny$/, // before the one-id route, which would read "deny" as an id
    session: true,
    async run({ core, body }) {
      const b = parse(schemas.denyMany, body);
      await core.denyMany(b.ids, b.password);
      return {};
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/web/approvals/${ID}$`),
    session: true,
    async run({ core, match, body }) {
      const b = parse(schemas.decide, body);
      await core.decide(at(match), b.decision, b.password, b.value);
      return {};
    },
  },
  { method: "GET", pattern: /^\/web\/projects$/, session: true, run: ({ core }) => ({ items: core.projects() }) },
  {
    method: "DELETE",
    pattern: new RegExp(`^/web/projects/${ID}$`),
    session: true,
    async run({ core, match, body }) {
      await core.revokeProject(at(match), parse(schemas.confirm, body).password);
      return {};
    },
  },
  {
    method: "GET",
    pattern: /^\/web\/audit$/,
    session: true,
    async run({ core, url }) {
      const asked = url.searchParams.get("limit");
      const limit = asked === null ? DEFAULT_AUDIT_LIMIT : Number(asked);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_LIMIT) throw new KeyrefError("bad_request", "limit must be 1 to 1000");
      return { items: await core.audit(limit) };
    },
  },
  { method: "GET", pattern: /^\/web\/sync$/, session: true, run: ({ core }) => core.syncState() },
  // D135: the initial key check. K3: what was sent and which rule it broke never come back in the reply (fixed texts only).
  { method: "GET", pattern: /^\/web\/keycheck$/, session: true, run: async ({ core }) => ({ check: await core.keyCheck() }) },
  {
    method: "POST",
    pattern: /^\/web\/keycheck$/,
    session: true,
    async run({ core, body }) {
      const parsed = schemas.keyCheck.safeParse(body);
      if (!parsed.success) throw new KeyrefError("bad_request", "send the initial key only");
      return { check: await core.checkInitialKey(parsed.data.initialKey) };
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/keycheck\/snooze$/,
    session: true,
    async run({ core, body }) {
      if (!schemas.empty.safeParse(body).success) throw new KeyrefError("bad_request", "this request takes no fields");
      return { check: await core.snoozeKeyCheck() };
    },
  },
  { method: "POST", pattern: /^\/web\/sync$/, session: true, run: ({ core }) => checkAndSync(core) },
  // S12: only while the device is not set up (409 otherwise), one pending setup at a time (409), the key and the pending
  // id only in the answer that made them, the id compared in constant time. D55: the access key was checked before this.
  {
    method: "POST",
    pattern: /^\/web\/setup\/new$/,
    session: false,
    async run({ core, body, setupSlot }) {
      requireSetupState(core);
      const parsed = schemas.setupNew.safeParse(body);
      if (!parsed.success) throw new KeyrefError("bad_request", describeZodError(parsed.error));
      const pending = await core.setup.setupNew(); // conflict while another one is open
      const pendingId = randomBytes(32).toString("base64url");
      setupSlot.current = { idDigest: createHash("sha256").update(pendingId).digest(), pending };
      return { pendingId, initialKey: pending.initialKey };
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/setup\/new\/confirm$/,
    session: false,
    async run({ core, body, setupSlot, newSession }) {
      requireSetupState(core);
      const given = parse(schemas.setupConfirm, body);
      const waiting = setupSlot.current;
      if (waiting === null) throw new KeyrefError("not_found", "no setup is waiting: start again");
      const same = timingSafeEqual(createHash("sha256").update(given.pendingId).digest(), waiting.idDigest);
      if (!same) throw new KeyrefError("forbidden", "this is not the setup that is waiting", { reason: "setup_replaced" }); // another screen made a new initial key
      let done: SetupDone;
      try {
        done = await waiting.pending.confirm(given.initialKey, given.password, given.places, given.remote ?? null);
      } catch (err) {
        if (err instanceof KeyrefError && err.code === "not_found") setupSlot.current = null; // it expired
        throw err;
      }
      setupSlot.current = null;
      await core.unlock(given.password); // also starts the first sync
      return { ...newSession(), remote: done.remote };
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/setup\/remote$/,
    session: false,
    async run({ core, body, newSession }) {
      requireSetupState(core);
      const given = parse(schemas.setupRemote, body);
      await core.setup.setupFromRemote(given.address, given.ownerId, given.initialKey, given.password);
      await core.unlock(given.password);
      return newSession();
    },
  },
  ...REMOTE_ROUTES,
  ...BACKUP_ROUTES,
];

function requireSetupState(core: Core): void {
  if (core.state() !== "setup-required") throw new KeyrefError("conflict", "this device is already set up");
}

async function stateReply(core: Core): Promise<{ state: string; setup: string }> {
  const state = core.state();
  if (state !== "setup-required") return { state, setup: "done" };
  // Without an answer (no app folder, no network) the screen still shows the form and the real error comes with the try.
  return { state, setup: await core.setup.availability().catch(() => "new") };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" } });

function failure(error: unknown, path: string): Response {
  const code: ErrorCode = error instanceof KeyrefError ? error.code : "internal";
  if (STATUS_OF[code] >= 500) process.stderr.write(`keyref: web ${path} ${STATUS_OF[code]} ${code}\n`); // never the message or body
  const reason = error instanceof KeyrefError ? error.reason : undefined;
  return json(STATUS_OF[code], { error: { code, message: error instanceof KeyrefError ? error.message : "internal error", ...(reason ? { reason } : {}) } });
}

const tooLarge = (limit: number): KeyrefError => new KeyrefError("payload_too_large", `request body is larger than ${limit / 1024} KiB`);

async function readJson(req: Request, limit: number): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > limit) throw tooLarge(limit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body) {
    for await (const chunk of req.body) {
      size += chunk.byteLength;
      if (size > limit) throw tooLarge(limit);
      chunks.push(chunk);
    }
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new KeyrefError("bad_request", "request body is not valid JSON");
  }
}

const digest = (session: string): string => createHash("sha256").update(session).digest("hex");

// ghInstalled: is gh here; tests hand in their own, the daemon's runs gh.
export async function startWeb(core: Core, opts: { home: string; port?: number; now?: () => number; ghInstalled?: () => Promise<boolean> }): Promise<WebHandle> {
  const now = opts.now ?? Date.now;
  const ghInstalled = opts.ghInstalled ?? ghInstalledHere;
  const gate = createAccessGate(await loadAccessKey(opts.home), now);
  const setupSlot: SetupSlot = { current: null };
  const sessions = new Map<string, number>(); // sha256(session) → expiry in ms; memory only
  const unsubscribe = core.onLock(() => sessions.clear());
  let host = "";

  function newSession(): { session: string; expiresAt: string } {
    const session = randomBytes(32).toString("base64url");
    const expires = now() + LOCK_AFTER_MS;
    sessions.set(digest(session), expires);
    return { session, expiresAt: new Date(expires).toISOString() };
  }

  function endOtherSessions(req: Request): void {
    const mine = digest(SESSION_RE.exec(req.headers.get("authorization") ?? "")?.[1] ?? "");
    for (const other of [...sessions.keys()]) if (other !== mine) sessions.delete(other);
  }

  function hasSession(req: Request): boolean {
    if (core.state() !== "unlocked") return false; // also applies the core's own 24 hour lock, which clears the sessions
    const found = SESSION_RE.exec(req.headers.get("authorization") ?? "");
    const expires = found ? sessions.get(digest(found[1] ?? "")) : undefined;
    return expires !== undefined && expires > now();
  }

  const notFromHere = (): KeyrefError => new KeyrefError("forbidden", "request is not from this page");

  function checkOrigin(req: Request): void {
    const origin = req.headers.get("origin");
    const sameOrigin = origin === `http://${host}`;
    const allowed = req.headers.get("host") === host && (req.method === "GET" ? origin === null || sameOrigin : sameOrigin);
    if (!allowed) throw notFromHere();
  }

  async function handle(req: Request): Promise<Response> {
    const url = URL.parse(req.url); // null: the Host, or an address with a host of its own, cannot be read
    if (url === null) return failure(notFromHere(), "-");
    try {
      checkOrigin(req);
      const file = req.method === "GET" ? STATIC_FILES.get(url.pathname) : undefined;
      if (file && url.pathname === "/guide" && !guideQueryOk(url)) throw new KeyrefError("bad_request", "the guide takes lang (ko, en), theme (system, light, dark) and os (mac, windows) only");
      if (file) return new Response(file.body, { headers: { ...SECURITY_HEADERS, ...(file.csp ? { "content-security-policy": file.csp } : {}), "content-type": file.type } });
      // Browsers ask for this on their own: an empty answer, so no 404 is logged and no key is needed.
      if (req.method === "GET" && url.pathname === "/favicon.ico") return new Response(null, { status: 204, headers: SECURITY_HEADERS });
      // Before the routes, the body and the password gate: a caller without the key never gets that far, and its
      // tries are not counted against the owner's password.
      if (url.pathname.startsWith("/web/") && url.pathname !== ACCESS_PATH && !gate.check(req.headers.get(ACCESS_KEY_HEADER))) {
        return json(403, { error: { code: "forbidden", message: "this browser has no access key: run keyref open in the terminal", reason: "web_access_key" } });
      }
      for (const route of ROUTES) {
        const match = route.method === req.method ? route.pattern.exec(url.pathname) : null;
        if (!match) continue;
        const needsSession = route.session === true || (route.session === "after-setup" && core.state() !== "setup-required");
        if (needsSession && !hasSession(req)) throw new KeyrefError("unauthorized", "log in again");
        const body = req.method === "GET" ? {} : await readJson(req, route.maxBody ?? MAX_BODY_BYTES);
        return json(200, await route.run({ core, match, url, body, newSession, endOtherSessions: () => endOtherSessions(req), setupSlot, redeem: gate.redeem, ghInstalled }));
      }
      throw new KeyrefError("not_found", "no such page");
    } catch (err) {
      return failure(err, url.pathname);
    }
  }

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: opts.port ?? WEB_PORT,
      maxRequestBodySize: TRANSPORT_LIMIT_BYTES,
      idleTimeout: ANSWER_LIMIT_S,
      development: false, // Bun's page for an error shows the source, folders and the address asked, to anyone who can reach the port
      fetch: handle,
      error: (err) => failure(err, "-"), // an error that left handle()
    });
  } catch (err) {
    unsubscribe();
    throw new KeyrefError("unavailable", "the web port is in use", { cause: err });
  }
  host = `127.0.0.1:${server.port}`;
  return {
    url: `http://${host}`,
    withCode(target) {
      const at = new URL(target);
      const route = at.hash.slice(1);
      at.hash = `c=${gate.issueCode()}${route === "" ? "" : `&${route}`}`;
      return at.href;
    },
    async resetAccess() {
      const next = await rotateAccessKey(opts.home); // throws before anything changes: the old key and sessions stay valid
      gate.rotate(next);
      sessions.clear();
    },
    async close() {
      unsubscribe();
      sessions.clear();
      await server.stop(true);
    },
  };
}
