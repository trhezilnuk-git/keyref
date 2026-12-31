// What a first setup needs around it: a write queue, a git without a network and the real repository gate, told through its one
// test argument that repositories live in the folder of the test world. Every git and gh command is kept for the test to look at.
import { join } from "node:path";
import type { Core } from "../../src/core";
import { createGateGit, createLocalGit, type GitRunner, type ToolResult } from "../../src/git-tools";
import { createRepoGate, type RepoGate } from "../../src/repo-gate";
import { gateGh, ME, type GateGh } from "./gate-gh";
import type { World } from "./sync-world";

export const ADDRESS = "https://github.com/me/vault"; // the repository of the test world, as a person types it
export const MINE = { address: ADDRESS, ownerId: ME }; // "yes, this is my account"

export type GitCall = { args: readonly string[]; cwd: string };
export type Hook = (args: readonly string[], cwd: string) => Promise<ToolResult | null>;
export type SetupGate = {
  gate: RepoGate;
  gh: GateGh;
  git: GitRunner; // no network
  calls: GitCall[];
  network(): string[]; // the network commands that ran, in order
  hook: { current: Hook | null }; // an answer replaces the command
};

export function setupGate(world: World, home: string, core: Pick<Core, "enqueue">, over: { gh?: GateGh; forgetSeen?: () => Promise<void> } = {}): SetupGate {
  const env = { HOME: join(world.root, "home"), PATH: process.env.PATH };
  const [calls, sent]: [GitCall[], string[]] = [[], []];
  const hook: SetupGate["hook"] = { current: null };
  const gh = over.gh ?? gateGh();
  const recording =
    (runner: GitRunner, seen: (command: string) => void): GitRunner =>
    async (args, opts) => {
      calls.push({ args, cwd: opts.cwd });
      seen(String(args[0]));
      return (hook.current ? await hook.current(args, opts.cwd) : null) ?? runner(args, opts);
    };
  const git = recording(createLocalGit({ env }), () => {});
  const gate = createRepoGate({
    home,
    gh: gh.run,
    core,
    now: () => Date.now(),
    git,
    networkGit: (protocol) => recording(createGateGit(protocol, { env }), (command) => void sent.push(command)),
    target: world.target,
    forgetSeen: over.forgetSeen ?? (async () => {}),
  });
  return { gate, gh, git, calls, network: () => [...sent], hook };
}

// The write queue of a core, for a setup without one.
export function writeQueue(): Pick<Core, "enqueue"> {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue: <T,>(job: () => Promise<T>): Promise<T> => {
      const next = tail.then(job, job);
      tail = next.catch(() => undefined);
      return next;
    },
  };
}
