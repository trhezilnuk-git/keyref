// D50: after a process ends, Windows can keep its files busy for a moment. The retry is direct, bounded, and it throws
// the real error when the limit is reached.
import { describe, expect, test } from "bun:test";
import { retryBusy } from "../src/retry";

const busy = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: busy`), { code });
const noSleep = async (): Promise<void> => {};

describe("retryBusy", () => {
  test("returns at once when the first try works", async () => {
    let calls = 0;
    expect(await retryBusy(async () => (calls += 1, "ok"), { sleep: noSleep })).toBe("ok");
    expect(calls).toBe(1);
  });

  test("tries again after EBUSY, EPERM and ENOTEMPTY and returns the value that finally comes", async () => {
    const errors = [busy("EBUSY"), busy("EPERM"), busy("ENOTEMPTY")];
    let calls = 0;
    const slept: number[] = [];
    const result = await retryBusy(
      async () => {
        calls += 1;
        const next = errors.shift();
        if (next) throw next;
        return "done";
      },
      { sleep: async (ms) => void slept.push(ms), stepMs: 100 },
    );
    expect(result).toBe("done");
    expect(calls).toBe(4);
    expect(slept).toEqual([100, 100, 100]);
  });

  test("gives up after the limit and throws the last real error, not a new one", async () => {
    const last = busy("EBUSY");
    let calls = 0;
    const failure = await retryBusy(
      async () => {
        calls += 1;
        throw calls === 6 ? last : busy("EPERM");
      },
      { sleep: noSleep, tries: 6 },
    ).catch((e: unknown) => e);
    expect(failure).toBe(last);
    expect(calls).toBe(6);
  });

  test("any other error is thrown at once without a second try", async () => {
    let calls = 0;
    const failure = await retryBusy(
      async () => {
        calls += 1;
        throw busy("ENOENT");
      },
      { sleep: noSleep },
    ).catch((e: unknown) => e);
    expect((failure as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect(calls).toBe(1);
  });
});
