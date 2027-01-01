// CI only: does Windows tell a user who is no administrator which disk a letter is on, and as fast as the app waits for it? The file
// backup of Windows rests on that answer (src/backup-place.ts), and no document says so. A local user is made on the CI machine, asks
// exactly what the app asks, and is removed. Every step has a time and a limit of its own, and the log shows them all.
// It refuses to run outside a GitHub Actions runner: it changes the users of the computer.
import { randomBytes } from "node:crypto";
import { DRIVE_TIMEOUT_MS, sharesDrive } from "../src/backup-place";
import { powershellEnv, runTool, systemToolPath, type RunTool, type ToolResult } from "../src/platform";
import { assertCi } from "./ci-install-check";
import { runLimited } from "./run-limited";

const LOGIN_LIMIT_MS = 180_000; // making the user and its first login, which makes its profile
const ASK_LIMIT_MS = 30_000; // far more than the app waits: a slow answer has to show how slow it is
const RUN_LIMIT_MS = 320_000;
const REMOVE_LIMIT_MS = 60_000;
const SHOWN_CHARS = 600;
// What was asked before only the letters in question were: to compare the time.
const WHOLE_LIST = "Get-CimInstance Win32_LogicalDiskToPartition | ForEach-Object { $_.Dependent.DeviceID + '=' + $_.Antecedent.DeviceID }";

export type Run = (script: string, env: Record<string, string>, limitMs: number) => Promise<{ code: number | null; out: string; timedOut: boolean }>;
type Step = { name: string; exe: string; line: string; limitMs: number };
type Said = ToolResult & { name: string; ms: number };

// The password is made here and given on as a SecureString: no variable holds it as text, and nothing prints it. No " in here: the whole
// script is one argument. A user made this way is in no group; "Users" is what makes it an ordinary one.
// Each step prints its line as soon as it ends, so a run that is cut still shows how far it came.
export const AS_USER = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$all = [Diagnostics.Stopwatch]::StartNew()",
  "function Show($name, $code, $ms, $stdout, $stderr) {",
  "  [Console]::Out.WriteLine((@{ name = $name; code = $code; ms = [int]$ms; stdout = $stdout; stderr = $stderr } | ConvertTo-Json -Compress))",
  "}",
  "$bytes = New-Object byte[] 24",
  "(New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($bytes)",
  "$word = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'aA1!') -AsPlainText -Force",
  "New-LocalUser -Name $env:KEYREF_USER -Password $word | Out-Null",
  "Add-LocalGroupMember -SID S-1-5-32-545 -Member $env:KEYREF_USER",
  "Show 'user' 0 $all.ElapsedMilliseconds '' ''",
  "$steps = ConvertFrom-Json $env:KEYREF_STEPS",
  "foreach ($step in $steps) {",
  "  $limit = $step.limitMs; if ($step.name -eq 'login') { $limit = [Math]::Max(1000, $limit - $all.ElapsedMilliseconds) }",
  "  $info = New-Object Diagnostics.ProcessStartInfo $step.exe, $step.line",
  "  $info.UserName = $env:KEYREF_USER; $info.Domain = $env:COMPUTERNAME; $info.Password = $word; $info.LoadUserProfile = $true",
  "  $info.UseShellExecute = $false; $info.CreateNoWindow = $true; $info.WorkingDirectory = $env:SystemRoot",
  "  $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true",
  "  $clock = [Diagnostics.Stopwatch]::StartNew()",
  "  $p = [Diagnostics.Process]::Start($info)",
  "  $p.StandardInput.Close()",
  "  $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()",
  "  $code = -1; if ($p.WaitForExit([int]$limit)) { $code = $p.ExitCode } else { $p.Kill() }",
  "  $ms = $clock.ElapsedMilliseconds",
  "  $said = @($out, $err) | ForEach-Object { if ($_.Wait(5000)) { $_.Result } else { 'the output stayed open' } }",
  "  Show $step.name $code $ms $said[0] $said[1]",
  "}",
].join("\n");

export const REMOVE_USER = [
  "$ErrorActionPreference = 'Stop'",
  "Get-LocalUser | Where-Object { $_.Name -eq $env:KEYREF_USER } | Remove-LocalUser",
  "if (Get-LocalUser | Where-Object { $_.Name -eq $env:KEYREF_USER }) { exit 1 }",
].join("\n");

// The question and the reading of its answer go through sharesDrive itself, so neither can become another one than the app's. Two
// places on one letter: the answer has to be "the same disk". deviceOf says that they are two volumes, or nothing would be asked.
const askApp = (letter: string, run: RunTool): Promise<boolean | null> =>
  sharesDrive({ dir: `${letter}\\one`, home: `${letter}\\two`, platform: "win32", deviceOf: async (path) => (path.endsWith("one") ? 1n : 2n), run });

const lineOf = (args: readonly string[]): string => args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ");

async function stepsFor(letter: string): Promise<Step[]> {
  let args: readonly string[] = [];
  await askApp(letter, async (_tool, given) => ((args = given), { code: 1, stdout: "", stderr: "" }));
  const powershell = (name: string, given: readonly string[]): Step => ({ name, exe: systemToolPath("powershell", "win32"), line: lineOf(given), limitMs: ASK_LIMIT_MS });
  const other = (script: string): string[] => [...args.slice(0, -1), script];
  return [
    { name: "login", exe: systemToolPath("whoami", "win32"), line: "/groups /fo csv", limitMs: LOGIN_LIMIT_MS },
    powershell("empty-start", other("exit")), // how much of a question is only the start of PowerShell
    powershell("query-1", args),
    powershell("query-2", args),
    powershell("whole-list", other(WHOLE_LIST)),
  ];
}

const saidIn = (out: string): Said[] =>
  out.split(/\r?\n/).flatMap((line) => {
    try {
      const said = JSON.parse(line) as Said;
      return typeof said?.name === "string" ? [said] : [];
    } catch {
      return []; // an error text between the lines
    }
  });

/** The times of the two questions. Throws when Windows gives an ordinary user no answer, or none in the time the app waits. */
export async function askAsStandardUser(run: Run, letter: string, print: (line: string) => void): Promise<number[]> {
  const user = `krci-${randomBytes(4).toString("hex")}`;
  try {
    const { code, out, timedOut } = await run(AS_USER, { KEYREF_USER: user, KEYREF_STEPS: JSON.stringify(await stepsFor(letter)) }, RUN_LIMIT_MS);
    const said = saidIn(out);
    for (const { name, ms, code: ended, stdout, stderr } of said) {
      print(`${name}: ${ms} ms, code ${ended}`);
      for (const text of [name === "login" ? "" : stdout, stderr]) if (text?.trim()) print(text.trim().slice(0, SHOWN_CHARS)); // whoami names the computer: not shown
    }
    if (timedOut) throw new Error(`stopped after ${said.at(-1)?.name ?? "nothing"}: ${RUN_LIMIT_MS} ms were over`);
    if (code !== 0) throw new Error(`the user could not be made or used: ${out.slice(-SHOWN_CHARS)}`);
    const groups = said.find((s) => s.name === "login")?.stdout ?? "";
    if (!groups.includes("S-1-5-32-545") || groups.includes("S-1-5-32-544")) throw new Error("not an ordinary user: in no group of users, or an administrator");
    const queries = said.filter((s) => s.name.startsWith("query"));
    const answers = await Promise.all(queries.map((query) => askApp(letter, async () => query)));
    if (!answers.includes(true)) throw new Error("no answer for an ordinary user");
    if (!queries.some((query, i) => answers[i] === true && query.ms <= DRIVE_TIMEOUT_MS)) throw new Error(`an ordinary user gets the answer, but not within ${DRIVE_TIMEOUT_MS} ms, which is how long the app waits`);
    return queries.map((query) => query.ms);
  } finally {
    const gone = await run(REMOVE_USER, { KEYREF_USER: user }, REMOVE_LIMIT_MS);
    if (gone.code !== 0) throw new Error("the user was not removed");
  }
}

if (import.meta.main) {
  assertCi(process.env);
  const letter = process.env.SystemDrive ?? "C:";
  const print = (line: string): void => void process.stdout.write(`${line}\n`);
  const clean = Object.fromEntries(Object.entries(powershellEnv()).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])));
  const run: Run = (script, env, limitMs) => runLimited([systemToolPath("powershell"), "-NoProfile", "-NonInteractive", "-Command", script], { ...clean, ...env }, limitMs);
  const from = Date.now();
  const own = await askApp(letter, (tool, args, env) => runTool(tool, args, env, undefined, ASK_LIMIT_MS));
  print(`the user of this machine, an administrator: ${own === true ? "an answer" : "no answer"} after ${Date.now() - from} ms`);
  await askAsStandardUser(run, letter, print).then(
    (times) => print(`an ordinary Windows user gets the answer: ${times.join(" and ")} ms (the app waits ${DRIVE_TIMEOUT_MS})`),
    (err: unknown) => {
      process.stderr.write(`ci-disk-query failed: ${err instanceof Error ? err.message : "unexpected error"}\n`);
      process.exit(1);
    },
  );
}
