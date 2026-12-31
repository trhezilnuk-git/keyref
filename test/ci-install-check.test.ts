// The pure parts of scripts/ci-install-check.ts (the real install runs only in CI; see .github/workflows/ci.yml).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCi, commandOfRunValue, diffSnapshots, isVolatile, runKeyValue, snapshotData } from "../scripts/ci-install-check";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keyref-ci-check-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("refuses to run unless on a GitHub Actions runner (GITHUB_ACTIONS=true and RUNNER_TEMP), never on this computer", () => {
  expect(() => assertCi({})).toThrow("only in CI");
  expect(() => assertCi({ CI: "true" })).toThrow("only in CI"); // CI=true alone can be set by hand anywhere (N3)
  expect(() => assertCi({ GITHUB_ACTIONS: "true" })).toThrow("only in CI");
  expect(() => assertCi({ RUNNER_TEMP: "/tmp/runner" })).toThrow("only in CI");
  expect(() => assertCi({ GITHUB_ACTIONS: "1", RUNNER_TEMP: "/tmp/runner" })).toThrow("only in CI");
  expect(() => assertCi({ GITHUB_ACTIONS: "true", RUNNER_TEMP: "" })).toThrow("only in CI");
  expect(() => assertCi({ GITHUB_ACTIONS: "true", RUNNER_TEMP: "/tmp/runner" })).not.toThrow();
});

test("the exe folder, the lock, the socket, the ipc name and logs are not data", () => {
  for (const name of ["app/keyref", "app\\keyref.exe", "daemon.lock", "daemon.lock.tmp", "daemon.sock", "ipc-name", "daemon.log", "sub/ipc-name"]) expect(isVolatile(name)).toBe(true);
  for (const name of ["web-access.key", "device.json", "canary.txt", "vault/vault.json", "apple.txt"]) expect(isVolatile(name)).toBe(false);
});

test("a snapshot hashes data files, skips the volatile ones, and reports a changed file by name only", async () => {
  mkdirSync(join(dir, "app"));
  mkdirSync(join(dir, "vault"));
  writeFileSync(join(dir, "app", "keyref"), "exe v1");
  writeFileSync(join(dir, "daemon.lock"), "lock");
  writeFileSync(join(dir, "canary.txt"), "canary");
  writeFileSync(join(dir, "vault", "vault.json"), "{}");
  const before = await snapshotData(dir);
  expect([...before.keys()].sort()).toEqual(["canary.txt", "vault/vault.json"]);
  for (const hash of before.values()) expect(hash).toMatch(/^[0-9a-f]{64}$/);

  writeFileSync(join(dir, "app", "keyref"), "exe v2"); // a new exe is not a data change
  writeFileSync(join(dir, "daemon.lock"), "another lock");
  expect(diffSnapshots(before, await snapshotData(dir))).toEqual([]);

  writeFileSync(join(dir, "canary.txt"), "changed");
  writeFileSync(join(dir, "extra.txt"), "new");
  const changed = diffSnapshots(before, await snapshotData(dir));
  expect(changed).toEqual(["canary.txt", "extra.txt"]);
  expect(changed.join(" ")).not.toMatch(/[0-9a-f]{64}/);

  rmSync(join(dir, "vault", "vault.json")); // a deleted file is a change too
  expect(diffSnapshots(before, await snapshotData(dir))).toContain("vault/vault.json");
});

// D98: the Windows check reads the Run key the way `reg query` prints it and runs that command as login would.
test("the Run key value is read from reg query output; a missing value is null", () => {
  const out = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    keyref    REG_SZ    "C:\\Users\\사용자 a\\keyref.exe" status\r\n\r\n';
  expect(runKeyValue(out)).toBe('"C:\\Users\\사용자 a\\keyref.exe" status');
  expect(runKeyValue("ERROR: The system was unable to find the specified registry key or value.")).toBeNull();
});

test("a Run value splits into the quoted program and its arguments; anything else is refused", () => {
  expect(commandOfRunValue('"C:\\Users\\사용자 a\\keyref.exe" status')).toEqual(["C:\\Users\\사용자 a\\keyref.exe", "status"]);
  expect(() => commandOfRunValue("C:\\keyref.exe status")).toThrow();
  expect(() => commandOfRunValue('"C:\\keyref.exe"')).toThrow();
});
