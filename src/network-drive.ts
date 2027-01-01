// Whose disk is a network drive (D187)? Another device's, unless this computer is connected to itself. What the system says about
// a drive may hold a user name: only the name of the other computer is taken from it, and it is neither kept nor printed.
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

const MAC_TYPES = ["smbfs", "afpfs", "nfs", "webdav"];

/** What is connected at this place, from the lines of `mount`: "//me@nas.local/backup". null: no network drive. */
export function networkSource(mounts: string, volume: string): string | null {
  const at = ` on ${volume.normalize("NFC")} (`;
  const line = mounts.normalize("NFC").split("\n").filter((l) => l.includes(at)).at(-1); // the last one lies on top
  if (line === undefined) return null;
  const from = line.lastIndexOf(at);
  return MAC_TYPES.includes(/^\w*/.exec(line.slice(from + at.length))![0]) ? line.slice(0, from) : null;
}

/** The computer in "//me@nas/x", "https://nas:5006/x", "nas:/x" or "\\nas@SSL\x". null: none can be read. */
export function hostOf(source: string): string | null {
  const windows = /^\\\\([^\\@]+)/.exec(source)?.[1];
  if (windows !== undefined) return windows;
  const found = /^(?:https?:)?\/\/(?:[^/]*@)?([^/]+)/.exec(source)?.[1] ?? /^([^/]+):\//.exec(source)?.[1];
  const host = found?.replace(/^(\[.*\]|[^:]+):\d+$/, "$1").replace(/^\[(.*)\]$/, "$1");
  if (host === undefined) return null;
  return host.includes(":") ? host.replace(/%.*$/, "") : decodeURIComponent(host);
}

/** names: what this computer is called. shortcut: a further name that only a DNS server knows is not noticed. */
export function isThisComputer(host: string, names: readonly string[]): boolean {
  const plain = (name: string): string => name.trim().normalize("NFC").toLowerCase().replace(/\.$/, "");
  const asked = plain(host).replace(/\._[a-z-]+\._tcp\b.*$/, ""); // how the Finder writes a computer it found by itself
  if (/^(127\.|::1$|wsl\$$)|(^|\.)localhost$/.test(asked)) return true; // wsl: Linux on this same Windows
  if (isIP(asked) !== 0) return Object.values(networkInterfaces()).flat().some((own) => own !== undefined && plain(own.address) === asked);
  return names.map(plain).some((name) => name === asked || name === asked.split(".")[0]);
}
