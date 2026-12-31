// AI-GUIDE.md must name every tool and every error an AI can receive, and must not invent a tool, error code or command.
// Read as files; nothing is run.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");
const guide = readFileSync(join(ROOT, "AI-GUIDE.md"), "utf8");

const sourceText = (): string => {
  const files = readdirSync(SRC).filter((name) => name.endsWith(".ts"));
  return files.map((name) => readFileSync(join(SRC, name), "utf8")).join("\n");
};

const ERROR_CODES = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "payload_too_large",
  "locked",
  "protocol_mismatch",
  "rate_limited",
  "setup_required",
  "wrong_password",
  "wrong_initial_key",
  "weak_params",
  "integrity",
  "io",
  "git",
  "timeout",
  "unavailable",
  "internal",
] as const;

const TOOLS = ["vault_store", "vault_scan_file", "vault_register", "vault_request_input", "vault_search", "vault_use"] as const;

const CLI = readFileSync(join(SRC, "cli.ts"), "utf8");
const COMMANDS = [...CLI.matchAll(/^ {2}([a-z]+):/gm)].map((m) => m[1]!);

describe("AI-GUIDE.md matches the source", () => {
  test("every tool name, error code and command in the guide exists in the source", () => {
    const src = sourceText();
    for (const name of guide.match(/vault_[a-z_]+/g) ?? []) expect(src).toContain(name);
    for (const code of guide.match(/`[a-z_]+`/g) ?? []) {
      const word = code.slice(1, -1);
      if ((ERROR_CODES as readonly string[]).includes(word)) expect(src).toContain(`"${word}"`);
    }
    // A `keyref <name>` in the guide must be a command in the CLI table (src/cli.ts).
    // A backtick command `keyref <name>` must be a name in the CLI table. Prose ("keyref keeps") is not a command.
    const mentioned = [...new Set((guide.match(/`keyref ([a-z]+)/g) ?? []).map((name) => name.slice("`keyref ".length)))];
    expect(mentioned.length).toBeGreaterThan(0);
    for (const word of mentioned) expect(COMMANDS).toContain(word);
    expect(COMMANDS).toEqual(["daemon", "run", "status", "setup", "open", "init", "mcp", "hook"]);
    expect(guide).not.toContain("vault_delete");
    expect(guide).not.toContain("vault_list");
  });

  test("every tool and every error an AI can receive is in the guide", () => {
    for (const tool of TOOLS) expect(guide).toContain(tool);
    for (const code of ERROR_CODES) expect(guide).toContain(code);
    expect(guide).toContain("unknown tool");
    expect(guide).toContain("invalid request");
    expect(guide).toContain("unexpected error in keyref mcp");
    expect(guide).toContain("pending");
    expect(guide).toContain("granted");
    expect(guide).toContain("denied");
  });
});
