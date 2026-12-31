// A closed output pipe (`keyref run -- cmd | head -1`) ends the child and keyref, without a raw EPIPE error (D47).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/run";
import { removeDir } from "./helpers/remove-dir";

const repoRoot = join(import.meta.dir, "..");
const exe = process.execPath;
const EXIT_SIGPIPE = 141;

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "kr-pipe-"));
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !pidAlive(pid);
}

async function waitForFile(path: string, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (text !== "") return text;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("child did not start");
}

// Prints 200 characters every 5 ms and records its pid. `stubborn` ignores SIGTERM.
function spamScript(stubborn: boolean): string {
  const pidFile = join(work, "child.pid");
  const path = join(work, stubborn ? "stubborn.js" : "spam.js");
  writeFileSync(
    path,
    `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${stubborn ? 'process.on("SIGTERM", () => {});' : ""}
setInterval(() => { try { process.stdout.write("x".repeat(200) + "\\n"); } catch {} }, 5);`,
  );
  return path;
}

const childPid = (): Promise<number> => waitForFile(join(work, "child.pid"), 10_000).then(Number);

const keyrefEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  KEYREF_HOME: work,
});

async function closedReader(stubborn: boolean): Promise<{ code: number; stderr: string; pid: number }> {
  const proc = Bun.spawn([exe, "src/cli.ts", "run", "--", exe, spamScript(stubborn)], {
    cwd: repoRoot,
    env: keyrefEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const pid = await childPid();
    const reader = proc.stdout.getReader();
    await reader.read(); // like `head -1`: take the first chunk, then close the pipe
    await reader.cancel();
    const code = await Promise.race([
      proc.exited,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 15_000)),
    ]);
    return { code, stderr: await new Response(proc.stderr).text(), pid };
  } finally {
    proc.kill("SIGKILL");
  }
}

afterEach(() => removeDir(work)); // the killed child had this folder as its working directory

describe("closed output pipe", () => {
  test("keyref run ends, exits 141, shows no raw error, and the child is gone", async () => {
    const r = await closedReader(false);
    expect(r.code).toBe(EXIT_SIGPIPE);
    expect(r.stderr).not.toContain("EPIPE");
    expect(await waitDead(r.pid, 3000)).toBe(true);
  }, 30_000);

  test("a child that ignores SIGTERM is killed after a short grace", async () => {
    const r = await closedReader(true);
    expect(r.code).toBe(EXIT_SIGPIPE);
    expect(await waitDead(r.pid, 3000)).toBe(true);
  }, 30_000);

  test("a writer that fails with EPIPE ends the child and returns 141", async () => {
    let calls = 0;
    const brokenPipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const code = await runCommand(
      { argv: [exe, spamScript(false)], refs: [], cwd: work },
      {
        stdout: () => {
          calls += 1;
          throw brokenPipe;
        },
        stderr: () => {},
      },
    );
    expect(code).toBe(EXIT_SIGPIPE);
    expect(calls).toBe(1); // nothing is written after the pipe broke
    expect(await waitDead(Number(readFileSync(join(work, "child.pid"), "utf8")), 3000)).toBe(true);
  }, 30_000);

  test("any other write failure still ends the child, then reaches the caller", async () => {
    const failure = new Error("disk full");
    await expect(
      runCommand(
        { argv: [exe, spamScript(false)], refs: [], cwd: work },
        {
          stdout: () => {
            throw failure;
          },
          stderr: () => {},
        },
      ),
    ).rejects.toBe(failure);
    expect(await waitDead(Number(readFileSync(join(work, "child.pid"), "utf8")), 3000)).toBe(true);
  }, 30_000);
});
