export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "locked"
  | "protocol_mismatch"
  | "rate_limited"
  | "setup_required"
  | "wrong_password"
  | "wrong_initial_key"
  | "weak_params"
  | "integrity"
  | "io"
  | "git"
  | "timeout"
  | "unavailable"
  | "internal";

export class KeyrefError extends Error {
  // reason: a fixed word that lets the screen show a more exact text than the code does; never data.
  readonly reason: string | undefined;
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: { cause?: unknown; reason?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "KeyrefError";
    this.reason = options?.reason;
  }
}

export const STATUS_OF: Readonly<Record<ErrorCode, number>> = Object.freeze({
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
});
