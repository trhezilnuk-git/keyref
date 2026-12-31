// D56: what the screen shows in an approval must read the same as it is. Names are plain letters, and no text carries
// invisible or direction-changing characters.
import { describe, expect, test } from "bun:test";
import { IPC_SCHEMAS } from "../src/protocol";

const init = (name: string, root: string | null = "/Users/u/work/app") => IPC_SCHEMAS["/v1/init"].req.safeParse({ name, root, global: false });
const use = (purpose: string) =>
  IPC_SCHEMAS["/v1/use"].req.safeParse({ ref: "keyref://svc/key?mcp=keyref", purpose, envName: null, addToProject: false });
const store = (description: string) =>
  IPC_SCHEMAS["/v1/store"].req.safeParse({ value: "FAKE-1", service: "svc", name: "key", description, envName: null, source: "file" });
const requestInput = (description: string) =>
  IPC_SCHEMAS["/v1/request-input"].req.safeParse({ service: "svc", name: "key", description, envName: null });

describe("project names", () => {
  test.each(["my-app", "my app 2.0_x", "내 프로젝트", "Ab-1", "a", "x".repeat(100)])("accepts %p", (name) => {
    expect(init(name).success).toBe(true);
  });

  test("turns a decomposed Hangul name (macOS) into the composed form", () => {
    const decomposed = "한글 앱".normalize("NFD");
    expect(decomposed).not.toBe("한글 앱");
    const parsed = init(decomposed);
    expect(parsed.success).toBe(true);
    expect(parsed.success && "name" in parsed.data ? parsed.data.name : null).toBe("한글 앱");
  });

  test.each([
    ["Cyrillic look-alike", "my-аpp"],
    ["right-to-left override", "my-app\u202E"],
    ["zero width space", "my\u200Bapp"],
    ["word joiner", "my\u2060app"],
    ["byte order mark", "\uFEFFmy-app"],
    ["isolate", "my\u2066app"],
    ["newline", "my\napp"],
    ["tab", "my\tapp"],
    ["NUL", "my\u0000app"],
    ["line separator", "my\u2028app"],
    ["Hangul filler", "my\u3164app"],
    ["accented Latin", "café"],
    ["full width Latin", "ｍｙ-app"],
    ["emoji", "app😀"],
    ["slash", "my/app"],
    ["symbol", "my-app!"],
    ["empty", ""],
    ["101 characters", "x".repeat(101)],
  ])("refuses %s", (_what, name) => {
    expect(init(name).success).toBe(false);
  });

  test("the length limit counts the composed form", () => {
    expect(init("가".repeat(100).normalize("NFD")).success).toBe(true);
    expect(init("가".repeat(101).normalize("NFD")).success).toBe(false);
  });
});

describe("project root", () => {
  test.each(["/Users/u/work/my-app", "/Users/u/한글 폴더", "C:\\Users\\u\\proj", "/tmp/with space/app", null])("accepts %p", (root) => {
    expect(init("app", root).success).toBe(true);
  });

  test("accepts the decomposed Hangul path macOS gives", () => {
    expect(init("app", "/Users/u/한글 폴더".normalize("NFD")).success).toBe(true);
  });

  test.each([
    ["right-to-left override", "/Users/u/my-app\u202Eppa-lave/"],
    ["zero width space", "/Users/u/my\u200Bapp"],
    ["newline", "/Users/u/x\nprojectname: my-app"],
    ["carriage return", "/Users/u/x\rprojectname: my-app"],
    ["NUL", "/Users/u/x\u0000"],
    ["line separator", "/Users/u/x\u2028y"],
  ])("refuses %s", (_what, root) => {
    expect(init("app", root).success).toBe(false);
  });
});

describe("text written by the AI (purpose and descriptions)", () => {
  const readers: [string, (text: string) => { success: boolean }][] = [
    ["purpose", use],
    ["store description", store],
    ["request-input description", requestInput],
  ];

  describe.each(readers)("%s", (_name, parse) => {
    test.each(["plain text", "한글 설명", "two\nlines", "windows\r\nlines", "punctuation is fine: ( ) ; ' \" < >"])("accepts %p", (text) => {
      expect(parse(text).success).toBe(true);
    });

    test.each([
      ["right-to-left override", "pay\u202Efdp.exe"],
      ["zero width space", "pay\u200Bment"],
      ["byte order mark", "\uFEFFpayment"],
      ["isolate", "pay\u2067ment"],
      ["tab", "pay\tment"],
      ["bell", "pay\u0007ment"],
      ["escape", "pay\u001b[2Jment"],
      ["lone carriage return", "pay\rment"],
      ["line separator", "pay\u2028ment"],
      ["paragraph separator", "pay\u2029ment"],
      ["NUL", "pay\u0000ment"],
      ["delete", "pay\u007fment"],
    ])("refuses %s", (_what, text) => {
      expect(parse(text).success).toBe(false);
    });
  });
});

describe("D58: names and folders are cleaned when they arrive", () => {
  const parsed = (name: string, root: string | null) => {
    const r = init(name, root);
    if (!r.success || !("name" in r.data)) throw new Error("expected a project init");
    return r.data;
  };

  test.each([
    [" my-app", "my-app"],
    ["my-app ", "my-app"],
    ["   my-app   ", "my-app"],
    ["my  app", "my app"],
    ["a    b     c", "a b c"],
    ["내   프로젝트 ", "내 프로젝트"],
  ])("name %p is stored as %p", (given, stored) => {
    expect(parsed(given, null).name).toBe(stored);
  });

  test("a name of only spaces is empty and refused", () => {
    expect(init("    ").success).toBe(false);
  });

  test.each([
    ["no-break space", "my\u00A0app"],
    ["no-break space at the end", "my-app\u00A0"],
    ["ideographic space", "my\u3000app"],
    ["en space", "my\u2002app"],
    ["thin space", "my\u2009app"],
    ["narrow no-break space", "my\u202Fapp"],
  ])("a name with a %s is refused, not trimmed", (_what, name) => {
    expect(init(name).success).toBe(false);
  });

  test.each([
    ["no-break space", "/Users/u/work/my-app\u00A0"],
    ["no-break space inside", "/Users/u/work/my\u00A0app"],
    ["ideographic space", "/Users/u/work/my\u3000app"],
    ["en quad", "/Users/u/work/my\u2000app"],
    ["narrow no-break space", "/Users/u/work/my\u202Fapp"],
  ])("a folder with a %s is refused", (_what, root) => {
    expect(init("app", root).success).toBe(false);
  });

  test("an ordinary space in a folder stays", () => {
    expect(parsed("app", "/Users/u/my work/app").root).toBe("/Users/u/my work/app");
  });

  test.each([
    ["/Users/u/work/my-app/", "/Users/u/work/my-app"],
    ["/Users/u/work//my-app", "/Users/u/work/my-app"],
    ["/Users/u/work/././my-app", "/Users/u/work/my-app"],
    ["C:/Users/u/Work/", "C:\\Users\\u\\Work"],
    ["/Users/u/한글".normalize("NFD"), "/Users/u/한글"],
  ])("folder %p is stored as %p", (given, stored) => {
    expect(parsed("app", given).root).toBe(stored);
  });
});
