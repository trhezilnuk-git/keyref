import { describe, expect, test } from "bun:test";
import { KeyrefError, STATUS_OF, type ErrorCode } from "../src/errors";

describe("errors", () => {
  test("constructs KeyrefError with code, message, and optional cause", () => {
    const cause = new Error("disk full");
    const err = new KeyrefError("io", "failed to write", { cause });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(KeyrefError);
    expect(err.name).toBe("KeyrefError");
    expect(err.code).toBe("io");
    expect(err.message).toBe("failed to write");
    expect(err.cause).toBe(cause);
  });

  test("maps every ErrorCode to the designed HTTP/IPC status", () => {
    const expected: Record<ErrorCode, number> = {
      bad_request: 400,
      wrong_initial_key: 400,
      weak_params: 400,
      unauthorized: 401,
      wrong_password: 401,
      forbidden: 403,
      not_found: 404,
      conflict: 409,
      payload_too_large: 413,
      locked: 423,
      setup_required: 423,
      protocol_mismatch: 426,
      rate_limited: 429,
      integrity: 500,
      io: 500,
      internal: 500,
      git: 502,
      unavailable: 503,
      timeout: 504,
    };

    expect(STATUS_OF).toEqual(expected);
    expect(Object.isFrozen(STATUS_OF)).toBe(true);
  });
});
