// The sealed computer names inside a commit of the vault branch (S08-2 A). Like the records they come from a remote that
// anyone with write access can change: only plain, small files named devices/<uuid>.json count, and a name is taken only
// when it opens with this vault's key (src/device-name.ts).
import { DAY_MS, MAX_NAME_FILES, NAME_FILE_RE, deviceNamePath, mergeDeviceName, openDeviceName } from "./device-name";
import type { Keys } from "./crypto";
import { OUTPUT_TOO_LARGE_CODE } from "./git-tools";
import type { Repo } from "./sync-tree";
export const MAX_NAME_BYTES = 4096; // a sealed name of 40 characters is about 300
const LISTING_LIMIT_BYTES = 1024 * 1024;
const ENTRY_RE = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\tdevices\/(.+)$/;
const PLAIN_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
export type NameEntry = { hash: string; id: string };
/** The name files a commit holds, by path (devices/<id>.json). Anything else under devices/ is not a name and is left alone. */
export async function nameEntries(repo: Repo, commit: string): Promise<Map<string, NameEntry>> {
  const found = new Map<string, NameEntry>();
  const r = await repo.run(["ls-tree", "-r", "-z", "-l", commit, "--", "devices"], { maxOutputBytes: LISTING_LIMIT_BYTES });
  if (r.code === OUTPUT_TOO_LARGE_CODE || r.code !== 0) return found; // a name is only a label: no listing, no names
  for (const line of r.stdout.split("\0")) {
    const m = ENTRY_RE.exec(line);
    if (m === null || found.size >= MAX_NAME_FILES) continue;
    const id = NAME_FILE_RE.exec(m[5] as string)?.[1];
    const size = Number(m[4]);
    if (id === undefined || m[2] !== "blob" || !PLAIN_FILE_MODES.has(m[1] as string) || !Number.isSafeInteger(size) || size > MAX_NAME_BYTES) continue;
    found.set(deviceNamePath(id), { hash: m[3] as string, id });
  }
  return found;
}
/**
 * The text each side keeps for one computer. `mine`: the file in the folder (null: none). `theirs`: the remote's file.
 * Returns the remote's text when it must be written into the folder, else null. A file that does not open is never taken
 * and never keeps a good one out; a missing file is not a deletion.
 */
export function nameToWrite(mine: string | null, theirs: string, id: string, keys: Keys, now: number): string | null {
  const path = deviceNamePath(id);
  const remote = openDeviceName(theirs, keys, path, id, now);
  if (remote === null) return null;
  if (mine === null) return theirs;
  if (mine === theirs) return null;
  const local = openDeviceName(mine, keys, path, id, now);
  if (local === null) return theirs;
  return mergeDeviceName(local, remote, mine, theirs) === remote ? theirs : null;
}
/** A name put back after an old version dropped it starts a push by itself, so it waits for a day or for another change. */
export function restoreDue(lastRestoreAt: number | null, now: number): boolean {
  return lastRestoreAt === null || now - lastRestoreAt > DAY_MS;
}
