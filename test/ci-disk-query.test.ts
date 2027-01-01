// The parts of scripts/ci-disk-query.ts that need no Windows (the real user is made only in CI; see .github/workflows/ci.yml).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AS_USER, askAsStandardUser, REMOVE_USER, type Run } from "../scripts/ci-disk-query";
import { DRIVE_TIMEOUT_MS, sharesDrive } from "../src/backup-place";

const ANSWER = "C:=Disk #0, Partition #2\r\n";
const USERS = '"Mandatory","S-1-16-8192"\r\n"BUILTIN\\Users","Alias","S-1-5-32-545"';
type Call = { script: string; env: Record<string, string>; limitMs: number };
type Over = { groups?: string; code?: number; stdout?: string; ms?: number[]; stopsAfter?: string; fails?: boolean; stays?: boolean };

// What Windows PowerShell would say, by the script it is given: one line for each step that ended.
function windows(calls: Call[], over: Over = {}): Run {
  return async (script, env, limitMs) => {
    calls.push({ script, env, limitMs });
    if (script === REMOVE_USER) return { code: over.stays ? 1 : 0, out: "", timedOut: false };
    if (over.fails) return { code: 1, out: "New-LocalUser : no", timedOut: false };
    const steps = [{ name: "user", code: 0, ms: 300, stdout: "", stderr: "" }];
    let question = 0;
    for (const { name } of JSON.parse(env.KEYREF_STEPS!) as { name: string }[]) {
      const isQuery = name.startsWith("query");
      steps.push({ name, code: isQuery ? (over.code ?? 0) : 0, ms: isQuery ? (over.ms?.[question++] ?? 900) : 400, stdout: isQuery ? (over.stdout ?? ANSWER) : name === "login" ? (over.groups ?? USERS) : "", stderr: "" });
    }
    const until = over.stopsAfter ? steps.findIndex((s) => s.name === over.stopsAfter) + 1 : steps.length;
    return { code: over.stopsAfter ? null : 0, out: steps.slice(0, until).map((s) => `${JSON.stringify(s)}\r\n`).join(""), timedOut: over.stopsAfter !== undefined };
  };
}
const ask = (over: Over = {}, calls: Call[] = [], lines: string[] = []): ReturnType<typeof askAsStandardUser> => askAsStandardUser(windows(calls, over), "C:", (line) => void lines.push(line));

test("asks exactly what the app asks, with the same program and arguments", async () => {
  const asked: (readonly string[])[] = [];
  await sharesDrive({ dir: "C:\\x", home: "C:\\y", platform: "win32", deviceOf: async (path) => BigInt(path.charCodeAt(3)), run: async (tool, args) => (asked.push([tool, ...args]), { code: 1, stdout: "", stderr: "" }) });
  const calls: Call[] = [];
  await ask({}, calls);
  const [tool, ...args] = asked[0]!;
  const queries = (JSON.parse(calls[0]!.env.KEYREF_STEPS!) as { name: string; exe: string; line: string }[]).filter((s) => s.name.startsWith("query"));
  expect(queries).toHaveLength(2); // the first start on a computer is the slow one
  for (const { exe, line } of queries) {
    expect(exe).toEndWith(`${tool}.exe`);
    expect(line).toBe(args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" "));
  }
});
test("the time of every step is printed, also when one of them never ends", async () => {
  const lines: string[] = [];
  await ask({ ms: [6100, 1200] }, [], lines);
  const said = lines.join("\n");
  for (const words of ["user: 300 ms", "login: 400 ms", "empty-start: 400 ms", "query-1: 6100 ms", "query-2: 1200 ms"]) expect(said).toContain(words);
  const cut: string[] = [];
  await expect(ask({ stopsAfter: "login" }, [], cut)).rejects.toThrow("after login");
  expect(cut.join("\n")).toContain("login: 400 ms");
});
test("only an answer within the limit of the app counts", async () => {
  expect(await ask({ ms: [DRIVE_TIMEOUT_MS + 1, DRIVE_TIMEOUT_MS] })).toEqual([DRIVE_TIMEOUT_MS + 1, DRIVE_TIMEOUT_MS]);
  await expect(ask({ ms: [DRIVE_TIMEOUT_MS + 1, DRIVE_TIMEOUT_MS + 1] })).rejects.toThrow(`within ${DRIVE_TIMEOUT_MS} ms`);
});
test("the user is removed after an answer, after an error, and it is an error when it stays", async () => {
  for (const over of [{}, { fails: true }, { code: 1 }, { stopsAfter: "user" }, { groups: `${USERS}\r\n"S-1-5-32-544"` }]) {
    const calls: Call[] = [];
    await ask(over, calls).catch(() => {});
    expect(calls.map((c) => c.script)).toEqual([AS_USER, REMOVE_USER]);
    expect(calls[1]!.env.KEYREF_USER).toBe(calls[0]!.env.KEYREF_USER!);
    expect(calls[0]!.env.KEYREF_USER).toMatch(/^krci-[0-9a-f]{8}$/); // Windows takes 20 characters
  }
  await expect(ask({ stays: true })).rejects.toThrow("not removed");
});
test("no answer, an administrator, or a user that is in no group of users is an error", async () => {
  await expect(ask({ fails: true })).rejects.toThrow("New-LocalUser");
  await expect(ask({ code: 1, stdout: "" })).rejects.toThrow("no answer");
  await expect(ask({ stdout: "D:=Disk #1, Partition #0" })).rejects.toThrow("no answer");
  await expect(ask({ groups: `${USERS}\r\n"S-1-5-32-544"` })).rejects.toThrow("administrator");
  await expect(ask({ groups: "" })).rejects.toThrow("administrator");
});
test("the steps have limits of their own, which fit in the limit of the run and of the CI step", async () => {
  const calls: Call[] = [];
  await ask({}, calls);
  const steps = JSON.parse(calls[0]!.env.KEYREF_STEPS!) as { name: string; limitMs: number }[];
  expect(steps.find((s) => s.name === "login")!.limitMs).toBe(180_000);
  expect(steps.reduce((sum, s) => sum + s.limitMs, 0)).toBeLessThan(calls[0]!.limitMs);
  const minutes = Number(/timeout-minutes: (\d+).*\n +run: bun scripts\/ci-disk-query\.ts/.exec(workflow)![1]);
  expect(calls.reduce((sum, c) => sum + c.limitMs, 0)).toBeLessThan(minutes * 60_000);
});
test("the password is random, is made where it is used, and is never printed or handed over", () => {
  expect(AS_USER).toContain("RNGCryptoServiceProvider");
  expect(AS_USER.match(/ToBase64String/g)).toHaveLength(1);
  expect(AS_USER).toMatch(/^\$word = ConvertTo-SecureString \(\[Convert\]::ToBase64String\(\$bytes\)[^;\n]*-AsPlainText -Force$/m); // never in a variable as text
  expect(AS_USER.match(/\$word\b/g)).toHaveLength(3); // made, given to the new user, given to the program it starts
  expect(AS_USER).not.toMatch(/Write-|net user|BSTR/);
  expect(AS_USER + REMOVE_USER).not.toContain('"'); // both go as one argument
});
const workflow = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
test("ci.yml runs it in the check job only, behind the guard", () => {
  const check = workflow.slice(workflow.indexOf("  check:"), workflow.indexOf("  test:"));
  expect(check).toContain("run: bun scripts/ci-disk-query.ts");
  expect(workflow.split("ci-disk-query.ts")).toHaveLength(2);
  const main = readFileSync(join(import.meta.dir, "..", "scripts", "ci-disk-query.ts"), "utf8").split("if (import.meta.main) {")[1]!;
  expect(main.trim()).toStartWith("assertCi(process.env);");
});
