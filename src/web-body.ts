// How a request body is read when the request needs the password again.
import type { z } from "zod";
import { KeyrefError } from "./errors";
import { describeZodError } from "./protocol";

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  // Asked first: a request without the field is not a malformed one, it is not allowed (403).
  if (typeof body !== "object" || body === null || typeof (body as { password?: unknown }).password !== "string") {
    throw new KeyrefError("forbidden", "the password is required");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new KeyrefError("bad_request", describeZodError(parsed.error));
  return parsed.data;
}
