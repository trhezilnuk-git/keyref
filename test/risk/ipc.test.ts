import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

type IpcEndpoint = {
  ipcPath: string;
  cleanup: () => void;
};

type JsonMessage = {
  id: number;
  text: string;
  token: string;
};

function createTestIpcPath(): IpcEndpoint {
  const id = randomBytes(8).toString("hex");
  if (process.platform === "win32") {
    return {
      ipcPath: `\\\\.\\pipe\\keyref-risk-${id}`,
      cleanup: () => {},
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "keyref-risk-"));
  return {
    ipcPath: join(dir, "daemon.sock"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function listenNet(server: net.Server, ipcPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(ipcPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function closeNet(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function createJsonLineServer(handler: (msg: JsonMessage) => unknown): net.Server {
  return net.createServer((socket) => {
    let buffered: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      let newlineIndex = buffered.indexOf(0x0a);
      while (newlineIndex !== -1) {
        const line = buffered.subarray(0, newlineIndex).toString("utf8");
        buffered = buffered.subarray(newlineIndex + 1);
        const request = JSON.parse(line) as JsonMessage;
        socket.write(`${JSON.stringify(handler(request))}\n`, "utf8");
        newlineIndex = buffered.indexOf(0x0a);
      }
    });
  });
}

function sendJsonLine(ipcPath: string, message: JsonMessage): Promise<JsonMessage> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(ipcPath);
    let buffered: Buffer = Buffer.alloc(0);
    let settled = false;

    const finish = (err?: Error, reply?: JsonMessage) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(reply as JsonMessage);
    };

    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(message)}\n`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const newlineIndex = buffered.indexOf(0x0a);
      if (newlineIndex !== -1) {
        const line = buffered.subarray(0, newlineIndex).toString("utf8");
        finish(undefined, JSON.parse(line) as JsonMessage);
      }
    });
    socket.once("end", () => {
      if (!settled) finish(new Error("socket ended before newline-delimited response"));
    });
  });
}

function errnoCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function listenHttpLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected TCP address on 127.0.0.1"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeHttp(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function postLoopbackJson(
  port: number,
  body: unknown,
  token: string,
): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v1/status",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

describe("risk 1: node:net NDJSON over OS IPC (D17)", () => {
  test("round-trips Korean text, >64KB chunked payload, and 20 concurrent clients", async () => {
    const { ipcPath, cleanup } = createTestIpcPath();
    const token = `krt_${randomBytes(12).toString("hex")}`;
    const server = createJsonLineServer((msg) => ({
      id: msg.id,
      text: msg.text,
      token: msg.token,
    }));

    try {
      await listenNet(server, ipcPath);
      if (process.platform !== "win32") {
        expect(existsSync(ipcPath)).toBe(true);
      }

      // Korean UTF-8 round-trip
      const koreanText = "민감 정보 대체키 테스트: 한글 왕복 확인";
      const koreanReply = await sendJsonLine(ipcPath, { id: 1, text: koreanText, token });
      expect(koreanReply).toEqual({ id: 1, text: koreanText, token });

      // >64KB multi-chunk UTF-8 payload (repeat Korean + ASCII past 96KB)
      const unit = "한글청크테스트-ABC123-";
      const largeText = unit.repeat(Math.ceil(96 * 1024 / Buffer.byteLength(unit, "utf8")));
      expect(Buffer.byteLength(largeText, "utf8")).toBeGreaterThan(64 * 1024);
      const largeReply = await sendJsonLine(ipcPath, { id: 2, text: largeText, token });
      expect(largeReply.id).toBe(2);
      expect(largeReply.token).toBe(token);
      expect(largeReply.text).toBe(largeText);

      // 20 concurrent connections
      const concurrent = await Promise.all(
        Array.from({ length: 20 }, (_, index) => {
          const text = `동시연결-${index}-${"가".repeat(64)}`;
          return sendJsonLine(ipcPath, { id: 100 + index, text, token }).then((reply) => ({
            index,
            text,
            reply,
          }));
        }),
      );
      for (const { index, text, reply } of concurrent) {
        expect(reply).toEqual({ id: 100 + index, text, token });
      }
    } finally {
      if (server.listening) {
        await closeNet(server);
      }
      cleanup();
    }
  });

  test("rejects second listen in child process while first server stays alive", async () => {
    const { ipcPath, cleanup } = createTestIpcPath();
    const token = `krt_${randomBytes(12).toString("hex")}`;
    const server = createJsonLineServer((msg) => ({
      id: msg.id,
      text: msg.text,
      token: msg.token,
    }));

    const childScript = [
      'import net from "node:net";',
      "const target = process.argv[1];",
      'if (!target) { process.stderr.write("missing ipc path\\n"); process.exit(2); }',
      "const dup = net.createServer();",
      'dup.once("error", (err) => {',
      '  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNKNOWN";',
      '  process.stdout.write(JSON.stringify({ event: "error", code }) + "\\n");',
      "  process.exit(1);",
      "});",
      "dup.listen(target, () => {",
      '  process.stdout.write(JSON.stringify({ event: "listening" }) + "\\n");',
      "  dup.close(() => process.exit(0));",
      "});",
    ].join("\n");

    try {
      await listenNet(server, ipcPath);

      const child = Bun.spawn([process.execPath, "-e", childScript, ipcPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      const context = `exitCode=${exitCode} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
      expect(stdout.includes('"listening"'), `duplicate listen unexpectedly succeeded: ${context}`).toBe(false);
      expect(exitCode, `expected non-zero exit for duplicate listen: ${context}`).not.toBe(0);

      if (process.platform !== "win32") {
        const parsed = JSON.parse(stdout.trim()) as { event: string; code?: string };
        expect(parsed.event, context).toBe("error");
        expect(parsed.code, `expected EADDRINUSE, got ${parsed.code} (${context})`).toBe("EADDRINUSE");
      }

      // First server must remain alive and responsive after the duplicate listen attempt.
      const aliveReply = await sendJsonLine(ipcPath, {
        id: 999,
        text: "생존확인",
        token,
      });
      expect(aliveReply).toEqual({ id: 999, text: "생존확인", token });
    } finally {
      if (server.listening) {
        await closeNet(server);
      }
      cleanup();
    }
  }, 15_000);

  test("exclusive wx lock allows exactly one winner across concurrent child processes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyref-lock-risk-"));
    const lockPath = join(dir, "daemon.lock");
    const count = 12;

    const lockScript = [
      'import { closeSync, openSync } from "node:fs";',
      "const target = process.argv[1];",
      'if (!target) { process.stderr.write("missing lock path\\n"); process.exit(2); }',
      "try {",
      '  const fd = openSync(target, "wx");',
      "  closeSync(fd);",
      '  process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }) + "\\n");',
      "} catch (err) {",
      '  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNKNOWN";',
      '  process.stdout.write(JSON.stringify({ ok: false, code }) + "\\n");',
      "}",
    ].join("\n");

    try {
      const results = await Promise.all(
        Array.from({ length: count }, async () => {
          const child = Bun.spawn([process.execPath, "-e", lockScript, lockPath], {
            stdout: "pipe",
            stderr: "pipe",
          });
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(exitCode, `lock child failed: stderr=${stderr}`).toBe(0);
          return JSON.parse(stdout.trim()) as { ok: boolean; code?: string; pid?: number };
        }),
      );

      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      const summary = JSON.stringify(results);
      expect(winners.length, `expected exactly 1 lock winner: ${summary}`).toBe(1);
      expect(losers.length, `expected ${count - 1} EEXIST losers: ${summary}`).toBe(count - 1);
      for (const loser of losers) {
        expect(loser.code, `expected EEXIST, got ${loser.code}: ${summary}`).toBe("EEXIST");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("reports ENOENT when connecting to a missing IPC endpoint", async () => {
    const { ipcPath, cleanup } = createTestIpcPath();
    try {
      let caught: unknown;
      try {
        await sendJsonLine(ipcPath, { id: 0, text: "없는경로", token: "krt_missing" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const actualCode = errnoCode(caught);
      expect(actualCode, `expected ENOENT, got ${String(actualCode)} (${String(caught)})`).toBe("ENOENT");
    } finally {
      cleanup();
    }
  });
});

describe("risk 1 fallback: node:http over 127.0.0.1 ephemeral port", () => {
  test("round-trips JSON and Authorization header on loopback HTTP", async () => {
    const token = `krt_${randomBytes(12).toString("hex")}`;
    let seenAuth = "";
    const server = http.createServer((req, res) => {
      seenAuth = req.headers.authorization ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { message: string };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, echo: body.message }));
      });
    });

    try {
      const port = await listenHttpLoopback(server);
      const response = await postLoopbackJson(port, { message: "웹 화면 한글 확인" }, token);
      expect(response.status).toBe(200);
      expect(seenAuth).toBe(`Bearer ${token}`);
      expect(response.body).toEqual({ ok: true, echo: "웹 화면 한글 확인" });
    } finally {
      if (server.listening) {
        await closeHttp(server);
      }
    }
  });
});
