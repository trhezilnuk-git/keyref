import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("risk 5: bun build --compile with MCP SDK", () => {
  test("compiles and runs entry importing @modelcontextprotocol/sdk and zod", () => {
    const dir = mkdtempSync(join(tmpdir(), "keyref-compile-"));
    const outfile = join(dir, process.platform === "win32" ? "keyref-risk.exe" : "keyref-risk");
    const entry = resolve("test/risk/mcp-compile-entry.ts");

    try {
      const build = Bun.spawnSync(["bun", "build", "--compile", entry, "--outfile", outfile], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.exitCode).toBe(0);

      // Bun 1.3.12 emits a broken LC_CODE_SIGNATURE on macOS arm64 (SIGKILL 137 until stripped and ad-hoc re-signed).
      if (process.platform === "darwin") {
        const removeSig = Bun.spawnSync(["codesign", "--remove-signature", outfile], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(removeSig.exitCode).toBe(0);
        const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", outfile], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(sign.exitCode).toBe(0);
      }

      const run = Bun.spawnSync([outfile], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(0);
      const parsed = JSON.parse(run.stdout.toString("utf8")) as {
        ok: boolean;
        serverReady: boolean;
        transportReady: boolean;
        schemaOk: boolean;
      };
      expect(parsed).toEqual({
        ok: true,
        serverReady: true,
        transportReady: true,
        schemaOk: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
