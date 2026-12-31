// The real kernel32 calls behind Kernel32 (Windows only, D91). Kept apart from win-spawn.ts: it needs a Windows process to
// run, so it is exercised by the compiled-exe test on the Windows CI (test/cli-exe-pipe.test.ts), not by a unit test.
import type { Kernel32 } from "./win-spawn";

let cached: Kernel32 | undefined;

// null off Windows. Rejects when kernel32 cannot be bound: the caller falls back and says so (D91 item 3).
export async function loadKernel32(): Promise<Kernel32 | null> {
  if (process.platform !== "win32") return null;
  if (cached !== undefined) return cached;
  const { dlopen, FFIType } = await import("bun:ffi");
  const { ptr, i32, u32, u64 } = FFIType;
  const k = dlopen("kernel32.dll", {
    CreateProcessW: { args: [ptr, ptr, ptr, ptr, i32, u32, ptr, ptr, ptr, ptr], returns: i32 },
    CloseHandle: { args: [u64], returns: i32 },
    GetLastError: { args: [], returns: u32 },
  }).symbols;
  cached = {
    CreateProcessW: (...args) => k.CreateProcessW(...args),
    CloseHandle: (handle) => k.CloseHandle(handle),
    GetLastError: () => k.GetLastError(),
  };
  return cached;
}
