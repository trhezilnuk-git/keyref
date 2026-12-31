// One password check at a time, counted before scrypt starts, with growing delays (S4). The initial key check (D135) has a
// gate of its own made the same way: its failures are wrong_initial_key, and they never slow the password down.
import { KeyrefError, type ErrorCode } from "./errors";

const FREE_ATTEMPTS = 5;
const BASE_DELAY_MS = 60_000;
const MAX_DELAY_MS = 3_600_000;

export type PasswordGate = { run<T>(check: () => Promise<T>): Promise<T> };

function delayAfter(failures: number): number {
  const doublings = Math.min(failures - FREE_ATTEMPTS, 6);
  return Math.min(BASE_DELAY_MS * 2 ** doublings, MAX_DELAY_MS);
}

export function createPasswordGate(now: () => number, failure: ErrorCode = "wrong_password"): PasswordGate {
  let busy = false;
  let failures = 0;
  let blockedUntil = 0;
  return {
    async run<T>(check: () => Promise<T>): Promise<T> {
      if (busy || now() < blockedUntil) throw new KeyrefError("rate_limited", "too many attempts, try again later");
      busy = true;
      failures += 1; // counted before the slow hash so parallel requests cannot outrun the limit
      try {
        const result = await check();
        failures = 0;
        return result;
      } catch (err) {
        if (err instanceof KeyrefError && err.code === failure) {
          if (failures >= FREE_ATTEMPTS) blockedUntil = now() + delayAfter(failures);
        } else {
          failures -= 1; // not a guess: bad input or a damaged device file
        }
        throw err;
      } finally {
        busy = false;
      }
    },
  };
}
