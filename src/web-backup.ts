// The screen's requests about the file backup and the restore (design 4.3, /web/backup and /web/restore). Whatever sets a
// folder, switches the backups off or changes the keys needs the password again. A computer that is not set up yet has no
// password: there, knowing the initial key is what counts.
import { z } from "zod";
import type { Core } from "./core";
import { KeyrefError } from "./errors";
import { describeZodError } from "./protocol";
import type { Route } from "./web";
import { parse } from "./web-body";

const password = z.string();
const path = z.string().min(1).max(4096);
const token = z.string().min(1).max(128);
const MAX_APPLY_BYTES = 1024 * 1024; // the names of thousands of deleted keys to bring back
const initialKey = z.string().max(256);
const schemas = {
  empty: z.strictObject({}),
  folder: z.strictObject({ password, path, acceptCloud: z.boolean() }),
  off: z.strictObject({ password }),
  preview: z.strictObject({ path }),
  apply: z.strictObject({ password, token, revive: z.array(z.string().max(512)) }),
  setupPreview: z.strictObject({ path, initialKey }),
  setupRestore: z.strictObject({ token, initialKey, password }),
};

function read<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new KeyrefError("bad_request", describeZodError(parsed.error));
  return parsed.data;
}

function requireNoVault(core: Core): void {
  if (core.state() !== "setup-required") throw new KeyrefError("conflict", "this device is already set up");
}

async function status(core: Core) {
  const running = core.restore.applying(); // asked first: a restore that ends in between leaves no marker, one that failed says so next time
  const shown = await core.backup.status();
  return { ...shown, restorePending: shown.restorePending && !running && !core.restore.applying(), recovered: core.restore.recovered() };
}

export const BACKUP_ROUTES: readonly Route[] = [
  { method: "GET", pattern: /^\/web\/backup$/, session: true, run: ({ core }) => status(core) },
  {
    method: "POST",
    pattern: /^\/web\/backup\/folder$/,
    session: true,
    async run({ core, body }) {
      const given = parse(schemas.folder, body);
      await core.verifyPassword(given.password);
      await core.backup.setFolder(given.path, given.acceptCloud);
      return status(core);
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/backup\/folder\/off$/,
    session: true,
    async run({ core, body }) {
      await core.verifyPassword(parse(schemas.off, body).password);
      await core.backup.off();
      return status(core);
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/backup\/now$/,
    session: true,
    run({ core, body }) {
      read(schemas.empty, body);
      return core.backup.now();
    },
  },
  { method: "GET", pattern: /^\/web\/restore\/files$/, session: true, run: async ({ core }) => ({ items: await core.restore.files() }) },
  { method: "POST", pattern: /^\/web\/restore\/preview$/, session: true, run: ({ core, body }) => core.restore.preview(read(schemas.preview, body).path) },
  {
    method: "POST",
    pattern: /^\/web\/restore\/apply$/,
    session: true,
    maxBody: MAX_APPLY_BYTES,
    async run({ core, body }) {
      const given = parse(schemas.apply, body);
      await core.verifyPassword(given.password);
      return core.restore.apply(given.token, given.revive);
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/restore\/recover$/,
    session: true,
    // No password: it can only put back what was there. vault: false, or the queue would run it a first time by itself.
    async run({ core, body }) {
      read(schemas.empty, body);
      return { result: await core.enqueue(() => core.restore.recover(), { vault: false }) };
    },
  },
  {
    method: "GET",
    pattern: /^\/web\/setup\/restore\/files$/,
    session: false,
    async run({ core }) {
      requireNoVault(core);
      return { items: await core.restore.files() };
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/setup\/restore\/preview$/,
    session: false,
    run({ core, body }) {
      requireNoVault(core);
      const given = read(schemas.setupPreview, body);
      return core.restore.previewEmpty(given.path, given.initialKey);
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/setup\/restore$/,
    session: false,
    async run({ core, body, newSession }) {
      requireNoVault(core);
      const given = parse(schemas.setupRestore, body);
      await core.restore.applyEmpty(given.token, given.initialKey, given.password);
      await core.unlock(given.password);
      return newSession();
    },
  },
];
