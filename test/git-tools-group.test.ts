// D90: on macOS and Linux a git stopped at its limit is ended with its whole process group, which is the pid we
// started: SIGTERM first, SIGKILL for what is left after a short grace, and the call returns once the group is empty.
// A fake git (a shell script) stands in for children that ignore SIGTERM or outlive their parent.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunGit, mayKillGroup } from "../src/git-tools";
import { removeDir } from "./helpers/remove-dir";

const posixOnly = process.platform === "win32" ? test.skip : test;
// The fake git is a shell script: under load it can start later than 500 ms (D129), and a limit that ends it before it wrote its pid
// files leaves nothing to check. The limit is long enough for the script to be ready; the assertions below are not changed.
const LIMIT_MS = 3000;

// args: -C <folder> -c ... ; the folder holds `mode` and gets the pids the script starts.
const FAKE_GIT = `#!/bin/sh
cd "$2" || exit 9
echo $$ > parent.pid
case "$(cat mode)" in
ignore) (trap '' TERM; exec sleep 30) </dev/null >/dev/null 2>&1 & ;;
plain) sleep 30 </dev/null >/dev/null 2>&1 & ;;
normal) sleep 30 </dev/null >/dev/null 2>&1 & echo $! > child.pid; exit 0 ;;
esac
echo $! > child.pid
wait
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kr-group-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "git"), FAKE_GIT);
  chmodSync(join(dir, "bin", "git"), 0o755);
});
afterEach(async () => {
  // Only the processes this test's own script started, by the pids it saved (D88).
  for (const name of ["child.pid", "parent.pid"]) {
    const pid = savedPid(name);
    if (pid !== null && alive(pid)) process.kill(pid, "SIGKILL");
  }
  await removeDir(dir);
});

function savedPid(name: string): number | null {
  const path = join(dir, name);
  return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function runFake(mode: string): Promise<number> {
  writeFileSync(join(dir, "mode"), mode);
  const run = createRunGit({ env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` }, extraDirs: [], timeoutMs: LIMIT_MS });
  return (await run(["fetch"], { cwd: dir })).code;
}

describe("the process group of a git stopped at its limit (D90)", () => {
  test("a group is signalled only for a pid we started that is not reaped yet", () => {
    expect(mayKillGroup(4242, false)).toBe(true);
    for (const pid of [0, 1, -1, -4242, Number.NaN, 1.5, undefined]) expect(mayKillGroup(pid, false)).toBe(false);
    expect(mayKillGroup(4242, true)).toBe(false);
  });

  posixOnly("a child that ignores SIGTERM and outlives its parent is gone when the call returns", async () => {
    expect(await runFake("ignore")).toBe(124);
    const [parent, child] = [savedPid("parent.pid"), savedPid("child.pid")];
    expect(parent).not.toBeNull();
    expect(child).not.toBeNull();
    expect(alive(parent as number)).toBe(false);
    expect(alive(child as number)).toBe(false);
  });

  posixOnly("a child the parent does not pass SIGTERM on to is gone when the call returns", async () => {
    expect(await runFake("plain")).toBe(124);
    expect(alive(savedPid("parent.pid") as number)).toBe(false);
    expect(alive(savedPid("child.pid") as number)).toBe(false);
  });

  posixOnly("a git that ended by itself gets no signal, even if something of its own still runs", async () => {
    expect(await runFake("normal")).toBe(0);
    expect(alive(savedPid("child.pid") as number)).toBe(true); // left alone; afterEach ends it by its saved pid
  });
});
