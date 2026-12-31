// D116: two guards of a new setup that the verification's mutants showed no test held. Temp folders only.
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import * as crypto from "../src/crypto";
import { noRemote } from "../src/core";
import { createSetup } from "../src/setup";
import { readDevice } from "../src/state-files";
import { makeWorld, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000); // real git processes
const PASSWORD = "correct horse battery staple";
let world: World;
let home: string;
let setup: ReturnType<typeof createSetup>;
beforeEach(async () => {
  world = await makeWorld();
  home = join(world.root, "p-home");
  mkdirSync(home);
  setup = createSetup({
    home,
    git: (args, opts) => world.gitRaw(args, opts),
    core: { enqueue: (job) => job(), remote: noRemote },
  });
});
afterEach(() => world.dispose());

test("a vault that does not open with the key shown is never used and the device is not set up (N1 assertOpens)", async () => {
  const realReadFile = fsp.readFile;
  // The vault.json read back holds a check made with another key: what a key changed under the
  // confirmation would leave.
  const spy = spyOn(fsp, "readFile").mockImplementation((async (path: string, ...rest: unknown[]) => {
    const text = (await (realReadFile as (...a: unknown[]) => Promise<string>)(path, ...rest)) as string;
    if (!String(path).startsWith(home) || !String(path).endsWith("vault.json")) return text;
    const file = JSON.parse(text) as { format: 1; vaultId: string; check: string };
    return JSON.stringify({ ...file, check: crypto.sealCheck(crypto.deriveKeys(crypto.generateInitialKey(), file.vaultId)) });
  }) as unknown as typeof fsp.readFile);
  try {
    const pending = await setup.setupNew();
    await expect(pending.confirm(pending.initialKey, PASSWORD)).rejects.toMatchObject({ code: "internal" });
  } finally {
    spy.mockRestore();
  }
  expect(readdirSync(home)).toEqual([]); // no vault is left
  expect(await readDevice(home)).toBeNull();
});

test("a new request that takes the place of an open one wipes the old key's bytes (D81)", async () => {
  const made: Buffer[] = [];
  const real = crypto.generateInitialKey;
  const spy = spyOn(crypto, "generateInitialKey").mockImplementation(() => {
    const key = real();
    made.push(key);
    return key;
  });
  let first;
  try {
    first = await setup.setupNew();
    await setup.setupNew(); // the screen was closed and opened again
  } finally {
    spy.mockRestore();
  }
  expect(made).toHaveLength(2);
  expect(made[0]!.every((b) => b === 0)).toBe(true);
  expect(made[1]!.some((b) => b !== 0)).toBe(true);
  await expect(first.confirm(first.initialKey, PASSWORD)).rejects.toMatchObject({ code: "not_found" });
});
