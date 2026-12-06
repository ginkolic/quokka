// Per-device seen timestamps for Today's "你上次离开之后" section (Today redesign §6.1).
// Stored in localStorage so seen state survives reloads and never requires daemon round-trips.
import type { SinceLeftSeenState } from '@quokka/client-core';

export const TODAY_LAST_SEEN_KEY = 'quokka:today-last-seen';
export const CHAT_LAST_SEEN_KEY = 'quokka:chat-last-seen';
export const ROUTINES_LAST_SEEN_KEY = 'quokka:routines-last-seen';

function readTimestamp(key: string): number | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function advanceTimestamp(key: string, candidateMs: number): number | undefined {
  if (typeof window === 'undefined' || !Number.isFinite(candidateMs) || candidateMs <= 0) {
    return undefined;
  }
  const prev = readTimestamp(key);
  const next = prev !== undefined ? Math.max(prev, candidateMs) : candidateMs;
  if (prev !== undefined && next === prev) return prev;
  try {
    window.localStorage.setItem(key, String(next));
  } catch {
    // Storage may be unavailable in private browsing or restricted contexts.
  }
  return next;
}

/** Read current per-device Today / Chat / Routines seen cutoffs. */
export function readSinceLeftSeen(): SinceLeftSeenState {
  const today = readTimestamp(TODAY_LAST_SEEN_KEY);
  const chat = readTimestamp(CHAT_LAST_SEEN_KEY);
  const routines = readTimestamp(ROUTINES_LAST_SEEN_KEY);
  return {
    ...(today !== undefined ? { today } : {}),
    ...(chat !== undefined ? { chat } : {}),
    ...(routines !== undefined ? { routines } : {}),
  };
}

/** Record that the user left Today after seeing entries up to `latestVisibleMs`. */
export function markTodaySeen(latestVisibleMs?: number, now = Date.now()): void {
  const candidate =
    latestVisibleMs !== undefined && Number.isFinite(latestVisibleMs)
      ? Math.max(now, latestVisibleMs)
      : now;
  advanceTimestamp(TODAY_LAST_SEEN_KEY, candidate);
}

/** Record that the user viewed Chat up to `latestVisibleMs` (completed assistant replies). */
export function markChatSeen(latestVisibleMs?: number, now = Date.now()): void {
  const candidate =
    latestVisibleMs !== undefined && Number.isFinite(latestVisibleMs)
      ? Math.max(now, latestVisibleMs)
      : now;
  advanceTimestamp(CHAT_LAST_SEEN_KEY, candidate);
}

/** Record that the user viewed Routines up to `latestVisibleMs`. */
export function markRoutinesSeen(latestVisibleMs?: number, now = Date.now()): void {
  const candidate =
    latestVisibleMs !== undefined && Number.isFinite(latestVisibleMs)
      ? Math.max(now, latestVisibleMs)
      : now;
  advanceTimestamp(ROUTINES_LAST_SEEN_KEY, candidate);
}
