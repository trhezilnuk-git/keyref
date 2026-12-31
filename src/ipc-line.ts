// Newline-delimited JSON over a socket: one message per line, bounded size, bounded wait.
import type net from "node:net";
import { createHmac, timingSafeEqual } from "node:crypto";
import { KeyrefError } from "./errors";
import { MAX_LINE_BYTES } from "./protocol";

export type LineChannel = {
  // Resolves the next full line, or null when the peer closed before finishing one.
  nextLine(maxBytes: number, timeoutMs: number): Promise<string | null>;
  // Call after the last line this side expects: anything that arrives later drops the connection (B7).
  noMoreData(): void;
};

export function createLineChannel(socket: net.Socket): LineChannel {
  let buffer = Buffer.alloc(0);
  let ended = false;
  let failure: Error | null = null;
  let overflowed = false;
  let expectingMore = true;
  let wake: (() => void) | null = null;
  const notify = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  socket.on("data", (chunk: Buffer) => {
    if (!expectingMore) return void socket.destroy();
    if (overflowed) return; // already over the limit: keep nothing more
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_LINE_BYTES + 1) {
      overflowed = true;
      buffer = Buffer.alloc(0);
    }
    notify();
  });
  socket.on("end", () => {
    ended = true;
    notify();
  });
  socket.on("close", () => {
    ended = true;
    notify();
  });
  socket.on("error", (err) => {
    failure = err;
    notify();
  });

  const takeLine = (maxBytes: number): string | null => {
    if (overflowed) throw new KeyrefError("payload_too_large", "message exceeds the size limit");
    const end = buffer.indexOf(0x0a);
    if (end === -1) {
      if (buffer.length > maxBytes) throw new KeyrefError("payload_too_large", "message exceeds the size limit");
      return null;
    }
    if (end > maxBytes) throw new KeyrefError("payload_too_large", "message exceeds the size limit");
    const line = buffer.subarray(0, end).toString("utf8");
    buffer = buffer.subarray(end + 1);
    return line;
  };

  return {
    noMoreData() {
      expectingMore = false;
      if (buffer.length > 0) socket.destroy();
    },
    async nextLine(maxBytes, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const line = takeLine(maxBytes);
        if (line !== null) return line;
        if (failure) throw new KeyrefError("unavailable", "connection failed");
        if (ended) return null;
        const left = deadline - Date.now();
        if (left <= 0) throw new KeyrefError("timeout", "timed out waiting for the peer");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    },
  };
}

const HELLO_DOMAIN = "keyref-ipc/v1|";

export function helloProof(key: Buffer, nonce: string): string {
  return createHmac("sha256", key).update(HELLO_DOMAIN + nonce, "utf8").digest("hex");
}

export function proofMatches(key: Buffer, nonce: string, proof: string): boolean {
  const want = Buffer.from(helloProof(key, nonce), "utf8");
  const have = Buffer.from(proof, "utf8");
  return want.length === have.length && timingSafeEqual(want, have);
}

export function writeLine(socket: net.Socket, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`, (err) => (err ? reject(err) : resolve()));
  });
}
