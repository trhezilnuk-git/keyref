// The five questions to GitHub about the repository of the data, and what their answers mean (design 5.2).
// Pure but for the calls of gh: nothing here is saved, and only `definite` refusals may stop the sending for good.
import { z } from "zod";
import type { GhRunner, ToolResult } from "./git-tools";
import { DEFINITE_REASONS, REPO_RE, type Definite } from "./state-files";

export { DEFINITE_REASONS, type Definite };
// Reasons that may pass by themselves. `git-blocked`: gh gets through and git does not (a proxy only gh knows).
export type Temporary = "no-gh" | "signed-out" | "offline" | "no-access" | "bad-answer" | "git-blocked";
export type GateReason = Definite | Temporary | "address" | "ask";

export const isDefinite = (reason: GateReason): reason is Definite => (DEFINITE_REASONS as readonly string[]).includes(reason);

const id = z.number().int().positive();
const userAnswer = z.object({ id, login: z.string().min(1), type: z.string() });
const repoAnswer = z.object({
  id,
  full_name: z.string().regex(REPO_RE),
  private: z.boolean(),
  visibility: z.string(),
  fork: z.boolean(),
  owner_id: id,
  owner_type: z.string(),
  admin: z.boolean(),
});
const listAnswer = z.array(id);

type Answer<T> = { ok: true; value: T } | { ok: false; reason: Temporary };
type Answers = {
  user: Answer<z.infer<typeof userAnswer>>;
  repo: Answer<z.infer<typeof repoAnswer>>;
  collaborators: Answer<number[]>;
  invitations: Answer<number[]>;
  keys: Answer<number[]>;
};

// Only these fields leave gh: an answer of GitHub also has an email address and may have a token in it.
const USER_FILTER = "{id, login, type}";
const REPO_FILTER = "{id, full_name, private, visibility, fork, owner_id: .owner.id, owner_type: .owner.type, admin: .permissions.admin}";
const IDS_FILTER = "[.[].id]";

const GH_NOT_FOUND = 127;
const GH_SIGNED_OUT = 4;

function failureOf(r: ToolResult): Temporary {
  if (r.code === GH_NOT_FOUND) return "no-gh";
  if (r.code === GH_SIGNED_OUT || /gh auth login|not logged in/i.test(r.stderr)) return "signed-out";
  const status = Number(/\(HTTP (\d{3})\)/.exec(r.stderr)?.[1] ?? 0);
  if (status === 401) return "signed-out";
  if (status === 404) return "no-access";
  if (status === 403) return /rate limit/i.test(r.stderr) ? "offline" : "no-access";
  return "offline"; // 429, 5xx, the time limit, no network
}

async function ask<T>(gh: GhRunner, path: string, filter: string, shape: z.ZodType<T>): Promise<Answer<T>> {
  const r = await gh(["api", "--hostname", "github.com", path, "--jq", filter]);
  if (r.code !== 0) return { ok: false, reason: failureOf(r) };
  try {
    const parsed = shape.safeParse(JSON.parse(r.stdout));
    if (parsed.success) return { ok: true, value: parsed.data };
  } catch {
    // no JSON: the same as a wrong shape
  }
  return { ok: false, reason: "bad-answer" };
}

// All at once: five answers in the time of the slowest one. `repo` has passed REPO_RE, so it is safe in a path.
export async function askGitHub(gh: GhRunner, repo: string): Promise<Answers> {
  const base = `repos/${repo}`;
  const [user, about, collaborators, invitations, keys] = await Promise.all([
    ask(gh, "user", USER_FILTER, userAnswer),
    ask(gh, base, REPO_FILTER, repoAnswer),
    ask(gh, `${base}/collaborators?affiliation=all&per_page=100`, IDS_FILTER, listAnswer),
    ask(gh, `${base}/invitations?per_page=100`, IDS_FILTER, listAnswer),
    ask(gh, `${base}/keys?per_page=100`, IDS_FILTER, listAnswer),
  ]);
  return { user, repo: about, collaborators, invitations, keys };
}

// What was confirmed before. ownerId null: nobody yet (a data folder of an older version that is being taken over).
export type Expected = { repo: string; ownerId: number | null; repoId: number | null; askOwner: boolean };
export type Verdict =
  | { ok: true; repo: string; account: string; ownerId: number; repoId: number }
  | { ok: false; reason: GateReason; account: string | null; askOwner: boolean }; // askOwner: from now on a person must say who owns it

// A whole answer that breaks a rule decides, even when other answers are missing. The order is the design's.
function refusalOf(a: Answers, expected: Expected): Definite | null {
  const me = a.user.ok ? a.user.value.id : null;
  if (me !== null && expected.ownerId !== null && me !== expected.ownerId) return "account-changed";
  if (a.repo.ok) {
    const repo = a.repo.value;
    const owner = expected.ownerId ?? me;
    if (repo.owner_type !== "User") return "org";
    if (owner !== null && repo.owner_id !== owner) return "not-owner";
    if (repo.full_name.toLowerCase() !== expected.repo.toLowerCase() || (expected.repoId !== null && repo.id !== expected.repoId)) return "moved";
    if (!repo.private || repo.visibility !== "private") return "public";
    if (repo.fork) return "fork";
  }
  if (a.collaborators.ok) {
    const others = a.collaborators.value.filter((one) => one !== me);
    if (others.length > (me === null ? 1 : 0)) return "shared"; // without knowing who I am, one of them may be me
  }
  if (a.invitations.ok && a.invitations.value.length > 0) return "invited";
  if (a.keys.ok && a.keys.value.length > 0) return "deploy-key";
  return null;
}

export function judge(a: Answers, expected: Expected): Verdict {
  const account = a.user.ok ? a.user.value.login : null;
  const refused = refusalOf(a, expected);
  const takingOver = expected.ownerId === null;
  if (refused !== null) return { ok: false, reason: refused, account, askOwner: takingOver };
  const wait = (reason: GateReason, askOwner = false): Verdict => ({ ok: false, reason, account, askOwner });
  if (!a.user.ok) return wait(a.user.reason === "no-access" ? "offline" : a.user.reason); // nothing to have access to: GitHub is in trouble
  // Signed in and still not allowed to see it: the next account that passes may be another one, so a person is asked then.
  if (!a.repo.ok) return wait(a.repo.reason, takingOver && a.repo.reason === "no-access");
  if (!a.repo.value.admin) return wait("no-access"); // the lists below are only whole for an administrator
  for (const list of [a.collaborators, a.invitations, a.keys]) if (!list.ok) return wait(list.reason);
  if (a.collaborators.ok && a.collaborators.value.length === 0) return wait("bad-answer"); // the owner is always in it
  if (takingOver && expected.askOwner) return wait("ask");
  return { ok: true, repo: a.repo.value.full_name, account: a.user.value.login, ownerId: a.user.value.id, repoId: a.repo.value.id };
}
