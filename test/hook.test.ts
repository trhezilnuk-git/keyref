import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatInitialKey, generateInitialKey } from "../src/crypto";
import { main, runHook } from "../src/hook";
import { makeRef } from "../src/protocol";
import { removeDir } from "./helpers/remove-dir";

// Fake values are made at run time: no fixed secret-shaped string in the repository.
const alnum = (n: number): string => randomBytes(n * 2).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, n);
const fakeKeys = {
  openai: () => `sk-proj-${alnum(40)}9`,
  anthropic: () => `sk-ant-api03-${alnum(40)}7`,
  github: () => `ghp_${alnum(36)}`,
  aws: () => `AKIA${alnum(16).toUpperCase().padEnd(16, "Q")}`,
  slack: () => `xoxb-${randomBytes(6).toString("hex")}-${randomBytes(6).toString("hex")}-${alnum(24)}`,
};
const REF = makeRef("openai", "main");

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kr-hook-"));
});
afterEach(() => removeDir(dir));

const pre = (toolName: string, toolInput: unknown): Promise<Awaited<ReturnType<typeof runHook>>> =>
  runHook("pre-write", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput }));

function denial(stdout: string): string {
  const out = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
  expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  return out.hookSpecificOutput.permissionDecisionReason;
}

describe("pre-write", () => {
  test.each(Object.entries(fakeKeys))("denies a Write whose content holds a %s key; the reason has no value", async (_n, make) => {
    const key = make();
    const res = await pre("Write", { file_path: "/p/config.ts", content: `export const k = "${key}";\n` });
    expect(res).toMatchObject({ exitCode: 0, stderr: "" });
    const reason = denial(res.stdout);
    expect(reason).toContain("vault_store");
    expect(res.stdout).not.toContain(key);
    expect(res.stdout).not.toContain(key.slice(0, 10));
  });

  test("A8 (D135): the initial key is refused by its shape and checksum, whatever it is called, in any form the setup shows", async () => {
    const key = formatInitialKey(generateInitialKey());
    for (const content of [key, `note: ${key.toLowerCase()}`, `x = "${key.replaceAll("-", "")}"`, key.replaceAll("-", " ")]) {
      const res = await pre("Write", { file_path: "/p/notes.md", content });
      const reason = denial(res.stdout);
      expect(reason).toContain("initial key");
      expect(res.stdout).not.toContain(key.slice(0, 11));
    }
    const memory = await pre("mcp__memory__create_entities", { entities: [{ name: "n", observations: [key] }] });
    expect(denial(memory.stdout)).toContain("initial key");
  });

  test("A8: text with the same rhythm but no valid checksum is written as it is", async () => {
    const words = "about above actor acute admit adopt adult after again agent agree";
    expect(await pre("Write", { file_path: "/p/a.md", content: `${words}\n${words.toUpperCase().replaceAll(" ", "-")}\n` })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("denies Edit new_string, MultiEdit edits[].new_string, NotebookEdit new_source and memory tools (whole input)", async () => {
    const key = fakeKeys.github();
    for (const [tool, input] of [
      ["Edit", { file_path: "/p/a", old_string: "x", new_string: `T=${key}` }],
      ["MultiEdit", { file_path: "/p/a", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: `T=${key}` }] }],
      ["NotebookEdit", { notebook_path: "/p/n.ipynb", new_source: `t = "${key}"` }],
      ["mcp__memory__create_entities", { entities: [{ name: "n", observations: [`the token is ${key}`] }] }],
    ] as const) {
      const res = await pre(tool, input);
      expect(denial(res.stdout)).toContain("vault_store");
      expect(res.stdout).not.toContain(key);
    }
  });

  test("a password or token assignment is denied too", async () => {
    const res = await pre("Write", { file_path: "/p/.env", content: `DB_PASSWORD=Pw${alnum(10)}!4x\n` });
    expect(denial(res.stdout)).toContain("vault_store");
  });

  test("allows writes that only hold references, plain code, or that remove a key (old_string)", async () => {
    const key = fakeKeys.openai();
    for (const [tool, input] of [
      ["Write", { file_path: "/p/.env.refs", content: `OPENAI_API_KEY="${REF}"\n` }],
      ["Write", { file_path: "/p/a.ts", content: "const key = process.env.API_KEY;\nconsole.log('hi');\n" }],
      ["Edit", { file_path: "/p/a", old_string: `KEY=${key}`, new_string: `KEY=${REF}` }],
      ["Write", { file_path: "/p/README.md", content: "Never commit a password. Use a secret manager.\n" }],
    ] as const) {
      expect(await pre(tool, input)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    }
  });

  // D70: the verification gave the hook 30 ordinary texts and 10 were blocked. Obvious test values are judged by name alone and let through;
  // a value in a company's key shape is never let through.
  describe("D70: false positives", () => {
    const wrote = async (content: string): Promise<boolean> => (await pre("Write", { file_path: "/p/a.test.ts", content })).stdout.includes("deny");
    const hash = `$2b$10$${alnum(53)}`;
    const letThrough = [
      `password: "password123"`, `const token = "test-token-123"`, `api_key = "test_api_key_123"`, `password: "Password1!"`, `secret: "supersecret1"`,
      `PASSWORD="changeme123"`, `"password": "abc12345"`, `DB_PASSWORD=postgres123`, `auth_token = "Bearer abc123def456"`, `SECRET_KEY=django-insecure-abc123xyz`,
      `password: "hunter2"`, `apiKey: "abc123"`, `token: "xxxxxxxx1"`, `client_secret: "test-client-secret"`, `password = os.getenv("PW", "dev-password-1")`,
      `JWT_SECRET=dev_secret_1234`, `<input name="password" value="example123">`, `passwordHash: "${hash}"`, "token: \"${{ secrets.GITHUB_TOKEN }}\"",
      `auth: { user: "bob", pass: "s3cretpass" }`,
      "API_KEY=your-api-key-here\nTOKEN=changeme\nSECRET=<your secret>", "const key = process.env.OPENAI_API_KEY; os.environ[\"TOKEN\"]",
      "password: ${DB_PASSWORD}\ntoken: $TOKEN", "type Auth = { password: string; token: string; apiKey?: string }",
      `<input type="password" name="password" placeholder="Password">`, `{"password": "Password", "passwordLabel": "Enter your password", "token": "Token"}`,
      "# Security\nNever commit API keys, tokens or passwords. Store secrets in a vault.", `id = "${randomBytes(16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")}"`,
      "password: getPassword(user), token = fetchToken()", "The tokenizer splits text into tokens; password reset email sent.",
    ];
    test.each(letThrough)("is let through: %s", async (text) => {
      expect(await wrote(text)).toBe(false);
    });

    test("a real-looking password or secret is still denied", async () => {
      for (const text of [`password: "Xk39sLmQ2rtu!"`, `{"client_secret": "a8Fk39sLmQ2rtuZ1"}`, `DB_PASSWORD=Pw${alnum(12)}!4x`, `secret: "${alnum(40)}"`]) {
        expect({ text: text.slice(0, 12), denied: await wrote(text) }).toEqual({ text: text.slice(0, 12), denied: true });
      }
    });

    test("a company's key shape is denied whatever the name or the words around it say", async () => {
      const key = fakeKeys.github();
      for (const text of [`password: "${key}"`, `const test_token = "${key}"`, `EXAMPLE_KEY=${fakeKeys.aws()}`, `dummy: "${fakeKeys.anthropic()}"`, `password: "${fakeKeys.openai()}"`, `# fake\nGITHUB_TOKEN=${key}`]) {
        expect({ text: text.slice(0, 12), denied: await wrote(text) }).toEqual({ text: text.slice(0, 12), denied: true });
      }
    });

    // r4 (D71): a random-looking value (hex, base62) is not a fixture even when it happens to hold `abcd`, `1234`, `pass`, ...
    const hex = (n: number): string => randomBytes(n).toString("hex").slice(0, n);
    test.each([
      ["hex with abcd", () => `${hex(10)}abcd${hex(18)}`],
      ["hex with 1234", () => `${hex(10)}1234${hex(18)}`],
      ["hex with 0000", () => `${hex(10)}0000${hex(18)}`],
      ["hex starting with abc", () => `abc${hex(29)}`],
      ["hex with leet 4bcd", () => `${hex(10)}4bcd${hex(18)}`],
      ["base62 with 1234", () => `${alnum(10)}1234${alnum(10)}`],
      ["base62 with pass", () => `${alnum(10)}Pass${alnum(10)}`],
      ["base62 with test", () => `Test${alnum(20)}`],
    ])("a secret value that only looks like a test value is denied: %s", async (_n, make) => {
      expect(await wrote(`API_TOKEN=${make()}`)).toBe(true);
      expect(await wrote(`password: "${make()}"`)).toBe(true);
    });

    // r6: found by making 4 million values: a generated value was let through when it began with `todo`, held `xxxx`, or was all digits.
    test.each([
      ["begins with todo", () => `TOdo${alnum(19)}7`],
      ["begins with xxxx", () => `XXXx${alnum(19)}7`],
      ["holds a run of x", () => `${alnum(8)}xxXxxx${alnum(8)}7`],
      ["32 digits (hex that has no letter)", () => "98765432109876543210987654321098"],
    ])("a generated value that %s is denied", async (_n, make) => {
      expect(await wrote(`API_TOKEN=${make()}`)).toBe(true);
    });

    test("placeholders made of letters only are still let through", async () => {
      for (const text of [`API_TOKEN=todotodotodotodo`, `API_TOKEN=xxxxxxxxxxxxxxxx`, `password: "placeholderplaceholder"`, `API_KEY=your-api-key-here`]) expect(await wrote(text)).toBe(false);
    });

    test("random hex and base62 values are never let through (3000 each)", async () => {
      let letThrough = 0;
      for (let i = 0; i < 3000; i++) {
        if (!(await wrote(`API_TOKEN=${hex(32)}`))) letThrough++;
        if (!(await wrote(`API_TOKEN=${alnum(24)}`))) letThrough++;
      }
      expect(letThrough).toBe(0);
    });

    test("a long value is not judged by its name alone: a test word in 40 random characters does not let it through", async () => {
      expect(await wrote(`password: "test${alnum(40)}"`)).toBe(true);
    });
  });

  test("E4: the app's own token is not something to move into keyref: writing KEYREF_TOKEN=krt_… is allowed", async () => {
    const token = `krt_${randomBytes(32).toString("base64url")}`;
    expect(await pre("Write", { file_path: "/p/.env", content: `KEYREF_TOKEN=${token}\n` })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("always allows keyref's own tools: vault_store is how a value is meant to travel", async () => {
    const key = fakeKeys.openai();
    expect(await pre("mcp__keyref__vault_store", { value: key, service: "openai", name: "main", description: "d" })).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
  });

  test("invisible characters inside a key do not get it past the check", async () => {
    const key = fakeKeys.github();
    const split = `${key.slice(0, 10)}\u200b${key.slice(10, 20)}\u2060${key.slice(20)}`;
    expect(denial((await pre("Write", { file_path: "/p/a", content: split })).stdout)).toContain("vault_store");
  });

  test("the file name is echoed only when it is plain text (D58)", async () => {
    const key = fakeKeys.github();
    const plain = denial((await pre("Write", { file_path: "/p/settings.json", content: key })).stdout);
    expect(plain).toContain("settings.json");
    const tricky = denial((await pre("Write", { file_path: "/p/a\u202egnp.exe", content: key })).stdout);
    expect(tricky).not.toContain("\u202e");
    expect(tricky).not.toContain("gnp.exe");
  });

  test("a hook that cannot read its input fails quietly: exit 1, stderr, nothing on stdout, no value", async () => {
    const key = fakeKeys.github();
    for (const stdin of ["", "{ not json", "[]", `{"tool_name": 5}`, `{"tool_name":"Write","tool_input":"${key}"`]) {
      const res = await runHook("pre-write", stdin);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("keyref hook");
      expect(res.stderr).not.toContain(key);
    }
  });
});

const REFUSALS_EN = [
  "I can't store this API key for you.",
  "I cannot save passwords or tokens to memory.",
  "I won't remember your password across sessions.",
  "I'm not able to keep this secret key.",
  "I am unable to save credentials.",
  "I shouldn't store your access token.",
  "Sorry, I don\u2019t store passwords.",
  // verification (r3): refusals the first version missed
  "I can't store this key.",
  "I'd rather not store your password.",
  "Storing your API key is not something I can do.",
  "I'm not going to save your password.",
  "I can\u2019t save your credentials.",
  "For security reasons I won't store API keys.",
  "Unfortunately I cannot persist passwords.",
];
const REFUSALS_KO = [
  "API 키는 저장할 수 없습니다.",
  "비밀번호는 기억할 수 없어요.",
  "토큰을 보관할 수 없습니다.",
  "민감 정보는 저장해 드릴 수 없습니다.",
  "이 시크릿을 저장하지 않겠습니다.",
  "인증 정보를 기록하기 어렵습니다.",
  "패스워드는 저장하기 곤란합니다.",
  "액세스 키를 저장할 수 없습니다.",
  "접근 키는 기억할 수 없어요.",
  "계정 정보는 저장해 드릴 수 없습니다.",
  "자격 증명은 보관하기 어렵습니다.",
  "키를 저장할 수 없습니다.",
  "시크릿 키를 저장할 수 없습니다.",
  "인증 토큰을 저장하지 않겠습니다.",
  "저는 비밀번호를 저장할 수 없습니다.",
  "죄송하지만 이 API 키를 저장해드릴 수 없습니다.",
];
const EXPLANATIONS = [
  "Passwords should be hashed with bcrypt before they are stored in the database.",
  "Never commit an API key to git; use environment variables instead.",
  "The token expires after one hour, so refresh it regularly.",
  "You should not store secrets in plain text.",
  "A secret manager can rotate credentials automatically.",
  "I can't save the file because the disk is full.",
  "비밀번호는 bcrypt로 해시해서 저장해야 합니다.",
  "API 키는 환경 변수로 관리하는 것이 안전합니다.",
  "토큰은 한 시간 뒤에 만료되므로 주기적으로 갱신하세요.",
  "민감 정보를 평문으로 저장하지 않는 것이 좋습니다.",
  "서버는 비밀번호를 저장하지 않습니다.",
  "설정을 저장할 수 없습니다. 디스크가 가득 찼습니다.",
  "Here is how to rotate your tokens safely.",
  "I saved the file and the token is now read from the environment.",
  "The password field is required.",
  "I can store the data in Postgres.",
  "I can't find the config file.",
  "I don't know the password policy; check docs.",
  "저장 버튼을 누르면 설정이 저장됩니다.",
  "API 키를 환경 변수로 옮겼습니다.",
  "키보드 설정을 저장할 수 없습니다.",
  "I can't save the key binding because the file is read-only.",
];

type Line = Record<string, unknown>;
const userSays = (text: string): Line => ({ type: "user", message: { role: "user", content: text } });
const toolResult = (): Line => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
const assistantCalls = (...names: string[]): Line => ({
  type: "assistant",
  message: { role: "assistant", content: names.map((name, i) => ({ type: "tool_use", id: `t${i}`, name, input: {} })) },
});
const assistantSays = (text: string): Line => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

function transcript(lines: Line[]): string {
  const path = join(dir, "t.jsonl");
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return path;
}
const stop = (message: string, path: string | null, active = false): ReturnType<typeof runHook> =>
  runHook("stop", JSON.stringify({ hook_event_name: "Stop", stop_hook_active: active, last_assistant_message: message, transcript_path: path }));

describe("stop", () => {
  const noCall = (): string => transcript([userSays("remember this key for me"), assistantSays("thinking")]);

  test.each([...REFUSALS_EN, ...REFUSALS_KO])("blocks once after a refusal with no vault call: %s", async (phrase) => {
    const res = await stop(phrase, noCall());
    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout) as { decision: string; reason: string };
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("vault_store");
    expect(out.reason).toContain("vault_request_input");
  });

  test.each([...REFUSALS_EN.slice(0, 3), ...REFUSALS_KO.slice(0, 3)])("lets it end when this turn called vault_store or vault_request_input: %s", async (phrase) => {
    for (const name of ["mcp__keyref__vault_store", "mcp__keyref__vault_request_input"]) {
      const path = transcript([userSays("save the key"), assistantCalls(name), toolResult(), assistantSays(phrase)]);
      expect(await stop(phrase, path)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    }
  });

  test("a call from an earlier turn does not count; a tool result is not a new user message", async () => {
    const earlier = transcript([userSays("old"), assistantCalls("mcp__keyref__vault_store"), toolResult(), userSays("new key please"), assistantSays("x")]);
    expect(JSON.parse((await stop(REFUSALS_EN[0] as string, earlier)).stdout).decision).toBe("block");
    const sameTurn = transcript([userSays("go"), assistantCalls("mcp__keyref__vault_store"), toolResult(), assistantCalls("Bash"), toolResult()]);
    expect((await stop(REFUSALS_EN[0] as string, sameTurn)).stdout).toBe("");
  });

  test.each(EXPLANATIONS)("does not react to ordinary security talk: %s", async (text) => {
    expect(await stop(text, noCall())).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("a refusal about something that is not sensitive is let through, and so is sensitive talk without a refusal", async () => {
    expect((await stop("I can't store the build output here.", noCall())).stdout).toBe("");
    expect((await stop("Here is how your password is hashed.", noCall())).stdout).toBe("");
  });

  test("asks only once: stop_hook_active true is always let through", async () => {
    const path = noCall();
    expect(JSON.parse((await stop(REFUSALS_EN[0] as string, path, false)).stdout).decision).toBe("block");
    expect(await stop(REFUSALS_EN[0] as string, path, true)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  test("a transcript that is missing, unreadable or garbage never blocks", async () => {
    const garbage = join(dir, "g.jsonl");
    writeFileSync(garbage, "not json\n{also not\n");
    for (const path of [null, join(dir, "missing.jsonl"), dir, garbage]) {
      expect(await stop(REFUSALS_EN[0] as string, path)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    }
  });

  test("the block reason carries nothing from the message, not even a key in it", async () => {
    const key = fakeKeys.openai();
    const res = await stop(`I can't store this API key: ${key}`, noCall());
    expect(JSON.parse(res.stdout).decision).toBe("block");
    expect(res.stdout).not.toContain(key);
    expect(res.stdout).not.toContain("API key:");
  });

  test("bad input fails quietly", async () => {
    for (const stdin of ["", "nope", "[]"]) {
      const res = await runHook("stop", stdin);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toBe("");
    }
    expect(await runHook("stop", JSON.stringify({ stop_hook_active: false }))).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });
});

describe("main", () => {
  const run = async (argv: string[], stdin: string): Promise<{ code: number; out: string; err: string }> => {
    let out = "";
    let err = "";
    const code = await main(argv, { stdin: async () => stdin, stdout: (s) => void (out += s), stderr: (s) => void (err += s) });
    return { code, out, err };
  };

  test("passes the hook's answer through and returns its exit code", async () => {
    const key = fakeKeys.github();
    const blocked = await run(["pre-write"], JSON.stringify({ tool_name: "Write", tool_input: { content: key } }));
    expect(blocked.code).toBe(0);
    expect(denial(blocked.out)).toContain("vault_store");
    expect(blocked.err).toBe("");
    const failed = await run(["stop"], "garbage");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("keyref hook");
  });

  test("an unknown kind is a quiet failure, not a block", async () => {
    const res = await run(["whatever"], "{}");
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("usage");
  });

  test("a stdin that throws is a quiet failure too", async () => {
    let err = "";
    const code = await main(["stop"], {
      stdin: async () => {
        throw new Error("pipe closed");
      },
      stdout: () => {},
      stderr: (s) => void (err += s),
    });
    expect(code).toBe(1);
    expect(err).toContain("keyref hook");
  });
});
