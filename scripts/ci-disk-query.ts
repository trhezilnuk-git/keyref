// CI only: does Windows tell a user who is no administrator which disk a letter is on? The file backup of Windows rests on that answer
// (src/backup-place.ts), and no document says so. A local user is made on the CI machine, asks exactly what the app asks, and is removed.
// It refuses to run outside a GitHub Actions runner: it changes the users of the computer.
import { randomBytes } from "node:crypto";
import { sharesDrive } from "../src/backup-place";
import { powershellEnv, runTool, systemToolPath, type ToolResult } from "../src/platform";
import { assertCi } from "./ci-install-check";

// Together under 30 seconds.
const AS_USER_LIMIT_MS = 21_000;
const REMOVE_LIMIT_MS = 7_000;

export type Run = (script: string, env: Record<string, string>, limitMs: number) => Promise<ToolResult>;
type Said = ToolResult & { ms: number };

// The password is made here and given on as a SecureString: no variable holds it as text, and nothing prints it. No " in here: the whole
// script is one argument. A user made this way is in no group; "Users" is what makes it an ordinary one.
export const AS_USER = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$bytes = New-Object byte[] 24",
  "(New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($bytes)",
  "$word = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'aA1!') -AsPlainText -Force",
  "New-LocalUser -Name $env:KEYREF_USER -Password $word | Out-Null",
  "Add-LocalGroupMember -SID S-1-5-32-545 -Member $env:KEYREF_USER",
  "function Invoke-AsUser($exe, $line, $limit) {",
  "  $info = New-Object Diagnostics.ProcessStartInfo $exe, $line",
  "  $info.UserName = $env:KEYREF_USER; $info.Domain = $env:COMPUTERNAME; $info.Password = $word; $info.LoadUserProfile = $true",
  "  $info.UseShellExecute = $false; $info.CreateNoWindow = $true; $info.WorkingDirectory = $env:SystemRoot",
  "  $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true",
  "  $clock = [Diagnostics.Stopwatch]::StartNew()",
  "  $p = [Diagnostics.Process]::Start($info)",
  "  $p.StandardInput.Close()",
  "  $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()",
  "  $code = -1; if ($p.WaitForExit($limit)) { $code = $p.ExitCode } else { $p.Kill() }",
  "  @{ code = $code; stdout = $out.Result; stderr = $err.Result; ms = [int]$clock.ElapsedMilliseconds }",
  "}",
  "$groups = Invoke-AsUser $env:KEYREF_WHOAMI '/groups /fo csv' 7000", // the first start also makes the profile
  "$asked = Invoke-AsUser $env:KEYREF_EXE $env:KEYREF_ARGS 9000",
  "@{ groups = $groups; asked = $asked } | ConvertTo-Json -Compress",
].join("\n");

export const REMOVE_USER = [
  "$ErrorActionPreference = 'Stop'",
  "Get-LocalUser | Where-Object { $_.Name -eq $env:KEYREF_USER } | Remove-LocalUser",
  "if (Get-LocalUser | Where-Object { $_.Name -eq $env:KEYREF_USER }) { exit 1 }",
].join("\n");

// The question goes through sharesDrive itself, so it cannot become another one than the app's. Two places on one letter: the answer
// has to be "the same disk". deviceOf says that they are two volumes, or nothing would be asked.
export async function askAsStandardUser(run: Run, letter: string): Promise<Said> {
  const user = `krci-${randomBytes(4).toString("hex")}`;
  let said: { groups: Said; asked: Said } | null = null;
  let failed: unknown = null;
  const [dir, home] = [`${letter}\\one`, `${letter}\\two`];
  const ask = async (tool: "powershell", args: readonly string[]): Promise<ToolResult> => {
    const line = args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ");
    const env = { KEYREF_USER: user, KEYREF_WHOAMI: systemToolPath("whoami", "win32"), KEYREF_EXE: systemToolPath(tool, "win32"), KEYREF_ARGS: line };
    const { code, stdout, stderr } = await run(AS_USER, env, AS_USER_LIMIT_MS);
    if (code !== 0) throw new Error(`the user could not be made or used: ${stderr.trim().slice(0, 600)}`);
    said = JSON.parse(stdout) as { groups: Said; asked: Said };
    return said.asked;
  };
  try {
    const same = await sharesDrive({
      dir, home, platform: "win32", deviceOf: async (path) => (path === dir ? 1n : 2n),
      run: (tool, args) => ask(tool as "powershell", args).catch((err: unknown) => Promise.reject((failed = err))),
    });
    if (failed !== null || said === null) throw failed ?? new Error("nothing was asked");
    const { groups, asked } = said as { groups: Said; asked: Said };
    if (!groups.stdout.includes("S-1-5-32-545") || groups.stdout.includes("S-1-5-32-544")) throw new Error(`not an ordinary user: in no group of users, or an administrator (whoami ended with ${groups.code})`);
    if (same !== true) throw new Error(`no answer for an ordinary user: code ${asked.code} after ${asked.ms} ms. ${asked.stderr.trim().slice(0, 600)}`);
    return asked;
  } finally {
    const gone = await run(REMOVE_USER, { KEYREF_USER: user }, REMOVE_LIMIT_MS);
    if (gone.code !== 0) throw new Error("the user was not removed");
  }
}

if (import.meta.main) {
  assertCi(process.env);
  const run: Run = (script, env, limitMs) => runTool("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { ...powershellEnv(), ...env }, undefined, limitMs);
  askAsStandardUser(run, process.env.SystemDrive ?? "C:").then(
    ({ ms, stdout }) => process.stdout.write(`an ordinary Windows user gets the answer, in ${ms} ms (the app waits 5000):\n${stdout}`),
    (err: unknown) => {
      process.stderr.write(`ci-disk-query failed: ${err instanceof Error ? err.message : "unexpected error"}\n`);
      process.exit(1);
    },
  );
}
