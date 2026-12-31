import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Project } from "./types";

const TOKEN_BYTES = 32;
const MAX_TOKEN_CHARS = 256;

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function issueToken(): { token: string; tokenHash: string } {
  const token = `krt_${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  return { token, tokenHash: hashToken(token) };
}

// Compares against every project so the time does not reveal which one matched.
export function findProject(projects: readonly Project[], token: string): Project | null {
  if (token.length === 0 || token.length > MAX_TOKEN_CHARS) return null;
  const wanted = Buffer.from(hashToken(token), "hex");
  let found: Project | null = null;
  for (const project of projects) {
    const have = Buffer.from(project.tokenHash, "hex");
    if (have.length === wanted.length && timingSafeEqual(have, wanted)) found = project;
  }
  return found;
}

export function grant(project: Project, ref: string): Project {
  if (project.grants.includes(ref)) return project;
  return { ...project, grants: [...project.grants, ref] };
}

export function revoke(projects: readonly Project[], projectId: string): readonly Project[] {
  return projects.filter((p) => p.id !== projectId);
}

export function canUse(project: Project, ref: string): boolean {
  return project.grants.includes(ref);
}
