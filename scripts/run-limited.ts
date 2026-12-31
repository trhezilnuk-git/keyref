// Runs a command with one time limit for everything: the process ending AND its output closing (D84).
// A child that outlives its parent can keep the parent's output pipe open on Windows, so "the process ended" is not
// enough: at the limit the process is killed and the reading stops, and the result says what had happened by then.

export type Limited = {
  code: number | null; // null: the process had not ended at the limit
  out: string; // stdout and stderr, in the order they came
  timedOut: boolean;
  exitedAtMs: number | null; // when the process ended, null if it never did
  eofAtMs: number | null; // when the output closed, null if it never did
  elapsedMs: number;
};

export async function runLimited(cmd: string[], env: Record<string, string>, timeoutMs: number): Promise<Limited> {
  const started = Date.now();
  const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
  const readers = [proc.stdout, proc.stderr].map((stream) => stream.getReader());
  const chunks: string[] = [];
  let timedOut = false;
  let exitedAtMs: number | null = null;

  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
    for (const reader of readers) void reader.cancel().catch(() => {});
  }, timeoutMs);

  const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        chunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // a cancelled read at the limit: nothing more to collect
    }
  };

  const exited = proc.exited.then((code) => {
    if (!timedOut) exitedAtMs = Date.now() - started; // after the limit it is our kill, not an ending
    return code;
  });
  const [code] = await Promise.all([exited, ...readers.map(drain)]);
  clearTimeout(timer);
  const elapsedMs = Date.now() - started;
  const ended = !timedOut || exitedAtMs !== null;
  return { code: ended ? code : null, out: chunks.join(""), timedOut, exitedAtMs, eofAtMs: timedOut ? null : elapsedMs, elapsedMs };
}
