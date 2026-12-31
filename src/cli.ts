// Command table. Each command lazily imports its module so `keyref run` does not load the daemon.
import pkg from "../package.json" with { type: "json" };
import { call } from "./client";
import { KeyrefError } from "./errors";
import { dataDir } from "./platform";
import { WEB_PORT } from "./protocol";
import { HERE_ONLY, isHereOnly } from "./state-files";

type Command = () => Promise<{ main(argv: readonly string[]): Promise<number> }>;

const OPEN_TARGETS = ["home", "unlock", "setup"] as const;
type OpenTarget = (typeof OPEN_TARGETS)[number];
const RESET_ACCESS_FLAG = "--reset-access";

// The day as the computer's own calendar shows it, not the UTC one.
const localDay = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const keyCheckText = (k: { stage: string; dueAt: string }): string =>
  k.stage === "ok" ? `key check: next on ${localDay(k.dueAt)}` : "key check: needed: type the initial key on the keyref screen (keyref open)";

const statusCommand: Command = async () => ({
  async main() {
    const s = await call("/v1/status", {});
    const hereOnly = s.state !== "setup-required" && isHereOnly(dataDir(), s.sync);
    const lines = [
      `keyref ${pkg.version}`,
      `state: ${s.state}`,
      `sync: ${hereOnly ? HERE_ONLY : s.sync.status}${s.sync.problem ? ` (${s.sync.problem})` : ""}`,
      `web: ${s.webUrl ?? "not running"}`,
      ...(s.keyCheck ? [keyCheckText(s.keyCheck)] : []),
      ...(s.webUrl === null
        ? [`The screen could not be started: port ${WEB_PORT} may be in use by another program. keyref open will not work until it is free; stop that program and start keyref again.`]
        : []),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  },
});

const openCommand: Command = async () => ({
  async main(argv) {
    const resetAccess = argv.includes(RESET_ACCESS_FLAG);
    const rest = argv.filter((arg) => arg !== RESET_ACCESS_FLAG);
    const target = (rest[0] ?? "home") as OpenTarget;
    if (!OPEN_TARGETS.includes(target) || rest.length > 1) {
      process.stderr.write(`usage: keyref open [${OPEN_TARGETS.join("|")}] [${RESET_ACCESS_FLAG}]\n`);
      return 2;
    }
    const { url } = await call("/v1/open", resetAccess ? { target, resetAccess } : { target });
    process.stdout.write(`${url}\n`);
    if (resetAccess) process.stderr.write("The web access key was replaced: pages opened before this must be opened again with keyref open.\n");
    return 0;
  },
});

// First setup happens on the screen (the initial key is shown there and nowhere else): this only opens it.
const setupCommand: Command = async () => ({
  async main() {
    const { url } = await call("/v1/open", { target: "setup" });
    process.stdout.write(`${url}\n`);
    return 0;
  },
});

const commands: Readonly<Record<string, Command>> = {
  daemon: async () => {
    const [{ main }, { startWeb }, { createDaemonSync }, { createDaemonSetup }, { createDaemonGate }, { createDaemonRestore }, { createDaemonBackup }] = await Promise.all([
      import("./daemon"),
      import("./web"),
      import("./sync"),
      import("./setup"),
      import("./repo-gate"),
      import("./restore"),
      import("./backup"),
    ]);
    let sync: ReturnType<typeof createDaemonSync> | null = null; // the backup and the restore keep and merge through the same one
    return {
      main: (argv) =>
        main(argv, {
          web: (core, home) => startWeb(core, { home }),
          sync: (core) => (sync = createDaemonSync(core, dataDir())),
          setup: (core) => createDaemonSetup(core, dataDir()),
          remote: (core, forgetSeen) => createDaemonGate(core, dataDir(), forgetSeen),
          restore: (core) => createDaemonRestore(core, dataDir(), () => sync),
          backup: (core) => createDaemonBackup(core, dataDir(), () => sync),
        }),
    };
  },
  run: () => import("./run"),
  status: statusCommand,
  setup: setupCommand,
  open: openCommand,
  init: () => import("./init"),
  mcp: () => import("./mcp"),
  hook: () => import("./hook"),
};

export async function main(argv: readonly string[]): Promise<number> {
  const [name, ...rest] = argv;
  const command = name === undefined ? undefined : commands[name];
  if (!command) {
    process.stderr.write(`usage: keyref <${Object.keys(commands).join("|")}> [args]\n`);
    return 2;
  }
  try {
    return await (await command()).main(rest);
  } catch (err) {
    // Error messages never carry values (S5), so printing them is safe.
    process.stderr.write(`keyref: ${err instanceof KeyrefError ? err.message : "unexpected error"}\n`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
