// Routine check reply sentinel parser and follow-up bounds (ARCHITECTURE 5).
// Extracts optional `[STATE: ...]` and `[SETTLED: ...]` lines from check routine replies so
// stateful checks carry concise state forward and auto-stop when their stop condition is met.
import { extractRunSummary } from './store.ts';

export const MAX_ACTIVE_FOLLOWUPS = 10;
export const MAX_FOLLOWUP_HORIZON_DAYS = 7;
export const MAX_FOLLOWUP_HORIZON_MS = MAX_FOLLOWUP_HORIZON_DAYS * 24 * 60 * 60_000;
export const STATE_SUMMARY_MAX = 400;
const SETTLED_REASON_MAX = 240;

export interface ParsedCheckReply {
  /** Clean report body with `[URGENT]`, `[STATE: ...]` and `[SETTLED: ...]` sentinels stripped. */
  text: string;
  /** Compact summary of the observed world state to carry into the next run. */
  stateSummary?: string;
  /** Non-empty when the model declared the check's `stopCondition` is satisfied. */
  settledReason?: string;
  /** True when the check explicitly flagged an urgent finding that should send a system notification. */
  urgent?: boolean;
}

const STATE_LINE_RE = /^\s*\[STATE:\s*(.+?)\]\s*$/i;
const SETTLED_LINE_RE = /^\s*\[SETTLED:\s*(.+?)\]\s*$/i;
const URGENT_LINE_RE = /^\s*\[URGENT\]\s*$/i;
const URGENT_PREFIX_RE = /^\s*\[URGENT\]\s+/i;

/**
 * Extract optional `[URGENT]`, `[STATE: ...]` and `[SETTLED: ...]` sentinels from a check
 * routine's reply, keeping the visible report clean for the user.
 */
export function parseCheckStateReply(raw: string): ParsedCheckReply {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let stateSummary: string | undefined;
  let settledReason: string | undefined;
  let urgent = false;

  for (const line of lines) {
    if (URGENT_LINE_RE.test(line)) {
      urgent = true;
      continue;
    }
    if (kept.length === 0 && URGENT_PREFIX_RE.test(line)) {
      urgent = true;
      const stripped = line.replace(URGENT_PREFIX_RE, '').trim();
      if (stripped) kept.push(stripped);
      continue;
    }
    const stateMatch = line.match(STATE_LINE_RE);
    if (stateMatch && stateMatch[1]) {
      stateSummary = stateMatch[1].trim().slice(0, STATE_SUMMARY_MAX);
      continue;
    }
    const settledMatch = line.match(SETTLED_LINE_RE);
    if (settledMatch && settledMatch[1]) {
      settledReason = settledMatch[1].trim().slice(0, SETTLED_REASON_MAX);
      continue;
    }
    kept.push(line);
  }

  const text = kept.join('\n').trim();
  const fallbackState =
    stateSummary ?? (text ? extractRunSummary(text).slice(0, STATE_SUMMARY_MAX) : undefined);
  return {
    text,
    ...(fallbackState ? { stateSummary: fallbackState } : {}),
    ...(settledReason ? { settledReason } : {}),
    ...(urgent ? { urgent: true } : {}),
  };
}
