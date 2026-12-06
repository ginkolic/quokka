// Per-device seen timestamps for mobile Today's "你上次离开之后" section (Today redesign §6.1).
// Persisted in the app's documents directory alongside appearance preferences.
import type { SinceLeftSeenState } from '@quokka/client-core';
import { File, Paths } from 'expo-file-system';

const SINCE_LEFT_FILE = 'quokka-since-left-v1.json';

let state: SinceLeftSeenState = {};
let loadPromise: Promise<SinceLeftSeenState> | undefined;

function seenFile(): File {
  return new File(Paths.document, SINCE_LEFT_FILE);
}

function parseTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function maxTimestamp(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function mergeSeen(a: SinceLeftSeenState, b: SinceLeftSeenState): SinceLeftSeenState {
  const today = maxTimestamp(a.today, b.today);
  const chat = maxTimestamp(a.chat, b.chat);
  const routines = maxTimestamp(a.routines, b.routines);
  return {
    ...(today !== undefined ? { today } : {}),
    ...(chat !== undefined ? { chat } : {}),
    ...(routines !== undefined ? { routines } : {}),
  };
}

function saveSeen(next: SinceLeftSeenState): void {
  try {
    seenFile().write(JSON.stringify(next));
  } catch {
    // Non-fatal: seen state still applies for the current session.
  }
}

/** Load persisted per-device seen cutoffs once and merge with any in-session updates. */
export function loadMobileSinceLeftSeen(): Promise<SinceLeftSeenState> {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const file = seenFile();
      if (!file.exists) return state;
      const raw = JSON.parse(await file.text()) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
      const record = raw as Record<string, unknown>;
      const today = parseTimestamp(record.today);
      const chat = parseTimestamp(record.chat);
      const routines = parseTimestamp(record.routines);
      const persisted: SinceLeftSeenState = {
        ...(today !== undefined ? { today } : {}),
        ...(chat !== undefined ? { chat } : {}),
        ...(routines !== undefined ? { routines } : {}),
      };
      state = mergeSeen(persisted, state);
      return state;
    } catch {
      return state;
    }
  })();
  return loadPromise;
}

/** Read current in-memory per-device seen cutoffs synchronously. */
export function getMobileSinceLeftSeen(): SinceLeftSeenState {
  return state;
}

function advanceField(
  field: keyof SinceLeftSeenState,
  latestVisibleMs?: number,
  now = Date.now(),
): void {
  const candidate =
    latestVisibleMs !== undefined && Number.isFinite(latestVisibleMs)
      ? Math.max(now, latestVisibleMs)
      : now;
  if (!Number.isFinite(candidate) || candidate <= 0) return;
  const prev = state[field];
  if (prev !== undefined && candidate <= prev) return;
  state = { ...state, [field]: candidate };
  saveSeen(state);
}

/** Record that the user left Today after seeing entries up to `latestVisibleMs`. */
export function markMobileTodaySeen(latestVisibleMs?: number, now = Date.now()): void {
  advanceField('today', latestVisibleMs, now);
}

/** Record that the user viewed Chat up to `latestVisibleMs` (completed assistant replies). */
export function markMobileChatSeen(latestVisibleMs?: number, now = Date.now()): void {
  advanceField('chat', latestVisibleMs, now);
}

/** Record that the user viewed Routines up to `latestVisibleMs`. */
export function markMobileRoutinesSeen(latestVisibleMs?: number, now = Date.now()): void {
  advanceField('routines', latestVisibleMs, now);
}
