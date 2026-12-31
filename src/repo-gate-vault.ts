// What a repository already holds, looked at before it is connected: in a throw-away folder, so nothing of it reaches the
// vault or its settings (design 5.5).
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { KeyrefError } from "./errors";
import type { ToolResult } from "./git-tools";
import { REMOTE_NAME } from "./remote-address";
import { MAX_VAULT_JSON_BYTES, VAULT_BRANCH } from "./sync-tree";

// unknown: there is a vault, and this computer has none yet to compare it with. unrelated: the same vault without a common commit.
export type VaultFound = "none" | "same" | "other" | "unknown" | "unreadable" | "unrelated";

type Git = (args: readonly string[], cwd?: string) => Promise<ToolResult>;
export type InspectDeps = { home: string; vaultDir: string; url: string; local: Git; run(cwd: string, args: readonly string[]): Promise<ToolResult> };

const TEMP_PREFIX = ".gate-";
const BRANCH = `refs/heads/${VAULT_BRANCH}`;

// Left behind by a daemon that ended while it looked.
export async function removeInspections(home: string): Promise<void> {
  const names = await fsp.readdir(home).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => n.startsWith(TEMP_PREFIX)).map((n) => fsp.rm(join(home, n), { recursive: true, force: true })));
}

function vaultIdOf(text: string): string | null {
  try {
    const id = (JSON.parse(text) as { vaultId?: unknown } | null)?.vaultId;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

async function roots(git: Git, ref: string, cwd?: string): Promise<string[]> {
  const r = await git(["rev-list", "--max-parents=0", ref, "--"], cwd);
  return r.code === 0 ? r.stdout.split("\n").filter((line) => line !== "") : [];
}

async function compare(deps: InspectDeps, dir: string): Promise<VaultFound> {
  const mine = vaultIdOf(await fsp.readFile(join(deps.vaultDir, "vault.json"), "utf8").catch(() => ""));
  if (mine === null) return "unknown";
  const fetched = await deps.run(dir, ["fetch", "--no-tags", "--no-recurse-submodules", REMOTE_NAME, `${BRANCH}:${BRANCH}`]);
  if (fetched.code !== 0) return "unreadable";
  const size = await deps.local(["cat-file", "-s", `${BRANCH}:vault.json`], dir); // the size first: the file is as big as somebody else likes (F2)
  if (size.code !== 0 || !(Number(size.stdout.trim()) <= MAX_VAULT_JSON_BYTES)) return "unreadable";
  const theirs = vaultIdOf((await deps.local(["cat-file", "blob", `${BRANCH}:vault.json`], dir)).stdout);
  if (theirs === null) return "unreadable";
  if (theirs !== mine) return "other";
  const [here, there] = [await roots(deps.local, "HEAD"), await roots(deps.local, BRANCH, dir)];
  return there.some((commit) => here.includes(commit)) ? "same" : "unrelated";
}

export async function inspectVault(deps: InspectDeps): Promise<VaultFound> {
  const dir = join(deps.home, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
  await fsp.mkdir(dir, { mode: 0o700 });
  try {
    for (const args of [
      ["init", "--bare", "--quiet"],
      ["remote", "add", REMOTE_NAME, deps.url],
    ]) {
      if ((await deps.local(args, dir)).code !== 0) throw new KeyrefError("git", "a temporary folder for the repository could not be made");
    }
    const listed = await deps.run(dir, ["ls-remote", REMOTE_NAME, BRANCH]);
    if (listed.stdout.trim() === "") return "none";
    return existsSync(join(deps.vaultDir, ".git")) ? await compare(deps, dir) : "unknown";
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

// The whole vault, for a computer that has none.
export async function downloadVault(deps: Omit<InspectDeps, "home" | "vaultDir"> & { dir: string }): Promise<string | null> {
  if ((await deps.local(["remote", "add", REMOTE_NAME, deps.url], deps.dir)).code !== 0) throw new KeyrefError("git", "the address of the repository could not be written to the new folder");
  const fetched = await deps.run(deps.dir, ["fetch", "--no-tags", "--no-recurse-submodules", REMOTE_NAME, BRANCH]);
  if (fetched.code !== 0) return null;
  const commit = await deps.local(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], deps.dir);
  if (commit.code !== 0) throw new KeyrefError("integrity", "what the repository sent is no vault");
  return commit.stdout.trim();
}
