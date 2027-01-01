import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { KeyrefError } from "./errors";

const LAUNCH_AGENT_LABEL = "com.keyref.daemon";
const RUN_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const MAX_UNIX_SOCKET_BYTES = 103;
const RETRYABLE_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const IPC_NAME_BYTES = 16;
const IPC_KEY_BYTES = 32;
const IPC_NAME_RE = /^[0-9a-f]{32}$/;
const IPC_KEY_RE = /^[0-9a-f]{64}$/;
// The only address shape keyref builds: the loopback page, with at most a fragment of route and one-time code
// characters. Nothing in it can end an AppleScript string or reach a shell.
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/(?:#[A-Za-z0-9_\-=&/]*)?$/;

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type ToolName = "open" | "osascript" | "launchctl" | "ps" | "diskutil" | "mount" | "scutil" | "icacls" | "whoami" | "reg" | "rundll32" | "powershell" | "taskkill";
export type ToolResult = { code: number; stdout: string; stderr: string };
export type RunTool = (
  tool: ToolName,
  args: readonly string[],
  env?: Record<string, string | undefined>,
  input?: string, // sent on standard input: what must not show up in the process list goes here
) => Promise<ToolResult>;

const WINDOWS_TOOLS: ReadonlySet<ToolName> = new Set(["icacls", "whoami", "reg", "rundll32", "powershell", "taskkill"]);
const DRIVE_ROOT_RE = /^[A-Za-z]:\\[^\\]/;

// System tools are never looked up on PATH: a planted binary earlier on PATH would run with the user's rights.
export function systemToolPath(
  tool: ToolName,
  platform: string = process.platform,
  systemRoot: string | undefined = process.env.SystemRoot,
): string {
  if (platform !== "win32") {
    if (tool === "open") return "/usr/bin/open";
    if (tool === "osascript") return "/usr/bin/osascript";
    if (tool === "launchctl") return "/bin/launchctl";
    if (tool === "ps") return "/bin/ps";
    if (tool === "diskutil") return "/usr/sbin/diskutil";
    if (tool === "mount") return "/sbin/mount";
    if (tool === "scutil") return "/usr/sbin/scutil";
  } else if (WINDOWS_TOOLS.has(tool)) {
    const root = systemRoot && DRIVE_ROOT_RE.test(systemRoot) ? systemRoot : "C:\\Windows";
    const system32 = win32.join(root, "System32");
    return tool === "powershell"
      ? win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")
      : win32.join(system32, `${tool}.exe`);
  }
  throw new KeyrefError("internal", `tool ${tool} is not available on this OS`);
}

export const TOOL_TIMEOUT_MS = 15_000;

export async function spawnCapture(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  timeoutMs: number = TOOL_TIMEOUT_MS,
  input?: string,
): Promise<ToolResult> {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe", env, ...(input === undefined ? {} : { stdin: new TextEncoder().encode(input) }) });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (timedOut) throw new KeyrefError("io", "system tool timed out");
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export function runTool(
  tool: ToolName,
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  input?: string,
  timeoutMs?: number,
): Promise<ToolResult> {
  return spawnCapture([systemToolPath(tool), ...args], env, timeoutMs, input);
}

// A private, fresh folder for tool hand-off files; removed afterwards even when the work throws.
export async function withPrivateTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(join(tmpdir(), "keyref-"));
  try {
    return await work(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Rejects anything already at the path, a dangling link included: Windows Bun follows one even with "wx".
// The gap before the write is accepted because the folder is private to the current user.
export async function assertAbsent(path: string): Promise<void> {
  try {
    await fsp.lstat(path);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return;
    throw err;
  }
  throw Object.assign(new Error("path already exists"), { code: "EEXIST" });
}

export async function writeNewFile(path: string, data: string | Uint8Array): Promise<void> {
  await assertAbsent(path);
  await fsp.writeFile(path, data, { flag: "wx", mode: 0o600 });
}

export function dataDir(): string {
  const override = process.env.KEYREF_HOME;
  if (override && override.length > 0) return override;
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (!local) throw new KeyrefError("io", "LOCALAPPDATA is not set");
    return join(local, "keyref");
  }
  const home = process.env.HOME;
  if (!home) throw new KeyrefError("io", "HOME is not set");
  return join(home, "Library", "Application Support", "keyref");
}

export const ensureDataDir = (): Promise<string> => secureDir(dataDir(), "data directory");

// Makes a folder that is closed to other users, or refuses one that is not this user's: its owner could open it to others again.
export async function secureDir(dir: string, what: string): Promise<string> {
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await fsp.lstat(dir);
    if (!st.isDirectory()) throw new Error("not a plain directory"); // lstat: a link is not a directory
    // Windows has no uid; there the SID-only ACL below is the ownership guard.
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("foreign owner");
  } catch (err) {
    throw new KeyrefError("io", `${what} is not a plain directory owned by the current user`, { cause: err });
  }
  if (process.platform === "win32") await assertWindowsOwner(dir, what);
  await restrictAccess(dir);
  return dir;
}

export type IpcEndpoint = { path: string; key: Buffer };

function ipcEndpointPath(dir: string, name: string): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\keyref-${name}`;
  const sock = join(dir, "daemon.sock");
  const bytes = Buffer.byteLength(sock, "utf8");
  if (bytes > MAX_UNIX_SOCKET_BYTES) {
    // D128: said in words, with the way out; the same words reach the person from the daemon and from every command
    throw new KeyrefError("io", `the data folder path is too long for a Unix socket (${bytes} bytes, the limit is ${MAX_UNIX_SOCKET_BYTES}): set KEYREF_HOME to a shorter folder`);
  }
  return sock;
}
// The check the daemon makes before it starts, for a command to make before it starts one (the daemon would end at once and be waited for).
export function assertSocketPathFits(): void {
  ipcEndpointPath(dataDir(), "");
}

export function readIpcEndpoint(): IpcEndpoint | null {
  const dir = dataDir();
  const file = join(dir, "ipc-name");
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new KeyrefError("io", "invalid ipc-name file");
  }
  const rec = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const { name, key } = rec;
  if (typeof name !== "string" || !IPC_NAME_RE.test(name) || typeof key !== "string" || !IPC_KEY_RE.test(key)) {
    throw new KeyrefError("io", "invalid ipc-name file");
  }
  return { path: ipcEndpointPath(dir, name), key: Buffer.from(key, "hex") };
}

// Daemon only, lock held: a new name and key on every start, so a stale name cannot be squatted.
export async function createIpcPath(): Promise<IpcEndpoint> {
  const name = randomBytes(IPC_NAME_BYTES).toString("hex");
  const key = randomBytes(IPC_KEY_BYTES);
  const path = ipcEndpointPath(dataDir(), name);
  const dir = await ensureDataDir();
  const file = join(dir, "ipc-name");
  await atomicWrite(file, JSON.stringify({ name, key: key.toString("hex") }));
  await restrictAccess(file);
  return { path, key };
}

// D59: the address can carry a one-time code (D55), and the arguments of a process are visible to every user of the
// machine on macOS. So macOS gets the address on standard input, through AppleScript, and `open` is never given it.
// On Windows other users cannot read the command line of a process they do not own (needs rights an ordinary user
// does not have on it), so rundll32 keeps it as an argument. No error text, argument or variable of ours holds it.
export async function openBrowser(url: string, run: RunTool = runTool, platform: NodeJS.Platform = process.platform): Promise<void> {
  const match = LOOPBACK_URL_RE.exec(url);
  const port = match ? Number(match[1]) : 0;
  if (!match || port < 1 || port > 65535) {
    throw new KeyrefError("bad_request", "browser URL must be http://127.0.0.1:<port>/ with at most a short fragment");
  }
  if (process.env.KEYREF_NO_BROWSER === "1") return; // headless computers and tests: the address is still printed by `keyref init`
  const res =
    platform === "win32"
      ? await run("rundll32", ["url.dll,FileProtocolHandler", url])
      : platform === "darwin"
        ? await run("osascript", ["-"], undefined, `open location "${url}"\n`)
        : await run("open", [url]);
  if (res.code !== 0) {
    throw new KeyrefError("io", "failed to open browser");
  }
}

export type SddlCheckResult =
  | { ok: true }
  | { ok: false; reason: string; principals: readonly string[] };

const SID_RE = /^S-1-(?:[0-9]+-)*[0-9]+$/i;
const DACL_FLAGS_RE = /^[A-Z]*$/;

let cachedWindowsSid: string | null = null;

function extractDaclSection(sddl: string): string | null {
  let depth = 0;
  let dStart = -1;
  for (let i = 0; i < sddl.length; i += 1) {
    const ch = sddl[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === ":" && i > 0) {
      const marker = sddl[i - 1];
      if (dStart === -1 && marker === "D") dStart = i + 1;
      else if (dStart !== -1 && (marker === "S" || marker === "O" || marker === "G")) {
        return sddl.slice(dStart, i - 1);
      }
    }
  }
  return dStart === -1 ? null : sddl.slice(dStart);
}

const BUILTIN_ADMIN_USER_SID_RE = /^S-1-5-21-(?:[0-9]+-){3}500$/;

// SDDL prints the built-in administrator user (RID 500) as the alias "LA", not as a SID string.
export function isSameTrustee(trustee: string, expectedUpper: string): boolean {
  const upper = trustee.toUpperCase();
  return upper === expectedUpper || (upper === "LA" && BUILTIN_ADMIN_USER_SID_RE.test(expectedUpper));
}

export function checkRestrictedSddl(sddl: string, expectedSid: string): SddlCheckResult {
  if (!SID_RE.test(expectedSid)) {
    return { ok: false, reason: "invalid expected SID", principals: [] };
  }
  const dacl = extractDaclSection(sddl.trim());
  if (!dacl || dacl.startsWith("NO_ACCESS_CONTROL")) {
    return { ok: false, reason: "missing or open DACL", principals: [] };
  }
  const firstParen = dacl.indexOf("(");
  if (firstParen === -1) {
    return { ok: false, reason: "empty or unparseable DACL", principals: [] };
  }
  const flags = dacl.slice(0, firstParen);
  if (!DACL_FLAGS_RE.test(flags) || !flags.includes("P")) {
    return { ok: false, reason: `inheritance not blocked (flags=${flags})`, principals: [] };
  }
  const expectedUpper = expectedSid.toUpperCase();
  const unexpected: string[] = [];
  let cursor = firstParen;
  while (cursor < dacl.length) {
    if (dacl[cursor] !== "(") return { ok: false, reason: "malformed ACE separator", principals: [] };
    const close = dacl.indexOf(")", cursor + 1);
    if (close === -1) return { ok: false, reason: "unclosed ACE", principals: [] };
    const fields = dacl.slice(cursor + 1, close).split(";");
    if (fields.length !== 6) return { ok: false, reason: "malformed ACE fields", principals: [] };
    const [type, aceFlags, rights, , , trustee] = fields as [string, string, string, string, string, string];
    if (type !== "A") return { ok: false, reason: `unexpected ACE type ${type}`, principals: [trustee] };
    if (aceFlags.includes("ID")) return { ok: false, reason: "inherited ACE present", principals: [trustee] };
    const normRights = rights.toLowerCase();
    if (normRights !== "fa" && normRights !== "0x1f01ff") {
      return { ok: false, reason: `unexpected ACE rights ${rights}`, principals: [trustee] };
    }
    if (!isSameTrustee(trustee, expectedUpper)) unexpected.push(trustee);
    cursor = close + 1;
  }
  if (unexpected.length > 0) {
    return { ok: false, reason: "unexpected ACL principal", principals: unexpected };
  }
  return { ok: true };
}

// Message stays free of SIDs and SDDL (it can reach IPC clients); the detail rides in `cause` for test output.
export function aclCheckError(check: Extract<SddlCheckResult, { ok: false }>, sddl: string): KeyrefError {
  return new KeyrefError("io", `unexpected ACL principal on restricted path: ${check.reason}`, {
    cause: new Error(`principals=${check.principals.join(",")} sddl=${sddl}`),
  });
}

// Administrators and SYSTEM may own the folder: an elevated session creates it as Administrators,
// and an administrator is outside the isolation boundary anyway (D38).
const ALLOWED_OWNER_SIDS = ["S-1-5-32-544", "S-1-5-18"];

export function isAllowedOwnerSid(owner: string, currentSid: string): boolean {
  const sid = owner.trim().toUpperCase();
  return SID_RE.test(sid) && (sid === currentSid.toUpperCase() || ALLOWED_OWNER_SIDS.includes(sid));
}

// .NET API only: the Get-Acl cmdlet needs a module load that a PowerShell 7 PSModulePath breaks.
const OWNER_QUERY =
  "$ErrorActionPreference='Stop'; [Console]::Out.Write([System.IO.Directory]::GetAccessControl($env:KEYREF_OWNER_PATH,'Owner').GetOwner([System.Security.Principal.SecurityIdentifier]).Value)";
export const OWNER_QUERY_TIMEOUT_MS = 10_000;

export function powershellEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
}

// When a process began (ms), or null when it cannot be told. A pid alone does not name a process: the number of one that ended goes to a new one.
export async function processStartedAt(pid: number): Promise<number | null> {
  const query = `$ErrorActionPreference='Stop'; [DateTimeOffset]::new((Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate).ToUnixTimeMilliseconds()`;
  const res = await (process.platform === "win32"
    ? runTool("powershell", ["-NoProfile", "-NonInteractive", "-Command", query], powershellEnv(), undefined, OWNER_QUERY_TIMEOUT_MS)
    : runTool("ps", ["-o", "lstart=", "-p", String(pid)], { ...process.env, LC_ALL: "C", TZ: "UTC" }, undefined, OWNER_QUERY_TIMEOUT_MS)
  ).catch(() => null);
  if (res === null || res.code !== 0) return null;
  const text = res.stdout.trim();
  const at = process.platform === "win32" ? Number(text || Number.NaN) : Date.parse(`${text} UTC`);
  return Number.isFinite(at) ? at : null;
}

// Runs once per daemon start and per install step; the path travels in the environment, never in the command text.
async function assertWindowsOwner(dir: string, what: string): Promise<void> {
  const res = await runTool(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", OWNER_QUERY],
    { ...powershellEnv(), KEYREF_OWNER_PATH: dir },
    undefined,
    OWNER_QUERY_TIMEOUT_MS,
  );
  if (res.code !== 0) {
    throw new KeyrefError("io", `failed to read ${what} owner`, { cause: new Error(res.stderr.trim()) });
  }
  if (!isAllowedOwnerSid(res.stdout, await resolveWindowsSid())) {
    throw new KeyrefError("io", `${what} is owned by another account`, {
      cause: new Error(`owner=${res.stdout.trim()}`),
    });
  }
}

async function resolveWindowsSid(): Promise<string> {
  if (cachedWindowsSid) return cachedWindowsSid;
  const whoRes = await runTool("whoami", ["/user", "/fo", "csv", "/nh"]);
  const parts = whoRes.stdout.trim().replaceAll('"', "").split(",");
  const sid = parts[1]?.trim() ?? "";
  if (whoRes.code !== 0 || !SID_RE.test(sid)) {
    throw new KeyrefError("io", "failed to resolve current Windows user SID");
  }
  cachedWindowsSid = sid;
  return sid;
}

async function restrictWindowsAccess(target: string, isDir: boolean): Promise<void> {
  const sid = await resolveWindowsSid();
  const desiredSddl = isDir ? `D:P(A;OICI;FA;;;${sid})` : `D:P(A;;FA;;;${sid})`;
  const payload = Buffer.from(`\uFEFF${basename(target)}\r\n${desiredSddl}\r\n`, "utf16le");
  await withPrivateTempDir(async (work) => {
    const restoreFile = join(work, "set.txt");
    const verifyFile = join(work, "chk.txt");
    await writeNewFile(restoreFile, payload);
    const setRes = await runTool("icacls", [dirname(target), "/restore", restoreFile]);
    if (setRes.code !== 0) {
      throw new KeyrefError("io", `icacls /restore failed (code=${setRes.code})`, {
        cause: new Error(setRes.stderr.trim()),
      });
    }
    const saveRes = await runTool("icacls", [target, "/save", verifyFile]);
    if (saveRes.code !== 0) {
      throw new KeyrefError("io", `icacls /save failed (code=${saveRes.code})`, {
        cause: new Error(saveRes.stderr.trim()),
      });
    }
    const raw = (await fsp.readFile(verifyFile)).toString("utf16le").replace(/^\uFEFF/, "");
    const sddl = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[1] ?? "";
    const check = checkRestrictedSddl(sddl, sid);
    if (!check.ok) throw aclCheckError(check, sddl);
  });
}

export async function restrictAccess(target: string): Promise<void> {
  let isDir: boolean;
  try {
    const st = await fsp.lstat(target);
    if (st.isSymbolicLink()) throw new Error("refusing to restrict a link");
    isDir = st.isDirectory();
  } catch (err) {
    throw new KeyrefError("io", "failed to stat path for access restriction", { cause: err });
  }
  if (process.platform === "win32") {
    await restrictWindowsAccess(target, isDir);
    return;
  }
  try {
    await fsp.chmod(target, isDir ? 0o700 : 0o600);
  } catch (err) {
    throw new KeyrefError("io", "failed to set POSIX permissions", { cause: err });
  }
}

async function renameWithRetry(src: string, dst: string): Promise<void> {
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    try {
      await fsp.rename(src, dst);
      return;
    } catch (err) {
      const code = errnoCode(err);
      if (!code || !RETRYABLE_CODES.has(code) || attempt === 5) throw err;
      await sleep(50 * 2 ** attempt);
    }
  }
}

const tempsInFlight = new Set<string>(); // names of the temporary files that this process is writing now
export const isTempInFlight = (name: string): boolean => tempsInFlight.has(name);

export async function atomicWrite(target: string, data: string | Uint8Array): Promise<void> {
  const name = `.keyref-${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  const tmp = join(dirname(target), name);
  tempsInFlight.add(name);
  let handle: fsp.FileHandle | null = null;
  try {
    await assertAbsent(tmp);
    handle = await fsp.open(tmp, "wx", 0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    if (process.platform !== "win32") await fsp.chmod(tmp, 0o600);
    await renameWithRetry(tmp, target);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    throw new KeyrefError("io", "atomic write failed", { cause: err });
  } finally {
    tempsInFlight.delete(name);
  }
}

function buildMacAutostartPlist(exePath: string): string {
  const pathParts = new Set<string>();
  for (const bin of ["gh", "git"]) {
    const found = Bun.which(bin, { PATH: process.env.PATH ?? "" });
    if (found) pathParts.add(dirname(found));
  }
  for (const fallback of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    pathParts.add(fallback);
  }
  const envPath = [...pathParts].join(":");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${escapeXml(exePath)}</string>`,
    "    <string>daemon</string>",
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PATH</key>",
    `    <string>${escapeXml(envPath)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

async function setMacAutostart(on: boolean, exePath: string, run: RunTool): Promise<void> {
  const home = process.env.HOME;
  if (!home) throw new KeyrefError("io", "HOME is not set");
  const agentsDir = join(home, "Library", "LaunchAgents");
  const plistPath = join(agentsDir, `${LAUNCH_AGENT_LABEL}.plist`);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  if (!on) {
    await run("launchctl", ["bootout", `gui/${uid}/${LAUNCH_AGENT_LABEL}`]);
    await fsp.unlink(plistPath).catch(() => {});
    return;
  }
  await fsp.mkdir(agentsDir, { recursive: true, mode: 0o700 });
  await atomicWrite(plistPath, buildMacAutostartPlist(exePath));
  const res = await run("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
  if (res.code !== 0) throw new KeyrefError("io", "launchctl bootstrap failed");
}

// D98: login runs `keyref status`, which starts the daemon hidden (CreateProcessW, CREATE_NO_WINDOW) when none runs, opens no
// browser, and ends. Started straight from the Run key, the daemon would keep a console window of its own all session.
export function windowsAutostartCommand(exePath: string): string {
  return `"${exePath}" status`;
}

async function setWindowsAutostart(on: boolean, exePath: string, run: RunTool): Promise<void> {
  const res = on
    ? await run("reg", ["add", RUN_REG_KEY, "/v", "keyref", "/t", "REG_SZ", "/d", windowsAutostartCommand(exePath), "/f"])
    : await run("reg", ["delete", RUN_REG_KEY, "/v", "keyref", "/f"]);
  if (on && res.code !== 0) throw new KeyrefError("io", "failed to register Windows autostart");
}

// Whether login starts keyref now: the Run key value on Windows, the LaunchAgent file on macOS.
export async function autostartIsOn(run: RunTool = runTool, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform === "win32") return (await run("reg", ["query", RUN_REG_KEY, "/v", "keyref"])).code === 0;
  const home = process.env.HOME;
  if (!home) return false;
  return fsp.access(join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`)).then(
    () => true,
    () => false,
  );
}

export async function setAutostart(on: boolean, run: RunTool = runTool): Promise<void> {
  const exe = join(dataDir(), "app", process.platform === "win32" ? "keyref.exe" : "keyref");
  if (process.platform === "win32") await setWindowsAutostart(on, exe, run);
  else await setMacAutostart(on, exe, run);
}
