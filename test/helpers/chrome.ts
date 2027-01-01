// The Chrome the screen tests run in. It is never skipped: where there is none, the tests fail and say where they looked.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { removeDir } from "./remove-dir";

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const START_MS = 45_000; // the first start on a fresh Windows machine is slow
const END_MS = 5_000;
const POLL_MS = 50;

type Env = Readonly<Record<string, string | undefined>>;

/** Where Chrome can be: CHROME alone when it is set, else the places its installer uses. */
export function chromePlaces(platform: string = process.platform, env: Env = process.env): string[] {
  if (env.CHROME) return [env.CHROME];
  if (platform !== "win32") return [MAC_CHROME];
  // ProgramW6432: a 32-bit process gets the x86 folder as ProgramFiles
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
  return [...new Set(roots)].map((root) => win32.join(root, "Google", "Chrome", "Application", "chrome.exe"));
}

export function findChrome(places: readonly string[] = chromePlaces(), exists: (path: string) => boolean = existsSync): string {
  const found = places.find(exists);
  if (found === undefined) throw new Error(`Google Chrome is needed for this test and is not here. Looked at: ${places.join(", ") || "no place (none of ProgramFiles, ProgramFiles(x86), LOCALAPPDATA is set)"}. Set CHROME to its path.`);
  return found;
}

export type Send = (method: string, params?: object, sessionId?: string) => Promise<any>;

/** A headless Chrome with a profile of its own. close() ends only this one, by its own connection and handle, then removes the profile. */
export async function startChrome(): Promise<{ send: Send; close: () => Promise<void> }> {
  const program = findChrome();
  const profile = mkdtempSync(join(tmpdir(), "kr-test-chrome-"));
  // no crash reporter: it outlives Chrome for a moment and keeps files of the profile open on Windows
  const chrome = Bun.spawn([program, "--headless=new", "--use-mock-keychain", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-breakpad", "about:blank"], { stdout: "ignore", stderr: "ignore" });
  let ws: WebSocket | null = null;
  let last = 0;
  const waiting = new Map<number, { resolve: (result: any) => void; reject: (err: Error) => void; method: string }>();
  const send: Send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (ws?.readyState !== WebSocket.OPEN) return reject(new Error(`${method}: Chrome is not connected`));
      const id = ++last;
      waiting.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const close = async (): Promise<void> => {
    // Asked to end, Chrome ends its own renderers first. Killed, it leaves them on Windows for a moment, with the profile open.
    void send("Browser.close").catch(() => {});
    await Promise.race([chrome.exited, Bun.sleep(ws ? END_MS : 0)]);
    chrome.kill();
    await chrome.exited;
    ws?.close();
    await removeDir(profile);
  };
  try {
    const address = await portOf(profile, () => chrome.exitCode);
    ws = new WebSocket(address);
    ws.onmessage = (m) => {
      const reply = JSON.parse(String(m.data)) as { id?: number; result?: unknown; error?: { message: string } };
      const call = reply.id === undefined ? undefined : waiting.get(reply.id);
      if (!call) return;
      waiting.delete(reply.id!);
      if (reply.error) call.reject(new Error(`${call.method}: ${reply.error.message}`));
      else call.resolve(reply.result);
    };
    ws.onclose = () => {
      for (const call of waiting.values()) call.reject(new Error(`${call.method}: Chrome ended`));
      waiting.clear();
    };
    await new Promise((resolve, reject) => ((ws!.onopen = resolve), (ws!.onerror = () => reject(new Error("no connection to Chrome")))));
    return { send, close };
  } catch (err) {
    await close();
    throw err;
  }
}

async function portOf(profile: string, exitCode: () => number | null): Promise<string> {
  const file = join(profile, "DevToolsActivePort");
  for (const end = Date.now() + START_MS; Date.now() < end; await Bun.sleep(POLL_MS)) {
    if (exitCode() !== null) throw new Error(`Chrome ended before it was ready, exit ${exitCode()}`);
    const [port, path] = readOrEmpty(file).split("\n");
    if (port && path) return `ws://127.0.0.1:${port}${path.trim()}`;
  }
  throw new Error(`Chrome gave no port within ${START_MS / 1000} s`);
}

/** Empty while it is not there, or while Chrome is writing it (Windows does not let others read then). */
function readOrEmpty(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
