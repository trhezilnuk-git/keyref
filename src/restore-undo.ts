// The way back from a restore that failed or was cut (design 5.9). The last commit is the state of before, and what was not
// committed when the restore began is in the marker (restore-pending.json): files the app keeps out of its commits, like a link
// or a computer name that the sync holds back. Every other record or name file that is not committed is the restore's. No keys.
import { existsSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { GitRunner } from "./git-tools";
import { atomicWrite } from "./platform";
import { restorePendingPath } from "./state-files";
import { clearStaleLocks } from "./sync-recover";

export const RESTORE_REFS = "refs/keyref/restore/";
// none: no restore was going on. undone: back to before it. finished: it was through. pending: not undone, the marker stays.
export type Recovered = "none" | "undone" | "finished" | "pending";

const commitId = z.string().regex(/^[0-9a-f]{40,64}$/);
// What the restore could write over is kept whole: where a link leads, or the bytes of a file (base64). Neither: only its name.
const otherSchema = z.strictObject({ path: z.string(), link: z.string().optional(), bytes: z.string().optional() });
export type Other = z.infer<typeof otherSchema>;
const markerSchema = z.strictObject({ format: z.literal(1), headBefore: commitId, backupHead: commitId, startedAt: z.string(), others: z.array(otherSchema).default([]) });
type Marker = z.infer<typeof markerSchema>;

export const writeMarker = (home: string, marker: Omit<Marker, "format">): Promise<void> => atomicWrite(restorePendingPath(home), JSON.stringify({ format: 1, ...marker }));
export const removeMarker = (home: string): Promise<void> => fsp.rm(restorePendingPath(home), { force: true });

// Null: not a marker this version can read. It is there all the same, so what is not committed is still the restore's.
function readMarker(home: string): Marker | null {
  try {
    return markerSchema.parse(JSON.parse(readFileSync(restorePendingPath(home), "utf8")));
  } catch {
    return null;
  }
}

// The only files a restore writes: records, computer names, and either of them half written.
const WRITES_RE = /^(?:records\/[0-9a-f]{64}\.json|devices\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json|(?:records|devices)\/\.keyref-[^/\\]*\.tmp)$/;
const MAX_STATUS_BYTES = 64 * 1024 * 1024;

type Deps = { home: string; vaultDir: string; git: GitRunner; log(line: string): void };

/** The refs under which a restore keeps the commits of a backup while it works. */
export async function removeRefs({ vaultDir, git }: Pick<Deps, "vaultDir" | "git">): Promise<void> {
  if (!existsSync(join(vaultDir, ".git"))) return;
  const listed = await git(["for-each-ref", "--format=%(refname)", RESTORE_REFS], { cwd: vaultDir });
  for (const ref of listed.stdout.split("\n").filter((l) => l.startsWith(RESTORE_REFS))) await git(["update-ref", "-d", ref], { cwd: vaultDir });
}

// Of the files a restore could write, those that are not as HEAD has them. Null: git could not tell.
async function uncommitted({ vaultDir, git }: Pick<Deps, "vaultDir" | "git">): Promise<{ path: string; tracked: boolean }[] | null> {
  const args = ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored", "--no-renames", "--", "records", "devices"];
  const r = await git(args, { cwd: vaultDir, maxOutputBytes: MAX_STATUS_BYTES });
  if (r.code !== 0) return null;
  const lines = r.stdout.split("\0").map((line) => ({ tracked: line.startsWith("1 "), path: /^(?:[?!] |1 (?:\S+ ){7})([\s\S]*)$/.exec(line)?.[1] ?? "" }));
  return lines.filter(({ path }) => WRITES_RE.test(path));
}

/** What to leave as it is should the restore be undone. Asked right before the marker is written. */
export async function noteOthers(deps: Pick<Deps, "vaultDir" | "git">): Promise<Other[]> {
  const files = await uncommitted(deps);
  if (files === null) throw new Error("git cannot list what is not committed");
  const others: Other[] = [];
  for (const { path, tracked } of files) {
    const at = join(deps.vaultDir, path);
    const stat = await fsp.lstat(at).catch(() => null);
    if (stat === null) continue;
    if (stat.isSymbolicLink()) others.push({ path, link: await fsp.readlink(at) });
    else if (stat.isFile()) others.push({ path, bytes: (await fsp.readFile(at)).toString("base64") });
    else if (tracked) throw new Error("a folder is in the place of a record"); // git reset would remove it with all that is in it
    else others.push({ path });
  }
  return others;
}

async function putBack(vaultDir: string, { path, link, bytes }: Other): Promise<void> {
  if (!WRITES_RE.test(path)) return; // the marker is a file others could change: it names no file outside the two folders
  const at = join(vaultDir, path);
  if ((await fsp.lstat(dirname(at)).catch(() => null))?.isDirectory() === false) throw new Error("a record folder is a link"); // the file would go elsewhere
  if (bytes !== undefined) {
    const now = await fsp.readFile(at).catch(() => null);
    if (now?.toString("base64") !== bytes) await atomicWrite(at, Buffer.from(bytes, "base64"));
  } else if (link !== undefined && (await fsp.readlink(at).catch(() => null)) !== link) {
    await fsp.rm(at, { force: true });
    await fsp.symlink(link, at);
  }
}

// After git reset: takes away the files the restore made and puts back what it wrote over. Cut here, the next try does the rest.
async function tidyFolder(deps: Pick<Deps, "vaultDir" | "git">, others: readonly Other[]): Promise<boolean> {
  const files = await uncommitted(deps);
  if (files === null) return false;
  const kept = new Set(others.map((o) => o.path));
  for (const { path } of files.filter((f) => !kept.has(f.path))) {
    const at = join(deps.vaultDir, path);
    if ((await fsp.lstat(at).catch(() => null))?.isFile()) await fsp.rm(at); // a restore makes plain files only
  }
  for (const other of others) await putBack(deps.vaultDir, other);
  return true;
}

export async function undoRestore(deps: Deps): Promise<Recovered> {
  const { home, vaultDir, git, log } = deps;
  if (!existsSync(restorePendingPath(home))) return "none";
  if (!(await clearStaleLocks(vaultDir))) return "pending";
  const run = async (...args: string[]): Promise<string | null> => {
    const r = await git(args, { cwd: vaultDir });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const history = (await run("rev-list", "--parents", "-n", "1", "HEAD"))?.split(" "); // the commit, then its parents
  const head = history?.[0];
  if (history === undefined || !head) return "pending";
  const marker = readMarker(home);
  let result: Recovered = "none";
  if (marker === null || head === marker.headBefore) {
    // The marker goes only when all of it worked: with a lock file or a full disk it does not, and the next write tries again.
    if ((await run("reset", "--quiet", "--hard", "HEAD")) === null) return "pending";
    const tidy = await tidyFolder(deps, marker?.others ?? []).catch((err: unknown) => {
      log(`a cut restore is not undone yet: ${(err as { code?: string }).code ?? "internal"}`);
      return false;
    });
    if (!tidy) return "pending";
    result = "undone";
  } else if (head === marker.backupHead || history.includes(marker.headBefore)) result = "finished";
  else log("a restore was cut and the vault is at another commit: nothing undone, the vault of before is in restore-kept");
  await removeMarker(home);
  return result;
}
