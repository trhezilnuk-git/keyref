// Removes a test folder after processes that ran in it have ended. Windows closes a dead process's handles (its working
// directory among them) a little later, and Bun ignores rmSync's maxRetries, so retry here and rethrow the last error (D50).
import { rmSync } from "node:fs";

const TRIES = 50;
const RETRY_MS = 100;
// EACCES: Windows answers that for a folder holding the image of a program that has just ended. The retries stop after TRIES x RETRY_MS (5 s).
const BUSY_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);

export async function removeDir(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= TRIES || !BUSY_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}
