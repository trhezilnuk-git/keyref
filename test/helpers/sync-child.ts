// One sync run in its own process, so a test can SIGKILL it at any moment (task 10, D76).
// Args: <vaultDir> <homeDir>. Env KR_KEYS: JSON {record, id, vaultId} with fake keys of a temporary world.
import { join } from "node:path";
import type { Keys } from "../../src/crypto";
import { createRunGit } from "../../src/git-tools";
import { createSync, stateFile } from "../../src/sync";
import { openGate } from "./sync-world";

const [vaultDir, home] = process.argv.slice(2) as [string, string];
const raw = JSON.parse(process.env.KR_KEYS ?? "{}") as { record: string; id: string; vaultId: string };
const keys: Keys = { record: Buffer.from(raw.record, "hex"), id: Buffer.from(raw.id, "hex"), vaultId: raw.vaultId };
let tail: Promise<unknown> = Promise.resolve();
const git = createRunGit({ env: { HOME: home, PATH: process.env.PATH } });
const sync = createSync({
  vaultDir,
  git,
  gate: openGate(git),
  core: {
    enqueue: <T,>(job: () => Promise<T>): Promise<T> => {
      const next = tail.then(job, job);
      tail = next.catch(() => undefined);
      return next;
    },
  },
  keys: () => keys,
  ...stateFile(join(home, "child-state")),
  now: () => Date.now(),
});
const state = await sync.syncNow();
await sync.close();
console.log(JSON.stringify({ status: state.status, problem: state.problem }));
