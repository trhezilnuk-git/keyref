// D164: a computer set up before names existed has no name file. When the vault key opens it gets one, with the same value
// the setup gives, and the sync that follows sends it. A file that is there is never touched (also one the person chose, also
// one an older version took off the remote: that one follows the once-a-day rule of the sync).
// R1: it runs after the unlock has answered. The name is read outside the write line, for at most NAME_READ_LIMIT_MS; the file
// is written in the write line, like every other write, and only while the keys it was sealed with are still the open ones.
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { enqueue, errCode, log, requireDevice, type CoreCtx } from "./core-ctx";
import type { Keys } from "./crypto";
import { defaultDeviceName, deviceNameOnDisk, deviceNamePath, readComputerName, readNameWithin, sealDeviceName } from "./device-name";
import { atomicWrite, spawnCapture } from "./platform";
const exists = (path: string): Promise<boolean> => fsp.lstat(path).then(() => true, () => false);
// Never throws: a name is only a label, so a failure here must not fail anything. The next unlock tries again.
export async function ensureOwnName(ctx: CoreCtx, keys: Keys): Promise<void> {
  try {
    const device = await requireDevice(ctx);
    const path = deviceNameOnDisk(ctx.vaultDir, device.deviceId);
    if (await exists(path)) return;
    const own = await readNameWithin(ctx.opts.computerName ?? (() => readComputerName((argv) => spawnCapture(argv, process.env), process.platform, device.deviceId)));
    if (own === null) return log(ctx, "computer name not read in time");
    await enqueue(ctx, async () => {
      if (ctx.keys !== keys) return; // locked meanwhile: these keys are wiped, a file sealed with them would not open
      if (await exists(path)) return; // made meanwhile
      const name = defaultDeviceName(own, device.deviceId);
      await fsp.mkdir(join(ctx.vaultDir, "devices"), { recursive: true, mode: 0o700 }); // enqueue has checked the lock: a removed data folder is not made again
      await atomicWrite(path, sealDeviceName({ format: 1, deviceId: device.deviceId, name, updatedAt: new Date(ctx.now()).toISOString() }, keys, deviceNamePath(device.deviceId)));
    });
  } catch (err) {
    log(ctx, `computer name not made: ${errCode(err)}`);
  }
}
