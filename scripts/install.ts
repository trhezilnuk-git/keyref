// Installs keyref for the current user: builds the exe, replaces <data folder>/app/keyref, registers autostart and PATH.
// Run it from the repository folder: `bun run install-app`. The wiring below is the only place real tools are used.
import { resolve } from "node:path";
import { call } from "../src/client";
import { install } from "../src/install";
import { buildExe } from "../src/install-build";
import { pidAliveNow, readLockInfo } from "../src/lock";
import { autostartIsOn, dataDir, ensureDataDir, restrictAccess, runTool, secureDir, setAutostart } from "../src/platform";

async function run(cmd: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if ((await proc.exited) !== 0) throw new Error(`${cmd[0]} failed`);
}

const PROBE_TIMEOUT_MS = 5_000; // D101: a busy daemon on a slow machine may miss 1 s and would then not be stopped
const RESTART_TIMEOUT_MS = 30_000;

// `keyref status` starts the daemon hidden and ends, as login does; only this child is ended if it hangs.
async function startDaemon(exe: string): Promise<void> {
  const proc = Bun.spawn([exe, "status"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), RESTART_TIMEOUT_MS);
  const code = await proc.exited.finally(() => clearTimeout(timer));
  if (code !== 0) throw new Error(`keyref status exited with ${code}`);
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, ".."); // not URL.pathname: that is "/C:/..." on Windows
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const dir = dataDir();
  const result = await install({
    repoRoot,
    dataDir: dir,
    home,
    platform: process.platform,
    build: (outfile) => buildExe(repoRoot, outfile),
    sign: async (file) => {
      await run(["/usr/bin/codesign", "--remove-signature", file], repoRoot);
      await run(["/usr/bin/codesign", "--force", "--sign", "-", file], repoRoot);
    },
    probeInstance: () =>
      call("/v1/status", {}, undefined, { autostart: false, timeoutMs: PROBE_TIMEOUT_MS }).then(
        (status) => status.instance,
        () => null,
      ),
    readLock: () => readLockInfo(dir),
    killPid: (pid) => process.kill(pid),
    pidAlive: pidAliveNow,
    setAutostart: (on) => setAutostart(on),
    autostartOn: () => autostartIsOn(),
    secureDataDir: ensureDataDir,
    secureDir,
    restrict: restrictAccess,
    startDaemon,
    run: runTool,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  process.stdout.write(`installed ${result.exe}\n${result.notes.join("\n")}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`install failed: ${err instanceof Error ? err.message : "unexpected error"}\n`);
  process.exit(1);
});
