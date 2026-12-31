import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Project, RecordFile, Secret, SyncState } from "../../src/types.ts";

describe("shared types", () => {
  test("matches Secret, RecordFile, Project, and SyncState contracts", () => {
    const now = new Date().toISOString();
    const secret: Secret = {
      ref: "keyref://openai/main?mcp=keyref",
      value: `fake_${randomBytes(12).toString("hex")}`,
      envName: "OPENAI_API_KEY",
      service: "openai",
      description: "test key",
      exposed: true,
      deleted: false,
      createdAt: now,
      updatedAt: now,
      deviceId: "dev-1",
      conflicts: [],
    };
    const recordFile: RecordFile = {
      header: JSON.stringify({ format: 1, vaultId: "v1", id: "abc", rev: 1 }),
      nonce: "nonce",
      ciphertext: "cipher",
      tag: "tag",
    };
    const project: Project = {
      id: "proj-1",
      name: "demo",
      root: null,
      tokenHash: `hash_${randomBytes(8).toString("hex")}`,
      grants: [secret.ref],
    };
    const syncState: SyncState = {
      status: "synced",
      lastSyncedAt: now,
      lastSeenRemote: null,
      problem: null,
    };

    expect(secret.ref).toMatch(/^keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref$/);
    expect(JSON.parse(recordFile.header).format).toBe(1);
    expect(project.grants).toEqual([secret.ref]);
    expect(syncState.status).toBe("synced");
  });
});
