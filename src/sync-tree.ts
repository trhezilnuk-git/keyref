// What a commit of the vault branch holds, read through git and checked before anything is opened (S2). The tree comes
// from a remote anyone with write access can change: only plain files named like a record and of a sane size count.
import { KeyrefError } from "./errors";
import { classifyFailure, OUTPUT_TOO_LARGE_CODE, type ToolResult } from "./git-tools";

export type Repo = { run(args: readonly string[], opts?: { maxOutputBytes?: number }): Promise<ToolResult> };
export type RecordEntry = { hash: string; size: number };
export type Tree = {
  records: ReadonlyMap<string, RecordEntry>; // by record id
  rejected: number; // entries under records/ that are not records: links, big files, odd names, folders
};

export const VAULT_BRANCH = "vault";
export const MAX_VAULT_JSON_BYTES = 64 * 1024;
export const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
export const MAX_LISTING_BYTES = 32 * 1024 * 1024; // about 190 000 usual lines: more than MAX_ENTRIES, so no honest vault reaches it
const RECORD_PATH_RE = /^records\/([0-9a-f]{64})\.json$/;
const TEMP_PATH_RE = /^records\/\.keyref-[^/]*\.tmp$/; // half of an interrupted write that an older version committed: not a record, not a warning
const ENTRY_RE = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\t([\s\S]*)$/;
const PLAIN_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

// A failure here is the repository's, not a verdict on the data: the caller decides what to show.
export class TreeReadError extends KeyrefError {
  constructor(readonly kind: "auth" | "offline") {
    super("git", "cannot read the commit");
  }
}

export async function readTree(repo: Repo, commit: string): Promise<Tree> {
  const r = await repo.run(["ls-tree", "-r", "-z", "-l", commit], { maxOutputBytes: MAX_LISTING_BYTES });
  if (r.code === OUTPUT_TOO_LARGE_CODE) throw new KeyrefError("integrity", "the commit holds too many files"); // never a part of the tree
  if (r.code !== 0) throw new TreeReadError(classifyFailure(r.stderr));
  const names = r.stdout.split("\0").filter((line) => line !== "");
  if (names.length > MAX_ENTRIES) throw new KeyrefError("integrity", "the commit holds too many files");
  const records = new Map<string, RecordEntry>();
  let rejected = 0;
  for (const line of names) {
    const m = ENTRY_RE.exec(line);
    const path = m?.[5] ?? "";
    if (m === null || !(path === "records" || path.startsWith("records/"))) continue; // vault.json and friends: not records
    if (TEMP_PATH_RE.test(path)) continue;
    const id = RECORD_PATH_RE.exec(path)?.[1];
    const size = Number(m[4]);
    const plain = m[2] === "blob" && PLAIN_FILE_MODES.has(m[1] as string) && Number.isSafeInteger(size) && size <= MAX_RECORD_BYTES;
    if (id === undefined || !plain) rejected += 1;
    else records.set(id, { hash: m[3] as string, size });
  }
  return { records, rejected };
}
