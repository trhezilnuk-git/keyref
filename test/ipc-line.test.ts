// Line channel limits (B7): nothing piles up in memory after the last line the server expects.
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLineChannel, helloProof, proofMatches } from "../src/ipc-line";
import { MAX_LINE_BYTES } from "../src/protocol";

const open: net.Socket[] = [];
const servers: net.Server[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.destroy();
  for (const s of servers.splice(0)) s.close();
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

// The same kind of endpoint the daemon uses (unix socket, Windows named pipe), not TCP: the channel only ever runs on those.
function endpointPath(): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\keyref-test-${randomBytes(8).toString("hex")}`;
  const dir = mkdtempSync(join(tmpdir(), "kr-line-"));
  folders.push(dir);
  return join(dir, "s.sock");
}

async function pair(): Promise<{ client: net.Socket; server: net.Socket }> {
  const listener = net.createServer();
  servers.push(listener);
  const path = endpointPath();
  await new Promise<void>((resolve) => listener.listen(path, resolve));
  const accepted = new Promise<net.Socket>((resolve) => listener.once("connection", resolve));
  const client = net.connect(path);
  const server = await accepted;
  open.push(client, server);
  return { client, server };
}

const closedWithin = (socket: net.Socket, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    if (socket.destroyed) return resolve(true);
    socket.once("close", () => resolve(true));
    setTimeout(() => resolve(false), ms);
  });

describe("createLineChannel", () => {
  test("reads several lines in order", async () => {
    const { client, server } = await pair();
    const ch = createLineChannel(server);
    client.write("one\ntwo\n");
    expect(await ch.nextLine(100, 1000)).toBe("one");
    expect(await ch.nextLine(100, 1000)).toBe("two");
  });

  test("B7: data that arrives after noMoreData drops the connection", async () => {
    const { client, server } = await pair();
    const ch = createLineChannel(server);
    client.write("request\n");
    expect(await ch.nextLine(100, 1000)).toBe("request");
    ch.noMoreData();
    client.write("x".repeat(64 * 1024));
    expect(await closedWithin(server, 2000)).toBe(true);
  });

  test("B7: bytes that were already buffered behind the last line drop the connection too", async () => {
    const { client, server } = await pair();
    const ch = createLineChannel(server);
    client.write("request\nextra");
    expect(await ch.nextLine(100, 1000)).toBe("request");
    ch.noMoreData();
    expect(await closedWithin(server, 2000)).toBe(true);
  });

  test("B7: a flood over the line limit fails with payload_too_large, and the failure is remembered", async () => {
    const { client, server } = await pair();
    const ch = createLineChannel(server);
    const sent = MAX_LINE_BYTES + 10;
    client.write("x".repeat(sent));
    // Name where it stops if it ever does: the wait is shorter than the test limit and the message says how far the data got.
    const first = await ch.nextLine(MAX_LINE_BYTES, 5000).then(
      () => "resolved",
      (err: { code?: string }) => (err.code === "payload_too_large" ? err.code : `${err.code} after the server read ${server.bytesRead} of ${sent} bytes`),
    );
    expect(first).toBe("payload_too_large");
    client.write("y".repeat(2 * MAX_LINE_BYTES));
    const started = Date.now();
    const second = await ch.nextLine(MAX_LINE_BYTES, 5000).then(
      () => "resolved",
      (err: { code?: string }) => err.code,
    );
    expect(second).toBe("payload_too_large");
    expect(Date.now() - started).toBeLessThan(1000); // refused at once, not after its own wait
  }, 20_000);
});

describe("proofMatches", () => {
  const key = randomBytes(32);
  const nonce = randomBytes(16).toString("hex");
  const proof = helloProof(key, nonce);

  test("accepts the proof for this key and nonce only", () => {
    expect(proofMatches(key, nonce, proof)).toBe(true);
    expect(proofMatches(randomBytes(32), nonce, proof)).toBe(false);
    expect(proofMatches(key, randomBytes(16).toString("hex"), proof)).toBe(false);
  });

  test("compares the whole proof, not a prefix: a proof right in its first 8 or 63 characters is refused", () => {
    const flip = (c: string): string => (c === "0" ? "1" : "0");
    for (const keep of [1, 8, 32, 63]) expect(proofMatches(key, nonce, proof.slice(0, keep) + flip(proof[keep] as string) + proof.slice(keep + 1))).toBe(false);
  });

  test("refuses a proof of another length or an empty one", () => {
    expect(proofMatches(key, nonce, proof.slice(0, 63))).toBe(false);
    expect(proofMatches(key, nonce, `${proof}0`)).toBe(false);
    expect(proofMatches(key, nonce, "")).toBe(false);
  });
});
