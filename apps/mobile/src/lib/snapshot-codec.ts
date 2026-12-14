// Pure snapshot codec for cold-start hydration (DESIGN 13, 17.2): keeps only the non-secret view
// state needed to render immediately while reconnecting, bounded in size so startup stays instant.
import type { NeedsYouState } from '@quokka/client-core';

const SNAPSHOT_VERSION = 1;
const MAX_MESSAGES = 50;
const MAX_TASKS = 50;

export interface CachedSnapshot {
  v: number;
  savedAt: number;
  state: Partial<NeedsYouState>;
}

/** Trim transient fields (streaming drafts, settled cards) and cap list lengths before saving. */
export function serializeSnapshot(state: NeedsYouState, now = Date.now()): string | undefined {
  if (state.items === undefined) return undefined;
  const trimmed: Partial<NeedsYouState> = {
    items: state.items,
    approvals: state.approvals,
    settled: {},
    tasks: state.tasks.slice(0, MAX_TASKS),
    ...(state.assistant
      ? {
          assistant: {
            replying: false,
            draft: '',
            messages: state.assistant.messages.slice(-MAX_MESSAGES),
            ...(state.assistant.runtime === undefined ? {} : { runtime: state.assistant.runtime }),
          },
        }
      : {}),
    ...(state.routines === undefined ? {} : { routines: state.routines }),
    ...(state.settings === undefined ? {} : { settings: state.settings }),
  };
  const payload: CachedSnapshot = { v: SNAPSHOT_VERSION, savedAt: now, state: trimmed };
  return JSON.stringify(payload);
}

/** Parse a previously saved snapshot; returns undefined if corrupted or from another version. */
export function parseSnapshot(
  raw: string | undefined,
): { state: Partial<NeedsYouState>; savedAt: number | undefined } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedSnapshot>;
    if (parsed.v !== SNAPSHOT_VERSION || !parsed.state || typeof parsed.state !== 'object')
      return undefined;
    if (!Array.isArray(parsed.state.items)) return undefined;
    return {
      state: parsed.state,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : undefined,
    };
  } catch {
    return undefined;
  }
}
