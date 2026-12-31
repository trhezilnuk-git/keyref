// The request limit of the screen tests (D83): a stuck request names its method and path, never an id, key or value.
import { afterEach, expect, test } from "bun:test";
import { maskedPath, requestTimeoutMessage, timedFetch } from "./helpers/timed-fetch";

const servers: { stop(force: boolean): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

test("a path keeps its words and hides long ids and the query", () => {
  const id = "A".repeat(22);
  expect(maskedPath(`http://127.0.0.1:1/web/approvals/${id}?key=${id}`)).toBe("/web/approvals/:id");
  expect(maskedPath("/web/state")).toBe("/web/state");
  expect(requestTimeoutMessage("POST", `/web/approvals/${id}`)).toBe("request POST /web/approvals/:id got no reply within 10 s");
});

test("a reply that never comes fails with the method and the masked path", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  servers.push(server);
  const id = "B".repeat(24);
  const err = await timedFetch(`http://127.0.0.1:${server.port}/web/secrets/${id}`, { method: "DELETE" }, undefined, 150).catch((e: Error) => e);
  expect((err as Error).message).toBe("request DELETE /web/secrets/:id got no reply within 0.15 s");
});

test("a reply that comes in time is read and returned", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("fine", { status: 201 }) });
  servers.push(server);
  const got = await timedFetch(`http://127.0.0.1:${server.port}/x`, {}, async (r) => [r.status, await r.text()]);
  expect(got).toEqual([201, "fine"]);
});

// A server may refuse a long body from its length alone, as the screen's server does. Bun 1.3.12's fetch then stops sending that body
// and yet uses the connection again: the server reads the next request as the rest of the body and answers 400 or 431 with nothing in it.
test("a request after one that was refused before its body was sent gets its own answer", async () => {
  const LONG = 1_048_729;
  for (let i = 0; i < 10; i++) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => (Number(req.headers.get("content-length")) === LONG ? new Response("refused", { status: 413 }) : new Response(`got ${(await req.arrayBuffer()).byteLength}`)),
    });
    servers.push(server);
    const send = (bytes: number): Promise<string> => timedFetch(server.url.href, { method: "POST", body: "x".repeat(bytes) }, async (res) => `${res.status} ${await res.text()}`);
    expect([await send(LONG), await send(1_040_159)]).toEqual(["413 refused", "200 got 1040159"]);
  }
});
