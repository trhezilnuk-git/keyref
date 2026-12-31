// First setup of a device (design 4.2): a brand new vault made on this computer (setupNew), a vault taken over from the person's
// repository (setupFromRemote) or from a backup file (setupFromBundle), and changing this device's password.
//
// Nothing is written to the data folder until everything that can fail has worked: the vault is built in a temporary folder
// and only then moved into place; device.json comes last, because its existence is what "set up" means. The git here has no
// network: only the repository gate has one, and an address is tried after the vault is on this computer.
// The initial key is only ever held here (as bytes, wiped after use) and handed out once, as the answer of setupNew.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as fsp from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Core, PendingSetup, SetupPort } from "./core";
import type { RemoteChoice, SetupDone } from "./core-ctx";
import { deriveKeys, formatInitialKey, generateInitialKey, openCheck, parseInitialKey, sealCheck, unwrapKey, wrapKey, type Keys } from "./crypto";
import { defaultDeviceName, deviceNameOnDisk, deviceNamePath, readComputerName, readNameWithin, sealDeviceName } from "./device-name";
import { KeyrefError } from "./errors";
import { isPlacePair, startState, writeKeyCheck, type KeyCheckStart, type PlacePair } from "./keycheck";
import { createLocalGit, type GitRunner } from "./git-tools";
import { atomicWrite, spawnCapture } from "./platform";
import type { Download } from "./repo-gate";
import { retryBusy } from "./retry";
import { deviceExists, readDevice, removeRemote, writeDevice, type DeviceFile } from "./state-files";
import { MAX_VAULT_JSON_BYTES, VAULT_ATTRIBUTES, VAULT_BRANCH } from "./sync";
import { readTree, type Repo } from "./sync-tree";

export const PENDING_TTL_MS = 10 * 60 * 1000; // S12
const TEMP_RE = /^\.vault-setup-[0-9a-f]{16}$/;

export type SetupDeps = {
  home: string;
  git: GitRunner; // no network
  core: Pick<Core, "enqueue" | "remote">; // remote: the gate, the only way to the repository
  now?: () => number;
  computerName?: () => Promise<string>; // the first name of this computer (S08-2 A2); tests give a fake one
};

// The file the vault branch starts with: its check value proves an initial key without opening any record.
export const VaultFileSchema = z.strictObject({ format: z.literal(1), vaultId: z.string().regex(/^[0-9a-f]{32}$/), check: z.string().max(4096) });
type VaultFile = z.infer<typeof VaultFileSchema>;

// confirming: a confirmation is being processed; nothing may take the place of this setup until it is over
type Pending = { key: Buffer; expiresAt: number; confirming: boolean };

const wipe = (...buffers: Buffer[]): void => void buffers.forEach((b) => b.fill(0));
export function createSetup(deps: SetupDeps): SetupPort {
  const now = deps.now ?? Date.now;
  let pending: Pending | null = null;

  const drop = (): void => {
    if (pending !== null) wipe(pending.key);
    pending = null;
  };
  // A setup whose confirmation is being processed does not expire until that is over: its key is in use (N1).
  const live = (): Pending | null => {
    if (pending !== null && !pending.confirming && pending.expiresAt <= now()) drop();
    return pending;
  };

  // ---- the data folder ----
  const assertNotSetUp = (): void => {
    if (deviceExists(deps.home)) throw new KeyrefError("conflict", "this device is already set up");
  };
  async function clearLeftovers(): Promise<void> {
    await removeRemote(deps.home); // the address of a data folder that was emptied: the new vault must not go there unasked
    for (const name of await fsp.readdir(deps.home)) {
      if (TEMP_RE.test(name)) await retryBusy(() => fsp.rm(join(deps.home, name), { recursive: true, force: true }));
    }
    // device.json is missing, so a vault folder here belongs to a setup that did not finish: put it aside, never delete it
    const vault = join(deps.home, "vault");
    const exists = await fsp.lstat(vault).then(() => true, () => false);
    if (exists) await retryBusy(() => fsp.rename(vault, join(deps.home, `vault.old-${now()}-${randomBytes(3).toString("hex")}`)));
  }

  const tempDir = (): string => join(deps.home, `.vault-setup-${randomBytes(8).toString("hex")}`);
  const discard = (folder: string): Promise<void> => retryBusy(() => fsp.rm(folder, { recursive: true, force: true })).catch(() => {});

  // The first name of this computer, sealed with the vault key, in the folder that becomes the vault. Nothing readable
  // about it goes to git (S08-2 A1).
  async function writeFirstName(folder: string, deviceId: string, vaultKeys: Keys): Promise<void> {
    const own = await readNameWithin(deps.computerName ?? (() => readComputerName((argv) => spawnCapture(argv, process.env), process.platform, deviceId)));
    const name = defaultDeviceName(own ?? "", deviceId); // not read in time: the generic name, the person can change it
    await fsp.mkdir(join(folder, "devices"), { recursive: true, mode: 0o700 });
    await atomicWrite(deviceNameOnDisk(folder, deviceId), sealDeviceName({ format: 1, deviceId, name, updatedAt: new Date(now()).toISOString() }, vaultKeys, deviceNamePath(deviceId)));
  }

  // Moves the finished vault into place and writes device.json last. Then the initial key check begins (D135); its state
  // file failing to write never fails the setup: a device without one counts from its next start.
  async function install(folder: string, device: DeviceFile, check: { start: KeyCheckStart; places: PlacePair | null }): Promise<void> {
    await retryBusy(() => fsp.rename(folder, join(deps.home, "vault")));
    await writeDevice(deps.home, device);
    await writeKeyCheck(deps.home, startState(check.start, now(), check.places)).catch(() => undefined);
  }

  // The gate still knows an address whose file clearLeftovers took away. Outside the write queue: off() waits for it.
  const forgetAddress = async (): Promise<void> => {
    if (deps.core.remote.status().mode !== "off") await deps.core.remote.off();
  };

  async function git(repo: string, args: readonly string[], what: string): Promise<string> {
    const r = await deps.git(args, { cwd: repo });
    if (r.code !== 0) throw new KeyrefError("git", what); // a git without a network: nothing to sign in to or to wait for
    return r.stdout;
  }

  // ---- setupNew ----
  // The vault.json just written opens with the key the person was shown: a vault nobody can open is never used (N1).
  async function assertOpens(folder: string, shownKey: Buffer): Promise<void> {
    const file = VaultFileSchema.parse(JSON.parse(await fsp.readFile(join(folder, "vault.json"), "utf8")));
    const keys = deriveKeys(shownKey, file.vaultId);
    try {
      openCheck(file.check, keys);
    } catch {
      throw new KeyrefError("internal", "the vault just made does not open with the initial key shown");
    } finally {
      wipe(keys.record, keys.id);
    }
  }

  async function makeVault(folder: string, vaultId: string, check: string, shownKey: Buffer, putName: () => Promise<void>): Promise<void> {
    const make = "cannot create the vault";
    await fsp.mkdir(folder, { mode: 0o700 });
    await git(folder, ["init", "--quiet", "-b", VAULT_BRANCH], make);
    await atomicWrite(join(folder, "vault.json"), `${JSON.stringify({ format: 1, vaultId, check })}\n`);
    await assertOpens(folder, shownKey);
    await atomicWrite(join(folder, ".gitattributes"), VAULT_ATTRIBUTES);
    await putName(); // in the first commit, so nothing waits for a later one
    await git(folder, ["add", "--all", "--force"], make);
    await git(folder, ["commit", "--quiet", "--no-verify", "-m", "sync"], make);
  }

  // key: the caller's own copy of the key shown (the retyped one); nothing outside can wipe or change it meanwhile (N1).
  async function finishNew(key: Buffer, password: string, places: PlacePair | null): Promise<void> {
    assertNotSetUp();
    const wrapped = await wrapKey(key, password); // before anything else: a weak password stops here
    await clearLeftovers();
    const vaultId = randomBytes(16).toString("hex");
    const keys = deriveKeys(key, vaultId);
    const folder = tempDir();
    try {
      const deviceId = randomUUID();
      await makeVault(folder, vaultId, sealCheck(keys), key, () => writeFirstName(folder, deviceId, keys));
      await install(folder, { format: 1, deviceId, vaultId, wrapped }, { start: "new", places });
    } catch (err) {
      await discard(folder);
      throw err;
    } finally {
      wipe(keys.record, keys.id);
    }
  }

  // The vault is on this computer already, so nothing here may fail the setup: the answer says what stopped the address.
  async function connect(remote: RemoteChoice | null): Promise<SetupDone> {
    if (remote === null) return { remote: null };
    try {
      await deps.core.remote.connect(remote.address, remote.ownerId);
      return { remote: { ok: true } };
    } catch (err) {
      return { remote: { ok: false, reason: err instanceof KeyrefError ? (err.reason ?? err.code) : "internal" } };
    }
  }

  async function setupNew(): Promise<PendingSetup> {
    assertNotSetUp();
    // D81: a screen that was closed in the middle must not lock the person out for ten minutes, so a new request takes the
    // place of an open one (the old key is wiped, its confirm finds nothing). Only a confirmation in progress is not replaced.
    if (live()?.confirming) throw new KeyrefError("conflict", "a setup is being finished: wait for it");
    drop();
    const key = generateInitialKey();
    const entry: Pending = { key, expiresAt: now() + PENDING_TTL_MS, confirming: false };
    pending = entry;
    return {
      initialKey: formatInitialKey(key),
      async confirm(retyped, password, places = null, remote = null) {
        if (places !== null && !isPlacePair(places)) throw new KeyrefError("bad_request", "choose two different kinds of place for the initial key");
        if (live() !== entry) throw new KeyrefError("not_found", "this setup has expired: start again");
        const typed = parseInitialKey(retyped); // wrong_initial_key for anything that is not one
        try {
          if (!timingSafeEqual(typed, entry.key)) throw new KeyrefError("wrong_initial_key", "the initial key does not match the one shown");
          entry.confirming = true; // before the first await: a request that comes in now is refused, not served
          try {
            await deps.core.enqueue(() => finishNew(typed, password, places));
            wipe(entry.key); // set up: this setup is over
            if (pending === entry) pending = null;
          } finally {
            entry.confirming = false;
          }
        } finally {
          wipe(typed); // the copy the work used goes, whether it worked or not
        }
        await forgetAddress();
        return connect(remote);
      },
    };
  }

  // ---- a vault that is somewhere else already ----
  async function readVaultFile(repo: string, commit: string): Promise<VaultFile> {
    const size = await deps.git(["cat-file", "-s", `${commit}:vault.json`], { cwd: repo });
    if (size.code !== 0 || !(Number(size.stdout.trim()) <= MAX_VAULT_JSON_BYTES)) {
      throw new KeyrefError("integrity", "the vault file is missing or too big");
    }
    const text = await git(repo, ["show", `${commit}:vault.json`], "cannot read the vault file");
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new KeyrefError("integrity", "the vault file is damaged");
    }
    const parsed = VaultFileSchema.safeParse(json);
    if (!parsed.success) throw new KeyrefError("integrity", "the vault file has an unexpected shape");
    return parsed.data;
  }

  // Brings the vault into the new git folder and answers its commit.
  type Source = (folder: string) => Promise<string>;
  const DOWNLOAD = "cannot take the vault over";

  const fromRepository =
    (download: Download): Source =>
    async (folder) => {
      const commit = await download(folder); // Refused when there is no connection
      if (commit === null) throw new KeyrefError("not_found", "there is no vault on the repository");
      return commit;
    };
  const fromBundle =
    (path: string): Source =>
    async (folder) => {
      const r = await deps.git(["bundle", "unbundle", path], { cwd: folder }); // a file that needs commits it does not hold fails too
      const commit = r.code === 0 ? /^([0-9a-f]{40}) refs\/heads\/vault$/m.exec(r.stdout)?.[1] : undefined;
      if (commit === undefined) throw new KeyrefError("integrity", "the vault in the backup file cannot be read");
      return commit;
    };

  async function finishJoin(initialKey: Buffer, password: string, source: Source): Promise<void> {
    assertNotSetUp();
    await clearLeftovers();
    const folder = tempDir();
    try {
      await fsp.mkdir(folder, { mode: 0o700 });
      await git(folder, ["init", "--quiet", "-b", VAULT_BRANCH], DOWNLOAD);
      // The vault's own .gitattributes must not be able to change the bytes of a record when it is checked out.
      await fsp.mkdir(join(folder, ".git", "info"), { recursive: true });
      await fsp.writeFile(join(folder, ".git", "info", "attributes"), VAULT_ATTRIBUTES);
      const commit = await source(folder);
      const repo: Repo = { run: (args, opts) => deps.git(args, { cwd: folder, ...opts }) };
      const file = await readVaultFile(folder, commit);
      const keys = deriveKeys(initialKey, file.vaultId);
      try {
        openCheck(file.check, keys); // wrong_initial_key: nothing has been written outside the temporary folder
        await readTree(repo, commit); // an absurd listing stops here
        const wrapped = await wrapKey(initialKey, password);
        await git(folder, ["checkout", "--quiet", "-B", VAULT_BRANCH, commit], "cannot unpack the vault");
        const deviceId = randomUUID();
        await writeFirstName(folder, deviceId, keys);
        // Committed here; the first sync sends it.
        await git(folder, ["add", "--force", "--", "devices"], "cannot save the computer name");
        await git(folder, ["commit", "--quiet", "--no-verify", "-m", "sync"], "cannot save the computer name");
        await install(folder, { format: 1, deviceId, vaultId: file.vaultId, wrapped }, { start: "joined", places: null });
      } finally {
        wipe(keys.record, keys.id);
      }
    } catch (err) {
      await discard(folder);
      throw err;
    }
  }

  async function withKey(initialKey: string, work: (key: Buffer) => Promise<void>): Promise<void> {
    assertNotSetUp(); // before GitHub is asked anything
    const key = parseInitialKey(initialKey);
    try {
      await work(key);
    } finally {
      wipe(key);
    }
  }

  const setupFromRemote = (address: string, ownerId: number, initialKey: string, password: string): Promise<void> =>
    withKey(initialKey, (key) => deps.core.remote.adopt(address, ownerId, (download) => deps.core.enqueue(() => finishJoin(key, password, fromRepository(download)))));

  async function setupFromBundle(bundlePath: string, initialKey: string, password: string): Promise<void> {
    if (!isAbsolute(bundlePath)) throw new KeyrefError("bad_request", "the backup file needs its full path"); // never an address or an option of git
    await withKey(initialKey, (key) => deps.core.enqueue(() => finishJoin(key, password, fromBundle(bundlePath))));
    await forgetAddress();
  }

  // ---- changePassword ----
  async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await deps.core.enqueue(async () => {
      const device = await readDevice(deps.home);
      if (device === null) throw new KeyrefError("setup_required", "keyref is not set up on this device");
      const key = await unwrapKey(device.wrapped, oldPassword); // wrong_password
      try {
        await writeDevice(deps.home, { ...device, wrapped: await wrapKey(key, newPassword) }); // this file only: no other device, no remote
      } finally {
        wipe(key);
      }
    });
  }

  return {
    availability: async () => (deviceExists(deps.home) ? "done" : "new"),
    setupNew,
    setupFromRemote,
    setupFromBundle,
    changePassword,
  };
}

export function createDaemonSetup(core: Core, home: string): SetupPort {
  return createSetup({ home, git: createLocalGit(), core });
}

// The core is made with a setup port before the setup (which needs the core's queue) can exist: this one forwards to
// the real one once it is given. Until then every call says setup_required.
export function forwardingSetup(): { port: SetupPort; use(real: SetupPort): void } {
  let real: SetupPort | null = null;
  const target = (): SetupPort => {
    if (real === null) throw new KeyrefError("setup_required", "setup is not available yet");
    return real;
  };
  return {
    port: {
      availability: async () => target().availability(),
      setupNew: async () => target().setupNew(),
      setupFromRemote: async (address, ownerId, key, password) => target().setupFromRemote(address, ownerId, key, password),
      setupFromBundle: async (bundlePath, key, password) => target().setupFromBundle(bundlePath, key, password),
      changePassword: async (oldPassword, newPassword) => target().changePassword(oldPassword, newPassword),
    },
    use: (next) => void (real = next),
  };
}
