// `keyref run` gives the user's command the values of the folder's .env files, as a program started by Bun would get them. The app
// is built so that Bun does not read those files for keyref itself (src/install-build.ts): only the command sees these values.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { isAllowedEnvName } from "./protocol";

type Env = Readonly<Record<string, string | undefined>>;

// `\$`, `${NAME}`, `${NAME:-other}` and `$NAME`
const REFERENCE_RE = /\\\$|\$\{(\w+)(?::-([^}]*))?\}|\$(\w+)/g;

function parseFile(path: string): Env {
  try {
    return statSync(path).isFile() ? parseEnv(readFileSync(path, "utf8")) : {}; // not a file: reading a pipe would wait for ever
  } catch {
    return {}; // no such file, or not readable: the command starts without it, as before
  }
}

/** The later files win: .env, .env.<mode>, .env.local (not for tests), .env.<mode>.local. */
function filesFor(mode: string | undefined): string[] {
  const name = mode === "production" || mode === "test" ? mode : "development";
  return [".env", `.env.${name}`, ...(name === "test" ? [] : [".env.local"]), `.env.${name}.local`];
}

/**
 * The values of the .env files in `dir` that `env` does not set. Names that change how a program starts or that belong to keyref
 * (the rule for .env.refs) are left out: a file in a project must not load code into the command that holds the real keys.
 */
export function readDotEnv(dir: string, env: Env): Record<string, string> {
  const name = (key: string): string => (process.platform === "win32" ? key.toUpperCase() : key);
  const taken = new Set(Object.keys(env).filter((key) => env[key] !== undefined).map(name));
  const read = filesFor(env.NODE_ENV).reduce<Env>((all, file) => ({ ...all, ...parseFile(join(dir, file)) }), {});
  // In file order, as Bun does it: a value sees the finished values above it.
  const values = Object.entries(read).reduce<Env>((all, [key, value = ""]) => ({ ...all, [key]: expand(value, { ...all, ...env }) }), read);
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => (value === undefined || taken.has(name(key)) || !isAllowedEnvName(key.toUpperCase()) ? [] : [[key, value]])),
  );
}

// The command does not get keyref's own variables (src/run.ts), so no value may carry one under another name.
const expand = (value: string, known: Env): string =>
  value.replace(REFERENCE_RE, (whole, braced?: string, other = "", bare?: string) => {
    if (whole === "\\$") return "$";
    const name = braced ?? bare ?? "";
    return name.toUpperCase().startsWith("KEYREF_") ? other : (known[name] ?? other);
  });
