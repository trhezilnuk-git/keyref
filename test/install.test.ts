import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { install, powershellAddToPath, type InstallDeps } from "../src/install";
import { BUSY_TRIES } from "../src/retry";
import type { LockInfo } from "../src/lock";
import { ensureDataDir, restrictAccess, secureDir, spawnCapture, type ToolName } from "../src/platform";

type Calls = string[];

let root: string;
let data: string;
let home: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keyref-install-"));
  data = join(root, "data");
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function lockOf(pid: number, nonce = "n1"): LockInfo {
  return { pid, nonce, startedAt: 1, bootAt: 1 };
}

// A fake world: records every side effect in `calls`; nothing touches the real machine.
function deps(calls: Calls, over: Partial<InstallDeps> = {}): InstallDeps {
  return {
    repoRoot: repo,
    dataDir: data,
    home,
    platform: "darwin",
    build: async (out) => {
      calls.push("build");
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(out, "binary-v2");
    },
    sign: async () => void calls.push("sign"),
    probeInstance: async () => null,
    readLock: async () => null,
    killPid: (pid) => void calls.push(`kill:${pid}`),
    pidAlive: () => false,
    setAutostart: async (on) => void calls.push(`autostart:${on}`),
    autostartOn: async () => true,
    startDaemon: async (exe) => void calls.push(`start:${exe}`),
    secureDataDir: async () => void calls.push("secure"),
    secureDir: async (path) => {
      calls.push(`secure:${path}`);
      mkdirSync(path, { recursive: true });
    },
    restrict: async (path) => void calls.push(`restrict:${path}`),
    run: async (tool: ToolName, args: readonly string[], env?: Readonly<Record<string, string | undefined>>) => {
      calls.push(`run:${tool}:${args.join(" ")}`, `env:${env?.KEYREF_APP_DIR}`);
      return { code: 0, stdout: "", stderr: "" };
    },
    sleep: async () => {},
    retry: { tries: 3, stepMs: 0, sleep: async () => {} },
    ...over,
  };
}

function snapshotData(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(data)) {
    if (name === "app") continue;
    out[name] = readFileSync(join(data, name), "utf8");
  }
  return out;
}

describe("install", () => {
  test("builds, signs on macOS, installs the exe and writes the checkout pointer", async () => {
    const calls: Calls = [];
    await install(deps(calls));
    expect(readFileSync(join(data, "app", "keyref"), "utf8")).toBe("binary-v2");
    expect(readFileSync(join(data, "app", "checkout"), "utf8")).toBe(repo);
    expect(calls.indexOf("sign")).toBeGreaterThan(calls.indexOf("build"));
    // Windows has no execute bit: only a POSIX file system can show it.
    if (process.platform !== "win32") expect((lstatSync(join(data, "app", "keyref")).mode & 0o111) !== 0).toBe(true);
  });

  test("does not sign on Windows and names the exe keyref.exe", async () => {
    const calls: Calls = [];
    await install(deps(calls, { platform: "win32" }));
    expect(calls).not.toContain("sign");
    expect(existsSync(join(data, "app", "keyref.exe"))).toBe(true);
  });

  test("autostart is switched off before the exe is replaced and on afterwards", async () => {
    const calls: Calls = [];
    await install(deps(calls));
    expect(calls.filter((c) => c.startsWith("autostart"))).toEqual(["autostart:false", "autostart:true"]);
    expect(calls.indexOf("autostart:false")).toBeLessThan(calls.indexOf("autostart:true"));
  });

  test("reinstall leaves data files untouched", async () => {
    writeFileSync(join(data, "device.json"), "device-secret-bytes");
    writeFileSync(join(data, "web-access.key"), "access-key-bytes");
    const before = snapshotData();
    const calls: Calls = [];
    await install(deps(calls));
    await install(deps(calls));
    expect(snapshotData()).toEqual(before);
  });

  test("kills the daemon only when the answering instance equals the lock nonce", async () => {
    const calls: Calls = [];
    let alive = true;
    const result = await install(
      deps(calls, {
        probeInstance: async () => "n1",
        readLock: async () => lockOf(4242),
        killPid: (pid) => {
          calls.push(`kill:${pid}`);
          alive = false;
        },
        pidAlive: () => alive,
      }),
    );
    expect(calls).toContain("kill:4242");
    expect(calls.indexOf("kill:4242")).toBeLessThan(calls.indexOf("autostart:false"));
    expect(result.notes[0]).toBe("stopped the running daemon (pid 4242) to replace the app");
  });

  test("does not kill a pid from a stale lock or a mismatching instance", async () => {
    const calls: Calls = [];
    await install(deps(calls, { probeInstance: async () => "other", readLock: async () => lockOf(4242) }));
    await install(deps(calls, { probeInstance: async () => null, readLock: async () => lockOf(4242) }));
    await install(deps(calls, { probeInstance: async () => "n1", readLock: async () => null }));
    expect(calls.some((c) => c.startsWith("kill:"))).toBe(false);
  });

  test("throws when the daemon does not end, and replaces nothing", async () => {
    const calls: Calls = [];
    mkdirSync(join(data, "app"));
    writeFileSync(join(data, "app", "keyref"), "binary-v1");
    await expect(
      install(deps(calls, { probeInstance: async () => "n1", readLock: async () => lockOf(7), pidAlive: () => true, stopWaitMs: 0 })),
    ).rejects.toThrow(/daemon did not end/);
    expect(readFileSync(join(data, "app", "keyref"), "utf8")).toBe("binary-v1");
    expect(calls).not.toContain("autostart:false");
  });

  test("retries EBUSY on the swap and succeeds once the file is free", async () => {
    const calls: Calls = [];
    let busy = 2;
    await install(
      deps(calls, {
        replaceFile: async (from, to) => {
          if (busy-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
          const { renameSync } = await import("node:fs");
          renameSync(from, to);
        },
      }),
    );
    expect(readFileSync(join(data, "app", "keyref"), "utf8")).toBe("binary-v2");
    expect(busy).toBe(-1);
  });

  // D101: on Windows the exe of a daemon that has just ended can stay in use for a moment (EPERM or EACCES on rename).
  test("retries EPERM and EACCES on the swap and succeeds once the file is free", async () => {
    const calls: Calls = [];
    const codes = ["EPERM", "EACCES"];
    await install(
      deps(calls, {
        platform: "win32",
        replaceFile: async (from, to) => {
          const code = codes.shift();
          if (code !== undefined) throw Object.assign(new Error(code), { code });
          const { renameSync } = await import("node:fs");
          renameSync(from, to);
        },
      }),
    );
    expect(readFileSync(join(data, "app", "keyref.exe"), "utf8")).toBe("binary-v2");
    expect(codes).toEqual([]);
  });

  // On Windows a running exe cannot be replaced. `keyref status` that finds a daemon still starting starts one more, and that one takes
  // over the folder, from the old exe, when the installer ends the first (seen as EPERM for 20 s on a Windows CI machine).
  test("a daemon that comes back from the old exe during the swap is ended too, and the swap goes on", async () => {
    const calls: Calls = [];
    const waiting = [4242, 4243, 4244]; // each takes over when the one before it ends
    const result = await install(
      deps(calls, {
        platform: "win32",
        probeInstance: async () => (waiting.length > 0 ? `n${waiting[0]}` : null),
        readLock: async () => (waiting.length > 0 ? lockOf(waiting[0] as number, `n${waiting[0]}`) : null),
        killPid: (pid) => {
          calls.push(`kill:${pid}`);
          waiting.splice(waiting.indexOf(pid), 1);
        },
        pidAlive: (pid) => waiting[0] === pid,
        retry: { tries: 5, stepMs: 0, sleep: async () => {} },
        replaceFile: async (from, to) => {
          if (waiting.length > 0) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
          renameSync(from, to);
        },
      }),
    );
    expect(calls.filter((c) => c.startsWith("kill:"))).toEqual(["kill:4242", "kill:4243", "kill:4244"]);
    expect(readFileSync(join(data, "app", "keyref.exe"), "utf8")).toBe("binary-v2");
    expect(result.notes[0]).toContain("4244");
  });
  test("a daemon that comes back and does not end leaves the error of the swap as it is", async () => {
    let probes = 0;
    const original = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const err: unknown = await install(
      deps([], {
        platform: "win32",
        probeInstance: async () => (probes++ === 0 ? null : "n1"),
        readLock: async () => lockOf(4242),
        pidAlive: () => true,
        stopWaitMs: 0,
        replaceFile: async () => {
          throw original;
        },
      }),
    ).catch((e: unknown) => e);
    expect((err as Error).cause).toBe(original);
  });
  test("does not retry other swap errors", async () => {
    const calls: Calls = [];
    let tries = 0;
    const failing = deps(calls, {
      replaceFile: async () => {
        tries += 1;
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
    });
    await expect(install(failing)).rejects.toThrow(/ENOENT/);
    expect(tries).toBe(1);
  });

  test("at the limit keeps the old exe, starts the stopped daemon again, says what to do and leaves no .new- file", async () => {
    const calls: Calls = [];
    mkdirSync(join(data, "app"));
    writeFileSync(join(data, "app", "keyref"), "binary-v1");
    let alive = true;
    const original = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const err: unknown = await install(
      deps(calls, {
        probeInstance: async () => "n1",
        readLock: async () => lockOf(4242),
        killPid: () => void (alive = false),
        pidAlive: () => alive,
        replaceFile: async () => {
          throw original;
        },
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("(EPERM: operation not permitted)");
    expect(message).toContain("daemon pid 4242 had ended");
    expect(message).toMatch(/kept.*run the installer again/s);
    expect(message).toContain("Close your AI programs"); // an AI program keeps `keyref mcp` running, and Windows keeps a running exe
    expect((err as Error).cause).toBe(original);
    expect(readFileSync(join(data, "app", "keyref"), "utf8")).toBe("binary-v1");
    expect(readdirSync(join(data, "app")).filter((n) => n.includes(".new-"))).toEqual([]);
    expect(calls).toContain("autostart:true"); // the old exe still starts at login
    expect(calls).toContain(`start:${join(data, "app", "keyref")}`);
  });

  test("a failed swap leaves autostart off for someone who had it off", async () => {
    const calls: Calls = [];
    mkdirSync(join(data, "app"));
    writeFileSync(join(data, "app", "keyref"), "binary-v1");
    const failing = deps(calls, {
      autostartOn: async () => false,
      replaceFile: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    await expect(install(failing)).rejects.toThrow(/kept/);
    expect(calls).not.toContain("autostart:true");
  });

  // L2 and the SWAP_TRIES default: 200 tries (20 s) on Windows only; elsewhere the usual busy retry (EACCES is not busy).
  test("Windows retries a busy exe 200 times; macOS keeps the usual retry and does not retry EACCES", async () => {
    const attempts = async (platform: NodeJS.Platform, code: string): Promise<number> => {
      let n = 0;
      const failing = deps([], {
        platform,
        retry: { stepMs: 0, sleep: async () => {} },
        replaceFile: async () => {
          n += 1;
          throw Object.assign(new Error(code), { code });
        },
      });
      await install(failing).catch(() => {});
      return n;
    };
    expect(await attempts("win32", "EPERM")).toBe(200);
    expect(await attempts("win32", "EACCES")).toBe(200);
    expect(await attempts("darwin", "EPERM")).toBe(BUSY_TRIES);
    expect(await attempts("darwin", "EACCES")).toBe(1);
  });

  // L3: an install that was cut off (Ctrl-C during the retry) leaves its staged exe; only those files are removed.
  test("install removes only the staged exe files an earlier cut-off install left", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      rmSync(join(data, "app"), { recursive: true, force: true });
      mkdirSync(join(data, "app"));
      const exe = platform === "win32" ? "keyref.exe" : "keyref";
      const left = [`${exe}.new-0123456789ab`, `${exe}.new-a1b2c3d4e5f6`];
      const kept = [`${exe}.new-notes`, `other.new-0123456789ab`, "readme.txt", `${exe}.new-0123456789ab.bak`];
      for (const name of [...left, ...kept]) writeFileSync(join(data, "app", name), "x");
      await install(deps([], { platform }));
      const now = readdirSync(join(data, "app"));
      for (const name of left) expect(now).not.toContain(name);
      for (const name of kept) expect(now).toContain(name);
    }
  });

  test("a failed swap starts no daemon when none was running before", async () => {
    const calls: Calls = [];
    mkdirSync(join(data, "app"));
    writeFileSync(join(data, "app", "keyref"), "binary-v1");
    const failing = deps(calls, {
      replaceFile: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    await expect(install(failing)).rejects.toThrow(/no running daemon answered/);
    expect(calls.some((c) => c.startsWith("start:"))).toBe(false);
  });

  test("macOS links ~/.local/bin/keyref to the app exe", async () => {
    const calls: Calls = [];
    const result = await install(deps(calls));
    const link = join(home, ".local", "bin", "keyref");
    expect(readlinkSync(link)).toBe(join(data, "app", "keyref"));
    expect(result.notes.join("\n")).toContain(link);
  });

  test("macOS link is idempotent and repoints a link to an old app exe", async () => {
    const calls: Calls = [];
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(join(root, "old", "app", "keyref"), join(bin, "keyref"));
    await install(deps(calls));
    expect(readlinkSync(join(bin, "keyref"))).toBe(join(data, "app", "keyref"));
    await install(deps(calls));
    expect(readlinkSync(join(bin, "keyref"))).toBe(join(data, "app", "keyref"));
  });

  test("macOS never replaces a foreign regular file at the link path", async () => {
    const calls: Calls = [];
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "keyref"), "someone else's program");
    chmodSync(join(bin, "keyref"), 0o755);
    const result = await install(deps(calls));
    expect(readFileSync(join(bin, "keyref"), "utf8")).toBe("someone else's program");
    expect(result.notes.join("\n")).toContain("already exists");
  });

  test("macOS prints a hint when ~/.local/bin is not on PATH", async () => {
    const calls: Calls = [];
    const off = await install(deps(calls, { pathEnv: ["/usr/bin", "/bin"].join(delimiter) }));
    expect(off.notes.join("\n")).toContain("not on your PATH");
    const on = await install(deps(calls, { pathEnv: ["/usr/bin", join(home, ".local", "bin")].join(delimiter) }));
    expect(on.notes.join("\n")).not.toContain("not on your PATH");
  });

  test("Windows adds the app folder to the user PATH through powershell", async () => {
    const calls: Calls = [];
    await install(deps(calls, { platform: "win32" }));
    const ps = calls.find((c) => c.startsWith("run:powershell:"));
    expect(ps).toBeDefined();
    expect(ps).not.toContain(data); // the folder travels in the environment, never in the command text
    expect(calls).toContain(`env:${join(data, "app")}`);
    expect(existsSync(join(home, ".local", "bin", "keyref"))).toBe(false);
  });

  test("a failing Windows PATH step is reported, not fatal", async () => {
    const calls: Calls = [];
    const result = await install(
      deps(calls, { platform: "win32", run: async () => ({ code: 1, stdout: "", stderr: "denied" }) }),
    );
    expect(result.notes.join("\n")).toContain("PATH");
  });

  // Someone else may write in the place of KEYREF_HOME: the exe is made only after nobody else can change what is there.
  test("the data folder and the app folder are closed to others before anything is built, stopped or put there", async () => {
    const calls: Calls = [];
    await install(deps(calls));
    expect(calls.slice(0, 3)).toEqual(["secure", `secure:${join(data, "app")}`, "build"]);
  });

  test("on Windows the exe that is already there is closed to others too; on macOS that would take its right to run", async () => {
    for (const platform of ["win32", "darwin"] as const) {
      const exe = join(data, "app", platform === "win32" ? "keyref.exe" : "keyref");
      mkdirSync(join(data, "app"), { recursive: true });
      writeFileSync(exe, "binary-v1");
      const calls: Calls = [];
      await install(deps(calls, { platform }));
      expect({ platform, closed: calls.indexOf(`restrict:${exe}`) }).toEqual({ platform, closed: platform === "win32" ? 2 : -1 });
    }
  });

  test("a data folder that cannot be closed to others stops the install before it changes anything", async () => {
    const calls: Calls = [];
    const refused = new Error("data directory is owned by another account");
    const err: unknown = await install(deps(calls, { secureDataDir: () => Promise.reject(refused) })).catch((e: unknown) => e);
    expect(err).toBe(refused);
    expect(calls).toEqual([]);
    expect(existsSync(join(data, "app"))).toBe(false);
  });

  test("an app folder that another user made stops the install before anything is built, stopped or put there", async () => {
    const calls: Calls = [];
    const refused = new Error("app folder is owned by another account");
    const err: unknown = await install(deps(calls, { secureDir: () => Promise.reject(refused) })).catch((e: unknown) => e);
    expect(err).toBe(refused);
    expect(calls).toEqual(["secure"]);
  });

  test.skipIf(process.platform !== "win32")("with the real folder rights, an app folder and an exe that everyone could change belong to the user alone (Windows)", async () => {
    const [app, exe] = [join(data, "app"), join(data, "app", "keyref.exe")];
    mkdirSync(app, { recursive: true });
    writeFileSync(exe, "binary-v1");
    const icacls = (...args: string[]): void => expect(Bun.spawnSync(["icacls", ...args]).exitCode).toBe(0);
    const rightsOf = (path: string): string => {
      const file = join(root, `rights-${randomUUID()}.txt`);
      icacls(path, "/save", file);
      return readFileSync(file).toString("utf16le");
    };
    const OTHERS = /;(?:WD|BU|AU|BA|SY)\)/; // everyone, users, signed-in users, administrators, the system
    icacls(data, "/grant", "*S-1-1-0:(OI)(CI)F");
    icacls(exe, "/grant", "*S-1-1-0:(F)");
    for (const path of [data, app, exe]) expect(rightsOf(path)).toContain(";WD)");
    const saved = process.env.KEYREF_HOME;
    process.env.KEYREF_HOME = data;
    try {
      const calls: Calls = [];
      const result = await install(
        deps(calls, {
          platform: "win32",
          secureDataDir: async () => {
            await ensureDataDir();
            console.info(`[win-acl] after the data folder alone, others keep rights: app folder ${OTHERS.test(rightsOf(app))}, old exe ${OTHERS.test(rightsOf(exe))}`);
          },
          secureDir,
          restrict: restrictAccess,
          build: async (out) => {
            for (const path of [data, app, exe]) expect(rightsOf(path)).not.toMatch(OTHERS); // the old exe, before the new one is made
            mkdirSync(join(out, ".."), { recursive: true });
            writeFileSync(out, "binary-v2");
          },
        }),
      );
      expect(readFileSync(result.exe, "utf8")).toBe("binary-v2");
      expect(rightsOf(result.exe)).not.toMatch(OTHERS);
    } finally {
      if (saved === undefined) delete process.env.KEYREF_HOME;
      else process.env.KEYREF_HOME = saved;
    }
  });

  // Reading through [Environment] turns %NAME% into its value, and writing it back loses the name for good.
  test("the user PATH is read and written as it is stored, not through the values of its names", () => {
    const script = powershellAddToPath();
    expect(script).toContain("'DoNotExpandEnvironmentNames'");
    expect(script).toContain("GetValueKind('Path')");
    expect(script).not.toContain("EnvironmentVariable('Path'");
  });

  // The real script in a real PowerShell, on a registry key made for the test: never the PATH of the person who runs it.
  describe.skipIf(process.platform !== "win32")("on a real registry key", () => {
    // PowerShell reads each of these quotes as one that ends a text, so none of them may ever be part of the command
    const APP = "C:\\Users\\O'Neil \u2018a\u2019 \u201Ab\u201B \u201Cc\u201D $(1+1) 한글\\app";
    const pathAfter = async (setup: string): Promise<{ kind: string; path: string }> => {
      const key = `Software\\keyref-test-${randomUUID()}`;
      const add = powershellAddToPath(key);
      const lines = [
        `$t = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${key}')`,
        "try {",
        setup,
        add,
        add, // the second time the folder is there
        // base64: PowerShell 5.1 writes text in the code page of the computer
        "$now = [string]$t.GetValueKind('Path') + '|' + [string]$t.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
        "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($now)))",
        `} finally { $t.Close(); [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree('${key}') }`,
      ];
      const res = await spawnCapture(["powershell", "-NoProfile", "-NonInteractive", "-Command", lines.join("\n")], { ...process.env, KEYREF_APP_DIR: APP });
      expect(res.code).toBe(0);
      const [kind = "", ...path] = Buffer.from(res.stdout, "base64").toString("utf8").split("|");
      return { kind, path: path.join("|") };
    };

    test("names and other entries stay letter for letter, and the kind stays", async () => {
      expect(await pathAfter("$t.SetValue('Path', '%USERPROFILE%\\bin;;C:\\Tools;', 'ExpandString')")).toEqual({ kind: "ExpandString", path: `%USERPROFILE%\\bin;;C:\\Tools;${APP}` });
      expect(await pathAfter("$t.SetValue('Path', 'C:\\Tools', 'String')")).toEqual({ kind: "String", path: `C:\\Tools;${APP}` });
    });

    test("a user without a PATH gets one with only the app folder", async () => {
      expect(await pathAfter("")).toEqual({ kind: "ExpandString", path: APP });
    });
  });
});
