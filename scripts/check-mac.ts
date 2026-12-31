// `bun run check:mac` (D112, D114): the check a developer runs on a Mac before a push, since CI runs on Windows only.
// The typecheck, the compiled-exe check and the test groups (scripts/check-mac-plan.ts) run at the same time, at most as many as
// the machine has cores. Each one prints how it ended; any failure makes the whole run end with exit code 1, and the full output
// of what failed is printed and kept in a folder whose path is printed.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { WEB_PORT } from "../src/protocol";
import { webPortBusy } from "../test/helpers/web-port";
import { EXE_CHECK_COMMANDS, TYPECHECK_COMMAND, newBuildLeftovers, parallelLimit, planFor, testGroupCommand } from "./check-mac-plan";

const ROOT = join(import.meta.dir, "..");
// Many test files start programs and git, and each test has a 30 s limit: more processes than this make a slow machine miss one.
const PARALLEL_CEILING = 6;

export interface Counts {
  readonly pass: number;
  readonly skip: number;
  readonly fail: number;
}

export interface TaskResult {
  readonly name: string;
  readonly ok: boolean;
  readonly seconds: number;
  readonly output: string;
  readonly counts: Counts | null;
  readonly note: string;
}

// The summary lines of `bun test`: " 1422 pass", " 12 skip", " 0 fail". Null when there are none (the run did not get that far).
export function countsOf(output: string): Counts | null {
  const read = (word: string): number | null => {
    const m = output.match(new RegExp(`^\\s*(\\d+) ${word}\\s*$`, "m"));
    return m === null ? null : Number(m[1]);
  };
  const [pass, fail] = [read("pass"), read("fail")];
  return pass === null || fail === null ? null : { pass, skip: read("skip") ?? 0, fail };
}

export function totalOf(results: readonly TaskResult[]): Counts {
  return results.reduce((sum, r) => (r.counts === null ? sum : { pass: sum.pass + r.counts.pass, skip: sum.skip + r.counts.skip, fail: sum.fail + r.counts.fail }), { pass: 0, skip: 0, fail: 0 });
}

const children = new Set<Bun.Subprocess>();

// Only a process this script started is ever ended, by the handle it got when it started it (D88).
function endChildren(): void {
  for (const child of children) child.kill();
}

async function runCommand(cmd: readonly string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([...cmd], { cwd: ROOT, env: { ...process.env, ...extraEnv }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    return { code: 127, output: `could not start ${cmd.join(" ")}: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  children.add(child);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  children.delete(child);
  return { code, output: `$ ${cmd.join(" ")}\n${out}${err}` };
}

async function timed(name: string, work: () => Promise<{ ok: boolean; output: string; note?: string }>): Promise<TaskResult> {
  const start = Date.now();
  const done = await work();
  const output = done.output;
  return { name, ok: done.ok, seconds: (Date.now() - start) / 1000, output, counts: countsOf(output), note: done.note ?? "" };
}

const typecheck = (): Promise<TaskResult> =>
  timed("typecheck", async () => {
    const r = await runCommand(TYPECHECK_COMMAND);
    return { ok: r.code === 0, output: r.output };
  });

const exeCheck = (): Promise<TaskResult> =>
  timed("exe", async () => {
    const before = readdirSync(ROOT);
    let output = "";
    try {
      for (const cmd of EXE_CHECK_COMMANDS) {
        const r = await runCommand(cmd);
        output += r.output;
        if (r.code !== 0) return { ok: false, output, note: `exit ${r.code}` };
      }
      return { ok: true, output };
    } finally {
      for (const name of newBuildLeftovers(before, readdirSync(ROOT))) rmSync(join(ROOT, name), { force: true }); // made by this build
    }
  });

const testGroup = (name: string, files: readonly string[]): Promise<TaskResult> =>
  timed(`tests ${name}`, async () => {
    // CI is set so that a test that needs the web port FAILS when another program holds it, instead of showing up as skipped (D114)
    const r = await runCommand(testGroupCommand(process.execPath, files), { CI: "1" });
    const counts = countsOf(r.output);
    // a run that ended 0 but printed no counts did not run the tests
    return { ok: r.code === 0 && counts !== null && counts.fail === 0, output: r.output, note: `${files.length} files` };
  });

function line(r: TaskResult): string {
  const counts = r.counts === null ? "" : `${r.counts.pass} pass, ${r.counts.skip} skip, ${r.counts.fail} fail, `;
  const note = r.note === "" ? "" : `${r.note}, `;
  return `${r.ok ? "ok  " : "FAIL"} ${r.name.padEnd(14)} ${counts}${note}${r.seconds.toFixed(1)} s`;
}

// One line for each task, the total, and the exit code: 1 when any task failed.
export function summarize(results: readonly TaskResult[], seconds: number): { code: number; lines: string[]; failed: TaskResult[] } {
  const total = totalOf(results);
  const failed = results.filter((r) => !r.ok);
  const lines = [...results.map(line), `total tests: ${total.pass} pass, ${total.skip} skip, ${total.fail} fail, ${seconds.toFixed(1)} s`];
  return { code: failed.length === 0 ? 0 : 1, lines, failed };
}

// Who listens on the port, for the message (read only; nothing is ended). Empty when `lsof` is not there.
async function holderOfThePort(): Promise<string> {
  const r = await runCommand(["lsof", "-nP", `-iTCP:${WEB_PORT}`, "-sTCP:LISTEN"]);
  return r.code === 0 ? r.output.split("\n").slice(1, 4).join("\n") : "";
}

export async function main(): Promise<number> {
  // D146 (in place of D114's stop): with the port taken, the tests that need it run the program from a copy of the source with
  // another port, so none is skipped. The check says who holds the port and never ends that program.
  if (await webPortBusy()) {
    console.log(`check:mac: port ${WEB_PORT} is in use; the tests that need it run from a copy of the source with another port (D146).\n${await holderOfThePort()}\nThis check never ends a program it did not start.`);
  }
  const parallel = parallelLimit(availableParallelism(), PARALLEL_CEILING, process.env.KEYREF_CHECK_PARALLEL);
  const { groups, shared } = planFor(ROOT, parallel);
  console.log(`check:mac: ${groups.length} test groups, the typecheck and the exe check at the same time (${parallel} at most, ${availableParallelism()} cores)`);
  console.log(`  shared group (one after the other, ${shared.size} files use the web port, a daemon, dist or a fixed folder)`);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (endChildren(), process.exit(130)));

  const start = Date.now();
  const results = await Promise.all([typecheck(), exeCheck(), ...groups.map((g) => testGroup(g.name, g.files))]);
  const { code, lines, failed } = summarize(results, (Date.now() - start) / 1000);
  for (const l of lines) console.log(l);
  if (code === 0) return 0;
  const logs = mkdtempSync(join(tmpdir(), "keyref-check-mac-"));
  for (const r of failed) {
    const file = join(logs, `${r.name.replaceAll(/[^\w-]+/g, "-")}.log`);
    writeFileSync(file, r.output);
    console.error(`\n===== ${r.name} failed, full output kept in ${file} =====\n${r.output}`);
  }
  console.error(`\ncheck:mac FAILED: ${failed.map((r) => r.name).join(", ")}; outputs are in ${logs}`);
  return code;
}

if (import.meta.main) process.exit(await main());
