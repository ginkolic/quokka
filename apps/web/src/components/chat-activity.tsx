// Conversation live-reply brand indicator (DESIGN 1, 2, 4, 8, 9, 11).
// All tool calls—both routine and failed—stay out of settled conversation turns so transient
// exploratory errors never clutter replies. While the assistant is actively replying, a calm
// eating-leaf Quokka mark signals live work and gently reveals a tool-agnostic phase label and
// elapsed seconds once a turn takes longer than ~2.5s.
import type { LiveReplyPhase } from '@quokka/client-core';
import type { ChatActivity } from '@quokka/protocol';
import type { ReactNode } from 'react';
import { QuokkaEatingMark } from './brand-mark.tsx';
import { LiveElapsed, useDelayedBusy } from './ui.tsx';

/**
 * Brand live-reply indicator for the main conversation (DESIGN 4, 9, 11).
 * Shows the animated eating-leaf Quokka mark immediately; after ~2.5s of waiting,
 * gently reveals a calm, tool-agnostic phase label and elapsed seconds.
 */
export function ConversationLiveIndicator({
  phase,
  since,
  delayMs = 2500,
  step,
}: {
  phase: LiveReplyPhase;
  since: string | number | undefined;
  delayMs?: number;
  /** What a task is doing right now, as the hub says it; a conversation reply has none. */
  step?: string | undefined;
}) {
  const showLabel = useDelayedBusy(true, delayMs);
  const elapsedSince = since ?? phase.startedAt;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="flex min-h-8 min-w-0 items-center gap-3"
    >
      <QuokkaEatingMark size={28} />
      {showLabel ? (
        <span className="qk-enter flex min-w-0 flex-col">
          <span className="inline-flex items-center gap-2 text-secondary text-text-secondary">
            <span className="qk-breath-label">{phase.label}</span>
            <LiveElapsed since={elapsedSince} thresholdSec={3} prefix="· " />
          </span>
          {step && (
            <span aria-hidden title={step} className="truncate text-caption text-text-muted">
              {step}
            </span>
          )}
        </span>
      ) : (
        <span className="sr-only">{phase.label}</span>
      )}
    </div>
  );
}

/**
 * Settled conversation turns never render inline tool-call groups (routine or failed, DESIGN 1, 4):
 * outcomes, errors, and full records are surfaced by the assistant's reply, turn error recovery,
 * cards, and Audit.
 */
export function ChatActivityGroup(_props: {
  activities: ChatActivity[];
  /** Optional inline action beside the header. */
  trailing?: ReactNode;
}) {
  return null;
}
