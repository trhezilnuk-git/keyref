// Whole computers for the tests of the file backup and the restore: the real core, the real sync without a repository, the real
// backup and the real restore, each on its own temporary data folder. Nothing outside the temporary folder is touched.
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackup, type BackupDeps } from "../../src/backup";
import { putOnDisk } from "../../src/backup-file";
import type { Place } from "../../src/backup-folder";
import { createLook, sharesDrive, type DeviceOf } from "../../src/backup-place";
import { createCore, noSync, type Core } from "../../src/core";
import { sealCheck, type Keys } from "../../src/crypto";
import { createLocalGit, type GitRunner } from "../../src/git-tools";
import { createRestore, type RestoreDeps } from "../../src/restore";
import { createSetup, forwardingSetup } from "../../src/setup";
import { readAll, writeRecord } from "../../src/store";
import { createSync, VAULT_ATTRIBUTES, type Sync } from "../../src/sync";
import type { Secret } from "../../src/types";
import { makeClock, PASSWORD, type Fixture, type TestClock } from "./core-fixture";
import { removeDir } from "./remove-dir";
import { openGate, PENDING, type GitHook } from "./sync-world";

export type Computer = {
  home: string;
  dir: string;
  deviceId: string;
  core: Core;
  sync: Sync;
  backup: ReturnType<typeof createBackup>;
  restore: ReturnType<typeof createRestore>;
  clock: TestClock; // of the backup and the restore; the core keeps the real one
  hook: { current: GitHook | null };
  calls: (readonly string[])[];
  free: { bytes: number };
  git(...args: string[]): Promise<string>;
  put(ref: string, value: string, over?: Partial<Secret>): Promise<Secret>;
  change(ref: string, over: Partial<Secret>): Promise<Secret>;
  secrets(): Promise<Map<string, Secret>>;
  files(): Record<string, string>; // everything of the vault folder but .git, byte for byte
};
export type ComputerOptions = {
  from?: Computer; // the same vault, cloned as it is now
  empty?: boolean; // no vault and no device.json
  home?: string; // the same computer started again
  unlock?: boolean;
  start?: number;
};
// disks.deviceOf: which disk a path is on, for a test that needs two; bus: how diskutil says the second one is connected; the others stand in for a disk that does not answer.
export type Disks = { deviceOf?: DeviceOf; look?: BackupDeps["look"]; bus?: string; sharesDrive?: BackupDeps["sharesDrive"]; places?: BackupDeps["places"]; put?: BackupDeps["put"] };
export type BackupWorld = { root: string; places: Place[]; disks: Disks; computer(name: string, opts?: ComputerOptions): Promise<Computer>; dispose(): Promise<void> };

export const ref = (name: string): string => `keyref://svc/${name}?mcp=keyref`;

function filesIn(dir: string, under = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
    const path = under === "" ? entry.name : `${under}/${entry.name}`;
    if (path === ".git") continue;
    if (entry.isDirectory()) Object.assign(out, filesIn(dir, path));
    else out[path] = readFileSync(join(dir, path), "utf8");
  }
  return out;
}

export async function makeBackupWorld(fx: Fixture): Promise<BackupWorld> {
  const root = mkdtempSync(join(tmpdir(), "kr-backup-"));
  mkdirSync(join(root, "user"));
  const env = { HOME: join(root, "user"), PATH: process.env.PATH };
  const places: Place[] = [];
  const disks: Disks = {};
  const plain = createLocalGit({ env });
  const closers: (() => Promise<void>)[] = [];
  let written = 0;

  async function computer(name: string, opts: ComputerOptions = {}): Promise<Computer> {
    const home = opts.home ?? join(root, name);
    const dir = join(home, "vault");
    const keys: Keys = fx.keys;
    const again = existsSync(home);
    const git = async (...args: string[]): Promise<string> => {
      const r = await plain(args, { cwd: dir });
      if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
      return r.stdout;
    };
    if (!again) {
      mkdirSync(home, { mode: 0o700 });
      if (!opts.empty) {
        writeFileSync(join(home, "device.json"), JSON.stringify({ ...(JSON.parse(readFileSync(fx.deviceJson, "utf8")) as object), deviceId: randomUUID() }));
        if (opts.from) cpSync(opts.from.dir, dir, { recursive: true });
        else {
          mkdirSync(dir);
          await git("init", "--quiet", "-b", "vault");
          writeFileSync(join(dir, "vault.json"), JSON.stringify({ format: 1, vaultId: fx.vaultId, check: sealCheck(keys) }));
          writeFileSync(join(dir, ".gitattributes"), VAULT_ATTRIBUTES);
          await git("add", "--all");
          await git("commit", "--quiet", "-m", "sync");
        }
      }
    }
    const hook: { current: GitHook | null } = { current: null };
    const calls: (readonly string[])[] = [];
    const localGit: GitRunner = async (args, o) => {
      calls.push(args);
      return (hook.current ? await hook.current(args, o.cwd) : null) ?? plain(args, o);
    };
    const clock = makeClock(opts.start ?? Date.parse("2026-12-30T06:00:00.000Z"));
    const free = { bytes: Number.MAX_SAFE_INTEGER };
    let sync: Sync | null = null;
    const setup = forwardingSetup();
    const core: Core = await createCore({
      home,
      sync: { state: () => sync?.state() ?? PENDING, syncNow: () => sync?.syncNow() ?? noSync.syncNow(), startPolling: () => () => {} },
      restore: () => restore,
      backup: () => backup,
      computerName: async () => `Mac ${name}`,
      openBrowser: async () => {},
      log: () => {},
      setup: setup.port,
    });
    setup.use(createSetup({ home, git: localGit, core, computerName: async () => `Mac ${name}` }));
    const shared = { home, vaultDir: dir, git: localGit, core, sync: () => sync, now: clock.now, places: async () => places, log: () => {} } satisfies Partial<BackupDeps & RestoreDeps>;
    const userHome = join(root, "user");
    const backup = createBackup({
      ...shared,
      userHome,
      look: (folder) => (disks.look ?? createLook({ home, userHome, env: {}, ...(disks.deviceOf ? { deviceOf: disks.deviceOf } : {}) }))(folder),
      places: () => (disks.places ?? shared.places)(),
      put: (...given) => (disks.put ?? putOnDisk)(...given),
      sharesDrive: (dir) =>
        disks.sharesDrive?.(dir) ??
        sharesDrive({
          dir, home, platform: "darwin", ...(disks.deviceOf ? { deviceOf: disks.deviceOf } : {}),
          run: async () => ({ code: 0, stderr: "", stdout: `<key>BusProtocol</key><string>${disks.bus ?? "USB"}</string><key>RemovableMediaOrExternalDevice</key><true/>` }),
        }),
      waits: { status: 200, make: 400 },
    });
    const restore = createRestore({ ...shared, freeBytes: async () => free.bytes });
    sync = createSync({
      vaultDir: dir,
      git: localGit,
      gate: { ...openGate(localGit), status: () => ({ mode: "off" }) },
      core,
      keys: () => core.keys(),
      readState: async () => PENDING,
      writeState: async () => {},
      now: Date.now, // the clock of the core, which dates the computer names: a name from "after tomorrow" is not taken
    });
    const own = sync;
    closers.push(async () => {
      core.lock();
      await own.close();
      await core.enqueue(async () => {}, { vault: false }).catch(() => {});
    });
    const deviceId = opts.empty ? "" : (JSON.parse(readFileSync(join(home, "device.json"), "utf8")) as { deviceId: string }).deviceId;
    if (!opts.empty && opts.unlock !== false) {
      await core.unlock(PASSWORD);
      const end = Date.now() + 5000; // the name of the computer is written in the background: not in the middle of a test
      while (!existsSync(join(dir, "devices", `${deviceId}.json`)) && Date.now() < end) await Bun.sleep(5);
      await own.syncNow();
    }
    const secrets = async (): Promise<Map<string, Secret>> => new Map((await readAll(dir, keys)).secrets.map((s) => [s.ref, s]));
    const put: Computer["put"] = async (at, value, over = {}) => {
      written += 1;
      const when = new Date(Date.parse("2026-12-25T00:00:00.000Z") + written * 1000).toISOString();
      const secret: Secret = { ref: at, value, envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: when, updatedAt: when, deviceId, conflicts: [], ...over };
      await core.enqueue(() => writeRecord(dir, secret, keys));
      return secret;
    };
    return {
      home, dir, deviceId, core, sync: own, backup, restore, clock, hook, calls, free, git, put, secrets,
      change: async (at, over) => {
        const now = (await secrets()).get(at) as Secret;
        return put(at, over.value ?? now.value, { description: now.description, conflicts: now.conflicts, ...over, createdAt: now.createdAt });
      },
      files: () => filesIn(dir),
    };
  }
  return {
    root,
    places,
    disks,
    computer,
    dispose: async () => {
      await Promise.all(closers.splice(0).map((close) => close()));
      await removeDir(root);
    },
  };
}
