// What the gate makes of GitHub's five answers (design 5.2). `probe` is used where nothing may be saved.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { DEFINITE_REASONS } from "../src/repo-gate";
import type { ToolResult } from "../src/git-tools";
import { answer, failAll, fullAnswer, healthy, httpError, ME, NO_GH, NO_NETWORK, OTHER, picked, QUESTIONS, questionOf, SIGNED_OUT, TIMED_OUT, type GateGh, type Question } from "./helpers/gate-gh";
import { makeWorld, type Device, type World } from "./helpers/sync-world";

setDefaultTimeout(60_000);
let world: World;
let dev: Device;
beforeAll(async () => {
  world = await makeWorld();
  dev = await world.device("a");
});
afterAll(() => world.dispose());
beforeEach(() => healthy(dev.gh));

const reasonOf = async (change: (gh: GateGh) => void): Promise<string | null> => {
  change(dev.gh);
  const seen = await dev.gate.probe("https://github.com/me/vault");
  return seen.ok ? null : seen.reason;
};
const definite = (reason: string | null): boolean => (DEFINITE_REASONS as readonly string[]).includes(reason ?? "");
const EMPTY: ToolResult = { code: 0, stdout: "", stderr: "" };

test("everything as it should be passes, with five questions to github.com", async () => {
  const before = dev.gh.calls.length;
  expect(await dev.gate.probe("https://github.com/me/vault")).toEqual({ ok: true, repo: "me/vault", account: "me", ownerId: ME, vault: "same" });
  const asked = dev.gh.calls.slice(before);
  expect(asked.map(questionOf).sort()).toEqual([...QUESTIONS].sort());
  for (const args of asked) expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
});

describe("TC-002 a private fork of my own account", () => {
  test("is refused for good", async () => expect(await reasonOf((g) => void (g.repo.fork = true))).toBe("fork"));
  test("an answer without the fork field is no verdict", async () => {
    expect(await reasonOf((g) => void (g.replaced.repo = answer({ ...(picked(g, "repo") as object), fork: undefined })))).toBe("bad-answer");
  });
});

describe("TC-004 what GitHub or the network does wrong is never a refusal for good", () => {
  const cases: [string, ToolResult, string][] = [
    ["500", httpError(500, "Server Error"), "offline"],
    ["502", httpError(502, "Bad Gateway"), "offline"],
    ["429", httpError(429, "Too Many Requests"), "offline"],
    ["403 with the rate limit", httpError(403, "API rate limit exceeded for user ID 1"), "offline"],
    ["403 with the second rate limit", httpError(403, "You have exceeded a secondary rate limit"), "offline"],
    ["the time limit", TIMED_OUT, "offline"],
    ["no network", NO_NETWORK, "offline"],
    ["401", httpError(401, "Bad credentials"), "signed-out"],
    ["signed out", SIGNED_OUT, "signed-out"],
    ["no gh", NO_GH, "no-gh"],
    ["an empty body", EMPTY, "bad-answer"],
    ["text that is no JSON", { code: 0, stdout: "<html>", stderr: "" }, "bad-answer"],
    ["null", answer(null), "bad-answer"],
    ["an object without the fields", answer({}), "bad-answer"],
  ];
  for (const question of QUESTIONS) {
    test.each(cases)(`${question}: %s`, async (_name, result, reason) => {
      const got = await reasonOf((g) => void (g.replaced[question] = result));
      expect([got, definite(got)]).toEqual([reason, false]);
    });
  }
  test.each(["repo", "collaborators", "invitations", "keys"] as Question[])("%s: 404 and 403 are no access, never an empty list", async (question) => {
    expect(await reasonOf((g) => void (g.replaced[question] = httpError(404, "Not Found")))).toBe("no-access");
    expect(await reasonOf((g) => void (g.replaced[question] = httpError(403, "Must have admin rights to Repository.")))).toBe("no-access");
  });
  test("a list of collaborators without anybody cannot be true: the owner is always in it", async () => {
    expect(await reasonOf((g) => void (g.collaborators = []))).toBe("bad-answer");
  });
  test("no admin permission: the empty lists prove nothing", async () => {
    expect(await reasonOf((g) => void (g.repo.permissions.admin = false))).toBe("no-access");
  });
  test("private but not visibility private (internal) is not private", async () => {
    expect(await reasonOf((g) => void (g.repo.visibility = "internal"))).toBe("public");
  });
});

describe("TC-005 only some answers came", () => {
  test("a whole answer that breaks a rule decides, whatever failed beside it", async () => {
    expect(
      await reasonOf((g) => {
        g.collaborators = [ME, OTHER];
        g.replaced = { invitations: NO_NETWORK, keys: httpError(500, "Server Error") };
      }),
    ).toBe("shared");
    healthy(dev.gh);
    expect(
      await reasonOf((g) => {
        Object.assign(g.repo, { private: false, visibility: "public" });
        g.replaced = { user: NO_NETWORK, collaborators: NO_NETWORK };
      }),
    ).toBe("public");
  });
  test("only good answers, some missing: wait", async () => {
    expect(await reasonOf((g) => void (g.replaced = { keys: NO_NETWORK }))).toBe("offline");
  });
  test("one collaborator cannot be judged without knowing who is signed in", async () => {
    expect(await reasonOf((g) => void (g.replaced = { user: NO_NETWORK }))).toBe("offline");
  });
  test("nothing came: wait", async () => expect(await reasonOf((g) => failAll(g, NO_NETWORK))).toBe("offline"));
});

test("TC-006 another account is signed in and cannot see the repository: account-changed, not no-access", async () => {
  dev.gh.user = { ...dev.gh.user, id: OTHER, login: "other" };
  for (const q of ["repo", "collaborators", "invitations", "keys"] as const) dev.gh.replaced[q] = httpError(404, "Not Found");
  expect(await dev.gate.recheck()).toMatchObject({ mode: "stopped", reason: "account-changed" });
});

describe("the order of the reasons when several are true", () => {
  test("org before not-owner, public before fork, shared before invited before deploy-key", async () => {
    expect(await reasonOf((g) => void (g.repo.owner = { id: OTHER, type: "Organization", login: "corp" }))).toBe("org");
    healthy(dev.gh);
    expect(await reasonOf((g) => void Object.assign(g.repo, { private: false, visibility: "public", fork: true }))).toBe("public");
    healthy(dev.gh);
    expect(await reasonOf((g) => void Object.assign(g, { collaborators: [ME, OTHER], invitations: [1], keys: [2] }))).toBe("shared");
    healthy(dev.gh);
    expect(await reasonOf((g) => void Object.assign(g, { invitations: [1], keys: [2] }))).toBe("invited");
  });
});

// The fake answers what the filters should pick. Here the gate's own filters run over whole answers in the shape GitHub sends.
const jq = Bun.which("jq");
test.skipIf(jq === null)("the --jq filters pick these fields and nothing else (no email, no temp_clone_token)", async () => {
  const before = dev.gh.calls.length;
  await dev.gate.probe("https://github.com/me/vault");
  for (const args of dev.gh.calls.slice(before)) {
    const question = questionOf(args) as Question;
    const child = Bun.spawn([jq as string, "-c", args[args.indexOf("--jq") + 1] as string], { stdin: new Blob([JSON.stringify(fullAnswer(dev.gh, question))]), stdout: "pipe" });
    const text = await new Response(child.stdout).text();
    expect([question, JSON.parse(text)]).toEqual([question, picked(dev.gh, question)]);
    expect(text).not.toContain("FAKE-CLONE-TOKEN");
    expect(text).not.toContain("example.invalid");
  }
});
