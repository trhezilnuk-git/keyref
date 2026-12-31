// The stand-in gh used by the process tests: both kinds (script, compiled program) answer like a private repository.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeGh } from "./helpers/fake-gh-bin";
import { removeDir } from "./helpers/remove-dir";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
});

async function answerOf(platform: NodeJS.Platform): Promise<{ path: string; out: string; leftovers: string[] }> {
  const bin = mkdtempSync(join(tmpdir(), "kr-fakegh-bin-"));
  dirs.push(bin);
  const path = await writeFakeGh(bin, platform);
  const run = Bun.spawn([path, "repo", "view", "--json", "visibility"], { stdout: "pipe", stderr: "pipe" });
  await run.exited;
  return { path, out: (await new Response(run.stdout).text()).trim(), leftovers: readdirSync(bin) };
}

test.skipIf(process.platform === "win32")("the script kind answers PRIVATE and is named gh", async () => {
  const r = await answerOf("linux");
  expect(r.path.endsWith("gh")).toBe(true);
  expect(r.out).toBe('{"visibility":"PRIVATE"}');
});

test("the compiled kind is named gh.exe, answers PRIVATE and leaves nothing else in the folder", async () => {
  const r = await answerOf("win32");
  expect(r.path.endsWith("gh.exe")).toBe(true);
  expect(r.out).toBe('{"visibility":"PRIVATE"}');
  expect(r.leftovers).toEqual(["gh.exe"]);
}, 60_000);
