// The screen's requests about the repository of the data (design 4.3). The gate decides; nothing here talks to GitHub.
// Giving, changing and switching off the address, and the answer "this is my account", need the password again.
import { z } from "zod";
import type { Core } from "./core";
import { KeyrefError } from "./errors";
import { MISSING_CODE, runGh } from "./git-tools";
import type { GateStatus } from "./repo-gate";
import type { Route } from "./web";
import { parse } from "./web-body";

const address = z.string().min(1).max(512);
export const remoteChoice = { address, ownerId: z.number().int().positive() }; // ownerId: the account the person said yes to, from the probe
const schemas = {
  probe: z.strictObject({ address }),
  connect: z.strictObject({ password: z.string(), ...remoteChoice }),
  off: z.strictObject({ password: z.string() }),
  recheck: z.strictObject({}),
};

function read<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new KeyrefError("bad_request", "this request has other fields"); // fixed: what was typed never comes back
  return parsed.data;
}

// Runs gh, but asks GitHub nothing.
export const ghInstalledHere = async (): Promise<boolean> => (await runGh(["--version"])).code !== MISSING_CODE;

// The answer does not wait for the sync: a first one can send a whole vault. Its result is in /web/sync.
function startSync(core: Core): void {
  void core.syncNow(); // never throws
}

export const REMOTE_ROUTES: readonly Route[] = [
  {
    method: "GET",
    pattern: /^\/web\/remote$/,
    session: "after-setup",
    run: async ({ core, ghInstalled }): Promise<GateStatus & { gh: boolean }> => ({ ...core.remote.status(), gh: await ghInstalled() }),
  },
  { method: "POST", pattern: /^\/web\/remote\/probe$/, session: "after-setup", run: ({ core, body }) => core.remote.probe(read(schemas.probe, body).address) },
  {
    method: "POST",
    pattern: /^\/web\/remote\/connect$/,
    session: true,
    async run({ core, body }) {
      const given = parse(schemas.connect, body);
      await core.verifyPassword(given.password);
      await core.remote.connect(given.address, given.ownerId);
      startSync(core);
      return core.remote.status();
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/remote\/recheck$/,
    session: true,
    async run({ core, body }) {
      read(schemas.recheck, body);
      const status = await core.remote.recheck();
      if (status.mode === "on") startSync(core);
      return status;
    },
  },
  {
    method: "POST",
    pattern: /^\/web\/remote\/off$/,
    session: true,
    async run({ core, body }) {
      await core.verifyPassword(parse(schemas.off, body).password);
      await core.remote.off();
      return core.remote.status();
    },
  },
];
