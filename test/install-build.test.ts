// The compile step runs in a private temp folder, so bun's intermediate file (*.bun-build) can never land in the repository.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exeName } from "../src/install";
import { buildExe, type Compiler } from "../src/install-build";

const repoRoot = join(import.meta.dir, "..");
let out: string;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "keyref-build-out-"));
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

const bunFiles = (dir: string): string[] => readdirSync(dir).filter((n) => n.endsWith(".bun-build"));

test("compiles in a temp folder that is not the repository and removes it afterwards", async () => {
  let seen: { cwd: string; outfile: string } | null = null;
  const compiler: Compiler = async (_entry, outfile, cwd) => {
    seen = { cwd, outfile };
    writeFileSync(outfile, "exe-bytes");
  };
  const target = join(out, "dist", "keyref");
  await buildExe(repoRoot, target, compiler);
  expect(readFileSync(target, "utf8")).toBe("exe-bytes");
  const at = seen as unknown as { cwd: string; outfile: string };
  expect(at.cwd).not.toBe(repoRoot);
  expect(at.outfile.startsWith(at.cwd)).toBe(true);
  expect(existsSync(at.cwd)).toBe(false);
});

test("a failing compile still removes the temp folder, leaves no output and throws the compiler's error", async () => {
  let cwd = "";
  const failure = new Error("compile failed");
  const compiler: Compiler = async (_entry, outfile, dir) => {
    cwd = dir;
    writeFileSync(join(dir, ".leftover.bun-build"), "partial");
    writeFileSync(outfile, "partial");
    throw failure;
  };
  const target = join(out, "dist", "keyref");
  await expect(buildExe(repoRoot, target, compiler)).rejects.toBe(failure);
  expect(existsSync(cwd)).toBe(false);
  expect(existsSync(target)).toBe(false);
});

test("the real bun compiler leaves no *.bun-build file in the repository", async () => {
  const before = bunFiles(repoRoot);
  const target = join(out, "dist", "keyref");
  await buildExe(repoRoot, target);
  expect(existsSync(target)).toBe(true);
  expect(bunFiles(repoRoot)).toEqual(before);
});

// Windows bun adds ".exe" to an output name that lacks it, so the file it made is not the file that was asked for.
test("a compiler that adds .exe to the name it was given: the made file is found and copied to the requested name", async () => {
  const compiler: Compiler = async (_entry, outfile) => writeFileSync(`${outfile}.exe`, "exe-bytes");
  const target = join(out, "dist", "keyref");
  await buildExe(repoRoot, target, compiler);
  expect(readFileSync(target, "utf8")).toBe("exe-bytes");
});

test("a name that already ends in .exe (what the installer passes on Windows) is built and copied as it is", async () => {
  const seen: string[] = [];
  const compiler: Compiler = async (_entry, outfile) => {
    seen.push(outfile);
    writeFileSync(outfile, "exe-bytes");
  };
  const target = join(out, "dist", exeName("win32"));
  await buildExe(repoRoot, target, compiler);
  expect(seen[0]?.endsWith(".exe")).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("exe-bytes");
});

test("when the compiler made nothing the error says so, and the temp folder is still gone", async () => {
  let cwd = "";
  const compiler: Compiler = async (_entry, _outfile, dir) => void (cwd = dir);
  await expect(buildExe(repoRoot, join(out, "dist", "keyref"), compiler)).rejects.toThrow(/made no file/);
  expect(existsSync(cwd)).toBe(false);
});
