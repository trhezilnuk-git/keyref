// The only way to the repository of the data (design 5.1-5.6): it asks GitHub whether the repository is still mine alone, gives
// a short-lived pass, and runs the git command that uses it. Every other git in src/ has no network protocol at all.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "./core";
import { KeyrefError } from "./errors";
import { classifyFailure, createGateGit, createLocalGit, createRunGh, type GhRunner, type GitProtocol, type GitRunner, type ToolResult } from "./git-tools";
import { AMBIGUOUS_NOTE, CREDENTIALS_NOTE, hasCredentials, REMOTE_NAME, readRemoteSettings } from "./remote-address";
import { askGitHub, DEFINITE_REASONS, isDefinite, judge, type Expected, type GateReason, type Verdict } from "./repo-gate-check";
import { downloadVault, inspectVault, removeInspections, type VaultFound } from "./repo-gate-vault";
import { deviceExists, readRemote, removeRemote, REPO_RE, writeRemote, type RemoteFile } from "./state-files";

export { DEFINITE_REASONS, type GateReason, type RemoteFile };

export type GateStatus = { mode: "off" } | { mode: "on" | "stopped"; repo: string; account: string | null; reason: GateReason | null; checkedAt: string | null; inherited: boolean };
// vault: what the repository holds. unknown: it cannot be read, or this computer has no vault yet to compare it with.
export type Probe =
  | { ok: true; repo: string; account: string; ownerId: number; vault: "none" | "same" | "other" | "unknown" }
  | { ok: false; reason: GateReason | "not-github"; repo: string | null; account: string | null };
export type PassKind = "fetch" | "push";
export type Pass = { readonly url: string; readonly at: number };
// Brings the vault of the repository into a new git folder, whose origin it becomes, and answers its commit. null: there is none.
export type Download = (folder: string) => Promise<string | null>;
export type RepoGate = {
  status(): GateStatus;
  probe(address: string): Promise<Probe>; // saves nothing
  connect(address: string, ownerId: number): Promise<void>; // ownerId: the account the person said yes to
  // For a computer without a vault: asks GitHub like connect, lets `receive` put the vault in place, and only then keeps the
  // address. Nothing is kept when `receive` fails.
  adopt(address: string, ownerId: number, receive: (download: Download) => Promise<void>): Promise<void>;
  off(): Promise<void>;
  recheck(): Promise<GateStatus>; // asks GitHub now, whatever is remembered; never throws for a refusal
  pass(kind: PassKind): Promise<Pass>;
  run(pass: Pass, cwd: string, args: readonly string[]): Promise<ToolResult>;
  inherit(): Promise<void>; // once, when the daemon starts, before anything syncs
};

// Where repositories live. Only a test gives another one than this.
export type GateTarget = { base: string; protocol: GitProtocol };
const GITHUB: GateTarget = { base: "https://github.com/", protocol: "https" };

export type GateDeps = {
  home: string;
  gh: GhRunner;
  core: Pick<Core, "enqueue">;
  now(): number;
  git: GitRunner; // no network
  networkGit: (protocol: GitProtocol) => GitRunner;
  forgetSeen(): Promise<void>; // the sync drops the last commit it saw: another repository has another history
  target?: GateTarget;
  log?: (line: string) => void; // reasons only, never addresses
};

// The gate said no. `reason` is a word for the screen; the message holds no address. note: what to do about it, for the log.
export class Refused extends KeyrefError {
  constructor(
    override readonly reason: GateReason | VaultRefusal,
    readonly note: string | null = null,
  ) {
    super("conflict", `the repository of the data is not used: ${reason}`, { reason });
  }
}
type VaultRefusal = "other-vault" | "vault-unreadable" | "vault-unrelated";
const REFUSED_VAULT: Readonly<Partial<Record<VaultFound, VaultRefusal>>> = { other: "other-vault", unreadable: "vault-unreadable", unrelated: "vault-unrelated" };

const PUSH_PASS_MS = 10_000; // from the first question to GitHub to the start of the push
const PUSH_REUSE_MS = 8_000; // an answer this fresh serves the push of the round that asked it, once
const FETCH_PASS_MS = 10 * 60_000;
const NETWORK_COMMANDS: ReadonlySet<string> = new Set(["fetch", "push", "ls-remote"]);
const NETWORK_OPTIONS: ReadonlySet<string> = new Set(["--no-tags", "--no-recurse-submodules", "--quiet"]);
const NOT_A_FAILURE_RE = /couldn't find remote ref|rejected|non-fast-forward|fetch first|stale info/i;

// OWNER/NAME of an address as people write it; null when it is no repository on GitHub. A password in it never matches.
function repoOf(address: string, base: string): string | null {
  const text = address.trim();
  const prefix = [base, GITHUB.base, "git@github.com:", "ssh://git@github.com/"].find((p) => text.toLowerCase().startsWith(p.toLowerCase()));
  if (prefix === undefined) return null;
  const repo = text.slice(prefix.length).replace(/\/$/, "").replace(/\.git$/i, "");
  return REPO_RE.test(repo) ? repo : null;
}

type Checked = { at: number; verdict: Verdict; forFile: RemoteFile; forPush: boolean }; // forPush: the round that asked has not pushed yet

export function createRepoGate(deps: GateDeps): RepoGate {
  const target = deps.target ?? GITHUB;
  const vaultDir = join(deps.home, "vault");
  const log = deps.log ?? (() => {});
  const local = (args: readonly string[], cwd = vaultDir): Promise<ToolResult> => deps.git(args, { cwd });
  const network = deps.networkGit(target.protocol);
  const urlOf = (repo: string): string => `${target.base}${repo}.git`;

  let file: RemoteFile | "damaged" | null = readRemote(deps.home);
  let foreign = false; // an origin of before that is no address on GitHub: kept, and never used
  let shown: { reason: GateReason | null; account: string | null; checkedAt: string | null } = { reason: null, account: null, checkedAt: null };
  let last: Checked | null = null;
  let asking: Promise<Checked> | null = null;
  let generation = 0; // goes up when a person gives another address: an answer about the old one is not used
  const issued = new WeakMap<Pass, PassKind>();

  const show = (reason: GateReason | null, account = shown.account, note: string | null = null): void => {
    if (reason !== null && reason !== shown.reason) log(`repository not used: ${reason}${note === null ? "" : ` (${note})`}`); // once per change
    shown = { reason, account, checkedAt: new Date(deps.now()).toISOString() };
  };
  const reload = (next: RemoteFile | "damaged" | null): void => {
    file = next;
    last = null;
    asking = null;
    generation += 1;
    shown = { reason: next !== null && next !== "damaged" ? (next.stopped ?? (next.askOwner ? "ask" : null)) : null, account: null, checkedAt: null };
  };
  reload(file);

  function status(): GateStatus {
    if (file === null && !foreign) return { mode: "off" };
    if (file === null || file === "damaged") return { mode: "stopped", repo: "", account: null, reason: "address", checkedAt: null, inherited: foreign };
    return { mode: shown.reason === null ? "on" : "stopped", repo: file.repo, ...shown, inherited: file.inherited };
  }

  // ---- the address in the vault folder ----

  // Writes the one address, for fetch and push. The caller is in the write queue.
  async function setOrigin(url: string): Promise<void> {
    const must = async (args: readonly string[]): Promise<void> => {
      if ((await local(args)).code !== 0) throw new KeyrefError("git", "the address of the repository could not be written to the vault folder");
    };
    if ((await local(["config", "--get-all", `remote.${REMOTE_NAME}.url`])).code !== 0) return must(["remote", "add", REMOTE_NAME, url]);
    await local(["config", "--unset-all", `remote.${REMOTE_NAME}.pushurl`]); // fails when there is none: the check before each command sees what is left
    await must(["config", "--replace-all", `remote.${REMOTE_NAME}.url`, url]);
  }

  async function removeOrigin(): Promise<void> {
    await local(["remote", "remove", REMOTE_NAME]);
    if ((await local(["config", "--get-all", `remote.${REMOTE_NAME}.url`])).code === 0) throw new KeyrefError("git", "the address of the repository could not be removed from the vault folder");
  }
  const hasVault = (): boolean => existsSync(join(vaultDir, ".git"));

  // The one address of a folder, null when it has none. Refuses more than one, and settings that could send the data elsewhere.
  async function addressIn(cwd: string): Promise<string | null> {
    const found = await readRemoteSettings((args) => local(args, cwd));
    if (found === null || found.dangerous) throw new Refused("address", "the settings of the vault folder have a url or http line, or cannot be read: remove it");
    if (found.url !== null && hasCredentials(found.url)) throw new Refused("address", CREDENTIALS_NOTE);
    if (found.url !== null && !found.one) throw new Refused("address", AMBIGUOUS_NOTE);
    return found.url;
  }

  // No question to GitHub before the folder itself is in order. After a stop there is no origin to look at.
  async function assertFolder(current: RemoteFile): Promise<void> {
    const url = await addressIn(vaultDir);
    if (current.stopped !== null) return;
    const fits = current.ownerId === null ? url !== null && repoOf(url, target.base)?.toLowerCase() === current.repo.toLowerCase() : url === urlOf(current.repo);
    if (!fits) throw new Refused("address");
  }

  // ---- asking, and what follows from the answer ----

  async function ask(expected: Expected): Promise<{ at: number; verdict: Verdict }> {
    const at = deps.now(); // before the questions: one slow answer must not make the first one look fresh
    return { at, verdict: judge(await askGitHub(deps.gh, expected.repo), expected) };
  }

  // In the write queue, and only when the file is still the one the question was about.
  const change = (from: RemoteFile, job: () => Promise<void>): Promise<void> =>
    deps.core.enqueue(async () => (file === from ? job() : undefined), { vault: false });
  const save = async (next: RemoteFile): Promise<void> => {
    await writeRemote(deps.home, next);
    file = next;
  };

  // Refused for good: `stopped` first, then the address goes, so an end in between is finished at the next start (inherit).
  function stop(from: RemoteFile, verdict: Extract<Verdict, { ok: false }>): Promise<void> {
    const askOwner = from.askOwner || verdict.askOwner;
    const { reason } = verdict;
    return change(from, async () => {
      const stopped = isDefinite(reason) ? reason : from.stopped;
      if (askOwner !== from.askOwner || stopped !== from.stopped) await save({ ...from, askOwner, stopped });
      if (isDefinite(reason)) await removeOrigin();
    });
  }

  // An address of an older version (ssh, or https without .git): tried over https before anything is changed.
  async function tryAddress(url: string): Promise<void> {
    const probeRef = `refs/heads/keyref-probe-${randomBytes(6).toString("hex")}`;
    for (const args of [
      ["ls-remote", url],
      ["push", "--dry-run", url, `HEAD:${probeRef}`],
    ]) {
      const r = await network(args, { cwd: vaultDir });
      if (r.code !== 0) throw new Refused(gitTrouble(r.stderr, true));
    }
  }

  async function accept(from: RemoteFile, verdict: Extract<Verdict, { ok: true }>): Promise<void> {
    if (from.ownerId !== null && from.stopped === null) return;
    const url = urlOf(from.repo);
    if (from.ownerId === null) await tryAddress(url);
    await change(from, async () => {
      await setOrigin(url); // before the file: with the file first, an end in between would leave a repository without an address
      const confirmed = { ownerId: verdict.ownerId, repoId: verdict.repoId, confirmedAt: new Date(deps.now()).toISOString() };
      await save({ ...from, ...(from.ownerId === null ? confirmed : {}), stopped: null });
    });
  }

  async function check(): Promise<Checked> {
    const from = file;
    const asked = generation;
    if (from === null || from === "damaged") throw new Refused("address");
    const { at, verdict } = await ask(from);
    if (asked === generation) await (verdict.ok ? accept(from, verdict) : stop(from, verdict));
    if (asked !== generation || file === null || file === "damaged") throw new Refused("address"); // a person changed it meanwhile
    const checked: Checked = { at, verdict, forFile: file, forPush: false };
    last = verdict.ok || isDefinite(verdict.reason) || verdict.reason === "ask" ? checked : null; // a trouble that passes is asked about again
    show(verdict.ok ? null : verdict.reason, verdict.account);
    return checked;
  }
  function checkNow(): Promise<Checked> {
    if (asking !== null) return asking;
    const mine: Promise<Checked> = check().finally(() => {
      if (asking === mine) asking = null;
    });
    asking = mine;
    return mine;
  }

  // What stopped the address in use is what the screen shows, and GitHub is asked again the next time.
  async function noted<T>(work: () => Promise<T>): Promise<T> {
    const before = generation;
    try {
      return await work();
    } catch (err) {
      if (err instanceof Refused && generation === before) {
        last = null;
        show(err.reason as GateReason, shown.account, err.note);
      }
      throw err;
    }
  }

  async function ready(): Promise<RemoteFile> {
    if (file === "damaged") reload(readRemote(deps.home)); // a person may have repaired it
    if (file === null && foreign) await takeOver();
    if (file === null && !foreign) throw new KeyrefError("unavailable", "no repository is connected");
    if (file === null || file === "damaged") throw new Refused("address");
    return file;
  }

  // An answer that is still good needs no look at the folder here: run() looks right before each command.
  async function askAbout(current: RemoteFile): Promise<Checked> {
    await assertFolder(current);
    return checkNow();
  }

  const reusable = (kind: PassKind): Checked | null => {
    if (last === null || last.forFile !== file) return null;
    const age = deps.now() - last.at;
    if (age < 0) return null; // the clock was set back
    if (!last.verdict.ok || kind === "fetch") return age < FETCH_PASS_MS ? last : null;
    return age <= PUSH_REUSE_MS && last.forPush ? last : null;
  };

  const issue = (kind: PassKind, url: string, at: number): Pass => {
    const pass: Pass = Object.freeze({ url, at });
    issued.set(pass, kind);
    return pass;
  };

  async function pass(kind: PassKind): Promise<Pass> {
    const current = await noted(ready);
    const kept = reusable(kind);
    const checked = kept ?? (await noted(() => askAbout(current)));
    if (!checked.verdict.ok) throw new Refused(checked.verdict.reason);
    checked.forPush = kind === "fetch" && kept === null; // a round begins with its fetch: an answer from before it serves no push
    return issue(kind, urlOf(current.repo), checked.at);
  }

  async function recheck(): Promise<GateStatus> {
    try {
      await noted(async () => askAbout(await ready()));
    } catch (err) {
      if (!(err instanceof Refused) && !(err instanceof KeyrefError && err.code === "unavailable")) throw err;
    }
    return status();
  }

  // ---- the git commands ----

  // GitHub answered gh a moment ago and git gets no connection: a proxy that only gh knows, and not "no internet".
  const gitTrouble = (stderr: string, answered: boolean): GateReason => {
    if (classifyFailure(stderr) === "auth") return "no-access";
    return answered ? "git-blocked" : "offline";
  };

  function assertCommand(given: Pass, args: readonly string[]): void {
    const kind = issued.get(given);
    const command = args[0] ?? "";
    const rest = args.slice(1);
    const options = rest.findIndex((a) => !NETWORK_OPTIONS.has(a));
    // The remote by its name, never by an address, and no option, force or delete after it: the address that was checked is the one that is used.
    const plain = NETWORK_COMMANDS.has(command) && options !== -1 && rest[options] === REMOTE_NAME && rest.slice(options + 1).every((a) => !/^[-+:]/.test(a));
    if (kind === undefined || !plain || (command === "push" && kind !== "push")) throw new KeyrefError("internal", "this git command is not allowed to use the network");
    const age = deps.now() - given.at;
    if (age < 0 || age > (command === "push" ? PUSH_PASS_MS : FETCH_PASS_MS)) throw new Refused("offline"); // the computer slept: ask again
  }

  async function runChecked(given: Pass, cwd: string, args: readonly string[]): Promise<ToolResult> {
    assertCommand(given, args);
    if ((await addressIn(cwd)) !== given.url) throw new Refused("address");
    const r = await network(args, { cwd });
    if (r.code === 0 || NOT_A_FAILURE_RE.test(r.stderr)) return r;
    throw new Refused(gitTrouble(r.stderr, deps.now() - given.at <= PUSH_PASS_MS));
  }
  const run = (given: Pass, cwd: string, args: readonly string[]): Promise<ToolResult> => noted(() => runChecked(given, cwd, args));

  // ---- giving, changing and switching off the address ----

  const lookInside = (repo: string, at: number): Promise<VaultFound> => {
    const given = issue("fetch", urlOf(repo), at);
    return inspectVault({ home: deps.home, vaultDir, url: given.url, local, run: (cwd, args) => runChecked(given, cwd, args) });
  };

  async function probe(address: string): Promise<Probe> {
    const repo = repoOf(address, target.base);
    if (repo === null) return { ok: false, reason: "not-github", repo: null, account: null };
    const { at, verdict } = await ask({ repo, ownerId: null, repoId: null, askOwner: false });
    if (!verdict.ok) return { ok: false, reason: verdict.reason, repo, account: verdict.account };
    try {
      const found = await lookInside(repo, at);
      const vault = found === "unreadable" ? "unknown" : found === "unrelated" ? "other" : found;
      return { ok: true, repo: verdict.repo, account: verdict.account, ownerId: verdict.ownerId, vault };
    } catch (err) {
      if (err instanceof Refused) return { ok: false, reason: err.reason as GateReason, repo, account: verdict.account };
      throw err;
    }
  }

  async function askFor(address: string, ownerId: number): Promise<{ at: number; next: RemoteFile; account: string }> {
    const repo = repoOf(address, target.base);
    if (repo === null) throw new KeyrefError("bad_request", "this is not the address of a repository on GitHub", { reason: "not-github" });
    const { at, verdict } = await ask({ repo, ownerId, repoId: null, askOwner: false });
    if (!verdict.ok) throw new Refused(verdict.reason);
    const next: RemoteFile = { format: 1, repo: verdict.repo, ownerId, repoId: verdict.repoId, confirmedAt: new Date(at).toISOString(), inherited: false, askOwner: false, stopped: null };
    return { at, next, account: verdict.account };
  }

  async function keep(next: RemoteFile, account: string): Promise<void> {
    await deps.forgetSeen(); // before too: an end in between must not leave the old commit beside the new address (a false "rollback")
    await deps.core.enqueue(
      async () => {
        if (hasVault()) await setOrigin(urlOf(next.repo));
        await writeRemote(deps.home, next);
        foreign = false;
        reload(next);
        show(null, account);
      },
      { vault: false },
    );
    await deps.forgetSeen(); // a run that began before the change ends without saving what it saw
  }

  async function connect(address: string, ownerId: number): Promise<void> {
    const { at, next, account } = await askFor(address, ownerId);
    const refused = REFUSED_VAULT[await lookInside(next.repo, at)];
    if (refused !== undefined) throw new Refused(refused);
    await keep(next, account);
  }

  async function adopt(address: string, ownerId: number, receive: (download: Download) => Promise<void>): Promise<void> {
    const { at, next, account } = await askFor(address, ownerId);
    const given = issue("fetch", urlOf(next.repo), at);
    await receive((folder) => downloadVault({ dir: folder, url: given.url, local, run: (cwd, args) => runChecked(given, cwd, args) }));
    await keep(next, account); // an end before this leaves the address in the vault folder alone: inherit() takes it over
  }

  async function off(): Promise<void> {
    await deps.core.enqueue(
      async () => {
        if (hasVault()) await removeOrigin();
        await removeRemote(deps.home);
        foreign = false;
        reload(null);
      },
      { vault: false },
    );
    await deps.forgetSeen();
  }

  async function inherit(): Promise<void> {
    await removeInspections(deps.home);
    await takeOver();
  }

  // The data folder of a version without remote.json, and a stop that was cut in the middle. No network.
  async function takeOver(): Promise<void> {
    if (!hasVault() || !deviceExists(deps.home) || file === "damaged") return;
    if (file !== null) {
      if (file.stopped !== null) await deps.core.enqueue(removeOrigin, { vault: false });
      return;
    }
    const found = await readRemoteSettings((args) => local(args));
    if (found !== null && found.url === null) {
      foreign = false;
      return;
    }
    const repo = found?.one === true && found.url !== null ? repoOf(found.url, target.base) : null;
    foreign = repo === null;
    if (repo === null) return;
    const next: RemoteFile = { format: 1, repo, ownerId: null, repoId: null, confirmedAt: null, inherited: true, askOwner: false, stopped: null };
    await deps.core.enqueue(
      async () => {
        await writeRemote(deps.home, next);
        reload(next);
      },
      { vault: false },
    );
  }

  return { status, probe, connect, adopt, off, recheck, pass, run, inherit };
}

const GH_LIMIT_MS = 10_000;

// No target is given here: repositories live on github.com, over https (test/repo-gate-source.test.ts).
export function createDaemonGate(core: Core, home: string, forgetSeen: () => Promise<void>): RepoGate {
  return createRepoGate({
    home,
    gh: createRunGh({ timeoutMs: GH_LIMIT_MS }),
    core,
    now: () => Date.now(),
    git: createLocalGit(),
    networkGit: (protocol) => createGateGit(protocol),
    forgetSeen,
    log: (line) => void process.stderr.write(`keyref: ${line}\n`),
  });
}
