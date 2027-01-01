// The parts of scripts/ci-disk-query.ts that need no Windows (the real user is made only in CI; see .github/workflows/ci.yml).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AS_USER, askAsStandardUser, REMOVE_USER, type Run } from "../scripts/ci-disk-query";
import { sharesDrive } from "../src/backup-place";

const ANSWER = "C:=Disk #0, Partition #2\r\n";
const USERS = '"Mandatory","S-1-16-8192"\r\n"BUILTIN\\Users","Alias","S-1-5-32-545"';
type Call = { script: string; env: Record<string, string>; limitMs: number };

// What Windows PowerShell would say, by the script it is given.
function windows(calls: Call[], over: { groups?: string; code?: number; stdout?: string; fails?: boolean; stays?: boolean } = {}): Run {
  return async (script, env, limitMs) => {
    calls.push({ script, env, limitMs });
    if (script === REMOVE_USER) return { code: over.stays ? 1 : 0, stdout: "", stderr: "" };
    if (over.fails) return { code: 1, stdout: "", stderr: "New-LocalUser : no" };
    const done = { code: 0, stderr: "", ms: 900 };
    return { code: 0, stderr: "", stdout: JSON.stringify({ groups: { ...done, stdout: over.groups ?? USERS }, asked: { ...done, code: over.code ?? 0, stdout: over.stdout ?? ANSWER } }) };
  };
}

test("asks exactly what the app asks, with the same program and arguments", async () => {
  const asked: (readonly string[])[] = [];
  await sharesDrive({ dir: "D:\\x", home: "C:\\y", platform: "win32", deviceOf: async (path) => BigInt(path.charCodeAt(0)), run: async (tool, args) => (asked.push([tool, ...args]), { code: 1, stdout: "", stderr: "" }) });
  const calls: Call[] = [];
  expect(await askAsStandardUser(windows(calls), "C:")).toMatchObject({ ms: 900 });
  const { KEYREF_EXE: exe, KEYREF_ARGS: line } = calls[0]!.env;
  const [tool, ...args] = asked[0]!;
  expect(exe).toEndWith(`${tool}.exe`);
  expect(line).toBe(args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" "));
});
test("the user is removed after an answer, after an error, and it is an error when it stays", async () => {
  for (const over of [{}, { fails: true }, { code: 1 }, { groups: `${USERS}\r\n"S-1-5-32-544"` }]) {
    const calls: Call[] = [];
    await askAsStandardUser(windows(calls, over), "C:").catch(() => {});
    expect(calls.map((c) => c.script)).toEqual([AS_USER, REMOVE_USER]);
    expect(calls[1]!.env.KEYREF_USER).toBe(calls[0]!.env.KEYREF_USER!);
    expect(calls[0]!.env.KEYREF_USER).toMatch(/^krci-[0-9a-f]{8}$/); // Windows takes 20 characters
  }
  await expect(askAsStandardUser(windows([], { stays: true }), "C:")).rejects.toThrow("not removed");
});
test("no answer, an administrator, or a user that is in no group of users is an error", async () => {
  await expect(askAsStandardUser(windows([], { fails: true }), "C:")).rejects.toThrow("New-LocalUser");
  await expect(askAsStandardUser(windows([], { code: 1, stdout: "" }), "C:")).rejects.toThrow("no answer");
  await expect(askAsStandardUser(windows([], { stdout: "D:=Disk #1, Partition #0" }), "C:")).rejects.toThrow("no answer");
  await expect(askAsStandardUser(windows([], { groups: `${USERS}\r\n"S-1-5-32-544"` }), "C:")).rejects.toThrow("administrator");
  await expect(askAsStandardUser(windows([], { groups: "" }), "C:")).rejects.toThrow("administrator");
});
test("all of it ends within 30 seconds", async () => {
  const calls: Call[] = [];
  await askAsStandardUser(windows(calls), "C:");
  expect(calls.reduce((sum, c) => sum + c.limitMs, 0)).toBeLessThan(30_000);
});
test("the password is random, is made where it is used, and is never printed or handed over", () => {
  expect(AS_USER).toContain("RNGCryptoServiceProvider");
  expect(AS_USER.match(/ToBase64String/g)).toHaveLength(1);
  expect(AS_USER).toMatch(/^\$word = ConvertTo-SecureString \(\[Convert\]::ToBase64String\(\$bytes\)[^;\n]*-AsPlainText -Force$/m); // never in a variable as text
  expect(AS_USER.match(/\$word\b/g)).toHaveLength(3); // made, given to the new user, given to the program it starts
  expect(AS_USER).not.toMatch(/Write-|net user|BSTR/);
  expect(AS_USER + REMOVE_USER).not.toContain('"'); // both go as one argument
});
test("ci.yml runs it in the check job only, behind the guard", () => {
  const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
  const check = workflow.slice(workflow.indexOf("  check:"), workflow.indexOf("  test:"));
  expect(check).toContain("run: bun scripts/ci-disk-query.ts");
  expect(workflow.split("ci-disk-query.ts")).toHaveLength(2);
  const main = readFileSync(join(import.meta.dir, "..", "scripts", "ci-disk-query.ts"), "utf8").split("if (import.meta.main) {")[1]!;
  expect(main.trim()).toStartWith("assertCi(process.env);");
});
