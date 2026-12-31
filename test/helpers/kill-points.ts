// D119 (shared by test/sync-kill-points*.test.ts): a sync run that dies at any step loses no value, whatever the timing. Each step of one run that changes
// something (a git command that writes, a file created, renamed or removed) is a kill point: the run is frozen there
// for good, as SIGKILL leaves it, and a new run object stands for the next process. A git that was running when its
// process died still finishes (git runs in its own process group, D90): that one ends at a chosen git command of the
// next run instead (seeds 42403 and 32556 of the verification lost values that way). Between the runs the person writes, edits
// or deletes; a run may also die twice in a row. Then both devices run until they agree, and every value is there.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createRunGit, type GitRunner } from "../../src/git-tools";
import { readAll, recordId, writeRecord } from "../../src/store";
import { createSync, stateFile } from "../../src/sync";
import type { Secret, SyncState } from "../../src/types";
import { removeDir } from "./remove-dir";
import { makeWorld, openGate, REPO, REF_A, REF_B, REF_C, type World } from "./sync-world";

const REF_D = "keyref://svc/key-d?mcp=keyref";
const WRITING_GIT = new Set(["add", "rm", "commit", "merge", "reset", "update-ref", "read-tree", "push", "fetch", "checkout"]);
const WINDOWS = process.platform === "win32";
// On Windows CI each kill file has a machine of its own (D177), so it takes every core; on a Mac other tests run beside it.
const WORKERS = Math.max(2, Math.min(8, WINDOWS ? availableParallelism() : Math.floor(availableParallelism() / 2)));
const MAX_LANDING = 40; // more git commands than one run makes: the cases past its end are skipped
const NEVER = new Promise<never>(() => {});
const ACTIONS = ["none", "write", "edit", "delete"] as const;

type Op = () => Promise<unknown>;
type Step = (label: string, op: Op, writes: boolean) => Promise<unknown>;
type Kill = { at: number; orphan: boolean }; // frozen before the at-th writing step; orphan: that git still runs, later
type Run = { outcome: "done" | "killed"; steps: string[]; orphan: Op | null; state: SyncState | null; gits: number };
type Action = (typeof ACTIONS)[number];
type Book = { all: Set<string>; dropped: Set<string>; deletedOnHead: boolean };
type Case = { name: string; first: Kill; action: Action; second?: Kill; land?: number; group: string; n: number };

let world: World;
let base: string;
let cases: string;
const REUSED_PID = process.ppid; // the number of the process that ended belongs to a living program now, as Windows does soon
let serial = 0;
const hooks = new Map<string, Step>(); // case folder -> the step hook of the run going on in it
const spies: { mockRestore(): void }[] = [];

// File steps count for the run of the case folder the path is in; every other call passes untouched.
function spyFiles(): void {
  const route = (path: unknown): Step | undefined => {
    for (const [root, step] of hooks) if (String(path).startsWith(root + sep)) return step;
    return undefined;
  };
  const wrap = (name: "rename" | "unlink" | "rm" | "mkdir" | "open", writes: (args: unknown[]) => boolean): void => {
    const real = fsp[name] as (...args: unknown[]) => Promise<unknown>;
    const target = (args: unknown[]): unknown => args[name === "rename" ? 1 : 0];
    const spy = spyOn(fsp, name).mockImplementation(((...args: unknown[]) => {
      const step = route(target(args));
      if (step === undefined || !writes(args)) return real(...args);
      return step(`${name} ${String(target(args)).split(sep).slice(-2).join("/")}`, () => real(...args), true);
    }) as never);
    spies.push(spy);
  };
  for (const name of ["rename", "unlink", "rm", "mkdir"] as const) wrap(name, () => true);
  wrap("open", (args) => /[wa]/.test(String(args[1] ?? "r")));
}

const gitIn = (root: string): GitRunner => createRunGit({ env: { HOME: join(root, "home"), PATH: process.env.PATH } });
const vault = (root: string, dev: string): string => join(root, dev, "vault");
const recordPath = (ref: string): string => `records/${recordId(ref, world.keys)}.json`;

async function gitText(root: string, dev: string, ...args: string[]): Promise<string> {
  return (await gitIn(root)(args, { cwd: vault(root, dev) })).stdout;
}

// One process: a new sync object on the device folder. `kill` freezes it at a step; `land` runs a git left over from
// the run before just ahead of this run's land.at-th git command, or after the run when it makes fewer.
async function run(root: string, dev: string, kill: Kill | null = null, land: { at: number; op: Op } | null = null): Promise<Run> {
  const raw = gitIn(root);
  const out: Run = { outcome: "done", steps: [], orphan: null, state: null, gits: 0 };
  let writes = 0;
  let frozen = false;
  let landed = false;
  let stop!: () => void;
  const stopped = new Promise<"killed">((resolve) => (stop = () => resolve("killed")));
  const step: Step = async (label, op, writing) => {
    if (frozen) return NEVER;
    if (writing) {
      out.steps.push(label);
      if (kill !== null && ++writes === kill.at) {
        frozen = true;
        hooks.delete(root);
        if (kill.orphan && label.startsWith("git ")) out.orphan = op;
        stop();
        return NEVER;
      }
    }
    return op();
  };
  const landNow = async (): Promise<void> => {
    if (land === null || landed) return;
    landed = true;
    await land.op();
  };
  let tail: Promise<unknown> = Promise.resolve();
  const git: GitRunner = async (args, opts) => {
    if (land !== null && ++out.gits === land.at) await landNow();
    return step(`git ${args[0]}`, () => raw(args, opts), WRITING_GIT.has(args[0] ?? "")) as ReturnType<GitRunner>;
  };
  const sync = createSync({
    vaultDir: vault(root, dev),
    git,
    gate: openGate(git),
    core: {
      enqueue: <T,>(job: () => Promise<T>): Promise<T> => {
        const next = tail.then(job, job);
        tail = next.catch(() => undefined);
        return next;
      },
    },
    keys: () => world.keys,
    ...stateFile(join(root, `${dev}-state`)),
    now: () => Date.now(),
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  hooks.set(root, step);
  out.outcome = await Promise.race([sync.syncNow().then((s) => ((out.state = s), "done" as const)), stopped]);
  if (hooks.get(root) === step) hooks.delete(root);
  if (out.outcome === "done") await landNow();
  else hideTemps(root, dev);
  return out;
}

// A temporary file of a frozen run carries this test's pid; the next process sees the pid of a process that is gone, or of the program that has it now.
function hideTemps(root: string, dev: string): void {
  for (const dir of [vault(root, dev), join(vault(root, dev), "records"), join(root, `${dev}-state`)]) {
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      if (name.startsWith(`.keyref-${process.pid}-`)) renameSync(join(dir, name), join(dir, name.replace(`-${process.pid}-`, `-${REUSED_PID}-`)));
    }
  }
}

async function secrets(root: string, dev: string): Promise<Map<string, Secret>> {
  return new Map((await readAll(vault(root, dev), world.keys)).secrets.map((s) => [s.ref, s]));
}

async function put(root: string, dev: string, ref: string, value: string, at: string, book: Book): Promise<void> {
  const cur = (await secrets(root, dev)).get(ref);
  if (cur) book.dropped.add(cur.value); // overwritten on purpose; its conflicts stay in the record
  book.all.add(value);
  const next: Secret =
    cur && !cur.deleted
      ? { ...cur, value, updatedAt: at, deviceId: dev }
      : { ref, value, envName: null, service: "svc", description: "", exposed: false, deleted: false, createdAt: at, updatedAt: at, deviceId: dev, conflicts: [] };
  await writeRecord(vault(root, dev), next, world.keys);
}

// What the person does on device a between the runs.
async function act(root: string, action: Action, book: Book): Promise<void> {
  const at = "2026-12-25T01:00:00.000Z";
  if (action === "write") await put(root, "a", REF_D, "FAKE-u-new", at, book);
  if (action === "edit") await put(root, "a", REF_A, "FAKE-u-edit", at, book);
  if (action !== "delete") return;
  const cur = (await secrets(root, "a")).get(REF_A) as Secret;
  const seen = [cur.value, ...cur.conflicts.map((c) => c.value)];
  for (const v of seen) book.dropped.add(v);
  // A delete of the record as HEAD holds it, with b's value in it, must stay a delete (D110). A delete of a merge
  // result that was on disk but not yet committed may come back: the next merge reads it against the old base.
  const onHead = (await gitText(root, "a", "ls-tree", "HEAD", "--", recordPath(REF_A))).split(/\s/)[2] ?? "";
  const onDisk = (await gitText(root, "a", "hash-object", "--", recordPath(REF_A))).trim();
  book.deletedOnHead = onHead === onDisk && seen.includes("FAKE-b1");
  await writeRecord(vault(root, "a"), { ...cur, deleted: true, updatedAt: at, deviceId: "a" }, world.keys);
}

// Runs a and b in turn until both are synced on the remote head, then checks what each device holds.
async function settle(root: string, book: Book): Promise<string[]> {
  const fails: string[] = [];
  let last: SyncState[] = [];
  for (let i = 0; i < 4; i++) {
    last = [(await run(root, "a")).state as SyncState, (await run(root, "b")).state as SyncState];
    const remote = (await gitText(root, "a", "ls-remote", "origin", "refs/heads/vault")).split(/\s/)[0];
    const heads = [(await gitText(root, "a", "rev-parse", "HEAD")).trim(), (await gitText(root, "b", "rev-parse", "HEAD")).trim()];
    if (last.every((s) => s.status === "synced") && heads.every((h) => h === remote)) break;
  }
  if (!last.every((s) => s.status === "synced" && s.problem === null)) fails.push(`not settled: ${JSON.stringify(last.map((s) => [s.status, s.problem]))}`);
  for (const dev of ["a", "b"]) {
    const held = await secrets(root, dev);
    const live = new Set<string>();
    for (const s of held.values()) if (!s.deleted) for (const v of [s.value, ...s.conflicts.map((c) => c.value)]) live.add(v);
    const lost = [...book.all].filter((v) => !book.dropped.has(v) && !live.has(v));
    if (lost.length > 0) fails.push(`${dev} lost ${lost.join(",")}`);
    if (book.deletedOnHead && held.get(REF_A)?.deleted !== true) fails.push(`${dev}: a delete came back`);
    if (existsSync(join(vault(root, dev), ".git", "MERGE_HEAD"))) fails.push(`${dev}: merge left open`);
    const kept = join(root, dev, "sync-kept");
    if (existsSync(kept) && readdirSync(kept).length > 0) fails.push(`${dev}: kept copies left`);
    const stray = readdirSync(join(vault(root, dev), "records")).filter((n) => !/^[0-9a-f]{64}\.json$/.test(n));
    if (stray.length > 0) fails.push(`${dev}: stray files ${stray.join(",")}`);
    if ((await gitText(root, dev, "status", "--porcelain")).trim() !== "") fails.push(`${dev}: folder differs from HEAD`);
  }
  return fails;
}

const BOOK = (): Book => ({ all: new Set(["FAKE-v0", "FAKE-b1", "FAKE-c1", "FAKE-a1", "FAKE-x1"]), dropped: new Set(["FAKE-v0"]), deletedOnHead: false });

// A copy of the starting point: a has edited REF_A and added REF_B; b has edited REF_A, added REF_C and pushed.
async function fresh(): Promise<string> {
  const root = join(cases, String(++serial));
  cpSync(base, root, { recursive: true });
  for (const dev of ["a", "b"]) await gitIn(root)(["config", "remote.origin.url", join(root, `${REPO}.git`)], { cwd: vault(root, dev) });
  return root;
}

// What went wrong in one case; null when the case does not exist (a kill or landing point past the end of the run).
async function check(c: Case): Promise<string[] | null> {
  const root = await fresh();
  try {
    const book = BOOK();
    const first = await run(root, "a", c.first);
    if (first.outcome !== "killed") return null;
    await act(root, c.action, book);
    if (c.second !== undefined && (await run(root, "a", c.second)).outcome !== "killed") return null;
    const orphan = first.orphan;
    if (orphan !== null && (await run(root, "a", null, { at: c.land ?? 1, op: orphan })).gits + 1 < (c.land ?? 1)) return null;
    return (await settle(root, book)).map((f) => `${c.name}: ${f}`);
  } finally {
    await removeDir(root).catch(() => {});
  }
}

async function pool(list: Case[]): Promise<{ fails: string[]; ran: number }> {
  const fails: string[] = [];
  let ran = 0;
  let next = 0;
  const end = new Map<string, number>(); // the first n of a group past the end of the run: later ones are past it too
  const worker = async (): Promise<void> => {
    while (next < list.length) {
      const c = list[next++] as Case;
      if (c.n > (end.get(c.group) ?? Number.POSITIVE_INFINITY)) continue;
      const got = await check(c);
      if (got === null) {
        end.set(c.group, Math.min(c.n, end.get(c.group) ?? c.n));
        continue;
      }
      ran++;
      fails.push(...got);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  return { fails, ran };
}

export type KillPointsPart = "before" | "orphan" | "twice";

// The cases are split over several test files (check:mac runs them side by side, D123): each file runs the same run without a kill
// (it gives the list of steps) and its own part of the cases (a kind of case, for some of the actions between the runs), with its
// own world and its own file spies. Together the files hold every case of the one file this was.
export function registerKillPoints(which: readonly KillPointsPart[], actions: readonly Action[] = ACTIONS): void {
  // in the function, not at the top of the module: the module runs once for a process, and every test file needs the limit
  // about two thousand cases of real git runs, side by side; Windows git is slower, and its job ends at 30 minutes
  setDefaultTimeout(WINDOWS ? 1_500_000 : 600_000);
  beforeAll(async () => {
    world = await makeWorld();
    await world.device("a");
    await world.device("b");
    base = world.root;
    cases = join(tmpdir(), `kr-kill-${process.pid}`);
    mkdirSync(cases, { recursive: true });
    for (const dev of ["a", "b"]) mkdirSync(join(base, `${dev}-state`), { recursive: true });
    spyFiles();
    const book = BOOK();
    await put(base, "a", REF_A, "FAKE-v0", "2026-12-25T00:00:01.000Z", book);
    await run(base, "a");
    await run(base, "b");
    await put(base, "b", REF_A, "FAKE-b1", "2026-12-25T00:00:02.000Z", book);
    await put(base, "b", REF_C, "FAKE-c1", "2026-12-25T00:00:03.000Z", book);
    expect((await run(base, "b")).state).toMatchObject({ status: "synced", problem: null });
    await put(base, "a", REF_A, "FAKE-a1", "2026-12-25T00:00:04.000Z", book);
    await put(base, "a", REF_B, "FAKE-x1", "2026-12-25T00:00:05.000Z", book);
  });

  afterAll(async () => {
    for (const spy of spies) spy.mockRestore();
    hooks.clear();
    await removeDir(cases).catch(() => {});
    await world?.dispose();
  });

  describe("a run killed at any step loses no value (D119)", () => {
    let steps: string[] = [];

    test("without a kill the run merges and pushes, and every value arrives everywhere", async () => {
      const root = await fresh();
      const plain = await run(root, "a");
      steps = plain.steps;
      expect(plain.state).toMatchObject({ status: "synced", problem: null });
      expect(await settle(root, BOOK())).toEqual([]);
      await removeDir(root);
    });

    if (which.includes("before")) test("killed before each writing step, then the person writes, edits or deletes", async () => {
      const list: Case[] = [];
      for (let at = 1; at <= steps.length; at++) for (const action of ACTIONS) list.push({ name: `kill@${at}(${steps[at - 1]}) ${action}`, first: { at, orphan: false }, action, group: "", n: 0 });
      const { fails, ran } = await pool(list);
      expect(ran).toBe(list.length);
      expect(fails.slice(0, 30)).toEqual([]);
    });

    if (which.includes("orphan")) test("a git still running when its process died ends at each git command of the next run", async () => {
      const list: Case[] = [];
      steps.forEach((label, i) => {
        if (!label.startsWith("git ")) return;
        for (const action of actions) {
          for (let land = 1; land <= MAX_LANDING; land++) list.push({ name: `orphan@${i + 1}(${label}) lands@${land} ${action}`, first: { at: i + 1, orphan: true }, action, land, group: `${i} ${action}`, n: land });
        }
      });
      const { fails, ran } = await pool(list);
      expect(ran).toBeGreaterThan(0);
      expect(fails.slice(0, 30)).toEqual([]);
    });

    if (which.includes("twice")) test("killed twice in a row: the second run dies at each of its writing steps", async () => {
      const list: Case[] = [];
      for (let at = 1; at <= steps.length; at++) {
        for (const action of (["none", "edit"] as const).filter((a) => actions.includes(a))) {
          for (let at2 = 1; at2 <= MAX_LANDING; at2++) list.push({ name: `kill@${at}(${steps[at - 1]}) ${action} kill2@${at2}`, first: { at, orphan: false }, action, second: { at: at2, orphan: false }, group: `${at} ${action}`, n: at2 });
        }
      }
      const { fails, ran } = await pool(list);
      expect(ran).toBeGreaterThan(0);
      expect(fails.slice(0, 30)).toEqual([]);
    });
  });
}
