// readTree on its own: the mode, type, size and name checks must hold even if a later step would also refuse the file.
import { describe, expect, test } from "bun:test";
import { OUTPUT_TOO_LARGE_CODE } from "../src/git-tools";
import { MAX_RECORD_BYTES, readTree, TreeReadError } from "../src/sync-tree";
import { KeyrefError } from "../src/errors";

const hex = (n: string): string => n.repeat(64).slice(0, 64); // "A" gives upper case, which is not a record name
const line = (mode: string, type: string, size: number, path: string): string => `${mode} ${type} ${"f".repeat(40)} ${String(size).padStart(7)}\t${path}`;

const treeOf = (lines: string[], code = 0) =>
  readTree({ run: async () => ({ code, stdout: lines.join("\0") + "\0", stderr: code === 0 ? "" : "fatal: bad object" }) }, "HEAD");

describe("readTree", () => {
  test("takes plain files (both modes) up to the size limit and nothing else under records/", async () => {
    const tree = await treeOf([
      line("100644", "blob", 10, `records/${hex("1")}.json`),
      line("100755", "blob", MAX_RECORD_BYTES, `records/${hex("2")}.json`),
      line("100644", "blob", 10, "vault.json"),
    ]);
    expect([...tree.records.keys()].sort()).toEqual([hex("1"), hex("2")]);
    expect(tree.rejected).toBe(0);
  });

  test("counts a link, a submodule, a too-big file, odd names and a nested path as rejected", async () => {
    const tree = await treeOf([
      line("120000", "blob", 10, `records/${hex("1")}.json`),
      line("160000", "commit", 0, `records/${hex("2")}.json`),
      line("100644", "blob", MAX_RECORD_BYTES + 1, `records/${hex("3")}.json`),
      line("100644", "blob", 10, "records/notes.txt"),
      line("100644", "blob", 10, `records/sub/${hex("4")}.json`),
      line("100644", "blob", 10, `records/${hex("A")}.json`),
    ]);
    expect(tree.records.size).toBe(0);
    expect(tree.rejected).toBe(6);
  });

  test("a failed ls-tree is an error, not an empty tree", async () => {
    await expect(treeOf([], 128)).rejects.toBeInstanceOf(TreeReadError);
  });

  test("a listing that is too big to read is an integrity error, never a part of the tree (F2)", async () => {
    const failure = await readTree({ run: async () => ({ code: OUTPUT_TOO_LARGE_CODE, stdout: "", stderr: "output too large" }) }, "HEAD").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(KeyrefError);
    expect((failure as KeyrefError).code).toBe("integrity");
  });

  test("the listing is asked for with an output limit", async () => {
    let asked: { maxOutputBytes?: number } | undefined;
    await readTree({ run: async (_args, opts) => ((asked = opts), { code: 0, stdout: "", stderr: "" }) }, "HEAD");
    expect(asked?.maxOutputBytes).toBeGreaterThan(1_000_000);
  });
});
