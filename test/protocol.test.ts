import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  HelloSchema,
  IPC_PATHS,
  IPC_SCHEMAS,
  IpcRequestSchema,
  MAX_VALUE_BYTES,
  PROTOCOL_VERSION,
  WEB_PORT,
  describeZodError,
  isAllowedEnvName,
  makeRef,
} from "../src/protocol";
import { KeyrefError } from "../src/errors";

describe("constants", () => {
  test("exposes the fixed contract values", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MAX_VALUE_BYTES).toBe(32_767);
    expect(WEB_PORT).toBe(47653);
    expect(IPC_PATHS).toEqual([
      "/v1/status",
      "/v1/init",
      "/v1/search",
      "/v1/store",
      "/v1/request-input",
      "/v1/use",
      "/v1/resolve",
      "/v1/open",
    ]);
  });
});

describe("makeRef", () => {
  test("builds the substitute key from service and name", () => {
    expect(makeRef("openai", "main-key")).toBe("keyref://openai/main-key?mcp=keyref");
  });
  test.each([["Open", "a"], ["a", "b c"], ["", "a"], ["a", ""], ["a/b", "c"], ["a", "x".repeat(65)]])(
    "rejects %p/%p",
    (service, name) => {
      expect(() => makeRef(service, name)).toThrow(KeyrefError);
    },
  );
});

describe("isAllowedEnvName", () => {
  test.each(["OPENAI_API_KEY", "_X", "A1", "MY_TOKEN"])("accepts %s", (n) => {
    expect(isAllowedEnvName(n)).toBe(true);
  });
  test.each([
    "lower",
    "1ABC",
    "A-B",
    "",
    "PATH",
    "Path",
    "HOME",
    "USERPROFILE",
    "COMSPEC",
    "PATHEXT",
    "SHELL",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "NODE_OPTIONS",
    "NODE_PATH",
    "BUN_OPTIONS",
    "BUN_BE_BUN",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PERL5OPT",
    "RUBYOPT",
    "DYLD_INSERT_LIBRARIES",
    "LD_PRELOAD",
    "GIT_SSH_COMMAND",
    "KEYREF_TOKEN",
    "KEYREF_HOME",
  ])("rejects %s", (n) => {
    expect(isAllowedEnvName(n)).toBe(false);
  });
});

describe("request schemas", () => {
  const goodStore = {
    value: "v".repeat(20),
    service: "openai",
    name: "main",
    description: "main key",
    envName: "OPENAI_API_KEY",
    source: "chat",
  };
  test("store accepts a valid body", () => {
    expect(IPC_SCHEMAS["/v1/store"].req.safeParse(goodStore).success).toBe(true);
    expect(IPC_SCHEMAS["/v1/store"].req.safeParse({ ...goodStore, envName: null }).success).toBe(true);
  });
  test.each([
    ["empty value", { value: "" }],
    ["value over the byte limit", { value: "x".repeat(MAX_VALUE_BYTES + 1) }],
    ["multi-byte value over the byte limit", { value: "한".repeat(Math.floor(MAX_VALUE_BYTES / 3) + 1) }],
    ["bad service", { service: "Open AI" }],
    ["bad name", { name: "a/b" }],
    ["empty description", { description: "" }],
    ["long description", { description: "d".repeat(501) }],
    ["forbidden env name", { envName: "PATH" }],
    ["bad source", { source: "web" }],
    ["unknown field", { extra: 1 }],
  ])("store rejects %s", (_label, patch) => {
    expect(IPC_SCHEMAS["/v1/store"].req.safeParse({ ...goodStore, ...patch }).success).toBe(false);
  });
  test("value limit counts bytes not characters", () => {
    const ok = "한".repeat(Math.floor(MAX_VALUE_BYTES / 3));
    expect(IPC_SCHEMAS["/v1/store"].req.safeParse({ ...goodStore, value: ok }).success).toBe(true);
  });
  test("search query may be empty but not over 200 characters", () => {
    expect(IPC_SCHEMAS["/v1/search"].req.safeParse({ query: "" }).success).toBe(true);
    expect(IPC_SCHEMAS["/v1/search"].req.safeParse({ query: "q".repeat(201) }).success).toBe(false);
  });
  test("resolve takes 1 to 50 bindings", () => {
    const ref = makeRef("a", "b");
    const one = { envName: "A_KEY", ref };
    expect(IPC_SCHEMAS["/v1/resolve"].req.safeParse({ refs: [] }).success).toBe(false);
    expect(IPC_SCHEMAS["/v1/resolve"].req.safeParse({ refs: [one] }).success).toBe(true);
    expect(IPC_SCHEMAS["/v1/resolve"].req.safeParse({ refs: Array(50).fill(one) }).success).toBe(true);
    expect(IPC_SCHEMAS["/v1/resolve"].req.safeParse({ refs: Array(51).fill(one) }).success).toBe(false);
    expect(IPC_SCHEMAS["/v1/resolve"].req.safeParse({ refs: [{ envName: "A", ref: "nope" }] }).success).toBe(false);
  });
  test("init accepts a new request or an approvalId", () => {
    const s = IPC_SCHEMAS["/v1/init"].req;
    expect(s.safeParse({ name: "proj", root: "/tmp/p", global: false }).success).toBe(true);
    expect(s.safeParse({ name: "proj", root: null, global: true }).success).toBe(true);
    expect(s.safeParse({ approvalId: randomUUID() }).success).toBe(true);
    expect(s.safeParse({ approvalId: "not-a-uuid" }).success).toBe(false);
    expect(s.safeParse({}).success).toBe(false);
  });
  test("global init must not carry a root", () => {
    expect(IPC_SCHEMAS["/v1/init"].req.safeParse({ name: "g", root: "/tmp", global: true }).success).toBe(false);
  });
  test("open validates the id as a UUID (S16)", () => {
    const s = IPC_SCHEMAS["/v1/open"].req;
    expect(s.safeParse({ target: "approval", id: randomUUID() }).success).toBe(true);
    expect(s.safeParse({ target: "approval", id: "../x" }).success).toBe(false);
    expect(s.safeParse({ target: "home" }).success).toBe(true);
    expect(s.safeParse({ target: "other" }).success).toBe(false);
  });
  test("open may ask for a new web access key (D72), as a boolean only", () => {
    const s = IPC_SCHEMAS["/v1/open"].req;
    expect(s.safeParse({ target: "home", resetAccess: true }).success).toBe(true);
    expect(s.safeParse({ target: "home", resetAccess: "yes" }).success).toBe(false);
    expect(IPC_SCHEMAS["/v1/open"].res.safeParse({ url: "http://127.0.0.1:1/", key: "x" }).success).toBe(false);
  });
  test("use and request-input shapes", () => {
    const ref = makeRef("a", "b");
    expect(
      IPC_SCHEMAS["/v1/use"].req.safeParse({ ref, purpose: "call api", envName: null, addToProject: false }).success,
    ).toBe(true);
    expect(
      IPC_SCHEMAS["/v1/use"].req.safeParse({ ref, purpose: "", envName: null, addToProject: false }).success,
    ).toBe(false);
    expect(
      IPC_SCHEMAS["/v1/request-input"].req.safeParse({ service: "a", name: "b", description: "d", envName: null })
        .success,
    ).toBe(true);
  });
  test("status takes an empty object", () => {
    expect(IPC_SCHEMAS["/v1/status"].req.safeParse({}).success).toBe(true);
  });
});

describe("envelope schemas", () => {
  test("request line needs v, id, path, token, body", () => {
    const base = { v: 1, id: randomUUID(), path: "/v1/status", token: null, body: {} };
    expect(IpcRequestSchema.safeParse(base).success).toBe(true);
    expect(IpcRequestSchema.safeParse({ ...base, path: "/v1/nope" }).success).toBe(false);
    expect(IpcRequestSchema.safeParse({ ...base, token: 5 }).success).toBe(false);
  });
  test("hello is a version and a 32 hex nonce", () => {
    expect(HelloSchema.safeParse({ v: 1, hello: "a".repeat(32) }).success).toBe(true);
    expect(HelloSchema.safeParse({ v: 1, hello: "zz" }).success).toBe(false);
  });
});

describe("describeZodError", () => {
  test("names the field path and rule but never the input value", () => {
    const secret = `FAKE${randomUUID()}`;
    const parsed = IPC_SCHEMAS["/v1/store"].req.safeParse({
      value: secret,
      service: secret,
      name: "ok",
      description: "d",
      envName: null,
      source: secret,
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const text = describeZodError(parsed.error);
    expect(text).toContain("service");
    expect(text).toContain("source");
    expect(text).not.toContain(secret);
  });
  test("unrecognized keys are reported without naming them", () => {
    const secret = `FAKE${randomUUID()}`;
    const parsed = IPC_SCHEMAS["/v1/search"].req.safeParse({ query: "", [secret]: 1 });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(describeZodError(parsed.error)).not.toContain(secret);
  });
});
