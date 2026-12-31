// Contract between keyref processes (IPC) and between the daemon and the browser UI (web types).
// This file is the single source of truth. Change it first, then tell the consumers.
import { z } from "zod";
import { KeyrefError, type ErrorCode } from "./errors";
import { normalizeRoot, type Mark } from "./folder";
import type { SyncState } from "./types";

export const PROTOCOL_VERSION = 1;
export const MAX_LINE_BYTES = 1_048_576;
export const MAX_VALUE_BYTES = 32_767; // Windows environment variable value limit
export const WEB_PORT = 47653;
export const MAX_RESOLVE_REFS = 50;

export const IPC_PATHS = [
  "/v1/status",
  "/v1/init",
  "/v1/search",
  "/v1/store",
  "/v1/request-input",
  "/v1/use",
  "/v1/resolve",
  "/v1/open",
] as const;
export type IpcPath = (typeof IPC_PATHS)[number];

/** Paths that need a project token. The others are open to any client that passed the hello check. */
export const TOKEN_PATHS: ReadonlySet<IpcPath> = new Set<IpcPath>([
  "/v1/search",
  "/v1/store",
  "/v1/request-input",
  "/v1/use",
  "/v1/resolve",
]);

const SLUG_RE = /^[a-z0-9-]{1,64}$/;
const REF_RE = /^keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const FORBIDDEN_ENV_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "COMSPEC",
  "PATHEXT",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
  "BUN_BE_BUN",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
]);
const FORBIDDEN_ENV_PREFIXES = ["DYLD_", "LD_", "GIT_", "KEYREF_"] as const;
// D56: control characters, invisible format characters (Cf: zero width, direction overrides, isolates, BOM) and the
// line and paragraph separators change how text looks without changing what it says.
const UNSAFE_CHAR_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ODD_SPACE_RE = /(?! )\p{Zs}/u; // any space but U+0020
const NAME_RE = /^[A-Za-z0-9\uAC00-\uD7A3 ._-]+$/;

/** True when text has nothing that hides or reshapes it. Line breaks pass only when asked for (`\n` or `\r\n`). */
export function isPlainText(text: string, allowLineBreaks = false): boolean {
  return !UNSAFE_CHAR_RE.test(allowLineBreaks ? text.replaceAll("\r\n", "\n").replaceAll("\n", "") : text);
}

export function makeRef(service: string, name: string): string {
  if (!SLUG_RE.test(service) || !SLUG_RE.test(name)) {
    throw new KeyrefError("bad_request", "service and name must match ^[a-z0-9-]{1,64}$");
  }
  return `keyref://${service}/${name}?mcp=keyref`;
}

export function isAllowedEnvName(name: string): boolean {
  if (name.length > 128 || !ENV_NAME_RE.test(name)) return false;
  if (FORBIDDEN_ENV_NAMES.has(name)) return false;
  return !FORBIDDEN_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

// Rule names only: zod's default messages and the raw input never reach a response or a log (S5).
export function describeZodError(error: z.ZodError): string {
  const parts = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(body)";
    const format = "format" in issue && typeof issue.format === "string" ? `:${issue.format}` : "";
    const rule = issue.code === "custom" ? issue.message : `${issue.code}${format}`;
    return `${path}: ${rule}`;
  });
  return `invalid request: ${parts.join("; ")}`;
}

const service = z.string().regex(SLUG_RE);
const refSchema = z.string().max(200).regex(REF_RE);
const envName = z.string().refine(isAllowedEnvName, { error: "env_name" });
const nullableEnvName = envName.nullable();
const text500 = z.string().min(1).max(500).refine((v) => isPlainText(v, true), { error: "unsafe_chars" });
const uuid = z.uuid();
const value = z
  .string()
  .min(1)
  .refine((v) => Buffer.byteLength(v, "utf8") <= MAX_VALUE_BYTES, { error: "value_bytes" });
// A name is letters, digits, Hangul syllables, space and . _ - once composed (NFC): macOS hands over decomposed Hangul.
// D58: edges and runs of spaces are tidied, not refused (`my-app ` is `my-app`); spaces of other kinds are refused,
// because they look like a space and are not one.
const displayName = z
  .string()
  .transform((v) => v.normalize("NFC").replace(/^ +| +$/g, "").replace(/ {2,}/g, " "))
  .pipe(z.string().min(1).max(100).regex(NAME_RE, { error: "name_chars" }));
const projectRoot = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => isPlainText(v), { error: "unsafe_chars" })
  .refine((v) => !ODD_SPACE_RE.test(v), { error: "odd_space" })
  .transform(normalizeRoot);

export const SyncStateSchema: z.ZodType<SyncState> = z.strictObject({
  status: z.enum(["synced", "pending"]),
  lastSyncedAt: z.string().nullable(),
  lastSeenRemote: z.string().nullable(),
  problem: z.enum(["offline", "auth", "public-repo", "rollback", "corrupt", "stuck"]).nullable(),
});

export const CoreStateSchema = z.enum(["setup-required", "locked", "unlocked"]);
export type CoreState = z.infer<typeof CoreStateSchema>;

const initRequest = z.union([
  z
    .strictObject({
      name: displayName,
      root: projectRoot.nullable(),
      global: z.boolean(),
    })
    .refine((v) => !(v.global && v.root !== null), { error: "global_root", path: ["root"] }),
  z.strictObject({ approvalId: uuid }),
]);

const initResponse = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("pending"), approvalId: uuid, url: z.string() }),
  z.strictObject({ status: z.literal("approved"), token: z.string(), projectId: z.string() }),
  z.strictObject({ status: z.literal("denied") }),
]);

const useResponse = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("granted"),
    envName: z.string(),
    command: z.string(), // the command to run, one line, nothing else
    envRefsLine: z.string().nullable(), // line for .env.refs when addToProject is set and the project has a root
  }),
  z.strictObject({ status: z.literal("pending"), approvalId: uuid, url: z.string() }),
  z.strictObject({ status: z.literal("denied") }),
]);

export const IPC_SCHEMAS = {
  "/v1/status": {
    req: z.strictObject({}),
    res: z.strictObject({
      protocol: z.literal(PROTOCOL_VERSION),
      appVersion: z.string(),
      instance: z.string(),
      state: CoreStateSchema,
      sync: SyncStateSchema,
      webUrl: z.string().nullable(),
      // D135 (A7): the stage and the due date only; optional so a newer client still reads an older daemon
      keyCheck: z.strictObject({ stage: z.enum(["ok", "due", "overdue"]), dueAt: z.string() }).nullable().optional(),
    }),
  },
  "/v1/init": { req: initRequest, res: initResponse },
  "/v1/search": {
    req: z.strictObject({ query: z.string().max(200) }),
    res: z.strictObject({
      items: z.array(
        z.strictObject({
          ref: z.string(),
          service: z.string(),
          description: z.string(),
          envName: z.string().nullable(),
          granted: z.boolean(),
        }),
      ),
    }),
  },
  "/v1/store": {
    req: z.strictObject({
      value,
      service,
      name: service,
      description: text500,
      envName: nullableEnvName,
      source: z.enum(["chat", "file"]),
    }),
    res: z.strictObject({ ref: z.string(), created: z.boolean(), sync: z.enum(["synced", "pending"]) }),
  },
  "/v1/request-input": {
    req: z.strictObject({ service, name: service, description: text500, envName: nullableEnvName }),
    res: z.strictObject({ approvalId: uuid, ref: z.string(), url: z.string() }),
  },
  "/v1/use": {
    req: z.strictObject({ ref: refSchema, purpose: text500, envName: nullableEnvName, addToProject: z.boolean() }),
    res: useResponse,
  },
  "/v1/resolve": {
    req: z.strictObject({
      refs: z.array(z.strictObject({ envName, ref: refSchema })).min(1).max(MAX_RESOLVE_REFS),
    }),
    res: z.strictObject({ values: z.array(z.strictObject({ envName: z.string(), value: z.string() })) }),
  },
  "/v1/open": {
    req: z.strictObject({ target: z.enum(["home", "unlock", "setup", "approval"]), id: uuid.optional(), resetAccess: z.boolean().optional() }),
    res: z.strictObject({ url: z.string() }),
  },
} as const;

export type RequestOf<P extends IpcPath> = z.infer<(typeof IPC_SCHEMAS)[P]["req"]>;
export type ResponseOf<P extends IpcPath> = z.infer<(typeof IPC_SCHEMAS)[P]["res"]>;

export type InitRequest = RequestOf<"/v1/init">;
export type InitResponse = ResponseOf<"/v1/init">;
export type SearchRequest = RequestOf<"/v1/search">;
export type SearchResponse = ResponseOf<"/v1/search">;
export type StoreRequest = RequestOf<"/v1/store">;
export type StoreResponse = ResponseOf<"/v1/store">;
export type RequestInputRequest = RequestOf<"/v1/request-input">;
export type RequestInputResponse = ResponseOf<"/v1/request-input">;
export type UseRequest = RequestOf<"/v1/use">;
export type UseResponse = ResponseOf<"/v1/use">;
export type ResolveRequest = RequestOf<"/v1/resolve">;
export type ResolveResponse = ResponseOf<"/v1/resolve">;

export const HelloSchema = z.strictObject({ v: z.number().int(), hello: z.string().regex(/^[0-9a-f]{32}$/) });
export const IpcRequestSchema = z.strictObject({
  v: z.number().int(),
  id: z.string().min(1).max(64),
  path: z.enum(IPC_PATHS),
  token: z.string().max(256).nullable(),
  body: z.unknown(),
});
export type IpcRequest = z.infer<typeof IpcRequestSchema>;

export type IpcErrorBody = { error: { code: ErrorCode; message: string; protocol?: number } };
export const IpcResponseSchema = z.object({
  v: z.number().int(),
  id: z.string(),
  status: z.number().int(),
  body: z.unknown(),
});
export type IpcResponse = z.infer<typeof IpcResponseSchema>;

// ---- Screen types (web contract, §4.3) ----

export type SecretSummary = {
  id: string;
  ref: string;
  service: string;
  name: string;
  description: string;
  envName: string | null;
  exposed: boolean;
  updatedAt: string;
  deviceId: string;
  deviceName: string | null; // null when this id has no sealed name yet (the screen says "unknown computer")
  thisDevice: boolean; // this computer wrote it: a flag, never part of the name
  deviceMark: string | null; // the first 8 characters of deviceId, only when another computer has a name that reads the same
  conflicts: readonly { updatedAt: string; deviceId: string; deviceName: string | null; thisDevice: boolean; deviceMark: string | null }[];
};

export type ProjectRef = { id: string; name: string; nameMarks: readonly Mark[]; root: string | null; rootMarks: readonly Mark[] | null };

export type Approval = {
  id: string;
  kind: "init" | "use" | "input";
  createdAt: string;
  project: { id: string | null; name: string; root: string | null } | null;
  ref: string | null;
  purpose: string | null;
  description: string | null;
  global: boolean; // init for every folder (D49): shown apart from a project request
  replacesProject: boolean; // init for a folder that already has a project (B9, D56); with the same name, approving drops its grants
  existingProjects: readonly ProjectRef[]; // those projects, so the screen can name them with their id
  similarProjects: readonly ProjectRef[]; // D58: other projects whose name or folder only looks the same
  marks: { name: readonly Mark[]; root: readonly Mark[] | null }; // the name and folder in runs; odd ones are not plain ASCII or Hangul
  oddChars: readonly string[]; // each odd character once as "U+0430 а", for a warning in words
};

export type ProjectView = { id: string; name: string; root: string | null; grants: readonly string[] };

export type AuditAction =
  | "store"
  | "use"
  | "resolve"
  | "update"
  | "delete"
  | "grant"
  | "revoke"
  | "init"
  | "unlock"
  | "lock"
  | "reveal"
  | "keycheck"; // D135: the initial key check passed; never anything of the key

export type AuditEntry = {
  at: string;
  action: AuditAction;
  ref: string | null;
  projectId: string | null;
  deviceId: string;
};
// What the screen gets for a log line: the entry and the computer's name beside its id (null when no name is stored for the id).
export type AuditItem = AuditEntry & { deviceName: string | null; thisDevice: boolean; deviceMark: string | null };
