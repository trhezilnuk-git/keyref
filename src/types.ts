export type Secret = {
  ref: string;
  value: string;
  envName: string | null;
  service: string;
  description: string;
  exposed: boolean;
  deleted: boolean;
  createdAt: string;
  updatedAt: string;
  deviceId: string;
  conflicts: readonly { value: string; updatedAt: string; deviceId: string }[];
};

export type RecordFile = {
  header: string;
  nonce: string;
  ciphertext: string;
  tag: string;
};
// header = JSON 문자열 { format: 1, vaultId, id, rev }. 문자열 그대로 AAD로 쓴다

export type Project = {
  id: string;
  name: string;
  root: string | null;
  tokenHash: string;
  grants: readonly string[];
};

export type SyncState = {
  status: "synced" | "pending";
  lastSyncedAt: string | null;
  lastSeenRemote: string | null;
  problem: null | "offline" | "auth" | "public-repo" | "rollback" | "corrupt" | "stuck";
};
