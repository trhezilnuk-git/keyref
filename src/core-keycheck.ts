// The initial key check on the core (D135, D137). The check opens the vault's check value with the typed key, the way
// setup.ts joins a vault from the remote, and changes nothing but this device's state file. The typed text is turned into
// bytes, used and wiped; it is in no log, no error and no audit line (audit: "keycheck" only). No stage blocks anything.
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { audit, enqueue, errCode, log, requireDevice, requireKeys, type CoreCtx } from "./core-ctx";
import { deriveKeys, openCheck, parseInitialKey } from "./crypto";
import { KeyrefError } from "./errors";
import { loadKeyCheck, passedState, snoozedState, viewOf, writeKeyCheck, type KeyCheckState, type KeyCheckView } from "./keycheck";
import { VaultFileSchema } from "./setup";
import { deviceExists } from "./state-files";
import { MAX_VAULT_JSON_BYTES } from "./sync";

const WRONG = "the initial key does not match"; // one text for every wrong input: it says nothing about what was typed

// A made or repaired state is written through the queue (the lock owner only); a failed write is logged by its code and the
// view still answers: the state file must never stand in the way.
async function current(ctx: CoreCtx): Promise<KeyCheckState> {
  const { state, changed } = await loadKeyCheck(ctx.home, ctx.now());
  if (changed) await enqueue(ctx, () => writeKeyCheck(ctx.home, state), { vault: false }).catch((err) => log(ctx, `key check state not written: ${errCode(err)}`));
  return state;
}

export async function view(ctx: CoreCtx): Promise<KeyCheckView | null> {
  if (!deviceExists(ctx.home)) return null;
  return viewOf(await current(ctx), ctx.now());
}

async function readVaultCheck(ctx: CoreCtx, vaultId: string): Promise<string> {
  const path = join(ctx.vaultDir, "vault.json");
  try {
    const st = await fsp.lstat(path);
    if (!st.isFile() || st.size > MAX_VAULT_JSON_BYTES) throw new Error("not a plain file");
    const file = VaultFileSchema.parse(JSON.parse(await fsp.readFile(path, "utf8")));
    if (file.vaultId !== vaultId) throw new Error("another vault");
    return file.check;
  } catch {
    throw new KeyrefError("integrity", "the vault file of this device cannot be read");
  }
}

async function opens(ctx: CoreCtx, typed: string, vaultId: string): Promise<void> {
  const check = await readVaultCheck(ctx, vaultId); // before the gate: a damaged vault file is no wrong guess
  await ctx.keyCheckGate.run(async () => {
    let key: Buffer;
    try {
      key = parseInitialKey(typed);
    } catch {
      throw new KeyrefError("wrong_initial_key", WRONG);
    }
    try {
      const keys = deriveKeys(key, vaultId);
      try {
        openCheck(check, keys);
      } catch {
        throw new KeyrefError("wrong_initial_key", WRONG);
      } finally {
        keys.record.fill(0);
        keys.id.fill(0);
      }
    } finally {
      key.fill(0);
    }
  });
}

export async function check(ctx: CoreCtx, typed: string): Promise<KeyCheckView> {
  requireKeys(ctx);
  const device = await requireDevice(ctx);
  await opens(ctx, typed, device.vaultId);
  return enqueue(ctx, async () => {
    const next = passedState((await loadKeyCheck(ctx.home, ctx.now())).state, ctx.now());
    await writeKeyCheck(ctx.home, next);
    await audit(ctx, "keycheck", null, null);
    return viewOf(next, ctx.now());
  }, { vault: false });
}

export async function snooze(ctx: CoreCtx): Promise<KeyCheckView> {
  requireKeys(ctx);
  return enqueue(ctx, async () => {
    const next = snoozedState((await loadKeyCheck(ctx.home, ctx.now())).state, ctx.now());
    await writeKeyCheck(ctx.home, next);
    return viewOf(next, ctx.now());
  }, { vault: false });
}
