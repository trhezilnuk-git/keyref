// G1 (security review, D125): a daemon that ends removes the unix socket only when the socket at the path is the one it made (device and inode
// written after listen, compared before removing). The runtime's server.close() unlinks its path by itself, so a daemon whose socket
// was replaced by another daemon's must not call it. Normal end, restart and the clean-up of a socket a dead daemon left behind
// work as before. Module under test: src/daemon.ts. Probe of the security review (a folder removed and made again while A runs, B starts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/daemon";
import { PASSWORD, makeFixture, type Fixture } from "./helpers/core-fixture";

setDefaultTimeout(30_000);
const posixOnly = process.platform === "win32" ? test.skip : test; // Windows has a named pipe: no file, nothing to remove

const canConnect = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const s = connect(path);
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

describe("the socket of a daemon that ends", () => {
  let fx: Fixture & { dispose(): void };
  const savedHome = process.env.KEYREF_HOME;
  let home = "";
  let sock = "";
  const daemons: Awaited<ReturnType<typeof startDaemon>>[] = [];
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.dispose());
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "kr-sock-"));
    sock = join(home, "daemon.sock");
    process.env.KEYREF_HOME = home;
  });
  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.close();
    rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.KEYREF_HOME;
    else process.env.KEYREF_HOME = savedHome;
  });
  async function start(goneCheckMs: number): Promise<Awaited<ReturnType<typeof startDaemon>>> {
    copyFileSync(fx.deviceJson, join(home, "device.json"));
    const d = await startDaemon({ openBrowser: async () => {}, goneCheckMs });
    daemons.push(d);
    return d;
  }

  posixOnly("the folder is removed and made again, a new daemon starts, the old one ends: the new daemon's socket stays and answers", async () => {
    const a = await start(150);
    await a.core.unlock(PASSWORD);
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const b = await start(60_000);
    expect(await canConnect(sock)).toBe(true);
    expect(await Promise.race([a.closed.then(() => true), Bun.sleep(8000).then(() => false)])).toBe(true);
    expect(a.core.keys()).toBeNull();
    expect(JSON.parse(readFileSync(join(home, "daemon.lock"), "utf8")).nonce).toBe(b.instance); // B's lock is untouched too
    expect(existsSync(sock)).toBe(true);
    expect(await canConnect(sock)).toBe(true); // a client of B still reaches B
    await b.close();
    expect(existsSync(sock)).toBe(false); // B removes its own
  });

  posixOnly("a normal end removes the socket it made", async () => {
    const d = await start(60_000);
    expect(existsSync(sock)).toBe(true);
    await d.close();
    expect(existsSync(sock)).toBe(false);
  });

  posixOnly("a restart after a normal end makes a new socket and answers", async () => {
    const first = await start(60_000);
    await first.close();
    const second = await start(60_000);
    expect(await canConnect(sock)).toBe(true);
    await second.close();
    expect(existsSync(sock)).toBe(false);
  });

  posixOnly("a socket left by a daemon that was killed is cleared by the next daemon, which then removes its own at its end", async () => {
    // a program of this test makes the socket file and is ended with SIGKILL, so nothing removes the file
    const maker = Bun.spawn([process.execPath, "-e", `require("node:net").createServer().listen(${JSON.stringify(sock)}, () => console.log("up")); setInterval(() => {}, 1000)`], { stdout: "pipe", stderr: "ignore" });
    try {
      const reader = maker.stdout.getReader();
      await reader.read();
      reader.releaseLock();
    } finally {
      maker.kill("SIGKILL");
      await maker.exited;
    }
    expect(existsSync(sock)).toBe(true);
    expect(await canConnect(sock)).toBe(false); // a dead socket: the file is there, nobody answers
    const ino = statSync(sock, { bigint: true }).ino;
    const d = await start(60_000);
    expect(statSync(sock, { bigint: true }).ino).not.toBe(ino);
    expect(await canConnect(sock)).toBe(true);
    await d.close();
    expect(existsSync(sock)).toBe(false);
  });
});
