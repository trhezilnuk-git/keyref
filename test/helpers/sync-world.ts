// A bare "remote" and any number of devices (clones with their own queue), all on a temporary folder.
// Real git, the real repository gate, fake gh. No real GitHub, nothing outside the temporary folder. The gate is told
// through its one test argument that repositories live in this folder (or on the http server given) and not on github.com.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveKeys, generateInitialKey, sealCheck, type Keys } from "../../src/crypto";
import { removeDir } from "./remove-dir";
import { gateGh, ME, REPO_ID, type GateGh } from "./gate-gh";
import type { GitHttp } from "./git-http";
import { createGateGit, createLocalGit, createRunGit, type GitRunner, type ToolResult } from "../../src/git-tools";
import { createRepoGate, type GateTarget, type RemoteFile, type RepoGate } from "../../src/repo-gate";
import { readAll, writeRecord } from "../../src/store";
import { VAULT_ATTRIBUTES, createSync, type Sync, type Timers } from "../../src/sync";
import type { Secret, SyncState } from "../../src/types";

export const PENDING: SyncState = { status: "pending", lastSyncedAt: null, lastSeenRemote: null, problem: null };

export type Call = { args: readonly string[]; cwd: string; result: ToolResult };
// A hook sees every git call before it runs. A returned result replaces the call; null lets it run.
export type GitHook = (args: readonly string[], cwd: string) => Promise<ToolResult | null>;

// remote: what remote.json holds before the device starts; null for no file. Left out: the repository, connected.
export type DeviceOptions = { now?: () => number; timers?: Timers; log?: (line: string) => void; remote?: RemoteFile | null; gh?: GateGh };

export const REPO = "me/vault";
export const CONNECTED: RemoteFile = { format: 1, repo: REPO, ownerId: ME, repoId: REPO_ID, confirmedAt: "2026-12-25T00:00:00.000Z", inherited: false, askOwner: false, stopped: null };
export const INHERITED: RemoteFile = { ...CONNECTED, ownerId: null, repoId: null, confirmedAt: null, inherited: true };

export type Device = {
  name: string;
  home: string;
  dir: string;
  sync: Sync;
  gate: RepoGate;
  keys: Keys;
  calls: Call[];
  gh: GateGh;
  saved: SyncState[];
  hook: { current: GitHook | null };
  locked: { current: boolean };
  put(ref: string, value: string, over?: Partial<Secret>): Promise<Secret>;
  secrets(): Promise<Map<string, Secret>>;
  git(...args: string[]): Promise<string>;
  later(ms: number): void; // the gate's clock goes on by this much
  remoteFile(): RemoteFile | null;
  origin(): Promise<string | null>;
  network(since?: number): string[]; // the git commands that talk to a remote, in order
};

export type World = {
  root: string;
  bare: string;
  url: string; // the address of the repository, as the gate makes it
  target: GateTarget;
  keys: Keys;
  vaultId: string;
  git(cwd: string, ...args: string[]): Promise<string>;
  gitRaw: GitRunner;
  device(name: string, opts?: DeviceOptions): Promise<Device>;
  remoteHead(): Promise<string>;
  // Runs before the folder goes: every sync made here is closed so no git child holds a file (D67).
  onDispose(fn: () => Promise<void>): void;
  dispose(): Promise<void>;
};

// A gate that always says yes, for the tests of what a sync does with the folder. The gate itself: test/repo-gate-*.test.ts.
export const openGate = (git: GitRunner): Pick<RepoGate, "status" | "pass" | "run"> => ({
  status: () => ({ mode: "on", repo: REPO, account: "me", reason: null, checkedAt: null, inherited: false }),
  pass: async () => ({ url: "", at: 0 }),
  run: (_pass, cwd, args) => git(args, { cwd }),
});

export const fakeValue = (): string => `FAKE-${randomBytes(12).toString("hex")}`;
export const REF_A = "keyref://svc/key-a?mcp=keyref";
export const REF_B = "keyref://svc/key-b?mcp=keyref";
export const REF_C = "keyref://svc/key-c?mcp=keyref";

const NETWORK: ReadonlySet<string> = new Set(["fetch", "push", "ls-remote", "clone", "pull"]);

export async function makeWorld(opts: { gitconfig?: string; keys?: Keys; vaultId?: string; http?: GitHttp } = {}): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "kr-sync-"));
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, ".gitconfig"), opts.gitconfig ?? "");
  const env = { HOME: home, PATH: process.env.PATH };
  const gitRaw = createRunGit({ env });
  const vaultId = opts.vaultId ?? randomBytes(16).toString("hex");
  const keys = opts.keys ?? deriveKeys(generateInitialKey(), vaultId);
  const target: GateTarget = opts.http ? { base: opts.http.base, protocol: "http" } : { base: `${root}/`, protocol: "file" };
  const url = `${target.base}${REPO}.git`;
  const bare = opts.http ? await opts.http.repo(REPO) : url;
  const git = async (cwd: string, ...args: string[]): Promise<string> => {
    const r = await gitRaw(args, { cwd });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
    return r.stdout;
  };
  if (!opts.http) await git(root, "init", "--bare", "--quiet", "-b", "vault", bare);

  const bootstrap = async (dir: string): Promise<void> => {
    mkdirSync(dir, { recursive: true });
    await git(dir, "init", "--quiet", "-b", "vault");
    await git(dir, "remote", "add", "origin", url);
    writeFileSync(join(dir, "vault.json"), JSON.stringify({ format: 1, vaultId, check: sealCheck(keys) }));
    writeFileSync(join(dir, ".gitattributes"), VAULT_ATTRIBUTES);
    await git(dir, "add", "--all");
    await git(dir, "commit", "--quiet", "-m", "sync");
    await git(dir, "push", "--quiet", "origin", "vault:refs/heads/vault");
  };

  const closers: (() => Promise<void>)[] = [];
  let first = true;
  let clock = 0;
  const states = new Map<string, SyncState>(); // what each device saved, kept when it starts again

  const device = async (name: string, deviceOpts: DeviceOptions = {}): Promise<Device> => {
    const deviceHome = join(root, name);
    const dir = join(deviceHome, "vault");
    if (existsSync(dir)) {
      // the same device started again
    } else if (first) {
      await bootstrap(dir);
      first = false;
    } else {
      mkdirSync(join(root, name), { recursive: true });
      await git(join(root, name), "clone", "--quiet", "--branch", "vault", url, dir);
    }
    if (!existsSync(join(deviceHome, "device.json"))) writeFileSync(join(deviceHome, "device.json"), "{}");
    const remotePath = join(deviceHome, "remote.json");
    if (deviceOpts.remote !== null && (deviceOpts.remote !== undefined || !existsSync(remotePath))) writeFileSync(remotePath, JSON.stringify(deviceOpts.remote ?? CONNECTED));
    const calls: Call[] = [];
    const hook: { current: GitHook | null } = { current: null };
    const locked = { current: false };
    const saved: SyncState[] = [];
    const gh = deviceOpts.gh ?? gateGh();
    let offset = 0;
    const recording =
      (runner: GitRunner): GitRunner =>
      async (args, options) => {
        const replaced = hook.current ? await hook.current(args, options.cwd) : null;
        const result = replaced ?? (await runner(args, options));
        calls.push({ args, cwd: options.cwd, result });
        return result;
      };
    const localGit = recording(createLocalGit({ env }));
    let tail: Promise<unknown> = Promise.resolve();
    const core = {
      enqueue: <T,>(job: () => Promise<T>): Promise<T> => {
        const next = tail.then(job, job);
        tail = next.catch(() => undefined);
        return next;
      },
    };
    const gate = createRepoGate({
      home: deviceHome,
      gh: gh.run,
      core,
      now: () => Date.now() + offset,
      git: localGit,
      networkGit: (protocol) => recording(createGateGit(protocol, { env })),
      target,
      forgetSeen: () => sync.forgetSeen(),
      ...(deviceOpts.log ? { log: deviceOpts.log } : {}),
    });
    const sync: Sync = createSync({
      vaultDir: dir,
      git: localGit,
      gate,
      core,
      keys: () => (locked.current ? null : keys),
      readState: async () => states.get(name) ?? PENDING,
      writeState: async (s) => {
        states.set(name, s);
        saved.push(s);
      },
      now: deviceOpts.now ?? (() => Date.parse("2026-12-25T05:00:00.000Z")),
      ...(deviceOpts.timers ? { timers: deviceOpts.timers } : {}),
      ...(deviceOpts.log ? { log: deviceOpts.log } : {}),
    });
    closers.push(() => sync.close());
    return {
      name,
      home: deviceHome,
      dir,
      sync,
      gate,
      keys,
      calls,
      gh,
      saved,
      hook,
      locked,
      async put(ref, value, over = {}) {
        clock += 1;
        const at = new Date(Date.parse("2026-12-25T00:00:00.000Z") + clock * 1000).toISOString();
        const secret: Secret = {
          ref,
          value,
          envName: null,
          service: "svc",
          description: "",
          exposed: false,
          deleted: false,
          createdAt: at,
          updatedAt: at,
          deviceId: `dev-${name}`,
          conflicts: [],
          ...over,
        };
        await writeRecord(dir, secret, keys);
        return secret;
      },
      async secrets() {
        const { secrets } = await readAll(dir, keys);
        return new Map(secrets.map((s) => [s.ref, s]));
      },
      git: (...args) => git(dir, ...args),
      later: (ms) => void (offset += ms),
      remoteFile: () => (existsSync(remotePath) ? (JSON.parse(readFileSync(remotePath, "utf8")) as RemoteFile) : null),
      origin: async () => {
        const r = await gitRaw(["config", "--get-all", "remote.origin.url"], { cwd: dir });
        return r.code === 0 ? r.stdout.trim() : null;
      },
      network: (since = 0) => calls.slice(since).map((c) => String(c.args[0])).filter((a) => NETWORK.has(a)),
    };
  };

  return {
    root,
    bare,
    url,
    target,
    keys,
    vaultId,
    git,
    gitRaw,
    device,
    remoteHead: async () => (await git(bare, "rev-parse", "refs/heads/vault")).trim(),
    onDispose: (fn) => void closers.push(fn),
    dispose: async () => {
      await Promise.all(closers.splice(0).map((close) => close().catch(() => {})));
      await removeDir(root);
    },
  };
}

export const offline = (what = "fetch"): ToolResult => ({
  code: 128,
  stdout: "",
  stderr: `fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com (${what})`,
});
