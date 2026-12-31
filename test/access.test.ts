import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canUse, findProject, grant, hashToken, issueToken, revoke } from "../src/access";
import { makeRef } from "../src/protocol";
import type { Project } from "../src/types";

const REF_A = makeRef("openai", "main");
const REF_B = makeRef("github", "ci");

function projectWith(token: string, over: Partial<Project> = {}): Project {
  return { id: crypto.randomUUID(), name: "p", root: "/tmp/p", tokenHash: hashToken(token), grants: [], ...over };
}

describe("issueToken / hashToken", () => {
  test("token is krt_ + base64url of 32 bytes and hash is sha256 hex", () => {
    const { token, tokenHash } = issueToken();
    expect(token).toMatch(/^krt_[A-Za-z0-9_-]{43}$/);
    expect(tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(hashToken(token)).toBe(tokenHash);
  });
  test("tokens are unique", () => {
    expect(issueToken().token).not.toBe(issueToken().token);
  });
});

describe("findProject", () => {
  test("finds the project whose hash matches", () => {
    const a = issueToken();
    const b = issueToken();
    const pa = projectWith(a.token);
    const pb = projectWith(b.token);
    expect(findProject([pa, pb], b.token)).toBe(pb);
    expect(findProject([pa, pb], a.token)).toBe(pa);
  });
  test("returns null for an unknown or revoked token", () => {
    const a = issueToken();
    const pa = projectWith(a.token);
    expect(findProject([pa], issueToken().token)).toBeNull();
    expect(findProject(revoke([pa], pa.id), a.token)).toBeNull();
  });
  test("returns null for malformed input without throwing", () => {
    const pa = projectWith(issueToken().token);
    expect(findProject([pa], "")).toBeNull();
    expect(findProject([pa], "x".repeat(5000))).toBeNull();
    expect(findProject([], "krt_abc")).toBeNull();
  });
  test("does not accept the stored hash as a token", () => {
    const { token, tokenHash } = issueToken();
    expect(findProject([projectWith(token)], tokenHash)).toBeNull();
  });
});

describe("grant / canUse / revoke", () => {
  test("grant returns a new project and leaves the original untouched", () => {
    const original = projectWith(issueToken().token);
    const frozen = Object.freeze({ ...original, grants: Object.freeze([...original.grants]) });
    const next = grant(frozen, REF_A);
    expect(next).not.toBe(frozen);
    expect(frozen.grants).toEqual([]);
    expect(next.grants).toEqual([REF_A]);
    expect(next.id).toBe(frozen.id);
  });
  test("grant is idempotent", () => {
    const p = grant(grant(projectWith(issueToken().token), REF_A), REF_A);
    expect(p.grants).toEqual([REF_A]);
  });
  test("canUse is true only for granted refs", () => {
    const p = grant(projectWith(issueToken().token), REF_A);
    expect(canUse(p, REF_A)).toBe(true);
    expect(canUse(p, REF_B)).toBe(false);
  });
  test("revoke removes only the named project and does not mutate the input list", () => {
    const p1 = projectWith(issueToken().token);
    const p2 = projectWith(issueToken().token);
    const list = Object.freeze([p1, p2]);
    const next = revoke(list, p1.id);
    expect(next).toEqual([p2]);
    expect(list.length).toBe(2);
    expect(revoke(list, "missing")).toEqual([p1, p2]);
  });
  test("a project created again with the same name and root does not inherit grants", () => {
    const first = grant(projectWith(issueToken().token, { name: "same", root: "/r" }), REF_A);
    const second = projectWith(issueToken().token, { name: "same", root: "/r" });
    expect(second.id).not.toBe(first.id);
    expect(canUse(second, REF_A)).toBe(false);
  });
});

describe("findProject token size limit", () => {
  test("a token over 256 characters is refused even when its hash belongs to a project", () => {
    const long = `krt_${"A".repeat(300)}`;
    expect(findProject([projectWith(long)], long)).toBeNull();
    const edge = `krt_${"A".repeat(252)}`; // exactly 256 characters still works
    expect(findProject([projectWith(edge)], edge)).not.toBeNull();
  });
});
