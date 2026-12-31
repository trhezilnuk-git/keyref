// Finding the project root and its token for `keyref run`, `keyref mcp` and `keyref init`.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { KeyrefError } from "./errors";
import { dataDir } from "./platform";

const MAX_MARKER_BYTES = 1024 * 1024;
const MAX_ENV_FILE_BYTES = 64 * 1024;
const TOKEN_LINE_RE = /^\s*(?:export\s+)?KEYREF_TOKEN\s*=\s*(.*?)\s*$/;

function readSmall(path: string, maxBytes: number): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function hasKeyrefServer(dir: string): boolean {
  const text = readSmall(join(dir, ".mcp.json"), MAX_MARKER_BYTES);
  if (text === null) return false;
  try {
    const servers = (JSON.parse(text) as { mcpServers?: Record<string, unknown> }).mcpServers;
    return typeof servers === "object" && servers !== null && "keyref" in servers;
  } catch {
    return false;
  }
}

function isRoot(dir: string): boolean {
  return readSmall(join(dir, ".env.refs"), MAX_MARKER_BYTES) !== null || hasKeyrefServer(dir);
}

// Read the variable at call time: os.homedir() can be cached by the runtime.
const homeFolder = (): string =>
  (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();

const sameFolder = (a: string, b: string): boolean =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

// Folders from `start` upwards, ending before the home folder and `stopAt`: a stray marker in ~ must not
// make every folder below it look like a project.
function searchedFolders(start: string, stopAt: readonly string[]): string[] {
  const stops = [homeFolder(), ...stopAt].map((p) => resolve(p));
  const found: string[] = [];
  let dir = resolve(start);
  for (;;) {
    if (stops.some((s) => sameFolder(s, dir))) return found;
    found.push(dir);
    const parent = dirname(dir);
    if (parent === dir) return found;
    dir = parent;
  }
}

export function findRoot(start: string, stopAt: readonly string[] = []): string | null {
  return searchedFolders(start, stopAt).find(isRoot) ?? null;
}

// A git work tree (`.git` is a folder, or a file in a linked work tree) is another project even without keyref markers.
const hasGit = (dir: string): boolean => existsSync(join(dir, ".git"));

function tokenFromEnvFile(root: string): string | null {
  const text = readSmall(join(root, ".env"), MAX_ENV_FILE_BYTES);
  if (text === null) return null;
  for (const line of text.split(/\r?\n/)) {
    const found = TOKEN_LINE_RE.exec(line);
    if (!found || line.trimStart().startsWith("#")) continue;
    const value = (found[1] ?? "").replace(/^(["'])(.*)\1$/, "$2");
    if (value !== "") return value;
  }
  return null;
}

function globalToken(): string | null {
  const text = readSmall(join(dataDir(), "global-token"), 4096);
  const token = text?.trim() ?? "";
  return token === "" ? null : token;
}

export type TokenPurpose = "register" | "use";

// S11, D44: a folder that looks like a project (keyref markers or git) but has no token of its own never lends the
// global token to `use`, so a cloned repository cannot receive values without `keyref init` and an approval.
// `register` (store, request-input, search) lets the value flow into the vault only, so it may use the global token.
export function readToken(start: string, env: NodeJS.ProcessEnv, purpose: TokenPurpose): string | null {
  const fromEnv = env.KEYREF_TOKEN;
  if (fromEnv) return fromEnv;
  const root = findRoot(start);
  const fromFile = root === null ? null : tokenFromEnvFile(root);
  if (fromFile !== null) return fromFile;
  const looksLikeProject = root !== null || searchedFolders(start, []).some(hasGit);
  if (looksLikeProject && purpose === "use") {
    throw new KeyrefError("unauthorized", "this project has no keyref token: run `keyref init` in the project folder");
  }
  return globalToken();
}
