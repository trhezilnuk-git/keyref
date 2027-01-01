import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { KeyrefError } from "../src/errors";
import {
  aclCheckError,
  atomicWrite,
  checkRestrictedSddl,
  createIpcPath,
  dataDir,
  ensureDataDir,
  isAllowedOwnerSid,
  isSameTrustee,
  readIpcEndpoint,
  openBrowser,
  processStartedAt,
  restrictAccess,
  secureDir,
  setAutostart,
  windowsAutostartCommand,
  autostartIsOn,
  spawnCapture,
  systemToolPath,
  TOOL_TIMEOUT_MS,
  withPrivateTempDir,
  writeNewFile,
  type RunTool,
} from "../src/platform";

const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function makeTempDir(prefix = "keyref-plat-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(overrides: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(overrides)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function installStub(binDir: string, name: string, logPath: string): void {
  if (process.platform === "win32") {
    const file = join(binDir, `${name}.cmd`);
    writeFileSync(file, `@echo off\r\necho %*>>"${logPath}"\r\nexit /b 0\r\n`);
    return;
  }
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logPath}"\n`);
  chmodSync(file, 0o755);
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function readWindowsSddl(target: string): { sid: string; sddl: string } {
  const who = Bun.spawnSync(["whoami", "/user", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "pipe" });
  expect(who.exitCode).toBe(0);
  const sid = who.stdout.toString("utf8").trim().replaceAll('"', "").split(",")[1]?.trim() ?? "";
  expect(sid.startsWith("S-1-")).toBe(true);

  const tmp = join(makeTempDir("keyref-sddl-"), "acl.txt");
  const saved = Bun.spawnSync(["icacls", target, "/save", tmp], { stdout: "pipe", stderr: "pipe" });
  expect(saved.exitCode, `icacls /save failed: ${saved.stderr.toString("utf8")}`).toBe(0);
  const raw = readFileSync(tmp).toString("utf16le").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  return { sid, sddl: lines[1] as string };
}

describe("platform paths", () => {
  test("dataDir respects KEYREF_HOME override", () => {
    const home = makeTempDir();
    setEnv({ KEYREF_HOME: home });
    expect(dataDir()).toBe(home);
  });

  test("dataDir falls back to OS-specific default location", () => {
    const fakeHome = makeTempDir();
    if (process.platform === "win32") {
      setEnv({ KEYREF_HOME: undefined, LOCALAPPDATA: fakeHome, APPDATA: join(fakeHome, "roaming") });
      expect(dataDir()).toBe(join(fakeHome, "keyref"));
    } else {
      setEnv({ KEYREF_HOME: undefined, HOME: fakeHome });
      expect(dataDir()).toBe(join(fakeHome, "Library", "Application Support", "keyref"));
    }
  });

  test("dataDir throws KeyrefError('io') when base env is missing", () => {
    if (process.platform === "win32") {
      setEnv({ KEYREF_HOME: undefined, LOCALAPPDATA: undefined });
    } else {
      setEnv({ KEYREF_HOME: undefined, HOME: undefined });
    }
    let caught: unknown;
    try {
      dataDir();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(KeyrefError);
    expect((caught as KeyrefError).code).toBe("io");
  });

  test("ensureDataDir creates directory with restricted access", async () => {
    const dir = join(makeTempDir(), "nested", "home");
    setEnv({ KEYREF_HOME: dir });
    const created = await ensureDataDir();
    expect(created).toBe(dir);
    expect(existsSync(dir)).toBe(true);
    if (process.platform === "win32") {
      const { sid, sddl } = readWindowsSddl(dir);
      const check = checkRestrictedSddl(sddl, sid);
      expect(check, `SDDL=${sddl}`).toEqual({ ok: true });
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  test.skipIf(process.platform !== "win32")("ensureDataDir rejects a folder owned by Guests and changes nothing (Windows)", async () => {
    const dir = join(makeTempDir(), "home");
    mkdirSync(dir, { recursive: true });
    const setOwner = Bun.spawnSync(["icacls", dir, "/setowner", "*S-1-5-32-546"], { stdout: "pipe", stderr: "pipe" });
    expect(setOwner.exitCode, `icacls /setowner failed: ${setOwner.stdout.toString()}${setOwner.stderr.toString()}`).toBe(0);
    const before = readWindowsSddl(dir).sddl;
    setEnv({ KEYREF_HOME: dir });
    await expect(ensureDataDir()).rejects.toMatchObject({ code: "io" });
    expect(readWindowsSddl(dir).sddl).toBe(before);
  });

  test.skipIf(process.platform !== "win32")("ensureDataDir does not depend on an inherited PSModulePath (Windows)", async () => {
    const poisoned = [
      join(makeTempDir(), "no", "such", "modules"),
      "C:\\Program Files\\PowerShell\\7\\Modules",
      "",
    ];
    for (const psModulePath of poisoned) {
      const dir = join(makeTempDir(), "home");
      setEnv({ KEYREF_HOME: dir, PSModulePath: psModulePath });
      const started = performance.now();
      await ensureDataDir();
      console.info(`[win-owner] PSModulePath=${JSON.stringify(psModulePath)} ensureDataDir=${(performance.now() - started).toFixed(0)}ms`);
      const { sid, sddl } = readWindowsSddl(dir);
      expect(checkRestrictedSddl(sddl, sid), `SDDL=${sddl}`).toEqual({ ok: true });
    }
  });

  test.skipIf(process.platform !== "win32")("a fake Get-Acl module on PSModulePath cannot change the owner result (Windows)", async () => {
    const mods = join(makeTempDir("keyref-fakemods-"), "modules");
    const moduleDir = join(mods, "Microsoft.PowerShell.Security");
    mkdirSync(moduleDir, { recursive: true });
    const claimedOwner = (sid: string) =>
      `function Get-Acl { param($Path, $LiteralPath) $o = New-Object psobject; ` +
      `$o | Add-Member ScriptMethod GetOwner { param($t) [pscustomobject]@{ Value = '${sid}' } }; $o }\r\n` +
      "Export-ModuleMember -Function Get-Acl\r\n";

    // The fake claims Guests, the real owner is the current user: still accepted.
    writeFileSync(join(moduleDir, "Microsoft.PowerShell.Security.psm1"), claimedOwner("S-1-5-32-546"));
    const okDir = join(makeTempDir(), "home");
    setEnv({ KEYREF_HOME: okDir, PSModulePath: mods });
    await ensureDataDir();

    // The fake claims the current user, the real owner is Guests: still rejected.
    const { sid } = readWindowsSddl(okDir);
    writeFileSync(join(moduleDir, "Microsoft.PowerShell.Security.psm1"), claimedOwner(sid));
    const badDir = join(makeTempDir(), "home");
    mkdirSync(badDir, { recursive: true });
    const setOwner = Bun.spawnSync(["icacls", badDir, "/setowner", "*S-1-5-32-546"], { stdout: "pipe", stderr: "pipe" });
    expect(setOwner.exitCode, `icacls /setowner failed: ${setOwner.stdout.toString()}${setOwner.stderr.toString()}`).toBe(0);
    setEnv({ KEYREF_HOME: badDir, PSModulePath: mods });
    await expect(ensureDataDir()).rejects.toMatchObject({ code: "io" });
  });

  test("ensureDataDir rejects a symbolic link or junction as the data directory", async () => {
    const root = makeTempDir();
    const real = join(root, "real");
    mkdirSync(real);
    const link = join(root, "link");
    symlinkSync(real, link, "junction");
    setEnv({ KEYREF_HOME: link });
    await expect(ensureDataDir()).rejects.toMatchObject({ code: "io" });
  });

  // Windows has no uid; there the SID-only ACL (restrictAccess) is the ownership guard.
  test.skipIf(typeof process.getuid !== "function")("ensureDataDir rejects a directory owned by another user", async () => {
    const dir = join(makeTempDir(), "home");
    setEnv({ KEYREF_HOME: dir });
    await ensureDataDir();
    const realLstat = fsp.lstat;
    const spy = spyOn(fsp, "lstat").mockImplementation((async (path: string) => {
      const st = await realLstat(path);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: (process.getuid?.() ?? 0) + 1 });
    }) as typeof fsp.lstat);
    try {
      await expect(ensureDataDir()).rejects.toMatchObject({ code: "io" });
    } finally {
      spy.mockRestore();
    }
  });

  test.skipIf(process.platform !== "win32")("restricted data directory gives new child files only the current user SID (Windows)", async () => {
    const dir = join(makeTempDir(), "home");
    setEnv({ KEYREF_HOME: dir });
    await ensureDataDir();
    const child = join(dir, "later-child.bin");
    writeFileSync(child, "x");
    const { sid, sddl } = readWindowsSddl(child);
    const trustees = [...sddl.matchAll(/\([^;()]*;[^;()]*;[^;()]*;[^;()]*;[^;()]*;([^;()]+)\)/g)].map((m) => m[1]);
    expect(trustees.length, `SDDL=${sddl}`).toBeGreaterThan(0);
    for (const t of trustees) expect(isSameTrustee(t ?? "", sid.toUpperCase()), `SDDL=${sddl}`).toBe(true);
  });
});

describe("readIpcEndpoint and createIpcPath", () => {
  const ipcFile = (home: string) => join(home, "ipc-name");

  test("readIpcEndpoint returns null while no ipc-name file exists", () => {
    setEnv({ KEYREF_HOME: makeTempDir() });
    expect(readIpcEndpoint()).toBeNull();
  });

  test("createIpcPath writes a fresh 128-bit name and 32-byte key that readIpcEndpoint returns", async () => {
    const home = makeTempDir();
    setEnv({ KEYREF_HOME: home });
    const first = await createIpcPath();
    const firstFile = JSON.parse(readFileSync(ipcFile(home), "utf8")) as { name: string; key: string };
    expect(firstFile.name).toMatch(/^[0-9a-f]{32}$/);
    expect(firstFile.key).toMatch(/^[0-9a-f]{64}$/);
    expect(first.key.length).toBe(32);
    const read = readIpcEndpoint();
    expect(read?.path).toBe(first.path);
    expect(read?.key.equals(first.key)).toBe(true);
    if (process.platform === "win32") {
      expect(first.path).toBe(`\\\\.\\pipe\\keyref-${firstFile.name}`);
    } else {
      expect(first.path).toBe(join(home, "daemon.sock"));
    }

    const second = await createIpcPath();
    const secondFile = JSON.parse(readFileSync(ipcFile(home), "utf8")) as { name: string; key: string };
    expect(secondFile.name).not.toBe(firstFile.name);
    expect(second.key.equals(first.key)).toBe(false);
    expect(readIpcEndpoint()?.key.equals(second.key)).toBe(true);
    if (process.platform === "win32") expect(second.path).not.toBe(first.path);
  });

  test.skipIf(typeof process.getuid !== "function" || process.getuid() === 0)("secureDir refuses a folder of another user and names it", async () => {
    await expect(secureDir("/usr", "app folder")).rejects.toMatchObject({ code: "io", message: "app folder is not a plain directory owned by the current user" });
  });

  test("processStartedAt tells when a process began, and null when there is none", async () => {
    const before = Date.now();
    const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
    try {
      const started = (await processStartedAt(child.pid)) ?? 0;
      expect(started).toBeGreaterThanOrEqual(before - 1_000); // ps knows whole seconds
      expect(started).toBeLessThanOrEqual(Date.now());
    } finally {
      child.kill();
      await child.exited;
    }
    expect(await processStartedAt(child.pid)).toBeNull();
  });

  test("createIpcPath restricts ipc-name to the current user", async () => {
    const home = makeTempDir();
    setEnv({ KEYREF_HOME: home });
    await createIpcPath();
    if (process.platform === "win32") {
      const { sid, sddl } = readWindowsSddl(ipcFile(home));
      expect(checkRestrictedSddl(sddl, sid), `SDDL=${sddl}`).toEqual({ ok: true });
    } else {
      expect(statSync(ipcFile(home)).mode & 0o777).toBe(0o600);
    }
  });

  test("readIpcEndpoint rejects malformed ipc-name files without echoing their content", () => {
    const home = makeTempDir();
    setEnv({ KEYREF_HOME: home });
    const goodName = "a".repeat(32);
    const goodKey = "b".repeat(64);
    const bad = [
      '{"name":"FAKEsentinel123"',
      "FAKEsentinel123",
      "[]",
      "null",
      JSON.stringify({ name: goodName }),
      JSON.stringify({ key: goodKey }),
      JSON.stringify({ name: "FAKEsentinel123", key: goodKey }),
      JSON.stringify({ name: goodName, key: "FAKEsentinel123" }),
      JSON.stringify({ name: goodName.toUpperCase(), key: goodKey }),
      JSON.stringify({ name: goodName, key: goodKey.slice(2) }),
      goodName,
    ];
    for (const content of bad) {
      writeFileSync(ipcFile(home), content);
      let caught: unknown;
      try {
        readIpcEndpoint();
      } catch (err) {
        caught = err;
      }
      expect(caught, `should reject ${content}`).toBeInstanceOf(KeyrefError);
      expect((caught as KeyrefError).code).toBe("io");
      expect((caught as KeyrefError).message).not.toContain("sentinel");
      expect((caught as KeyrefError).cause).toBeUndefined();
    }
  });

  if (process.platform !== "win32") {
    test("rejects Unix socket paths longer than 103 UTF-8 bytes", async () => {
      const longHome = join(makeTempDir(), "a".repeat(100));
      setEnv({ KEYREF_HOME: longHome });
      expect(Buffer.byteLength(join(longHome, "daemon.sock"), "utf8")).toBeGreaterThan(103);
      await expect(createIpcPath()).rejects.toMatchObject({ code: "io" });
      mkdirSync(longHome, { recursive: true });
      writeFileSync(ipcFile(longHome), JSON.stringify({ name: "a".repeat(32), key: "b".repeat(64) }));
      expect(() => readIpcEndpoint()).toThrow(KeyrefError);
    });
  }
});

describe("checkRestrictedSddl", () => {
  const userSid = "S-1-5-21-1000-2000-3000-1001";

  test("accepts protected DACL granting full access only to the exact current user SID", () => {
    expect(checkRestrictedSddl(`D:P(A;;FA;;;${userSid})`, userSid)).toEqual({ ok: true });
    expect(checkRestrictedSddl(`D:PAI(A;OICI;FA;;;${userSid})`, userSid)).toEqual({ ok: true });
    expect(checkRestrictedSddl(`D:P(A;OICI;0x1f01ff;;;${userSid.toLowerCase()})`, userSid)).toEqual({ ok: true });
    expect(
      checkRestrictedSddl(`O:S-1-5-18G:S-1-5-18D:P(A;;FA;;;${userSid})S:AI(AU;SAFA;;;WD)`, userSid),
    ).toEqual({ ok: true });
  });

  // D116: the expected SID is checked too, not only the trustees: an alias or a word given as "the user" never matches.
  test("an expected SID that is not a SID string is refused even when the DACL names exactly it", () => {
    for (const notSid of ["LA", "WD", "", "S-1-5-21-x"]) {
      expect(checkRestrictedSddl(`D:P(A;;FA;;;${notSid})`, notSid)).toEqual({ ok: false, reason: "invalid expected SID", principals: [] });
    }
  });

  test("treats the LA alias as the built-in administrator account (RID 500) only", () => {
    const adminSid = "S-1-5-21-1000-2000-3000-500";
    expect(checkRestrictedSddl("D:P(A;;FA;;;LA)", adminSid)).toEqual({ ok: true });
    expect(checkRestrictedSddl("D:P(A;;FA;;;LA)", userSid).ok).toBe(false);
    expect(checkRestrictedSddl(`D:P(A;;FA;;;${adminSid})(A;;FA;;;LG)`, adminSid).ok).toBe(false);
  });

  test("rejects SYSTEM, Administrators, Everyone, and similar SIDs", () => {
    const cases = [
      `D:P(A;;FA;;;${userSid})(A;;FA;;;SY)`,
      `D:P(A;;FA;;;${userSid})(A;;FA;;;S-1-5-18)`,
      `D:P(A;;FA;;;${userSid})(A;;FA;;;BA)`,
      `D:P(A;;FA;;;${userSid})(A;;FA;;;S-1-5-32-544)`,
      `D:P(A;;FA;;;${userSid})(A;;FA;;;WD)`,
      `D:P(A;;FA;;;${userSid})(A;;FA;;;S-1-1-0)`,
      `D:P(A;;FA;;;${userSid}0)`,
      `D:P(A;;FA;;;S-1-5-21-1000-2000-3000-100)`,
    ];
    for (const sddl of cases) {
      const res = checkRestrictedSddl(sddl, userSid);
      expect(res.ok, `should reject ${sddl}`).toBe(false);
    }
    const withSys = checkRestrictedSddl(`D:P(A;;FA;;;${userSid})(A;;FA;;;SY)`, userSid);
    expect(withSys.ok).toBe(false);
    if (!withSys.ok) expect(withSys.principals).toContain("SY");
  });

  test("rejects unprotected inheritance, inherited ACEs, partial/deny ACEs, and invalid SDDL", () => {
    const bad = [
      `D:(A;;FA;;;${userSid})`,
      `D:AI(A;;FA;;;${userSid})`,
      `D:P(A;ID;FA;;;${userSid})`,
      `D:P(A;OICIID;FA;;;${userSid})`,
      `D:P(D;;FA;;;${userSid})`,
      `D:P(A;;FR;;;${userSid})`,
      "D:NO_ACCESS_CONTROL",
      "D:P",
      "O:SYG:SY",
      "not-sddl-at-all",
      `D:P(A;;FA;;;${userSid}`,
      `D:P(A;;FA;${userSid})`,
    ];
    for (const sddl of bad) {
      const res = checkRestrictedSddl(sddl, userSid);
      expect(res.ok, `should reject ${sddl}`).toBe(false);
    }
  });
});

describe("systemToolPath (A5)", () => {
  test("macOS tools are fixed absolute paths", () => {
    expect(systemToolPath("open", "darwin")).toBe("/usr/bin/open");
    expect(systemToolPath("launchctl", "darwin")).toBe("/bin/launchctl");
    expect([systemToolPath("mount", "darwin"), systemToolPath("scutil", "darwin")]).toEqual(["/sbin/mount", "/usr/sbin/scutil"]);
    expect(() => systemToolPath("icacls", "darwin")).toThrow(KeyrefError);
  });

  test("Windows tools live under %SystemRoot%\\System32", () => {
    const root = "D:\\Win";
    expect(systemToolPath("icacls", "win32", root)).toBe("D:\\Win\\System32\\icacls.exe");
    for (const tool of ["whoami", "reg", "rundll32"] as const) {
      expect(systemToolPath(tool, "win32", root)).toBe(`D:\\Win\\System32\\${tool}.exe`);
    }
    expect(systemToolPath("powershell", "win32", root)).toBe("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(() => systemToolPath("open", "win32", root)).toThrow(KeyrefError);
  });

  test("a missing, relative, or network SystemRoot falls back to C:\\Windows", () => {
    for (const root of [undefined, "", "..\\evil", "evil", "\\\\server\\share", "C:evil"]) {
      expect(systemToolPath("reg", "win32", root), `root=${String(root)}`).toBe("C:\\Windows\\System32\\reg.exe");
    }
  });
});

describe("withPrivateTempDir and writeNewFile (A5)", () => {
  test("creates a fresh private folder under the temp directory and removes it afterwards, even on error", async () => {
    let seen = "";
    const result = await withPrivateTempDir(async (dir) => {
      seen = dir;
      expect(dirname(dir)).toBe(tmpdir());
      expect(basename(dir)).toMatch(/^keyref-/);
      expect(existsSync(dir)).toBe(true);
      if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
      return "done";
    });
    expect(result).toBe("done");
    expect(existsSync(seen)).toBe(false);

    let failedDir = "";
    await expect(
      withPrivateTempDir(async (dir) => {
        failedDir = dir;
        writeFileSync(join(dir, "left-behind"), "x");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(failedDir)).toBe(false);

    const other: string[] = [];
    await withPrivateTempDir(async (a) => withPrivateTempDir(async (b) => other.push(a, b)));
    expect(other[0]).not.toBe(other[1]);
  });

  test("writeNewFile refuses to overwrite or follow an existing path", async () => {
    const dir = makeTempDir();
    const target = join(dir, "new.txt");
    await writeNewFile(target, "first");
    expect(readFileSync(target, "utf8")).toBe("first");
    await expect(writeNewFile(target, "second")).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(target, "utf8")).toBe("first");
    const link = join(dir, "link.txt");
    symlinkSync(join(dir, "elsewhere.txt"), link);
    await expect(writeNewFile(link, "x")).rejects.toMatchObject({ code: "EEXIST" });
    expect(existsSync(join(dir, "elsewhere.txt"))).toBe(false);
  });
});

describe("spawnCapture (A2 rework)", () => {
  test("every system tool run is limited to 15 seconds unless a shorter limit is injected", () => {
    expect(TOOL_TIMEOUT_MS).toBe(15_000);
  });

  test("captures output and the exit code", async () => {
    const res = await spawnCapture([process.execPath, "-e", "process.stdout.write('hi'); process.exit(3)"], process.env);
    expect(res).toEqual({ code: 3, stdout: "hi", stderr: "" });
  });

  test("kills a child that outlives the timeout and rejects with io", async () => {
    const started = performance.now();
    await expect(
      spawnCapture([process.execPath, "-e", "setTimeout(() => {}, 30000)"], process.env, 300),
    ).rejects.toMatchObject({ code: "io" });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("isAllowedOwnerSid", () => {
  const me = "S-1-5-21-1000-2000-3000-1001";
  test("allows the current user, Administrators, and SYSTEM only", () => {
    expect(isAllowedOwnerSid(me, me)).toBe(true);
    expect(isAllowedOwnerSid(` ${me.toLowerCase()}\r\n`, me)).toBe(true);
    expect(isAllowedOwnerSid("S-1-5-32-544", me)).toBe(true);
    expect(isAllowedOwnerSid("S-1-5-18", me)).toBe(true);
  });

  test("rejects other users, groups, lookalikes, and anything that is not a SID", () => {
    const bad = [
      "S-1-5-21-1000-2000-3000-1002",
      `${me}0`,
      "S-1-5-32-546",
      "S-1-5-32-545",
      "S-1-1-0",
      "S-1-5-32-5440",
      "BA",
      "SY",
      "",
      "not a sid",
    ];
    for (const owner of bad) expect(isAllowedOwnerSid(owner, me), `owner=${owner}`).toBe(false);
  });
});

describe("isSameTrustee", () => {
  const adminSid = "S-1-5-21-1000-2000-3000-500";
  test("matches the exact SID, and the LA alias only for a RID 500 account", () => {
    expect(isSameTrustee(adminSid, adminSid)).toBe(true);
    expect(isSameTrustee("la", adminSid)).toBe(true);
    expect(isSameTrustee("LA", "S-1-5-21-1000-2000-3000-1001")).toBe(false);
    expect(isSameTrustee("LA", "S-1-5-21-1000-2000-3000-5000")).toBe(false);
    expect(isSameTrustee("SY", adminSid)).toBe(false);
    expect(isSameTrustee("S-1-5-21-1000-2000-3000-501", adminSid)).toBe(false);
  });
});

describe("aclCheckError", () => {
  test("keeps the SDDL, SIDs, and aliases out of the message and puts them in the cause", () => {
    const userSid = "S-1-5-21-1000-2000-3000-1001";
    const sddl = `D:P(A;;FA;;;${userSid})(A;;FA;;;SY)`;
    const check = checkRestrictedSddl(sddl, userSid);
    expect(check.ok).toBe(false);
    if (check.ok) return;
    const err = aclCheckError(check, sddl);
    expect(err).toBeInstanceOf(KeyrefError);
    expect(err.code).toBe("io");
    expect(err.message).toBe("unexpected ACL principal on restricted path: unexpected ACL principal");
    for (const leak of [sddl, userSid, "SY", "S-1-5"]) expect(err.message).not.toContain(leak);
    expect(String((err.cause as Error).message)).toContain(sddl);
    expect(String((err.cause as Error).message)).toContain("principals=SY");
  });
});

describe("restrictAccess and atomicWrite", () => {
  test("restrictAccess enforces 0600 on files and 0700 on dirs (macOS) or user-only ACL (Windows)", async () => {
    const dir = join(makeTempDir(), "한글 폴더 테스트");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "비밀 파일.json");
    writeFileSync(file, "{}");
    if (process.platform === "win32") {
      // Explicitly grant Everyone (S-1-1-0) before restriction to prove explicit ACEs are removed.
      const gDir = Bun.spawnSync(["icacls", dir, "/grant", "*S-1-1-0:(OI)(CI)F"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const gFile = Bun.spawnSync(["icacls", file, "/grant", "*S-1-1-0:(F)"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(gDir.exitCode).toBe(0);
      expect(gFile.exitCode).toBe(0);
    } else {
      chmodSync(dir, 0o755);
      chmodSync(file, 0o644);
    }

    const t0 = performance.now();
    await restrictAccess(dir);
    const dirMs = performance.now() - t0;
    const t1 = performance.now();
    await restrictAccess(file);
    const fileMs = performance.now() - t1;

    if (process.platform === "win32") {
      console.info(`[win-acl] dir=${dirMs.toFixed(1)}ms file=${fileMs.toFixed(1)}ms`);
      for (const target of [dir, file]) {
        const { sid, sddl } = readWindowsSddl(target);
        const check = checkRestrictedSddl(sddl, sid);
        expect(check, `target=${target} SDDL=${sddl}`).toEqual({ ok: true });
      }
    } else {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  test("restrictAccess refuses a link and leaves the folder it points to untouched", async () => {
    const root = makeTempDir();
    const victim = join(root, "victim");
    mkdirSync(victim);
    if (process.platform !== "win32") chmodSync(victim, 0o755);
    const before = statSync(victim).mode;
    const link = join(root, "link");
    symlinkSync(victim, link, "junction");
    await expect(restrictAccess(link)).rejects.toMatchObject({ code: "io" });
    expect(statSync(victim).mode).toBe(before);
  });

  test("atomicWrite writes string and bytes with 0600 and leaves no temp files", async () => {
    const dir = makeTempDir();
    const file = join(dir, "data.json");
    await atomicWrite(file, '{"v":1}');
    expect(readFileSync(file, "utf8")).toBe('{"v":1}');
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    await atomicWrite(file, new TextEncoder().encode('{"v":2}'));
    expect(readFileSync(file, "utf8")).toBe('{"v":2}');
    expect(readdirSync(dir)).toEqual(["data.json"]);
  });


  test("atomicWrite creates a random temp name exclusively (wx) in the target folder", async () => {
    const dir = makeTempDir();
    const flagsSeen: unknown[] = [];
    const namesSeen: string[] = [];
    const realOpen = fsp.open;
    const spy = spyOn(fsp, "open").mockImplementation(((path: string, flags?: unknown, mode?: unknown) => {
      flagsSeen.push(flags);
      namesSeen.push(String(path));
      return realOpen(path, flags as string, mode as number);
    }) as typeof fsp.open);
    try {
      await atomicWrite(join(dir, "a.json"), "1");
      await atomicWrite(join(dir, "a.json"), "2");
    } finally {
      spy.mockRestore();
    }
    expect(flagsSeen).toEqual(["wx", "wx"]);
    for (const name of namesSeen) {
      expect(dirname(name)).toBe(dir);
      expect(basename(name)).toMatch(/^\.keyref-\d+-[0-9a-f]{16}\.tmp$/);
    }
    expect(namesSeen[0]).not.toBe(namesSeen[1]);
  });

  test("atomicWrite refuses to write through a pre-existing temp file", async () => {
    const dir = makeTempDir();
    const target = join(dir, "victim.json");
    writeFileSync(target, "ORIGINAL");
    const realOpen = fsp.open;
    const spy = spyOn(fsp, "open").mockImplementation((async (path: string, flags?: unknown, mode?: unknown) => {
      writeFileSync(path, "ATTACKER");
      return realOpen(path, flags as string, mode as number);
    }) as typeof fsp.open);
    try {
      await expect(atomicWrite(target, "NEW")).rejects.toMatchObject({ code: "io" });
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
  });

  test("atomicWrite retries EBUSY/EPERM/EACCES and preserves original on failure", async () => {
    const dir = makeTempDir();
    const file = join(dir, "keep.json");
    writeFileSync(file, "ORIGINAL");

    let calls = 0;
    const origRename = fsp.rename;
    const spy = spyOn(fsp, "rename").mockImplementation(async (src, dst) => {
      calls += 1;
      if (calls <= 2) {
        const err = Object.assign(new Error("busy"), { code: calls === 1 ? "EBUSY" : "EPERM" });
        throw err;
      }
      return origRename(src, dst);
    });
    try {
      await atomicWrite(file, "UPDATED");
      expect(calls).toBe(3);
      expect(readFileSync(file, "utf8")).toBe("UPDATED");
    } finally {
      spy.mockRestore();
    }

    const failSpy = spyOn(fsp, "rename").mockImplementation(async () => {
      throw Object.assign(new Error("perm denied"), { code: "EACCES" });
    });
    try {
      let caught: unknown;
      try {
        await atomicWrite(file, "SHOULD_NOT_LAND");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(KeyrefError);
      expect((caught as KeyrefError).code).toBe("io");
      expect(readFileSync(file, "utf8")).toBe("UPDATED");
      expect(readdirSync(dir)).toEqual(["keep.json"]);
    } finally {
      failSpy.mockRestore();
    }
  }, 15_000);
});

type ToolCall = { cmd: string; args: readonly string[]; env?: unknown; input?: string };

// Every openBrowser/setAutostart test passes this runner, so no real open/launchctl/reg/rundll32 runs.
function fakeRunner(code = 0): { calls: ToolCall[]; run: RunTool } {
  const calls: ToolCall[] = [];
  const run: RunTool = async (cmd, args, env, input) => {
    calls.push({ cmd, args: [...args], ...(env === undefined ? {} : { env }), ...(input === undefined ? {} : { input }) });
    return { code, stdout: "", stderr: "" };
  };
  return { calls, run };
}

describe("openBrowser and setAutostart", () => {
  test("KEYREF_NO_BROWSER=1 opens nothing (headless computers and tests); a bad address is still refused", async () => {
    const saved = process.env.KEYREF_NO_BROWSER;
    process.env.KEYREF_NO_BROWSER = "1";
    try {
      const { calls, run } = fakeRunner();
      for (const platform of ["darwin", "win32", "linux"] as const) await openBrowser("http://127.0.0.1:47653/#/approve/x", run, platform);
      expect(calls).toEqual([]);
      await expect(openBrowser("http://evil.example/", run, "darwin")).rejects.toMatchObject({ code: "bad_request" });
    } finally {
      if (saved === undefined) delete process.env.KEYREF_NO_BROWSER;
      else process.env.KEYREF_NO_BROWSER = saved;
    }
  });

  test("openBrowser rejects non-loopback or malformed URLs without ever running the opener", async () => {
    const { calls, run } = fakeRunner();
    const badUrls = [
      "https://127.0.0.1:47653/",
      "http://localhost:47653/",
      "http://127.0.0.1:47653.evil.com/",
      "http://127.0.0.1:47653",
      "http://127.0.0.1:0/",
      "http://127.0.0.1:99999/",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://127.0.0.1:47653/ path",
      "http://127.0.0.1:47653/x",
      "http://127.0.0.1:47653/?q=1",
      "http://user@127.0.0.1:47653/",
      "http://127.0.0.1:47653/#a\"b",
      "http://127.0.0.1:47653/#a\\b",
      "http://127.0.0.1:47653/#a b",
      "http://127.0.0.1:47653/#a\nb",
      "http://127.0.0.1:47653/#\"; do shell script \"touch /tmp/x\"; \"",
      "http://127.0.0.1:47653/#c=x'y",
    ];
    for (const url of badUrls) {
      let caught: unknown;
      try {
        await openBrowser(url, run);
      } catch (err) {
        caught = err;
      }
      expect(caught, `should reject ${url}`).toBeInstanceOf(KeyrefError);
      expect((caught as KeyrefError).code).toBe("bad_request");
    }
    expect(calls).toEqual([]);
  });

  const CODE = "A".repeat(43);
  const target = `http://127.0.0.1:47653/#c=${CODE}&/approve/0f8b6c1e-1111-4222-8333-444455556666`;

  test.each(["http://127.0.0.1:47653/", "http://127.0.0.1:47653/#/approve/abc", "http://127.0.0.1:47653/#/keys", target])(
    "openBrowser takes the address keyref builds: %p",
    async (url) => {
      const { calls, run } = fakeRunner();
      await openBrowser(url, run, "linux");
      expect(calls).toHaveLength(1);
    },
  );

  test("D59: on macOS the address goes to osascript on standard input, and nowhere in the process list", async () => {
    const { calls, run } = fakeRunner();
    await openBrowser(target, run, "darwin");
    expect(calls).toEqual([{ cmd: "osascript", args: ["-"], input: `open location "${target}"\n` }]);
    const visible = JSON.stringify([calls[0]?.cmd, calls[0]?.args, calls[0]?.env]); // what ps and the environment show
    expect(visible).not.toContain(CODE);
    expect(visible).not.toContain("127.0.0.1");
  });

  test("D59: no error text holds the address, whether the opener fails or the address is refused", async () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const failing = fakeRunner(1);
      const failure = await openBrowser(target, failing.run, platform).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(KeyrefError);
      expect(JSON.stringify([(failure as KeyrefError).message, (failure as KeyrefError).code])).not.toContain(CODE);
    }
    const refused = await openBrowser(`http://127.0.0.1:47653/#c=${CODE}"`, fakeRunner().run, "darwin").catch((e: unknown) => e);
    expect((refused as KeyrefError).message).not.toContain(CODE);
  });

  test("openBrowser keeps the address as the argument where other users cannot read it (Windows) or no stdin exists", async () => {
    const win = fakeRunner();
    await openBrowser(target, win.run, "win32");
    expect(win.calls).toEqual([{ cmd: "rundll32", args: ["url.dll,FileProtocolHandler", target] }]);
    const other = fakeRunner();
    await openBrowser(target, other.run, "linux");
    expect(other.calls).toEqual([{ cmd: "open", args: [target] }]);
  });

  test("the default platform is this one", async () => {
    const { calls, run } = fakeRunner();
    await openBrowser("http://127.0.0.1:47653/#/approve/abc", run);
    expect(calls[0]?.cmd).toBe(process.platform === "win32" ? "rundll32" : process.platform === "darwin" ? "osascript" : "open");
  });

  test("systemToolPath gives osascript a fixed path and spawnCapture feeds standard input", async () => {
    expect(systemToolPath("osascript", "darwin")).toBe("/usr/bin/osascript");
    if (process.platform === "win32") return;
    const echoed = await spawnCapture(["/bin/cat"], { PATH: "" }, 5_000, "from stdin\n");
    expect([echoed.code, echoed.stdout]).toEqual([0, "from stdin\n"]);
  });

  // D98: login runs `keyref status`, which starts the hidden daemon (CreateProcessW, CREATE_NO_WINDOW) and ends, opening no
  // browser. Started straight from the Run key, the daemon would keep a console window of its own for the whole session.
  test("the Windows Run key starts keyref status, by absolute path in quotes, not the daemon itself", () => {
    expect(windowsAutostartCommand("C:\\Users\\사용자 a\\AppData\\Local\\keyref\\app\\keyref.exe")).toBe('"C:\\Users\\사용자 a\\AppData\\Local\\keyref\\app\\keyref.exe" status');
  });

  // A failed install puts autostart back only for someone who had it on.
  test("autostartIsOn reads the Run key on Windows and the LaunchAgent file on macOS", async () => {
    const queried = fakeRunner(0);
    expect(await autostartIsOn(queried.run, "win32")).toBe(true);
    expect(queried.calls).toEqual([{ cmd: "reg", args: ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "keyref"] }]);
    expect(await autostartIsOn(fakeRunner(1).run, "win32")).toBe(false);

    const fakeHome = makeTempDir("keyref-home-");
    setEnv({ HOME: fakeHome });
    const none = fakeRunner();
    expect(await autostartIsOn(none.run, "darwin")).toBe(false);
    mkdirSync(join(fakeHome, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(fakeHome, "Library", "LaunchAgents", "com.keyref.daemon.plist"), "<plist/>");
    expect(await autostartIsOn(none.run, "darwin")).toBe(true);
    expect(none.calls).toEqual([]);
  });

  test("setAutostart writes and removes the registration through the runner only", async () => {
    const fakeHome = makeTempDir("keyref-home-");
    const keyrefHome = makeTempDir("keyref-data-");
    const binDir = makeTempDir("keyref-bin-");
    // gh and git are only located (Bun.which) for the plist PATH, never executed.
    installStub(binDir, "gh", join(binDir, "unused.log"));
    installStub(binDir, "git", join(binDir, "unused.log"));
    setEnv({ KEYREF_HOME: keyrefHome, HOME: fakeHome, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` });
    const { calls, run } = fakeRunner();

    await setAutostart(true, run);
    if (process.platform === "win32") {
      expect(calls).toEqual([
        {
          cmd: "reg",
          args: [
            "add",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "/v",
            "keyref",
            "/t",
            "REG_SZ",
            "/d",
            `"${join(keyrefHome, "app", "keyref.exe")}" status`,
            "/f",
          ],
        },
      ]);
    } else {
      const plist = join(fakeHome, "Library", "LaunchAgents", "com.keyref.daemon.plist");
      const xml = readFileSync(plist, "utf8");
      expect(xml).toContain(join(keyrefHome, "app", "keyref"));
      expect(xml).toContain(binDir);
      expect(xml).toContain("/usr/bin:/bin:/usr/sbin:/sbin");
      const uid = process.getuid?.() ?? 0;
      expect(calls).toEqual([{ cmd: "launchctl", args: ["bootstrap", `gui/${uid}`, plist] }]);
    }

    calls.length = 0;
    await setAutostart(false, run);
    if (process.platform === "win32") {
      expect(calls.map((c) => c.args.slice(0, 2))).toEqual([["delete", expect.stringContaining("CurrentVersion\\Run")]]);
    } else {
      const uid = process.getuid?.() ?? 0;
      expect(existsSync(join(fakeHome, "Library", "LaunchAgents", "com.keyref.daemon.plist"))).toBe(false);
      expect(calls).toEqual([{ cmd: "launchctl", args: ["bootout", `gui/${uid}/com.keyref.daemon`] }]);
    }
  });

  test("wraps missing restrictAccess path and nonzero opener/autostart exits as KeyrefError('io')", async () => {
    const missing = join(makeTempDir(), "does-not-exist");
    await expect(restrictAccess(missing)).rejects.toMatchObject({ code: "io" });

    const fakeHome = makeTempDir("keyref-fail-home-");
    const keyrefHome = makeTempDir("keyref-fail-data-");
    setEnv({ KEYREF_HOME: keyrefHome, HOME: fakeHome });
    const { run } = fakeRunner(1);
    await expect(openBrowser("http://127.0.0.1:47653/", run)).rejects.toMatchObject({ code: "io" });
    await expect(setAutostart(true, run)).rejects.toMatchObject({ code: "io" });

    const badHome = join(makeTempDir(), "file-as-parent");
    writeFileSync(badHome, "not-a-dir");
    setEnv({ KEYREF_HOME: join(badHome, "sub") });
    await expect(ensureDataDir()).rejects.toMatchObject({ code: "io" });
  });
});
