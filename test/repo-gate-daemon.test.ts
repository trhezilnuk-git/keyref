// What the daemon does with the gate and the restore around a start and an end (design 5.6, 5.9), with stand-ins for both.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noBackup, noRemote, noRestore } from "../src/core";
import { startDaemon, type DaemonHandle, type DaemonOptions } from "../src/daemon";
import type { RepoGate } from "../src/repo-gate";
import { restorePendingPath } from "../src/state-files";
import { removeDir } from "./helpers/remove-dir";

let home: string;
let before: string | undefined;
let daemon: DaemonHandle | null = null;
beforeEach(() => {
  before = process.env.KEYREF_HOME;
  home = mkdtempSync(join(tmpdir(), "kr-gate-daemon-"));
  process.env.KEYREF_HOME = home;
});
afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (before === undefined) delete process.env.KEYREF_HOME;
  else process.env.KEYREF_HOME = before;
  await removeDir(home);
});

const start = async (over: Partial<DaemonOptions>): Promise<DaemonHandle> => (daemon = await startDaemon({ openBrowser: async () => {}, ...over }));

test("a cut restore is looked at first, then the address; the previews go when the daemon ends", async () => {
  const seen: string[] = [];
  const note = (word: string) => async (): Promise<void> => void seen.push(word);
  const remote: RepoGate = { ...noRemote, inherit: note("inherit") };
  const d = await start({
    remote: (_core, forgetSeen) => ({ ...remote, off: forgetSeen }),
    restore: () => ({ ...noRestore, recover: async () => (seen.push("recover"), "none"), forget: note("forget") }),
    backup: () => ({ ...noBackup, start: () => (seen.push("backups"), () => void seen.push("backups end")) }),
    sync: () => ({ state: () => ({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null }), syncNow: async () => ({ status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null }), startPolling: () => () => {}, forgetSeen: note("forget seen") }),
  });
  expect(seen).toEqual(["recover", "inherit", "backups"]);
  await d.core.remote.off(); // the gate reaches the sync through the function the daemon gave it
  await d.close();
  expect(seen).toEqual(["recover", "inherit", "backups", "forget seen", "backups end", "forget"]);
});

test("neither of them can keep the daemon from starting", async () => {
  const fail = async (): Promise<never> => Promise.reject(new Error("broken"));
  writeFileSync(restorePendingPath(home), "{}");
  const d = await start({ remote: () => ({ ...noRemote, inherit: fail }), restore: () => ({ ...noRestore, recover: fail, forget: fail }) });
  expect(d.core.state()).toBe("setup-required");
  await expect(d.core.enqueue(async () => "a write")).rejects.toMatchObject({ reason: "restore-pending" });
});

test("without them: this computer only", async () => {
  const d = await start({});
  expect(d.core.remote.status()).toEqual({ mode: "off" });
  await expect(d.core.remote.pass("push")).rejects.toMatchObject({ code: "unavailable" });
});
