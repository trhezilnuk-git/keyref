// Reading the address of a git remote: one clean address, the same for fetch and push, and the repository it names.
import type { Repo } from "./sync-tree";

export const REMOTE_NAME = "origin";

// K1: a password or token inside the address would show in the process list of the git commands that use it. Only the
// plain `ssh://git@host/...` user is allowed; scp-like `git@host:path` and local paths have no `://` and are not checked.
export function hasCredentials(url: string): boolean {
  const found = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i.exec(url.trim());
  return found !== null && !(found[1]?.toLowerCase() === "ssh" && found[2] === "git");
}

export const CREDENTIALS_NOTE =
  "the remote address has a password or token in it: remove it with git remote set-url origin <address without it> in the folder, and sign in with gh auth login";
export const AMBIGUOUS_NOTE = "the remote must be one address, the same for fetch and push: check remote.origin.url and remote.origin.pushurl in the folder";

// K3: `get-url` without --all names only the first address, while a push goes to every one. The address is trusted only when there is
// one entry, the same for fetch and push. No network command runs before this.
// The facts for the gate, and whether a setting could send the data elsewhere or through somebody else's server, all from
// one git command: the gate looks before every command that uses the network (D67). Null: git could not say.
export type RemoteSettings = { url: string | null; one: boolean; dangerous: boolean }; // one: a single address, the same for fetch and push
const SETTINGS_RE = "^(url|http|remote\\.origin)\\.";
const DANGEROUS_RE = /^(?:(?:url|http)\.|remote\.origin\.(?:proxy|proxyauthmethod|vcs|receivepack|uploadpack)$)/;
const NOTHING_FOUND = 1; // the exit code of git config

export async function readRemoteSettings(run: Repo["run"]): Promise<RemoteSettings | null> {
  // --includes: git reads files named by include.path too, and `git config` alone does not when it is given one file
  const r = await run(["config", "-z", "--includes", "--get-regexp", SETTINGS_RE]);
  if (r.code !== 0 && r.code !== NOTHING_FOUND) return null;
  const entries = r.stdout.split("\0").filter((e) => e !== "").map((e) => ({ key: e.split("\n", 1)[0] ?? "", value: e.includes("\n") ? e.slice(e.indexOf("\n") + 1) : "" }));
  const valuesOf = (key: string): string[] => entries.filter((e) => e.key === key).map((e) => e.value);
  const [urls, pushUrls] = [valuesOf(`remote.${REMOTE_NAME}.url`), valuesOf(`remote.${REMOTE_NAME}.pushurl`)];
  const url = urls[0] ?? null;
  return { url, one: urls.length === 1 && pushUrls.every((p) => p === url) && pushUrls.length <= 1, dangerous: entries.some((e) => DANGEROUS_RE.test(e.key)) };
}

// What `gh repo view` takes for a remote URL: OWNER/REPO for github.com, HOST/OWNER/REPO otherwise. A URL with
// credentials in it is never passed on (it would show in the process list).
export function repoArg(url: string): string | null {
  if (hasCredentials(url)) return null;
  const match = /^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/git@|git@)([^/:\s]+)[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url);
  if (match) return match[1]?.toLowerCase() === "github.com" ? `${match[2]}/${match[3]}` : `${match[1]}/${match[2]}/${match[3]}`;
  return /@|:\/\//.test(url) ? null : url; // a plain path: only a test or a mirror
}

// D66: the same repository however it is spelled (https, ssh, with or without .git). Never true for a URL we cannot name.
export function sameRepo(a: string, b: string): boolean {
  const left = /@.*:.*@|:[^/@]*@/.test(a) ? null : repoArg(a.trim());
  const right = /@.*:.*@|:[^/@]*@/.test(b) ? null : repoArg(b.trim());
  return !!left && !!right && left.toLowerCase() === right.toLowerCase();
}

// D66: <data folder>/app/checkout holds the one folder the app may be pushed from, written by the installer (src/install.ts).
export const CHECKOUT_FILE = "checkout";
