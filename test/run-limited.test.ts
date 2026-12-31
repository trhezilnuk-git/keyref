// scripts/run-limited.ts: a command that ends, hangs, or ends while a child keeps its output open (D84).
import { expect, test } from "bun:test";
import { runLimited } from "../scripts/run-limited";

const env = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined));
const posix = process.platform !== "win32";

test("a command that ends gives its exit code and its output, stdout and stderr", async () => {
  const res = await runLimited(["bun", "-e", "console.log('out'); console.error('err'); process.exit(3)"], env, 20_000);
  expect(res.timedOut).toBe(false);
  expect(res.code).toBe(3);
  expect(res.out).toContain("out");
  expect(res.out).toContain("err");
  expect(res.exitedAtMs).not.toBeNull();
  expect(res.eofAtMs).not.toBeNull();
});

test("a command that never ends is stopped at the limit", async () => {
  const res = await runLimited(["bun", "-e", "setTimeout(() => {}, 60000)"], env, 1500);
  expect(res.timedOut).toBe(true);
  expect(res.code).toBeNull();
  expect(res.exitedAtMs).toBeNull();
  expect(res.elapsedMs).toBeLessThan(10_000);
});

test.skipIf(!posix)("a command that ends while a child holds its output open stops at the limit, and says it had ended", async () => {
  const started = Date.now();
  const res = await runLimited(["sh", "-c", "echo hi; sleep 6 &"], env, 1500); // the background sleep keeps the pipe open for 6 s
  expect(res.timedOut).toBe(true);
  expect(res.exitedAtMs).not.toBeNull(); // the shell itself is gone
  expect(res.eofAtMs).toBeNull(); // but the output never closed
  expect(res.out).toContain("hi");
  expect(Date.now() - started).toBeLessThan(5500); // the read did not wait for the sleep
});
