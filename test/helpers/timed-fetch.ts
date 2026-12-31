// One request of a test may not hang a whole test: every request gets REQUEST_LIMIT_MS, and a timeout names only the method
// and the path with ids, keys and values masked (a stuck request is a defect to catch, not a slow machine to wait for).
export const REQUEST_LIMIT_MS = 10_000;

const LONG_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/;

// "/web/approvals/<id>?x=y" becomes "/web/approvals/:id"
export function maskedPath(url: string): string {
  let path = url;
  try {
    path = new URL(url, "http://x").pathname;
  } catch {
    path = url.split("?")[0] ?? "";
  }
  return path
    .split("/")
    .map((s) => (LONG_SEGMENT_RE.test(s) ? ":id" : s))
    .join("/");
}

export function requestTimeoutMessage(method: string, url: string, limitMs = REQUEST_LIMIT_MS): string {
  return `request ${method} ${maskedPath(url)} got no reply within ${limitMs / 1000} s`;
}

// fetch with the limit; the reply body is read inside the limit too, through `read`.
export async function timedFetch<T = Response>(
  url: string,
  init: RequestInit = {},
  read?: (res: Response) => Promise<T>,
  limitMs = REQUEST_LIMIT_MS,
): Promise<T> {
  const signal = AbortSignal.timeout(limitMs);
  try {
    // A connection for each request: Bun's fetch uses one again even when it has not sent the whole body of a refused request
    // (test/timed-fetch.test.ts), and the next answer is then an empty 400. Browsers, curl and Node do not.
    const res = await fetch(url, { keepalive: false, ...init, signal });
    return read ? await read(res) : (res as T);
  } catch (err) {
    if (signal.aborted) throw new Error(requestTimeoutMessage(init.method ?? "GET", url, limitMs));
    throw err;
  }
}
