// D146: a test that starts the program with its screen on the fixed port must not stop or weaken itself when the app already on
// this computer holds that port. It then builds or runs the program from a temporary copy of the source in which only the port
// number differs; every check runs the same. With the port free it uses the repository as it is. The app on the computer is never
// touched: the copy only reads who listens, by pid.
// The program uses repositories on github.com alone. A test that needs one in a folder asks for a copy in which that one line of the
// gate names the folder instead: the program itself has no setting for it (design 5.1).
import { copyFileSync, cpSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEB_PORT } from "../../src/protocol";
import { removeDir } from "./remove-dir";
import { webPortBusy } from "./web-port";

export interface ScreenSource {
  /** The screen port of the program under test. */
  readonly port: number;
  /** The folder to build or run the program from: the repository, or the copy. */
  readonly root: string;
  /** Who listened on the fixed port when the test began ("" when it was free). */
  readonly holderPid: string;
  /** Removes the copy (nothing when the repository was used). */
  remove(): Promise<void>;
}

const GITHUB_LINE = 'const GITHUB: GateTarget = { base: "https://github.com/", protocol: "https" };';
/** Names the folder of the repositories (with a final slash) for a program built from a copy with `folderRepos`. */
export const REPOS_ENV = "KEYREF_TEST_REPOS";
const PORT_LINE = `export const WEB_PORT = ${WEB_PORT};`;

/** The pid listening on a port, read with lsof ("" on Windows or when nobody listens). */
export const listenerPid = (port: number): string =>
  process.platform === "win32" ? "" : new TextDecoder().decode(Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).stdout).trim();

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

function changeLine(file: string, line: string, to: string): void {
  const text = readFileSync(file, "utf8");
  if (text.split(line).length !== 2) throw new Error(`${file} must hold "${line}" once: the copy changes only that line`);
  writeFileSync(file, text.replace(line, to));
}

function copyWith(repoRoot: string, port: number, folderRepos: boolean): string {
  const copy = mkdtempSync(join(tmpdir(), "kr-port-source-"));
  for (const name of ["src", "ui"]) cpSync(join(repoRoot, name), join(copy, name), { recursive: true });
  for (const name of ["package.json", "tsconfig.json", "INSTALL.html"]) copyFileSync(join(repoRoot, name), join(copy, name));
  symlinkSync(join(repoRoot, "node_modules"), join(copy, "node_modules"), "dir");
  changeLine(join(copy, "src", "protocol.ts"), PORT_LINE, `export const WEB_PORT = ${port};`);
  if (folderRepos) changeLine(join(copy, "src", "repo-gate.ts"), GITHUB_LINE, `const GITHUB: GateTarget = { base: process.env.${REPOS_ENV} ?? "", protocol: "file" };`);
  return copy;
}

export async function screenSource(repoRoot: string, opts: { folderRepos?: boolean } = {}): Promise<ScreenSource> {
  const busy = await webPortBusy();
  if (!busy && opts.folderRepos !== true) return { port: WEB_PORT, root: repoRoot, holderPid: "", remove: async () => {} };
  const port = busy ? freePort() : WEB_PORT;
  const copy = copyWith(repoRoot, port, opts.folderRepos === true);
  return {
    port,
    root: copy,
    holderPid: busy ? listenerPid(WEB_PORT) : "",
    remove: async () => {
      unlinkSync(join(copy, "node_modules")); // the link only: the project's own packages stay
      await removeDir(copy).catch(() => {});
    },
  };
}
