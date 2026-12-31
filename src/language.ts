// The language of a line for a person in the terminal, by the rule of install.sh (detect_lang): the first language of the Mac,
// else the environment. Most commands print English only, for programs that read them; this is for hints.
export type Language = "ko" | "en";

const LOOKUP_LIMIT_MS = 1000;

async function firstOfMac(): Promise<string> {
  try {
    const proc = Bun.spawn(["/usr/bin/defaults", "read", "-g", "AppleLanguages"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: LOOKUP_LIMIT_MS });
    return /[A-Za-z][\w-]*/.exec(await new Response(proc.stdout).text())?.[0] ?? "";
  } catch {
    return ""; // a hint in English is better than none
  }
}

export async function systemLanguage(env: Readonly<Record<string, string | undefined>> = process.env, ofMac: () => Promise<string> = firstOfMac): Promise<Language> {
  const first = (process.platform === "darwin" ? await ofMac() : "") || env.LC_ALL || env.LANG || "";
  return first.startsWith("ko") ? "ko" : "en";
}
