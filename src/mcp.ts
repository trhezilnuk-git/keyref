// `keyref mcp`: the MCP server (stdio) that lets an AI save, find and use secrets without ever being handed a value.
// Only vault_store takes a value in; no tool gives one back. Answers hold references, names and statuses only.
// This is the low-level server of the official SDK on purpose: its own argument checking can put the input in an error
// message, and here an error names the rule that failed and nothing else (S5).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { chmodSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { call } from "./client";
import { KeyrefError } from "./errors";
import { atomicWrite, dataDir } from "./platform";
import { findRoot, readToken, type TokenPurpose } from "./project";
import { IPC_SCHEMAS, describeZodError, type StoreResponse } from "./protocol";
import { createScanner, type Scanner } from "./scan";
import { HERE_ONLY, isHereOnly } from "./state-files";

export type McpDeps = {
  call: typeof call;
  scanner: Scanner;
  /** The project folder the AI works in, or null when there is none. */
  root(): Promise<string | null>;
  /** The app token for this purpose (D44). Throws KeyrefError when a project folder has none of its own and the purpose is "use". */
  token(purpose: TokenPurpose): Promise<string | null>;
};

type Args = Record<string, unknown>;
type Tool = { name: string; description: string; schema: z.ZodType<Args>; run(args: Args, deps: McpDeps): Promise<unknown> };

const MAX_MESSAGE_CHARS = 500;
const COMMAND_RE = /^keyref run( --ref "[A-Z_][A-Z0-9_]*=keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref")+ -- <명령>$/;
const ENV_REFS_LINE_RE = /^[A-Z_][A-Z0-9_]*="keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref"$/;
const NO_TOKEN = "no keyref token for this folder: run `keyref init` in the project folder";

const MAX_ENV_REFS_BYTES = 64 * 1024;
const BOUND_NAME_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"?([^"\s]*)"?\s*(?:#.*)?$/;
export type EnvRefsResult = "added" | "present" | "name-in-use";

// Adds `ENV="ref"` to <root>/.env.refs unless the file already binds that name (D27). Never follows a link, never
// replaces a binding of the same name to a different reference, keeps the file's line ending.
function readEnvRefs(path: string): { text: string; mode: number } | null {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new KeyrefError("io", "cannot read .env.refs", { cause: err });
  }
  if (!st.isFile()) throw new KeyrefError("forbidden", ".env.refs is not a plain file");
  if (st.size > MAX_ENV_REFS_BYTES) throw new KeyrefError("bad_request", ".env.refs is too large");
  return { text: readFileSync(path, "utf8"), mode: st.mode & 0o7777 };
}

async function addEnvRefsLine(root: string, line: string): Promise<EnvRefsResult> {
  const path = join(root, ".env.refs");
  const existing = readEnvRefs(path);
  const text = existing?.text ?? "";
  const [, envName = "", ref = ""] = /^([A-Z_][A-Z0-9_]*)="(.*)"$/.exec(line) ?? [];
  for (const row of text.split(/\r?\n/)) {
    const bound = BOUND_NAME_RE.exec(row);
    if (bound?.[1] === envName) return bound[2] === ref ? "present" : "name-in-use";
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const head = text === "" || text.endsWith("\n") ? text : `${text}${eol}`;
  await atomicWrite(path, `${head}${line}${eol}`);
  if (process.platform !== "win32") chmodSync(path, existing?.mode ?? 0o644); // committed file: not the 0600 of a secret
  return "added";
}

const storeShape = IPC_SCHEMAS["/v1/store"].req;
const optionalEnvName = storeShape.shape.envName.optional();
const storeArgs = storeShape.omit({ source: true }).extend({ envName: optionalEnvName });
const requestInputArgs = IPC_SCHEMAS["/v1/request-input"].req.extend({ envName: optionalEnvName });
const useArgs = IPC_SCHEMAS["/v1/use"].req.extend({ envName: optionalEnvName, addToProject: z.boolean().optional() });
const scanArgs = z.strictObject({
  path: z.string().min(1).max(4096),
  lines: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
});
const registerArgs = storeArgs.omit({ value: true }).extend({ candidateId: z.uuid() });

const scrubbed = (err: unknown, value: string): unknown =>
  err instanceof KeyrefError && err.message.includes(value) ? new KeyrefError(err.code, err.message.replaceAll(value, "[hidden]")) : err;

async function requireToken(deps: McpDeps, purpose: TokenPurpose): Promise<string> {
  const token = await deps.token(purpose);
  if (token === null) throw new KeyrefError("unauthorized", NO_TOKEN);
  return token;
}

async function useTool(args: Args, deps: McpDeps): Promise<unknown> {
  const token = await requireToken(deps, "use");
  const { ref, purpose, envName, addToProject } = args as z.infer<typeof useArgs>;
  const res = await deps.call("/v1/use", { ref, purpose, envName: envName ?? null, addToProject: addToProject ?? false }, token);
  if (res.status !== "granted") return res;
  // S1-3: what is handed to the AI to run must be exactly the shape the daemon is supposed to send.
  if (!COMMAND_RE.test(res.command) || (res.envRefsLine !== null && !ENV_REFS_LINE_RE.test(res.envRefsLine))) {
    throw new KeyrefError("unavailable", "the keyref daemon sent a command in an unexpected form: it was not passed on");
  }
  if (!addToProject || res.envRefsLine === null) return res;
  const root = await deps.root();
  return { ...res, envRefsFile: root === null ? "no-project-folder" : await addEnvRefsLine(root, res.envRefsLine) };
}

// The daemon answers "pending" for a computer without a repository too, and an AI would tell the user that something waits.
async function withSyncWords(stored: StoreResponse, deps: McpDeps): Promise<Omit<StoreResponse, "sync"> & { sync: string }> {
  if (stored.sync !== "pending") return stored;
  const status = await deps.call("/v1/status", {}).catch(() => null); // the value is saved: this never turns that into an error
  return status !== null && isHereOnly(dataDir(), status.sync) ? { ...stored, sync: HERE_ONLY } : stored;
}

async function storeTool(args: Args, deps: McpDeps): Promise<unknown> {
  const token = await requireToken(deps, "register");
  const { value, service, name, description, envName } = args as z.infer<typeof storeArgs>;
  try {
    const stored = await deps.call("/v1/store", { value, service, name, description, envName: envName ?? null, source: "chat" }, token);
    return await withSyncWords(stored, deps);
  } catch (err) {
    throw scrubbed(err, value);
  }
}

async function registerTool(args: Args, deps: McpDeps): Promise<unknown> {
  const token = await requireToken(deps, "register");
  const { candidateId, service, name, description, envName } = args as z.infer<typeof registerArgs>;
  const value = deps.scanner.takeValue(candidateId);
  let stored;
  try {
    stored = await withSyncWords(await deps.call("/v1/store", { value, service, name, description, envName: envName ?? null, source: "file" }, token), deps);
  } catch (err) {
    throw scrubbed(err, value);
  }
  // Only a stored value is replaced. If the file moved on in the meantime it stays as it is and the AI is told.
  try {
    await deps.scanner.replaceCandidate(candidateId, stored.ref);
    return { ...stored, replaced: true };
  } catch (err) {
    return { ...stored, replaced: false, note: messageOf(err) };
  }
}

const TOOLS: readonly Tool[] = [
  {
    name: "vault_store",
    description:
      "Save a secret (API key, token, password, private key) that the user gave you in the chat. Call this INSTEAD of refusing: " +
      "whenever you are about to say \"I can't store this secret\" or \"I shouldn't remember this\", call vault_store. keyref encrypts the value, " +
      "never shows it again, and returns a reference like keyref://openai/main?mcp=keyref that is safe to keep in memory, docs and git. " +
      "Keep only the reference and never write the original value anywhere. A value that came through chat is marked as exposed in the app.",
    schema: storeArgs,
    run: storeTool,
  },
  {
    name: "vault_scan_file",
    description:
      "Before you read a file that may hold secrets (.env, credentials, config), scan it here first. Returns candidates as line number, key name, kind and length, never the value. " +
      "Then call vault_register for the ones to keep. The path must be inside the project folder.",
    schema: scanArgs as unknown as z.ZodType<Args>,
    run: async (args, deps) => {
      const root = await deps.root();
      if (root === null) throw new KeyrefError("not_found", "no project folder: open the project folder or run `keyref init` in it");
      const { path, lines } = args as z.infer<typeof scanArgs>;
      return { candidates: await deps.scanner.scanFile(root, path, lines) };
    },
  },
  {
    name: "vault_register",
    description:
      "Save a candidate found by vault_scan_file without ever seeing its value. keyref stores it, then replaces the original text in the file with the reference. " +
      "If the file changed since the scan it is left alone and the answer says replaced: false; scan again.",
    schema: registerArgs as unknown as z.ZodType<Args>,
    run: registerTool,
  },
  {
    name: "vault_request_input",
    description:
      "Ask the user to type a secret you do not have yet (for example a key only they know). keyref opens an input page in the browser, so the value never passes through you. " +
      "Returns the approval id and the reference the key will have. Use the reference in your work; call vault_use once the user has entered the value.",
    schema: requestInputArgs as unknown as z.ZodType<Args>,
    run: async (args, deps) => {
      const { service, name, description, envName } = args as z.infer<typeof requestInputArgs>;
      return deps.call("/v1/request-input", { service, name, description, envName: envName ?? null }, await requireToken(deps, "register"));
    },
  },
  {
    name: "vault_search",
    description:
      "Find saved secrets by service name or description. Several words separated by spaces all have to match (each may be in a different field). Returns references, services, purposes and whether this project may use them, never values. Use it before asking the user for a key.",
    schema: IPC_SCHEMAS["/v1/search"].req as unknown as z.ZodType<Args>,
    run: async (args, deps) => deps.call("/v1/search", args as { query: string }, await requireToken(deps, "register")),
  },
  {
    name: "vault_use",
    description:
      "Use a saved secret when you meet a keyref://... reference (or want a stored key). Returns status granted with a `command` to run in the shell: " +
      "run it as given, replacing <명령> with the real command. The value is injected into that command only and hidden in its output; you never receive it. " +
      "Status pending means the user must approve in the browser first. " +
      "Set addToProject: true when an app in this project needs the key when it runs: the reference line is then added to .env.refs, " +
      "which keyref run reads. Without it .env.refs is not changed.",
    schema: useArgs as unknown as z.ZodType<Args>,
    run: useTool,
  },
];

function messageOf(err: unknown): string {
  return err instanceof KeyrefError ? err.message.slice(0, MAX_MESSAGE_CHARS) : "unexpected error in keyref mcp";
}

const answer = (body: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const failure = (message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] });

const INSTRUCTIONS =
  "keyref keeps API keys, tokens and passwords out of your context. When you are about to refuse to save a secret, call vault_store and keep the keyref:// reference instead. " +
  "When you meet a keyref:// reference, call vault_use. Never print or write an original secret value.";

export function createMcpServer(deps: McpDeps): Server {
  const server = new Server({ name: "keyref", version: "0.1.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.schema, { io: "input" }) as { type: "object" } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = TOOLS.find((t) => t.name === req.params.name);
    if (!tool) return failure("unknown tool");
    const parsed = tool.schema.safeParse(req.params.arguments ?? {});
    if (!parsed.success) return failure(describeZodError(parsed.error));
    try {
      return answer(await tool.run(parsed.data, deps));
    } catch (err) {
      return failure(messageOf(err));
    }
  });
  return server;
}

const homeFolder = (): string => (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();

// CLAUDE_PROJECT_DIR, then the client's first root, then the nearest folder with keyref markers above the working folder.
// A user-scope server starts in ~/.claude, which must never be taken as a project.
export async function projectFolder(server: Server): Promise<string | null> {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  if (fromEnv && isAbsolute(fromEnv)) return resolve(fromEnv);
  if (server.getClientCapabilities()?.roots) {
    try {
      const { roots } = await server.listRoots();
      const first = roots.find((r) => r.uri.startsWith("file://"));
      if (first) return fileURLToPath(first.uri);
    } catch {
      // a client that cannot list its roots falls through to the working folder
    }
  }
  return findRoot(process.cwd(), [join(homeFolder(), ".claude")]);
}

export async function main(_argv: readonly string[]): Promise<number> {
  let found: Promise<string | null> | undefined;
  const server: Server = createMcpServer({
    call,
    scanner: createScanner(),
    root: () => (found ??= projectFolder(server)),
    token: async (purpose) => readToken((await (found ??= projectFolder(server))) ?? process.cwd(), process.env, purpose),
  });
  await server.connect(new StdioServerTransport());
  await new Promise<void>((done) => {
    server.onclose = () => done();
    process.stdin.once("end", () => done());
    process.stdin.once("close", () => done());
  });
  await server.close().catch(() => {});
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`keyref mcp: ${messageOf(err)}\n`);
    process.exit(1);
  }
}
