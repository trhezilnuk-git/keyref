import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDotEnv } from "../src/dot-env";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kr-dotenv-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (name: string, text: string): void => writeFileSync(join(dir, name), text);

// The expected values are what a program built with Bun's own .env reading passed on (measured with Bun 1.3.12).
test("reads plain, quoted, exported and expanded values", () => {
  put(".env", ["PLAIN=one", 'QUOTED="two words" # note', "SINGLE='a $PLAIN b'", "EXPAND=x-$PLAIN-${PLAIN}-${NONE:-def}", "export EXPORTED=yes", 'LINES="l1\nl2"', "low=er", "KEPT=\\$PLAIN", "FROM=$OUTER", "GONE=${NONE}"].join("\n"));
  expect(readDotEnv(dir, { OUTER: "outside" })).toEqual({
    PLAIN: "one",
    QUOTED: "two words",
    SINGLE: "a one b",
    EXPAND: "x-one-one-def",
    EXPORTED: "yes",
    LINES: "l1\nl2",
    low: "er",
    KEPT: "$PLAIN",
    FROM: "outside",
    GONE: "",
  });
});

test("a value sees the finished values above it, and the text of those below it", () => {
  put(".env", "B=$A\nA=$LAST\nC=$A\nLAST=late\nSELF=$SELF\n");
  expect(readDotEnv(dir, {})).toEqual({ B: "$LAST", A: "late", C: "late", LAST: "late", SELF: "$SELF" });
});

test.each([
  [undefined, "development.local"],
  ["staging", "development.local"],
  ["production", "production.local"],
  ["test", "test.local"],
])("NODE_ENV %p: the most specific file wins (%s)", (mode, winner) => {
  put(".env", "WHO=base\nBASE=1\n");
  for (const name of ["local", "development", "production", "test", "development.local", "production.local", "test.local"]) {
    put(`.env.${name}`, `WHO=${name}\nFROM_${name.replace(".", "_").toUpperCase()}=1\n`);
  }
  const read = readDotEnv(dir, { NODE_ENV: mode });
  expect(read.WHO).toBe(winner);
  expect(read.BASE).toBe("1");
  expect("FROM_LOCAL" in read).toBe(mode !== "test"); // as Bun and other tools do: tests do not depend on one computer's file
});

test("a value of the caller's environment is not replaced, and a name that changes how programs start is left out", () => {
  put(".env", "SET=file\nKEYREF_HOME=/x\nPATH=/x\nNODE_OPTIONS=--require ./x.js\nbun_options=--preload ./x.js\nBUN_BE_BUN=1\nDYLD_INSERT_LIBRARIES=./x.dylib\nLD_PRELOAD=./x.so\nOK=1\n");
  expect(readDotEnv(dir, { SET: "caller" })).toEqual({ OK: "1" });
});

test("a value cannot carry a keyref variable under another name, from the caller's environment or from the file", () => {
  put(".env", "KEYREF_FILE=in-file\nA=$KEYREF_TOKEN\nB=x${KEYREF_TOKEN}y\nC=${KEYREF_TOKEN:-none}\nD=$KEYREF_FILE\nE=$A\nF=$keyref_lower\n");
  expect(readDotEnv(dir, { KEYREF_TOKEN: "krt_caller", keyref_lower: "lower" })).toEqual({ A: "", B: "xy", C: "none", D: "", E: "", F: "" });
});

test("no file, or something that is not a file, gives nothing", () => {
  expect(readDotEnv(dir, {})).toEqual({});
  mkdirSync(join(dir, ".env"));
  expect(readDotEnv(dir, {})).toEqual({});
});
