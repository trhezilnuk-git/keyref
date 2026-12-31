// The initial key check (D135, D137): this device asks now and then to type the initial key that was written down, so a lost
// one is found while every device still works. The rules and the state file. The state stays on this device (never synced)
// and holds times and two kinds of place only: never the key, a part of it or a hash of it. A state that cannot be trusted
// (damaged, set ahead of the clock, a due date pushed too far) counts as due now; it never keeps the vault from opening.
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { KeyrefError } from "./errors";
import { atomicWrite } from "./platform";

export const DAY_MS = 86_400_000;
const NEW_VAULT_MS = 7 * DAY_MS;
const UPGRADE_MS = 7 * DAY_MS;
export const PERIOD_MS = 90 * DAY_MS; // after a device joined with the key, and after every passed check
export const GRACE_MS = 14 * DAY_MS; // due → overdue
const SNOOZE_MS = DAY_MS;
const MAX_FILE_BYTES = 4096;

export const PLACE_KINDS = ["paper", "password-manager", "safe", "trusted-person", "other"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];
export type PlacePair = readonly [PlaceKind, PlaceKind];
export type KeyCheckStage = "ok" | "due" | "overdue";
export type KeyCheckStart = "new" | "joined" | "upgrade";

export type KeyCheckState = {
  format: 1;
  createdAt: string; // when this device's checks began: the setup, or the first run of a version that knows them
  dueAt: string;
  lastCheckAt: string | null;
  snoozedAt: string | null;
  places: PlacePair | null;
};

export type KeyCheckView = {
  stage: KeyCheckStage;
  dueAt: string;
  overdueAt: string;
  snoozedUntil: string | null; // set while a day put off is running: the screen does not open the check by itself
  lastCheckAt: string | null;
  places: PlacePair | null;
};

const placeSchema = z.enum(PLACE_KINDS);
const pairSchema = z.tuple([placeSchema, placeSchema]).refine(([a, b]) => a !== b);
const time = z.string().refine((s) => Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s);
const stateSchema = z.strictObject({
  format: z.literal(1),
  createdAt: time,
  dueAt: time,
  lastCheckAt: time.nullable(),
  snoozedAt: time.nullable(),
  places: pairSchema.nullable(),
});

export const isPlacePair = (value: unknown): value is PlacePair => pairSchema.safeParse(value).success;
export const keyCheckPath = (home: string): string => join(home, "keycheck.json");
const iso = (ms: number): string => new Date(ms).toISOString();
const ms = (s: string): number => Date.parse(s);

export function startState(start: KeyCheckStart, now: number, places: PlacePair | null): KeyCheckState {
  const wait = start === "new" ? NEW_VAULT_MS : start === "joined" ? PERIOD_MS : UPGRADE_MS;
  return { format: 1, createdAt: iso(now), dueAt: iso(now + wait), lastCheckAt: null, snoozedAt: null, places };
}

export function passedState(state: KeyCheckState, now: number): KeyCheckState {
  return { ...state, dueAt: iso(now + PERIOD_MS), lastCheckAt: iso(now), snoozedAt: null };
}

export function snoozedState(state: KeyCheckState, now: number): KeyCheckState {
  if (viewOf(state, now).stage !== "due") throw new KeyrefError("conflict", "the check can be put off only while it is due, not after");
  return { ...state, snoozedAt: iso(now) };
}

export function viewOf(state: KeyCheckState, now: number): KeyCheckView {
  const due = ms(state.dueAt);
  const overdue = due + GRACE_MS;
  const stage: KeyCheckStage = now < due ? "ok" : now < overdue ? "due" : "overdue";
  const until = state.snoozedAt === null ? null : Math.min(ms(state.snoozedAt) + SNOOZE_MS, overdue);
  const snoozed = stage === "due" && until !== null && ms(state.snoozedAt ?? "") >= due && now < until;
  return { stage, dueAt: state.dueAt, overdueAt: iso(overdue), snoozedUntil: snoozed ? iso(until) : null, lastCheckAt: state.lastCheckAt, places: state.places };
}

// Times ahead of the clock (it went back, or the file was edited) and a due date beyond one period after the last check or
// the start (K2: pushing it far ahead would turn the check off) make the state untrustworthy.
function trustworthy(state: KeyCheckState, now: number): boolean {
  const past = [state.createdAt, state.lastCheckAt, state.snoozedAt].every((t) => t === null || ms(t) <= now);
  return past && ms(state.dueAt) <= ms(state.lastCheckAt ?? state.createdAt) + PERIOD_MS;
}

async function readRaw(home: string): Promise<string | null | "broken"> {
  try {
    const st = await fsp.lstat(keyCheckPath(home));
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return "broken";
    return await fsp.readFile(keyCheckPath(home), "utf8");
  } catch (err) {
    return (err as { code?: string }).code === "ENOENT" ? null : "broken";
  }
}

function parse(raw: string): { state: KeyCheckState | null; places: PlacePair | null } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { state: null, places: null };
  }
  const parsed = stateSchema.safeParse(json);
  if (parsed.success) return { state: parsed.data, places: parsed.data.places };
  const places = (json as { places?: unknown } | null)?.places;
  return { state: null, places: isPlacePair(places) ? places : null };
}

// changed: the state was made or repaired here and should be written. Missing means a device set up before this version.
export async function loadKeyCheck(home: string, now: number): Promise<{ state: KeyCheckState; changed: boolean }> {
  const raw = await readRaw(home);
  if (raw === null) return { state: startState("upgrade", now, null), changed: true };
  const { state, places } = raw === "broken" ? { state: null, places: null } : parse(raw);
  if (state !== null && trustworthy(state, now)) return { state, changed: false };
  return { state: { format: 1, createdAt: iso(now), dueAt: iso(now), lastCheckAt: null, snoozedAt: null, places: state?.places ?? places }, changed: true };
}

export async function writeKeyCheck(home: string, state: KeyCheckState): Promise<void> {
  await atomicWrite(keyCheckPath(home), JSON.stringify(state));
}
