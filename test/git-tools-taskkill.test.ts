// D94 N2 (security review final): on Windows taskkill /T /F goes only to our own pid while it is not reaped yet. A tool that ended
// by itself gets nothing, even when a child of it keeps stderr open past the limit, and the call still comes back in time.
// The taskkill runner is replaced so nothing is ended for real; the scripts are POSIX shell, the decision is the same.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunGh } from "../src/git-tools";
import { removeDir } from "./helpers/remove-dir";

const posixOnly = process.platform === "win32" ? test.skip : test;
const LIMIT_MS = 800;
let dir: string;
let calls: string[][];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kr-taskkill-"));
  calls = [];
});
afterEach(() => removeDir(dir));

function fakeGh(script: string): ReturnType<typeof createRunGh> {
  writeFileSync(join(dir, "gh"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const runTaskkill = async (argv: readonly string[]) => {
    calls.push([...argv]);
    return { code: 1, stdout: "", stderr: "" }; // "failed": our own still-running pid then gets the plain kill
  };
  return createRunGh({ env: { PATH: dir }, extraDirs: [], timeoutMs: LIMIT_MS, platform: "win32", runTaskkill });
}

posixOnly("a tool that ended by itself gets no taskkill, and a child holding stderr does not hold up the call", async () => {
  const run = fakeGh("(/bin/sleep 3) >&2 &\nexit 0");
  const started = Date.now();
  await run(["version"]);
  expect(calls).toEqual([]);
  expect(Date.now() - started).toBeLessThan(LIMIT_MS + 2_000);
});

posixOnly("a tool still running at the limit gets taskkill /T /F on its own pid", async () => {
  const run = fakeGh("exec /bin/sleep 3");
  expect((await run(["version"])).code).toBe(124);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.slice(1)).toEqual(["/PID", expect.stringMatching(/^[1-9][0-9]*$/), "/T", "/F"]);
});
