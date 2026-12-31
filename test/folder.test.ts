// D58: one place decides what a folder or a project name is, so a request that only looks different from a project
// that exists cannot pass as new. Folders are cleaned and compared here; the screen only draws the result.
import { describe, expect, test } from "bun:test";
import { markOdd, normalizeRoot, oddCodePoints, sameFolder, skeleton } from "../src/folder";

describe("normalizeRoot", () => {
  test.each([
    ["/Users/u/work/my-app/", "/Users/u/work/my-app"],
    ["/Users/u/work/my-app//", "/Users/u/work/my-app"],
    ["/Users//u/./work/my-app", "/Users/u/work/my-app"],
    ["/Users/u/work/./././my-app", "/Users/u/work/my-app"],
    ["/Users/u/work/x/../my-app", "/Users/u/work/my-app"],
    ["/", "/"],
    ["//", "/"],
    ["rel/./dir/", "rel/dir"],
  ])("posix %p becomes %p", (given, expected) => {
    expect(normalizeRoot(given)).toBe(expected);
  });

  test.each([
    ["C:\\Users\\u\\proj\\", "C:\\Users\\u\\proj"],
    ["C:/Users/u/./proj", "C:\\Users\\u\\proj"],
    ["C:\\Users\\\\u\\proj", "C:\\Users\\u\\proj"],
    ["c:\\x", "c:\\x"],
    ["C:\\", "C:\\"],
    ["C:/", "C:\\"],
    ["\\\\srv\\share\\x\\", "\\\\srv\\share\\x"],
  ])("windows %p becomes %p, whatever system this runs on", (given, expected) => {
    expect(normalizeRoot(given)).toBe(expected);
  });

  test("composes decomposed Hangul", () => {
    expect(normalizeRoot("/Users/u/한글/".normalize("NFD"))).toBe("/Users/u/한글");
  });

  test("is stable: normalizing twice changes nothing", () => {
    for (const root of ["/a/b/", "C:/x/y/", "\\\\h\\s\\p\\", "rel/./x"]) expect(normalizeRoot(normalizeRoot(root))).toBe(normalizeRoot(root));
  });
});

describe("sameFolder", () => {
  test("a folder is the same whatever the slashes, dots and ending", () => {
    expect(sameFolder("/Users/u/work/my-app", "/Users/u/work//./my-app/", "linux")).toBe(true);
    expect(sameFolder("/Users/u/work/my-app", "/Users/u/work/my-app2", "linux")).toBe(false);
  });

  test("case counts on Linux, not on macOS", () => {
    expect(sameFolder("/Users/U/My-App", "/users/u/my-app", "linux")).toBe(false);
    expect(sameFolder("/Users/U/My-App", "/users/u/my-app", "darwin")).toBe(true);
  });

  test("a Windows path ignores case and slash direction on every system", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(sameFolder("C:\\Users\\u\\Proj", "c:/users/U/proj/", platform)).toBe(true);
      expect(sameFolder("C:\\Users\\u\\Proj", "D:\\Users\\u\\Proj", platform)).toBe(false);
    }
  });

  test("composed and decomposed Hangul are the same folder", () => {
    expect(sameFolder("/Users/u/한글", "/Users/u/한글".normalize("NFD"), "linux")).toBe(true);
  });

  test("no folder is the same only as no folder", () => {
    expect(sameFolder(null, null, "linux")).toBe(true);
    expect(sameFolder(null, "/a", "linux")).toBe(false);
  });
});

describe("skeleton", () => {
  test.each([
    ["my-аpp", "my-app"], // Cyrillic а
    ["my‐app", "my-app"], // U+2010
    ["my‑app", "my-app"], // U+2011
    ["My App", "my-app"],
    ["my_app.", "my-app"],
    ["ｍｙ-app", "my-app"], // full width
    ["/Users/u/work/my-аpp", "/Users/u/work/my-app"],
    ["/Users/u/work/my‐app", "/Users/u/work/my-app"],
    ["ΜΥ-арр", "my-app"], // Greek capitals and Cyrillic mixed
    ["my-Iib", "my-lib"], // D62: capital i, digit one and bar read as l in a fixed-width font
    ["my-1ib", "my-lib"],
    ["my-|ib", "my-lib"],
    ["Item", "item"], // the l class must not break plain case folding
    ["rnodern", "modern"],
    ["apiO", "api0"],
    ["vvork", "work"],
  ])("%p looks like %p", (given, plain) => {
    expect(skeleton(given)).toBe(skeleton(plain));
  });

  test.each([
    ["my-app", "my-apps"],
    ["my-app", "your-app"],
    ["/Users/u/work/my-app", "/Users/u/other/my-app"],
    ["한글", "한국"],
    ["my-lab", "my-lib"],
    ["moderate", "modern"],
    ["api1", "api0"],
    ["my-rib", "my-lib"],
  ])("%p and %p stay apart", (a, b) => {
    expect(skeleton(a)).not.toBe(skeleton(b));
  });
});

describe("markOdd and oddCodePoints", () => {
  test("marks what is not plain ASCII or a Hangul syllable, and joins neighbours", () => {
    expect(markOdd("my-аpp")).toEqual([
      { text: "my-", odd: false },
      { text: "а", odd: true },
      { text: "pp", odd: false },
    ]);
    expect(markOdd("한글 app-1")).toEqual([{ text: "한글 app-1", odd: false }]);
    expect(markOdd("")).toEqual([]);
    expect(markOdd("éé-x")).toEqual([
      { text: "éé", odd: true },
      { text: "-x", odd: false },
    ]);
  });

  test("lists each odd character once, as a code point with the character", () => {
    expect(oddCodePoints("my-аpp", "/x/‐y/аа")).toEqual(["U+0430 а", "U+2010 ‐"]);
    expect(oddCodePoints("plain", null)).toEqual([]);
  });

  test("a character outside the basic plane is one character", () => {
    expect(markOdd("a😀b")).toEqual([
      { text: "a", odd: false },
      { text: "😀", odd: true },
      { text: "b", odd: false },
    ]);
    expect(oddCodePoints("😀")).toEqual(["U+1F600 😀"]);
  });
});

// D63 (verification): the edges of the Hangul range and the backslash clean-up had no test.
describe("edges of the plain ranges", () => {
  test("the first and last Hangul syllable are plain, the characters just outside are odd", () => {
    expect(markOdd("\uAC00\uD7A3")).toEqual([{ text: "\uAC00\uD7A3", odd: false }]);
    expect(markOdd("\uABFF")).toEqual([{ text: "\uABFF", odd: true }]);
    expect(markOdd("\uD7A4")).toEqual([{ text: "\uD7A4", odd: true }]);
  });

  test("a Hangul letter (jamo) is not a syllable and is marked", () => {
    expect(markOdd("a\u3131")).toEqual([
      { text: "a", odd: false },
      { text: "\u3131", odd: true },
    ]);
  });

  test("the space and the tilde are the plain ASCII ends; DEL and the control characters are odd", () => {
    expect(markOdd(" ~")).toEqual([{ text: " ~", odd: false }]);
    expect(markOdd("\u007f")).toEqual([{ text: "\u007f", odd: true }]);
    expect(markOdd("\t")).toEqual([{ text: "\t", odd: true }]);
  });

  test("a folder that ends in Hangul keeps it when the trailing slash goes", () => {
    expect(normalizeRoot("/Users/u/\uD7A3/")).toBe("/Users/u/\uD7A3");
    expect(normalizeRoot("C:\\Users\\u\\\uAC00\\")).toBe("C:\\Users\\u\\\uAC00");
  });
});

describe("skeleton and backslashes", () => {
  test("a backslash reads as a slash", () => {
    expect(skeleton("C:\\Users\\u\\proj")).toBe(skeleton("C:/Users/u/proj"));
    expect(skeleton("a\\b")).toBe("a/b");
  });
});
