// A stand-in for an external disk: a folder under a "Volumes" folder that can be pulled out, plugged in again, or be another
// disk with the same name. Nothing is mounted; the real /Volumes is never touched.
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

export type FakeDisk = {
  path: string; // where the disk shows while it is plugged in
  unplug(): void;
  plug(): void;
  replace(): void; // another, empty disk with the same name
};

export function fakeDisk(root: string, name = "USB"): FakeDisk {
  const volumes = join(root, "Volumes");
  const drawer = join(root, "drawer"); // disks that are not plugged in
  const path = join(volumes, name);
  const away = join(drawer, name);
  mkdirSync(path, { recursive: true });
  mkdirSync(drawer, { recursive: true });
  const unplug = (): void => renameSync(path, away);
  return {
    path,
    unplug,
    plug() {
      // the app must not have made the folder itself while the disk was away
      if (existsSync(path)) throw new Error(`${path} exists while the disk is unplugged`);
      renameSync(away, path);
    },
    replace() {
      if (existsSync(path)) unplug();
      mkdirSync(path);
    },
  };
}
