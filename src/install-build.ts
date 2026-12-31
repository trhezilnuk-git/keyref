// Compiles the keyref exe. Bun leaves an intermediate `.<hash>.bun-build` file in the folder it runs in when the output
// is somewhere else, so the compile runs in a private temp folder and that folder is removed, failure or not.
import { access, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Compiler = (entry: string, outfile: string, cwd: string) => Promise<void>;

// By default a compiled program reads .env and bunfig.toml (whose `preload` runs code) from the folder it starts in, and keyref
// starts in folders it does not trust. The last two are off by default today; they are named so that a new default cannot turn them on.
const READ_NOTHING_FROM_THE_FOLDER = ["dotenv", "bunfig", "tsconfig", "package-json"].map((file) => `--no-compile-autoload-${file}`);

const bunCompile: Compiler = async (entry, outfile, cwd) => {
  const proc = Bun.spawn(["bun", "build", "--compile", ...READ_NOTHING_FROM_THE_FOLDER, entry, "--outfile", outfile], { cwd, stdout: "inherit", stderr: "inherit" });
  if ((await proc.exited) !== 0) throw new Error("bun build failed");
};

export async function buildExe(repoRoot: string, outfile: string, compile: Compiler = bunCompile): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "keyref-build-"));
  try {
    const built = join(work, basename(outfile)); // same name: on Windows bun adds ".exe" itself
    await compile(join(repoRoot, "src", "cli.ts"), built, work);
    await mkdir(dirname(outfile), { recursive: true });
    await copyFile(await madeFile(built), outfile);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// Windows bun appends ".exe" to an output name that lacks it: the file that exists is the one to copy.
async function madeFile(built: string): Promise<string> {
  for (const candidate of [built, `${built}.exe`]) {
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  throw new Error("the compiler made no file");
}
