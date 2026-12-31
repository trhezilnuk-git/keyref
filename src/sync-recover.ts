// What a run that died leaves in the vault folder (D76): git lock files and temporary files of an interrupted write.
// Both are removed only when nothing alive can still own them.
import * as fsp from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { isTempInFlight, runTool } from "./platform";

// A git that holds a lock longer than this has stopped working; younger ones may belong to a git starting right now.
export const LOCK_GRACE_MS = 2_000;
const LIST_TIMEOUT_MS = 10_000;
const TEMP_NAME_RE = /^\.keyref-\d+-[0-9a-f]+\.tmp$/; // platform.ts atomicWrite: .keyref-<pid>-<random>.tmp

// Rule: only the daemon writes in these folders (test/data-folder-writers.test.ts holds the list of all writers).
// Temporary files whose writer is gone, in every folder the daemon writes in: the data folder and these below it. The lock
// allows one daemon, so what this process is not writing now is left over. The pid in the name is not asked:
// Windows soon gives the number of a process that ended to a new one. Links are never followed.
export async function removeStaleTemps(vaultDir: string): Promise<void> {
  const home = dirname(vaultDir);
  const root = await fsp.realpath(home).catch(() => null);
  if (root === null) return;
  const vault = basename(vaultDir);
  for (const below of ["", vault, join(vault, "records"), join(vault, "devices"), join(vault, ".git", "info")]) {
    const dir = join(home, below);
    if ((await fsp.realpath(dir).catch(() => null)) !== join(root, below)) continue; // missing, or a link on the way
    for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isFile() && TEMP_NAME_RE.test(entry.name) && !isTempInFlight(entry.name)) await fsp.unlink(join(dir, entry.name)).catch(() => {});
    }
  }
}

// Lock files are plain files inside .git. Links are never followed (a link under refs/ could point anywhere) and a
// lock name that is not a plain file is not git's: neither is ever removed (M1).
async function lockFiles(gitDir: string): Promise<string[]> {
  const root = await fsp.realpath(gitDir).catch(() => null);
  if (root === null) return [];
  const found: string[] = [];
  const walk = async (dir: string, deep: boolean): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".lock")) found.push(path);
      else if (deep && entry.isDirectory()) await walk(path, true);
    }
  };
  await walk(gitDir, false);
  await walk(join(gitDir, "refs"), true);
  const inside = await Promise.all(found.map(async (path) => (await fsp.realpath(path).catch(() => "")).startsWith(root + sep)));
  return found.filter((_, i) => inside[i]);
}

// Whether a git process is working in this folder: every git that keyref starts names it after -C, so a git left
// running by a daemon that died shows here too. Null when the process list cannot be read.
export async function gitRunsIn(dir: string, run: typeof runTool = runTool): Promise<boolean | null> {
  const [tool, args] =
    process.platform === "win32"
      ? (["powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'git*' } | ForEach-Object { $_.CommandLine }"]] as const)
      : (["ps", ["-A", "-ww", "-o", "args="]] as const);
  try {
    const { code, stdout: out } = await run(tool, args, process.env, undefined, LIST_TIMEOUT_MS); // fixed path, never PATH (M3)
    if (code !== 0) return null;
    return out.split(/\r?\n/).some((line) => /(?:^|[\\/"\s])git(?:\.exe)?"?\s/i.test(line) && line.includes(dir));
  } catch {
    return null;
  }
}

// Removes the lock files a dead git left behind. True when none is left; false when one may still be in use (too young,
// a git is running in the folder, or that cannot be told).
export async function clearStaleLocks(vaultDir: string): Promise<boolean> {
  const found = await lockFiles(join(vaultDir, ".git"));
  if (found.length === 0) return true;
  const ages = await Promise.all(found.map(async (path) => Date.now() - (await fsp.lstat(path).then((s) => s.mtimeMs, () => 0))));
  if (ages.some((age) => age < LOCK_GRACE_MS)) return false;
  if ((await gitRunsIn(vaultDir)) !== false) return false;
  await Promise.all(found.map((path) => fsp.unlink(path).catch(() => {})));
  return (await lockFiles(join(vaultDir, ".git"))).length === 0;
}
