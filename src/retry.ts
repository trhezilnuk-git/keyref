// D50: a folder or file that a process has just released can stay busy on Windows for a moment. The retry is direct and
// bounded; at the limit the last real error is thrown, so a true problem is not hidden behind a timeout message.
const BUSY_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
export const BUSY_TRIES = 50;
export const BUSY_STEP_MS = 100;

export type RetryOptions = { tries?: number; stepMs?: number; sleep?: (ms: number) => Promise<void>; codes?: ReadonlySet<string> };

export async function retryBusy<T>(operation: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const tries = opts.tries ?? BUSY_TRIES;
  const stepMs = opts.stepMs ?? BUSY_STEP_MS;
  const codes = opts.codes ?? BUSY_CODES;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (attempt >= tries || !codes.has(code)) throw err;
      await sleep(stepMs);
    }
  }
}
