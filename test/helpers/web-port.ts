// Whether the fixed web port (or another) is taken right now. A test that starts the program on the screen port does not skip when
// it is taken: it runs the program from a copy of the source with another port (test/helpers/port-source.ts, D146).
import { WEB_PORT } from "../../src/protocol";

export async function webPortBusy(port: number = WEB_PORT): Promise<boolean> {
  try {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") }).stop(true);
    return false;
  } catch {
    return true;
  }
}
