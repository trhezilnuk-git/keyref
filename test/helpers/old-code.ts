// The code of keyref 18bfacf, the last version before computer names: the files its sync, store and audit log need at run time,
// byte for byte (its other files are only named in types). The tests that mix that version with this one run it, so do not edit it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const OLD_SRC = join(import.meta.dir, "..", "fixtures", "keyref-18bfacf", "src");

/** For an import in a child program: the folder of the old code, with slashes that a string can hold on Windows too. */
export const OLD_CODE = OLD_SRC.replaceAll("\\", "/");
/** What oldCodeHash() gives for the files as they are in 18bfacf. */
export const OLD_CODE_HASH = "a2b07f1ce96f5b9522608790f82ac65d53f1a06b1aba89b9ca58eecd98b9a648";

export function oldCodeHash(): string {
  const hash = new Bun.CryptoHasher("sha256");
  for (const name of readdirSync(OLD_SRC).sort()) hash.update(`${name}\0`).update(readFileSync(join(OLD_SRC, name)));
  return hash.digest("hex");
}
