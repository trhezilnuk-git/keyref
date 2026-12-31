// A stand-in `gh` program on disk. It answers the five questions of the repository gate (src/repo-gate-check.ts) as for a private
// repository of the one signed-in account, whatever its name, and `{"visibility":"PRIVATE"}` to anything else. POSIX: a shell script. Windows has no
// shebang and finds only real executables on PATH, so there it is a small program compiled with `bun build --compile`.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "./remove-dir";

const ANSWER = '{"visibility":"PRIVATE"}';
const USER = '{"id":1001,"login":"me","type":"User"}';
const REPO = ['{"id":555,"full_name":"', '","private":true,"visibility":"private","fork":false,"owner_id":1001,"owner_type":"User","admin":true}'] as const;

// gh api --hostname github.com <path> --jq <filter>: the path is the fourth argument.
const SCRIPT = `#!/bin/sh
case "$1 $4" in
  "api user") echo '${USER}' ;;
  "api repos/"*/collaborators*) echo '[1001]' ;;
  "api repos/"*/invitations* | "api repos/"*/keys*) echo '[]' ;;
  "api repos/"*) echo '${REPO[0]}'"\${4#repos/}"'${REPO[1]}' ;;
  *) echo '${ANSWER}' ;;
esac
`;
const PROGRAM = `const [command, , , path = ""] = process.argv.slice(2);
const answer = () => {
  if (command !== "api") return ${JSON.stringify(ANSWER)};
  if (path === "user") return ${JSON.stringify(USER)};
  if (path.includes("/collaborators")) return "[1001]";
  if (/\\/(?:invitations|keys)\\?/.test(path)) return "[]";
  return ${JSON.stringify(REPO[0])} + path.replace("repos/", "") + ${JSON.stringify(REPO[1])};
};
console.log(answer());
`;

export async function writeFakeGh(binDir: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform !== "win32") {
    const path = join(binDir, "gh");
    writeFileSync(path, SCRIPT);
    chmodSync(path, 0o755);
    return path;
  }
  const work = mkdtempSync(join(tmpdir(), "kr-fakegh-"));
  try {
    const source = join(work, "gh.ts");
    writeFileSync(source, PROGRAM);
    const out = join(binDir, "gh.exe");
    const build = Bun.spawn([process.execPath, "build", "--compile", source, "--outfile", out], { cwd: work, stdout: "pipe", stderr: "pipe" });
    if ((await build.exited) !== 0) throw new Error(`could not build the fake gh: ${await new Response(build.stderr).text()}`);
    if (process.platform === "darwin") await signForMac(out); // only reached when a test forces the Windows kind on a Mac
    return out;
  } finally {
    await removeDir(work);
  }
}

// A fresh bun-compiled binary is killed by macOS until it is signed again (the same two steps as in the process tests).
async function signForMac(file: string): Promise<void> {
  for (const args of [["--remove-signature"], ["--force", "--sign", "-"]]) {
    const sign = Bun.spawn(["codesign", ...args, file], { stdout: "ignore", stderr: "ignore" });
    if ((await sign.exited) !== 0) throw new Error("codesign failed");
  }
}
