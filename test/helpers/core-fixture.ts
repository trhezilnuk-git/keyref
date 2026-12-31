import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore, noSync, type Core, type CoreOptions, type SyncPort } from "../../src/core";
import { deriveKeys, formatInitialKey, generateInitialKey, wrapKey, type Keys } from "../../src/crypto";
import type { Project } from "../../src/types";

export const PASSWORD = "correct horse battery staple";
export const WRONG_PASSWORD = "wrong horse battery staple";

// initialKey: the key as the setup shows it, for the initial key check (D135); the device wraps the same key.
export type Fixture = { deviceJson: string; keys: Keys; vaultId: string; initialKey: string };

// One scrypt for the whole test file: every home gets a copy of the same device.json.
export async function makeFixture(): Promise<Fixture & { dispose(): void }> {
  const dir = mkdtempSync(join(tmpdir(), "keyref-fixture-"));
  const initial = generateInitialKey();
  const vaultId = randomBytes(16).toString("hex");
  const wrapped = await wrapKey(initial, PASSWORD);
  const deviceJson = join(dir, "device.json");
  writeFileSync(deviceJson, JSON.stringify({ format: 1, deviceId: "dev-test", vaultId, wrapped }));
  return {
    deviceJson,
    keys: deriveKeys(initial, vaultId),
    vaultId,
    initialKey: formatInitialKey(initial),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function makeHome(fx: Fixture | null): { home: string; dispose(): void } {
  const home = mkdtempSync(join(tmpdir(), "kr-core-"));
  mkdirSync(join(home, "vault"), { recursive: true });
  if (fx) copyFileSync(fx.deviceJson, join(home, "device.json"));
  return { home, dispose: () => rmSync(home, { recursive: true, force: true }) };
}

export type TestClock = { now(): number; advance(ms: number): void };
export function makeClock(start = Date.parse("2026-12-25T00:00:00.000Z")): TestClock {
  let t = start;
  return { now: () => t, advance: (ms) => void (t += ms) };
}

export type Harness = { core: Core; opened: string[]; clock: TestClock; home: string };

export async function openCore(home: string, over: Partial<CoreOptions> = {}, clock = makeClock()): Promise<Harness> {
  const opened: string[] = [];
  const core = await createCore({
    home,
    sync: noSync,
    now: clock.now,
    openBrowser: async (url) => void opened.push(url),
    log: () => {},
    ...over,
  });
  return { core, opened, clock, home };
}

export async function unlockedCore(home: string, over: Partial<CoreOptions> = {}): Promise<Harness> {
  const h = await openCore(home, over);
  await h.core.unlock(PASSWORD);
  return h;
}

// Registers a project through the real approval flow and returns it with its token.
export async function registerProject(
  core: Core,
  name = "proj",
  root: string | null = "/tmp/proj",
): Promise<{ project: Project; token: string }> {
  const pending = await core.init({ name, root, global: false });
  if (pending.status !== "pending") throw new Error("expected pending");
  await core.decide(pending.approvalId, "approve", PASSWORD);
  const done = await core.init({ approvalId: pending.approvalId });
  if (done.status !== "approved") throw new Error("expected approved");
  const project = core.findProject(done.token);
  if (!project) throw new Error("project not found after approval");
  return { project, token: done.token };
}

export function countingSync(): SyncPort & { calls: number } {
  const port = {
    calls: 0,
    state: noSync.state,
    startPolling: noSync.startPolling,
    async syncNow() {
      port.calls += 1;
      return noSync.state();
    },
  };
  return port;
}

export const fakeValue = (): string => `FAKE-${randomBytes(12).toString("hex")}`;
