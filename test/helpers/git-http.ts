// A git server over plain http on 127.0.0.1 (git http-backend), for what only shows over http: redirects and headers.
// It writes down every request. Made after the script of the security review.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { findTool } from "../../src/git-tools";

export type HttpRequest = { method: string; path: string; service: string | null; authorization: boolean; fakeHeader: string | null; status: number };
export type GitHttp = {
  base: string; // "http://127.0.0.1:<port>/"
  root: string; // the bare repositories are here, by owner/name.git
  requests: HttpRequest[];
  // Repositories that answer 301 to another one, as GitHub does after a rename: "me/old" -> "me/new".
  renamed: Map<string, string>;
  // Every request answers this status instead (a proxy or certificate in the way, a login that is refused).
  refuse: number | null;
  repo(name: string): Promise<string>; // makes an empty bare repository and answers its folder
  pushes(): HttpRequest[]; // requests that send objects; a --dry-run makes none
  fetches(): HttpRequest[];
  stop(): Promise<void>;
};

const FAKE_HEADER = "x-fake-auth";

export async function startGitHttp(root: string): Promise<GitHttp> {
  const git = findTool("git");
  if (git === null) throw new Error("git was not found");
  const PATH = process.env.PATH ?? "";
  mkdirSync(root, { recursive: true });
  const requests: HttpRequest[] = [];
  const renamed = new Map<string, string>();
  const state = { refuse: null as number | null };

  const backend = async (req: Request, url: URL): Promise<Response> => {
    const body = new Uint8Array(await req.arrayBuffer());
    const env: Record<string, string> = {
      PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers.get("content-type") ?? "",
      CONTENT_LENGTH: String(body.length),
      REMOTE_USER: "fake",
      REMOTE_ADDR: "127.0.0.1",
    };
    const encoding = req.headers.get("content-encoding");
    if (encoding !== null) env.HTTP_CONTENT_ENCODING = encoding;
    const protocol = req.headers.get("git-protocol");
    if (protocol !== null) env.HTTP_GIT_PROTOCOL = protocol;
    const child = Bun.spawn([git, "http-backend"], { env, stdin: body, stdout: "pipe", stderr: "ignore" });
    const out = Buffer.from(await new Response(child.stdout).arrayBuffer());
    await child.exited;
    const end = out.indexOf("\r\n\r\n");
    const headers = new Headers();
    let status = 200;
    for (const line of out.subarray(0, Math.max(end, 0)).toString("latin1").split("\r\n")) {
      const at = line.indexOf(": ");
      if (at < 0) continue;
      if (line.slice(0, at) === "Status") status = Number(line.slice(at + 2, at + 5));
      else headers.append(line.slice(0, at), line.slice(at + 2));
    }
    return new Response(out.subarray(end + 4), { status, headers });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const name = /^\/([^/]+\/[^/]+?)(?:\.git)?\//.exec(url.pathname)?.[1] ?? "";
      const to = renamed.get(name);
      const response =
        state.refuse !== null
          ? new Response("", { status: state.refuse })
          : to !== undefined
            ? new Response("", { status: 301, headers: { location: `${url.pathname.replace(name, to)}${url.search}` } })
            : await backend(req, url);
      const service = url.searchParams.get("service") ?? /\/(git-[a-z-]+)$/.exec(url.pathname)?.[1] ?? null;
      requests.push({ method: req.method, path: url.pathname, service, authorization: req.headers.has("authorization"), fakeHeader: req.headers.get(FAKE_HEADER), status: response.status });
      return response;
    },
  });

  return {
    base: `http://127.0.0.1:${server.port}/`,
    root,
    requests,
    renamed,
    get refuse() {
      return state.refuse;
    },
    set refuse(status) {
      state.refuse = status;
    },
    async repo(name) {
      const dir = join(root, `${name}.git`);
      for (const args of [["init", "--quiet", "--bare", "-b", "vault", dir], ["-C", dir, "config", "http.receivepack", "true"]]) {
        const made = Bun.spawn([git, ...args], { env: { PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "ignore", stderr: "ignore" });
        if ((await made.exited) !== 0) throw new Error(`git ${args[0]} failed`);
      }
      return dir;
    },
    pushes: () => requests.filter((r) => r.method === "POST" && r.service === "git-receive-pack"),
    fetches: () => requests.filter((r) => r.method === "POST" && r.service === "git-upload-pack"),
    stop: () => server.stop(true),
  };
}
