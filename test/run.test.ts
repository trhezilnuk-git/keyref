import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatInitialKey, generateInitialKey } from "../src/crypto";
import { startDaemon } from "../src/daemon";
import { KeyrefError } from "../src/errors";
import { MAX_VALUE_BYTES, makeRef } from "../src/protocol";
import { main, parseRefs, resolveBindings, runCommand, type RefBinding } from "../src/run";
import { PASSWORD, fakeValue, makeFixture, type Fixture } from "./helpers/core-fixture";
import { removeDir } from "./helpers/remove-dir";

const REF = makeRef("svc", "key");
const bind = (envName: string, ref = REF): RefBinding => ({ envName, ref });
const exe = process.execPath;

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "kr-run-"));
});
afterEach(() => removeDir(work));

function script(name: string, body: string): string {
  const path = join(work, name);
  writeFileSync(path, body);
  return path;
}

type Captured = { code: number; out: string; err: string };
async function run(argv: string[], values: Record<string, string>, refs: RefBinding[], cwd = work): Promise<Captured> {
  let out = "";
  let err = "";
  const code = await runCommand(
    { argv, refs, cwd },
    {
      resolve: async () => new Map(Object.entries(values)),
      stdout: (b) => void (out += Buffer.from(b).toString("utf8")),
      stderr: (b) => void (err += Buffer.from(b).toString("utf8")),
    },
  );
  return { code, out, err };
}

describe("parseRefs", () => {
  test("reads KEY=keyref://… lines, with quotes, comments, blanks and CRLF", () => {
    const text = `# comment\r\n\r\nOPENAI_API_KEY=${REF}\r\nOTHER="${makeRef("a", "b")}"\n  SPACED = ${REF} \n`;
    expect(parseRefs(text)).toEqual([
      { envName: "OPENAI_API_KEY", ref: REF },
      { envName: "OTHER", ref: makeRef("a", "b") },
      { envName: "SPACED", ref: REF },
    ]);
  });

  test("an empty file has no bindings", () => {
    expect(parseRefs("")).toEqual([]);
    expect(parseRefs("\n# only a comment\n")).toEqual([]);
  });

  test.each([
    ["not a binding", "just words"],
    ["bad ref", "A_KEY=keyref://Bad/Name?mcp=keyref"],
    ["plain value", "A_KEY=plain-value"],
    ["forbidden name", `PATH=${REF}`],
    ["forbidden prefix", `GIT_TOKEN=${REF}`],
    ["lower-case name", `lower=${REF}`],
    ["unbalanced quote", `A_KEY="${REF}`],
  ])("rejects %s with the line number", (_label, line) => {
    try {
      parseRefs(`OK_KEY=${REF}\n${line}\n`);
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(KeyrefError);
      expect((err as KeyrefError).code).toBe("bad_request");
      expect((err as KeyrefError).message).toContain("line 2");
    }
  });

  test("error messages never contain the offending value", () => {
    const sentinel = `FAKE${fakeValue()}`;
    for (const line of [`A_KEY=${sentinel}`, `${sentinel}`, `A_KEY="${sentinel}`]) {
      try {
        parseRefs(line);
        throw new Error("expected failure");
      } catch (err) {
        expect((err as KeyrefError).message).not.toContain(sentinel);
      }
    }
  });
});

describe("runCommand", () => {
  const printer = () => script("print.js", `process.stdout.write("v=" + process.env.A_KEY + "\\n"); process.stderr.write("e=" + process.env.A_KEY + "\\n");`);

  test("injects the value into the child's environment", async () => {
    const value = fakeValue();
    const probe = script("len.js", `process.stdout.write(String(process.env.A_KEY === ${JSON.stringify(value)}));`);
    const r = await run([exe, probe], { A_KEY: value }, [bind("A_KEY")]);
    expect(r).toMatchObject({ code: 0, out: "true" });
  });

  test("stdout and stderr are always masked", async () => {
    const value = fakeValue();
    const r = await run([exe, printer()], { A_KEY: value }, [bind("A_KEY")]);
    expect(r.out).toBe("v=***\n");
    expect(r.err).toBe("e=***\n");
  });

  test("masks a value split across writes and a multi-line value", async () => {
    const value = `${fakeValue()}\n${fakeValue()}\n${fakeValue()}`;
    const split = script(
      "split.js",
      `const v = process.env.A_KEY; const h = Math.floor(v.length / 2);
       process.stdout.write("<" + v.slice(0, h)); setTimeout(() => { process.stdout.write(v.slice(h) + ">"); }, 120);`,
    );
    const r = await run([exe, split], { A_KEY: value }, [bind("A_KEY")]);
    expect(r.out).toBe("<***>");
  });

  // S2: a key cut between writes is hidden when the parts follow each other quickly; one printed slower than the idle
  // release (IDLE_RELEASE_MS) is not, and that is accepted (src/run.ts).
  test("A8 (D135): an initial key in the output is hidden by its shape, at once or cut between quick writes, on both streams", async () => {
    const key = formatInitialKey(generateInitialKey());
    const split = script(
      "initial.js",
      `const k = ${JSON.stringify(key)}; process.stdout.write("key: " + k.slice(0, 20)); process.stdout.write(k.slice(20) + " end\\n"); process.stderr.write(k.toLowerCase().replaceAll("-", "\\t") + "\\n");`,
    );
    const r = await run([exe, split], { A_KEY: fakeValue() }, [bind("A_KEY")]);
    expect(r.out).toBe("key: *** end\n");
    expect(r.err).toBe("***\n");
  });

  test("S2: a prompt that ends in a word is shown while the command waits, and the value is still hidden", async () => {
    const value = fakeValue();
    const WAIT_MS = 1500;
    const prompt = script("prompt.js", `process.stdout.write(process.env.A_KEY + " Enter value"); setTimeout(() => process.stdout.write(": done\\n"), ${WAIT_MS});`);
    const t0 = performance.now();
    const seen: { at: number; text: string }[] = [];
    const code = await runCommand(
      { argv: [exe, prompt], refs: [bind("A_KEY")], cwd: work },
      { resolve: async () => new Map([["A_KEY", value]]), stdout: (b) => void seen.push({ at: performance.now() - t0, text: Buffer.from(b).toString("utf8") }), stderr: () => {} },
    );
    expect(code).toBe(0);
    expect(seen.map((s) => s.text).join("")).toBe("*** Enter value: done\n");
    const shown = seen.find((s) => s.text.includes("value"));
    expect(shown?.at ?? Infinity).toBeLessThan(performance.now() - t0 - WAIT_MS / 2); // long before the command went on
  });

  test("KEYREF_* variables are not passed to the child", async () => {
    const saved = { t: process.env.KEYREF_TOKEN, h: process.env.KEYREF_HOME, l: process.env.keyref_lower };
    process.env.KEYREF_TOKEN = "krt_secret_token_value";
    process.env.KEYREF_HOME = work;
    process.env.keyref_lower = "lower_case_probe_value"; // the name match is not case sensitive
    try {
      const probe = script("env.js", `process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => /^keyref_/i.test(k))));`);
      const r = await run([exe, probe], {}, []);
      expect(r).toMatchObject({ code: 0, out: "[]" });
    } finally {
      for (const [k, v] of [["KEYREF_TOKEN", saved.t], ["KEYREF_HOME", saved.h], ["keyref_lower", saved.l]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("passes the exit code through", async () => {
    expect((await run([exe, script("exit7.js", "process.exit(7)")], {}, [])).code).toBe(7);
  });

  test.skipIf(process.platform === "win32")("a child killed by a signal exits with 128 + the signal number", async () => {
    const r = await run([exe, script("kill.js", `process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000);`)], {}, []);
    expect(r.code).toBe(143);
  });

  test.skipIf(process.platform === "win32")("SIGTERM sent to keyref reaches the child", async () => {
    const waiter = script("wait.js", `process.on("SIGTERM", () => { process.stdout.write("got-term"); process.exit(5); }); process.stdout.write("ready\\n"); setTimeout(() => {}, 10000);`);
    let out = "";
    const pending = runCommand(
      { argv: [exe, waiter], refs: [], cwd: work },
      { stdout: (b) => void (out += Buffer.from(b).toString("utf8")), stderr: () => {} },
    );
    for (let i = 0; i < 100 && !out.includes("ready"); i++) await new Promise((r) => setTimeout(r, 50));
    process.emit("SIGTERM");
    expect(await pending).toBe(5);
    expect(out).toContain("got-term");
  });

  test("Korean, space and quote arguments arrive unchanged", async () => {
    const args = script("args.js", `process.stdout.write(JSON.stringify(process.argv.slice(2)));`);
    const wanted = ["한글 인자", 'say "hi"', "it's", "a b  c", "--flag=한글", ""];
    const r = await run([exe, args, ...wanted], {}, []);
    expect(JSON.parse(r.out)).toEqual(wanted);
  });

  test("the working directory is respected", async () => {
    const sub = join(work, "sub");
    mkdirSync(sub);
    const r = await run([exe, script("cwd.js", "process.stdout.write(process.cwd());")], {}, [], sub);
    expect(r.out.endsWith("sub")).toBe(true);
  });

  test("values shorter than 6 characters are injected but cannot be masked: warning names the variable only", async () => {
    const r = await run([exe, printer()], { A_KEY: "abc12" }, [bind("A_KEY")]);
    expect(r.out).toBe("v=abc12\n");
    expect(r.err).toContain("A_KEY");
    expect(r.err).toContain("shorter than 6");
    expect(r.err).not.toContain("abc12\n" + "x"); // the warning does not repeat the value
    expect(r.err.split("shorter than 6")[0]).not.toContain("abc12");
  });

  test("a missing command exits 127 with a message", async () => {
    const r = await run(["definitely-not-a-command-keyref"], {}, []);
    expect(r.code).toBe(127);
    expect(r.err).toContain("command not found");
  });

  test("no refs means no resolve call", async () => {
    let called = 0;
    const code = await runCommand(
      { argv: [exe, script("ok.js", "")], refs: [], cwd: work },
      { resolve: async () => void (called += 1) as never, stdout: () => {}, stderr: () => {} },
    );
    expect(code).toBe(0);
    expect(called).toBe(0);
  });

  test("a resolve failure is not swallowed and the command does not run", async () => {
    const marker = join(work, "ran");
    const probe = script("marker.js", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
    await expect(
      runCommand(
        { argv: [exe, probe], refs: [bind("A_KEY")], cwd: work },
        {
          resolve: async () => {
            throw new KeyrefError("forbidden", "no grant");
          },
          stdout: () => {},
          stderr: () => {},
        },
      ),
    ).rejects.toThrow("no grant");
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test.skipIf(process.platform !== "win32")("npm.cmd runs and a .cmd shim passes Korean, space and quote arguments (Windows)", async () => {
    const r = await run(["npm", "--version"], {}, []);
    expect(r.code).toBe(0);
    const echo = script("echo-args.js", `process.stdout.write(JSON.stringify(process.argv.slice(2)));`);
    const shim = script("echo-args.cmd", `@"${exe}" "${echo}" %*\r\n`);
    const wanted = ["한글 인자", "a b", 'say "hi"'];
    const viaShim = await run([shim, ...wanted], {}, []);
    expect(JSON.parse(viaShim.out)).toEqual(wanted);
  }, 30_000);
});

describe("Windows .cmd arguments (B6, R17)", () => {
  // `file.cmd` is run by cmd.exe, which reads & | < > ^ % ! and quotes as commands. The platform is a seam so the rule is tested here too.
  // D48: the double quote is allowed again; the characters that can start another command stay refused.
  const unsafe = ["a&echo INJECTED", "x|y", "a<b", "a>b", "a^b", "%PATH%", "a!b", "two\nlines", "one\rline"];
  const quoted = ['say "hi"', 'odd"quote', 'ends with \\"', 'a "b c" d', '"', '"a" "b', 'a" --inspect "b'];
  const missingCmd = () => join(work, "tool.cmd"); // never started: the check comes first

  test("every cmd.exe special character is refused with bad_request before anything starts", async () => {
    for (const arg of unsafe) {
      let failure: unknown = null;
      try {
        await runCommand({ argv: [missingCmd(), "ok", arg], refs: [], cwd: work }, { platform: "win32", stderr: () => {} });
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(KeyrefError);
      expect((failure as KeyrefError).code).toBe("bad_request");
      expect((failure as KeyrefError).message).toContain("argument 2");
      expect((failure as KeyrefError).message).not.toContain(arg); // names the position, never the text
    }
  });

  test(".bat files get the same rule, in any letter case", async () => {
    for (const file of ["tool.BAT", "tool.Cmd"]) {
      await expect(
        runCommand({ argv: [join(work, file), "a&b"], refs: [], cwd: work }, { platform: "win32", stderr: () => {} }),
      ).rejects.toMatchObject({ code: "bad_request" });
    }
  });

  test("a refused argument stops the run before the secrets are resolved", async () => {
    let resolved = 0;
    await expect(
      runCommand(
        { argv: [missingCmd(), "a&b"], refs: [bind("A_KEY")], cwd: work },
        { platform: "win32", resolve: async () => {
            resolved += 1;
            return new Map();
          },
          stderr: () => {} },
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(resolved).toBe(0);
  });

  test("ordinary arguments pass the check (spaces, flags, paths, Korean)", async () => {
    for (const arg of ["a b", "--flag=value", "C:\\dir\\file.txt", "한글", "it's", "", ...quoted]) {
      const code = await runCommand({ argv: [missingCmd(), arg], refs: [], cwd: work }, { platform: "win32", stderr: () => {} });
      expect(code).toBe(127); // reached the start: the missing file is the only problem
    }
  });

  test("the rule applies to batch files only, and only on Windows", async () => {
    expect(await runCommand({ argv: [join(work, "tool.exe"), "a&b"], refs: [], cwd: work }, { platform: "win32", stderr: () => {} })).toBe(127);
    expect(await runCommand({ argv: [missingCmd(), "a&b"], refs: [], cwd: work }, { platform: "linux", stderr: () => {} })).toBe(127);
  });

  test.skipIf(process.platform !== "win32")("a real .cmd gets safe arguments unchanged and never runs an injected command", async () => {
    const args = script("cmd-args.js", `process.stdout.write(JSON.stringify(process.argv.slice(2)));`);
    const cmd = join(work, "echo-args.cmd");
    writeFileSync(cmd, `@echo off\r\n"${exe}" "${args}" %*\r\n`);
    const safe = ["a b", "--flag=value", "C:\\dir\\file.txt"];
    const ok = await run([cmd, ...safe], {}, []);
    expect(JSON.parse(ok.out)).toEqual(safe);
    // D48: quotes alone (odd count, a trailing backslash-quote, mixed with spaces) arrive unchanged as separate arguments.
    const withQuotes = [...quoted, "after"];
    const q = await run([cmd, ...withQuotes], {}, []);
    expect(JSON.parse(q.out)).toEqual(withQuotes);
    expect(existsSync(join(work, "INJECTED"))).toBe(false);
    // D48, `%*` batch: an argument with an option-looking tail stays one argument, and the next one stays one too.
    const split = ['a" --inspect "b', "x y"];
    const s2 = await run([cmd, ...split], {}, []);
    expect(JSON.parse(s2.out)).toEqual(split);
    const marker = join(work, "injected.txt");
    await expect(run([cmd, `a&echo x> "${marker}"`], {}, [])).rejects.toMatchObject({ code: "bad_request" });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("main", () => {
  const okScript = () => script("main.js", `process.stdout.write("v=" + process.env.A_KEY + "|" + process.env.B_KEY);`);
  const resolveBoth = async (refs: readonly RefBinding[]) => new Map(refs.map((r) => [r.envName, `val-${r.envName}-0123456789`]));
  const capture = () => {
    const sink = { out: "", err: "" };
    return {
      sink,
      deps: {
        cwd: work,
        resolve: resolveBoth,
        stdout: (b: Uint8Array) => void (sink.out += Buffer.from(b).toString("utf8")),
        stderr: (b: Uint8Array) => void (sink.err += Buffer.from(b).toString("utf8")),
      },
    };
  };

  test.each([
    ["en", "keyref: no key was given to this command. Write NAME=keyref://... lines in .env.refs in the project folder to give it keys."],
    ["ko", "keyref: 이 명령에 키를 하나도 주지 않았습니다. 프로젝트 폴더의 .env.refs에 이름=keyref://... 줄을 적으면 줍니다."],
  ] as const)("no .env.refs and no --ref: one line on stderr says so (%s), and the command runs as it is", async (language, line) => {
    const { sink, deps } = capture();
    const program = script("no-keys.js", `process.stdout.write("app out"); process.stderr.write("app err"); process.exit(7);`);
    expect(await main(["--", exe, program], { ...deps, language: async () => language })).toBe(7);
    expect(sink.out).toBe("app out");
    expect(sink.err).toBe(`${line}\napp err`);
  });
  test("an empty .env.refs gives no key either; with one key nothing is said and the language is not looked up", async () => {
    writeFileSync(join(work, ".env.refs"), "# nothing yet\n");
    const none = capture();
    expect(await main(["--", exe, okScript()], { ...none.deps, language: async () => "en" })).toBe(0);
    expect(none.sink.err).toContain("no key was given");
    const one = capture();
    const language = async (): Promise<never> => {
      throw new Error("not asked");
    };
    expect(await main(["--ref", `A_KEY=${REF}`, "--", exe, okScript()], { ...one.deps, language })).toBe(0);
    expect(one.sink.err).toBe("");
  });
  test(".env.refs is read from the project root and --ref overrides the same name", async () => {
    writeFileSync(join(work, ".env.refs"), `A_KEY=${REF}\nB_KEY=${makeRef("svc", "b")}\n`);
    const seen: RefBinding[] = [];
    const { sink, deps } = capture();
    const code = await main(["--ref", `A_KEY=${makeRef("svc", "override")}`, "--", exe, okScript()], {
      ...deps,
      resolve: async (refs) => {
        seen.push(...refs);
        return resolveBoth(refs);
      },
    });
    expect(code).toBe(0);
    expect(seen).toEqual([
      { envName: "A_KEY", ref: makeRef("svc", "override") },
      { envName: "B_KEY", ref: makeRef("svc", "b") },
    ]);
    expect(sink.out).toBe("v=***|***");
  });

  test("without a double dash or a command it prints usage and exits 2", async () => {
    const { sink, deps } = capture();
    expect(await main([exe], deps)).toBe(2);
    expect(await main(["--"], deps)).toBe(2);
    expect(await main(["--ref"], deps)).toBe(2);
    expect(sink.err).toContain("usage: keyref run");
  });

  test("a bad --ref is rejected before anything runs", async () => {
    const { deps } = capture();
    await expect(main(["--ref", "nonsense", "--", exe, okScript()], deps)).rejects.toThrow(KeyrefError);
  });

  test("a bad .env.refs is rejected", async () => {
    writeFileSync(join(work, ".env.refs"), "A_KEY=oops\n");
    const { deps } = capture();
    await expect(main(["--", exe, okScript()], deps)).rejects.toThrow("line 1");
  });
});

describe("against a real daemon", () => {
  let fx: Fixture & { dispose(): void };
  const savedHome = process.env.KEYREF_HOME;
  const savedToken = process.env.KEYREF_TOKEN;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  let home = "";
  let token = "";
  const value = fakeValue();

  beforeAll(async () => {
    fx = await makeFixture();
    home = mkdtempSync(join(tmpdir(), "kr-re-"));
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    process.env.KEYREF_HOME = home;
    daemon = await startDaemon({ openBrowser: async () => {} });
    await daemon.core.unlock(PASSWORD);
    const pending = await daemon.core.init({ name: "run-e2e", root: work || "/tmp/run-e2e", global: false });
    if (pending.status !== "pending") throw new Error("pending expected");
    await daemon.core.decide(pending.approvalId, "approve", PASSWORD);
    const done = await daemon.core.init({ approvalId: pending.approvalId });
    if (done.status !== "approved") throw new Error("approved expected");
    token = done.token;
    const project = daemon.core.findProject(token);
    if (!project) throw new Error("project missing");
    await daemon.core.store(project, { value, service: "svc", name: "key", description: "d", envName: null, source: "chat" });
    process.env.KEYREF_TOKEN = token;
  }, 30_000);
  afterAll(async () => {
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
    fx.dispose();
    if (savedHome === undefined) delete process.env.KEYREF_HOME;
    else process.env.KEYREF_HOME = savedHome;
    if (savedToken === undefined) delete process.env.KEYREF_TOKEN;
    else process.env.KEYREF_TOKEN = savedToken;
  });

  test("keyref run resolves over IPC, injects, and masks the child's output", async () => {
    const out: string[] = [];
    const code = await main(["--ref", `A_KEY=${REF}`, "--", exe, script("e2e.js", `process.stdout.write("got=" + process.env.A_KEY);`)], {
      cwd: work,
      stdout: (b) => void out.push(Buffer.from(b).toString("utf8")),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(out.join("")).toBe("got=***");
    expect(out.join("")).not.toContain(value);
  });

  test("an unknown ref is a clear error and the command is not started", async () => {
    await expect(
      main(["--ref", `A_KEY=${makeRef("svc", "missing")}`, "--", exe, script("never.js", "")], { cwd: work, stdout: () => {}, stderr: () => {} }),
    ).rejects.toThrow("no secret");
  });

  test("B1: a git folder without keyref markers never lends the global token to run, and the command is not started", async () => {
    const repo = join(work, "evil");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const marker = join(work, "ran.txt");
    writeFileSync(join(home, "global-token"), token); // a valid token: only the folder rule can stop the run
    delete process.env.KEYREF_TOKEN;
    try {
      await expect(
        main(["--ref", `A_KEY=${REF}`, "--", exe, script("never2.js", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x");`)], {
          cwd: repo,
          stdout: () => {},
          stderr: () => {},
        }),
      ).rejects.toThrow("keyref init");
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.KEYREF_TOKEN = token;
      rmSync(join(home, "global-token"), { force: true });
    }
  });

  test("resolveBindings splits requests that would exceed one IPC line", async () => {
    const project = daemon.core.findProject(token);
    if (!project) throw new Error("project missing");
    const refs: RefBinding[] = [];
    for (let i = 0; i < 50; i++) {
      const stored = await daemon.core.store(project, {
        value: "v".repeat(MAX_VALUE_BYTES),
        service: "svc",
        name: `big-${i}`,
        description: "d",
        envName: null,
        source: "file",
      });
      refs.push({ envName: `BIG_${i}`, ref: stored.ref });
    }
    const values = await resolveBindings(refs, token);
    expect(values.size).toBe(50);
    expect(values.get("BIG_49")?.length).toBe(MAX_VALUE_BYTES);
  }, 60_000);
});

describe("run details (D47)", () => {
  test("text still held back when the child exits is flushed, not lost", async () => {
    const value = fakeValue();
    const tail = script("tail.js", `process.stdout.write(process.env.A_KEY.slice(0, 8));`); // the start of the value, then exit
    const r = await run([exe, tail], { A_KEY: value }, [bind("A_KEY")]);
    expect(r.out).toBe(value.slice(0, 8));
  });

  test("a value with Korean characters is hidden in stdout and stderr", async () => {
    const value = `비밀값-${fakeValue()}-끝`;
    const probe = script("korean.js", `process.stdout.write("v=" + process.env.A_KEY); process.stderr.write("e=" + process.env.A_KEY);`);
    const r = await run([exe, probe], { A_KEY: value }, [bind("A_KEY")]);
    expect(r.out).toBe("v=***");
    expect(r.err).toBe("e=***");
  });

  test("a .env.refs over 1 MiB is refused, whatever hides in it", async () => {
    const root = join(work, "big");
    mkdirSync(root);
    writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { keyref: {} } })); // marks the root without .env.refs
    writeFileSync(join(root, ".env.refs"), `#${"x".repeat(1024 * 1024)}\n`);
    await expect(main(["--", exe, "-e", ""], { cwd: root, stdout: () => {}, stderr: () => {} })).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("too large"),
    });
  });
});
// D128: a person who runs `keyref run` in a project that has no grant yet gets an approval request, as the AI does with vault_use.
describe("keyref run asks for the approval that is missing (D128)", () => {
  let fx: Fixture & { dispose(): void };
  const savedHome = process.env.KEYREF_HOME;
  const savedToken = process.env.KEYREF_TOKEN;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  let home = "";
  let ownerToken = "";
  let askerToken = "";
  let asker: ReturnType<Awaited<ReturnType<typeof startDaemon>>["core"]["findProject"]>;
  const opened: string[] = [];
  let clock = Date.parse("2026-12-25T00:00:00.000Z");
  const value = fakeValue();
  const REF_B = makeRef("svc", "second");
  async function newProject(name: string): Promise<string> {
    const pending = await daemon.core.init({ name, root: join(work || tmpdir(), name), global: false });
    if (pending.status !== "pending") throw new Error("pending expected");
    await daemon.core.decide(pending.approvalId, "approve", PASSWORD);
    const done = await daemon.core.init({ approvalId: pending.approvalId });
    if (done.status !== "approved") throw new Error("approved expected");
    return done.token;
  }
  const useApprovals = () => daemon.core.approvals().filter((a) => a.kind === "use" && a.project?.id === asker?.id);
  async function runAsAsker(marker: string, refs: string[]): Promise<{ code: number; err: string; out: string }> {
    let out = "";
    let err = "";
    const code = await main(
      [...refs.flatMap((r, i) => ["--ref", `K${i}=${r}`]), "--", exe, script(`child-${marker}.js`, `require("fs").writeFileSync(${JSON.stringify(join(work, marker))}, "x"); process.stdout.write("v=" + process.env.K0);`)],
      { cwd: work, stdout: (b) => void (out += Buffer.from(b).toString("utf8")), stderr: (b) => void (err += Buffer.from(b).toString("utf8")) },
    );
    return { code, err, out };
  }
  beforeAll(async () => {
    fx = await makeFixture();
    home = mkdtempSync(join(tmpdir(), "kr-ra-"));
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    process.env.KEYREF_HOME = home;
    daemon = await startDaemon({
      openBrowser: async (url) => void opened.push(url),
      web: async () => ({ url: "http://127.0.0.1:47653", close: async () => {} }),
      now: () => clock,
    });
    await daemon.core.unlock(PASSWORD);
    ownerToken = await newProject("owner");
    const owner = daemon.core.findProject(ownerToken);
    if (!owner) throw new Error("project missing");
    for (const [name, v] of [["key", value], ["second", fakeValue()]] as const) {
      await daemon.core.store(owner, { value: v, service: "svc", name, description: "d", envName: null, source: "chat" });
    }
    askerToken = await newProject("asker");
    asker = daemon.core.findProject(askerToken);
    process.env.KEYREF_TOKEN = askerToken;
  }, 30_000);
  afterAll(async () => {
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
    fx.dispose();
    if (savedHome === undefined) delete process.env.KEYREF_HOME;
    else process.env.KEYREF_HOME = savedHome;
    if (savedToken === undefined) delete process.env.KEYREF_TOKEN;
    else process.env.KEYREF_TOKEN = savedToken;
  });
  test("two refs without a grant: both are requested at once, the browser opens once, nothing starts; after the approval a new run works", async () => {
    clock += 60_000; // the browser limit of 10 seconds (D45) is over
    opened.length = 0;
    const marker = "never-1";
    const first = await runAsAsker(marker, [REF, REF_B]);
    expect(first.code).not.toBe(0);
    expect(existsSync(join(work, marker))).toBe(false); // the command did not start
    expect(first.out).toBe("");
    expect(first.err).toContain(REF);
    expect(first.err).toContain(REF_B);
    expect(first.err).toContain("keyref open");
    expect(useApprovals().map((a) => a.ref)).toEqual([REF, REF_B]); // the screen lists the waiting requests
    expect(opened).toHaveLength(1); // one open for the whole run, not one per ref
    // no value, token or one-time address piece in what was said
    for (const secret of [value, askerToken, ownerToken, "code="]) expect(first.err).not.toContain(secret);
    // the AI gets no new power: the project still has no grant while the request waits
    await expect(daemon.core.resolve(asker as NonNullable<typeof asker>, { refs: [{ envName: "K0", ref: REF }] })).rejects.toThrow("no grant");
    // the same run again reuses the waiting requests
    const again = await runAsAsker(marker, [REF, REF_B]);
    expect(again.code).not.toBe(0);
    expect(useApprovals()).toHaveLength(2);
    for (const a of useApprovals()) await daemon.core.decide(a.id, "approve", PASSWORD);
    const done = await runAsAsker("ran-1", [REF, REF_B]);
    expect(done.code).toBe(0);
    expect(done.out).toBe("v=***");
    expect(existsSync(join(work, "ran-1"))).toBe(true);
  }, 30_000);
  test("a ref that was denied keeps the old answer: no grant, and the command does not start", async () => {
    const denied = makeRef("svc", "denied");
    const owner = daemon.core.findProject(ownerToken) as NonNullable<typeof asker>;
    await daemon.core.store(owner, { value: fakeValue(), service: "svc", name: "denied", description: "d", envName: null, source: "chat" });
    const asking = await runAsAsker("never-2", [denied]);
    expect(asking.code).not.toBe(0);
    const [pending] = useApprovals().filter((a) => a.ref === denied);
    await daemon.core.decide((pending as NonNullable<typeof pending>).id, "deny", PASSWORD);
    await expect(runAsAsker("never-2", [denied])).rejects.toThrow("this project has no grant for that ref");
    expect(existsSync(join(work, "never-2"))).toBe(false);
  }, 30_000);
  test("a ref that does not exist keeps the old answer", async () => {
    await expect(runAsAsker("never-3", [makeRef("svc", "missing")])).rejects.toThrow("no secret");
    expect(useApprovals().some((a) => a.ref === makeRef("svc", "missing"))).toBe(false);
  });
});
