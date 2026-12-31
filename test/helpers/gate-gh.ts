// A stand-in for `gh api` and the five questions the repository gate asks GitHub (design 5.2). It holds whole answers like
// GitHub's, so one test can check the gate's own --jq filters against them; `run` answers what those filters pick.
import type { GhRunner, ToolResult } from "../../src/git-tools";

export type Question = "user" | "repo" | "collaborators" | "invitations" | "keys";
export const QUESTIONS: readonly Question[] = ["user", "repo", "collaborators", "invitations", "keys"];

export const ME = 1001;
export const OTHER = 2002;
export const REPO_ID = 555;

type RepoAnswer = {
  id: number;
  full_name: string;
  private: boolean;
  visibility: string;
  fork: boolean;
  owner: { id: number; type: string; login: string };
  permissions: { admin: boolean };
  temp_clone_token: string; // GitHub may send one: the gate must never pick it
};

export type GateGh = {
  run: GhRunner;
  calls: (readonly string[])[];
  user: { id: number; login: string; type: string; email: string };
  repo: RepoAnswer;
  collaborators: number[];
  invitations: number[];
  keys: number[];
  // The answer of one question replaced by a raw tool result: a failure, an empty body, a wrong shape.
  replaced: Partial<Record<Question, ToolResult>>;
  // Runs before each answer; a test changes the state between the checks with it.
  before: ((question: Question) => void) | null;
};

export const httpError = (status: number, message: string): ToolResult => ({ code: 1, stdout: "", stderr: `gh: ${message} (HTTP ${status})` });
export const answer = (value: unknown): ToolResult => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
export const NO_NETWORK: ToolResult = { code: 1, stdout: "", stderr: "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com" };
export const TIMED_OUT: ToolResult = { code: 124, stdout: "", stderr: "gh timed out" };
export const NO_GH: ToolResult = { code: 127, stdout: "", stderr: "gh was not found" };
export const SIGNED_OUT: ToolResult = { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };

export function questionOf(args: readonly string[]): Question | null {
  const path = args.find((a) => a === "user" || a.startsWith("repos/"));
  if (path === undefined) return null;
  if (path === "user") return "user";
  const list = /^repos\/[^/]+\/[^/?]+\/(collaborators|invitations|keys)\?/.exec(path)?.[1];
  if (list !== undefined) return list as Question;
  return /^repos\/[^/]+\/[^/?]+$/.test(path) ? "repo" : null;
}

// What GitHub would send for each question.
export function fullAnswer(gh: GateGh, question: Question): unknown {
  if (question === "user") return gh.user;
  if (question === "repo") return gh.repo;
  return gh[question].map((id) => ({ id, login: `u${id}`, node_id: "x" }));
}

// What the gate's filters pick from it.
export function picked(gh: GateGh, question: Question): unknown {
  if (question === "user") return { id: gh.user.id, login: gh.user.login, type: gh.user.type };
  if (question !== "repo") return gh[question];
  const { id, full_name, visibility, fork, owner, permissions } = gh.repo;
  return { id, full_name, private: gh.repo.private, visibility, fork, owner_id: owner.id, owner_type: owner.type, admin: permissions.admin };
}

export function gateGh(repo = "me/vault"): GateGh {
  const gh: GateGh = {
    calls: [],
    user: { id: ME, login: "me", type: "User", email: "fake@example.invalid" },
    repo: {
      id: REPO_ID,
      full_name: repo,
      private: true,
      visibility: "private",
      fork: false,
      owner: { id: ME, type: "User", login: "me" },
      permissions: { admin: true },
      temp_clone_token: "FAKE-CLONE-TOKEN",
    },
    collaborators: [ME],
    invitations: [],
    keys: [],
    replaced: {},
    before: null,
    run: async (args) => {
      gh.calls.push(args);
      const question = questionOf(args);
      if (question === null) return httpError(404, "Not Found");
      gh.before?.(question);
      return gh.replaced[question] ?? answer(picked(gh, question));
    },
  };
  return gh;
}

export function failAll(gh: GateGh, result: ToolResult): void {
  gh.replaced = Object.fromEntries(QUESTIONS.map((q) => [q, result]));
}

// Back to an answer that passes, for the same repository.
export function healthy(gh: GateGh): void {
  const fresh = gateGh(gh.repo.full_name);
  Object.assign(gh, { user: fresh.user, repo: fresh.repo, collaborators: fresh.collaborators, invitations: fresh.invitations, keys: fresh.keys, replaced: {} });
}

export type ReasonCase = {
  reason: string;
  kind: "definite" | "temporary" | "address" | "ask";
  // Changes what GitHub answers. `address` and `ask` come from the folder and remote.json instead: see `setup`.
  gh(gh: GateGh): void;
  setup?: "two-origins" | "ask-owner";
};

// The 16 reasons of the design (4.1), each with one way to get it.
export const REASON_CASES: readonly ReasonCase[] = [
  { reason: "not-owner", kind: "definite", gh: (g) => void (g.repo.owner = { id: OTHER, type: "User", login: "other" }) },
  { reason: "org", kind: "definite", gh: (g) => void (g.repo.owner = { id: OTHER, type: "Organization", login: "corp" }) },
  { reason: "public", kind: "definite", gh: (g) => void Object.assign(g.repo, { private: false, visibility: "public" }) },
  { reason: "fork", kind: "definite", gh: (g) => void (g.repo.fork = true) },
  { reason: "shared", kind: "definite", gh: (g) => void (g.collaborators = [ME, OTHER]) },
  { reason: "invited", kind: "definite", gh: (g) => void (g.invitations = [31]) },
  { reason: "deploy-key", kind: "definite", gh: (g) => void (g.keys = [41]) },
  { reason: "moved", kind: "definite", gh: (g) => void (g.repo.full_name = "me/renamed") },
  { reason: "account-changed", kind: "definite", gh: (g) => void (g.user = { ...g.user, id: OTHER, login: "other" }) },
  { reason: "address", kind: "address", gh: () => {}, setup: "two-origins" },
  { reason: "ask", kind: "ask", gh: () => {}, setup: "ask-owner" },
  { reason: "no-gh", kind: "temporary", gh: (g) => failAll(g, NO_GH) },
  { reason: "signed-out", kind: "temporary", gh: (g) => failAll(g, SIGNED_OUT) },
  { reason: "offline", kind: "temporary", gh: (g) => failAll(g, NO_NETWORK) },
  { reason: "no-access", kind: "temporary", gh: (g) => void (g.replaced = { repo: httpError(404, "Not Found"), collaborators: httpError(404, "Not Found"), invitations: httpError(404, "Not Found"), keys: httpError(404, "Not Found") }) },
  { reason: "bad-answer", kind: "temporary", gh: (g) => void (g.replaced = { repo: { code: 0, stdout: "", stderr: "" } }) },
];
