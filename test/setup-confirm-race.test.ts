// D94 N1 (security review final): a new setup request that comes after the ten minutes while the confirmation of the pending one
// is still running must not wipe or change the key that confirmation uses. Temp folders only.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deriveKeys, openCheck, parseInitialKey, unwrapKey } from "../src/crypto";
import { noRemote } from "../src/core";
import { createSetup, PENDING_TTL_MS } from "../src/setup";
import { readDevice } from "../src/state-files";
import { makeWorld, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes
const PASSWORD = "correct horse battery staple";
const VAULT_ID = "0123456789abcdef0123456789abcdef";
let world: World;
beforeEach(async () => {
  world = await makeWorld();
});
afterEach(() => world.dispose());

test("a new request after the ten minutes while a confirmation runs is refused, and the vault opens with the key shown", async () => {
  const home = join(world.root, "p-home");
  mkdirSync(home);
  const clock = { now: Date.parse("2026-12-25T05:00:00.000Z") };
  let setup: ReturnType<typeof createSetup>;
  let second: string | null = null;
  const git = async (args: readonly string[], opts: { cwd: string }) => {
    if (second === null && args[0] === "commit") {
      clock.now += PENDING_TTL_MS; // the confirmation took long (slow disk, queue)
      second = await setup.setupNew().then(() => "new setup started", (e: { code?: string }) => `refused: ${e.code}`);
    }
    return world.gitRaw(args, opts);
  };
  const core = { enqueue: <T,>(job: () => Promise<T>): Promise<T> => job(), remote: noRemote };
  setup = createSetup({ home, git, core, now: () => clock.now });
  const pending = await setup.setupNew();
  const shown = Buffer.from(parseInitialKey(pending.initialKey));
  await pending.confirm(pending.initialKey, PASSWORD);
  expect(second as string | null).toBe("refused: conflict");
  const device = await readDevice(home);
  expect(device).not.toBeNull();
  expect((await unwrapKey(device!.wrapped, PASSWORD)).equals(shown)).toBe(true);
  const kept = JSON.parse(await world.git(join(home, "vault"), "show", "vault:vault.json")) as { vaultId: string; check: string };
  expect(() => openCheck(kept.check, deriveKeys(shown, kept.vaultId))).not.toThrow();
  expect(readFileSync(join(home, "vault", "vault.json"), "utf8")).toBe(`${JSON.stringify(kept)}\n`);
  expect(await setup.setupNew().then(() => "conflict expected", (e: { code?: string }) => e.code)).toBe("conflict"); // set up now
});

test("an all-zero initial key (a wiped one) never derives keys", () => {
  expect(() => deriveKeys(Buffer.alloc(32), VAULT_ID)).toThrow();
  const one = Buffer.alloc(32);
  one[31] = 1;
  expect(() => deriveKeys(one, VAULT_ID)).not.toThrow();
});
