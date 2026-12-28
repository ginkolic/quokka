// Conversation live-reply brand indicator (DESIGN 1, 2, 4, 8, 9, 11).
// All tool calls—both routine and failed—stay out of settled conversation turns so transient
// exploratory errors never clutter replies. While the assistant is actively replying, a calm
// eating-leaf Quokka mark signals live work and gently reveals a tool-agnostic phase label,
// elapsed seconds once a turn takes longer than ~2.5s, and an optional collapsed 1-line live tool
// disclosure when tools are running so users can inspect live progress in place without clutter.
import { formatActivityDuration, type LiveReplyPhase } from '@quokka/client-core';
import type { ChatActivity } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretRight, Check, XCircle } from '@phosphor-icons/react';
import { useId, useState, type ReactNode } from 'react';
import { QuokkaEatingMark } from './brand-mark.tsx';
import { LiveElapsed, useDelayedBusy, WorkingRing } from './ui.tsx';

const LIVE_TOOLS_MAX = 8;

/**
 * Brand live-reply indicator for the main conversation (DESIGN 4, 9, 11).
 * Shows the animated eating-leaf Quokka mark immediately; after ~2.5s of waiting,
 * gently reveals a calm, tool-agnostic phase label and elapsed seconds.
 * When live tool `activities` are present, offers a collapsed 1-line disclosure button so
 * users can peek at in-flight tools without leaving the stream; disappears when the turn settles.
 */
export function ConversationLiveIndicator({
  phase,
  since,
  delayMs = 2500,
  step,
  activities,
  defaultOpen = false,
}: {
  phase: LiveReplyPhase;
  since: string | number | undefined;
  delayMs?: number;
  /** What a task is doing right now, as the hub says it; a conversation reply has none. */
  step?: string | undefined;
  /** In-flight main-assistant tool calls for optional collapsed live inspection. */
  activities?: readonly ChatActivity[] | undefined;
  /** Initial disclosure state (collapsed by default so resting streams stay calm). */
  defaultOpen?: boolean;
}) {
  const showLabel = useDelayedBusy(true, delayMs);
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();
  const elapsedSince = since ?? phase.startedAt;
  const visibleActivities =
    activities && activities.length > 0 ? activities.slice(-LIVE_TOOLS_MAX) : [];
  const runningTool = visibleActivities.findLast((act) => act.status === 'running');
  const summaryText = runningTool
    ? t('assistant.liveToolsCurrent', {
        label: runningTool.label,
        count: activities?.length ?? visibleActivities.length,
      })
    : t('assistant.liveToolsSummary', {
        count: activities?.length ?? visibleActivities.length,
      });

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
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

      {visibleActivities.length > 0 && (
        <div className="ml-10 min-w-0" data-live-tools="">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={t('assistant.liveToolsAria')}
            onClick={() => setOpen((prev) => !prev)}
            className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-1.5 rounded-row px-1 text-caption text-text-muted transition-colors hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent tablet:min-h-8"
          >
            <CaretRight
              aria-hidden
              size={12}
              className={
                'shrink-0 transition-transform motion-reduce:transition-none ' +
                (open ? 'rotate-90' : '')
              }
            />
            <span className="truncate">{summaryText}</span>
          </button>
          {open && (
            <ul
              id={panelId}
              className="mt-1 flex min-w-0 flex-col gap-1 border-l border-line pl-3 text-caption"
            >
              {visibleActivities.map((act, idx) => {
                const durationText =
                  act.durationMs !== undefined ? formatActivityDuration(act.durationMs) : undefined;
                const isRunning = act.status === 'running';
                const isFailed = act.status === 'failed';
                return (
                  <li key={`${act.tool}-${idx}`} className="flex min-w-0 items-center gap-2 py-0.5">
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {isRunning ? (
                        <WorkingRing size="xs" tone="accent" />
                      ) : isFailed ? (
                        <XCircle aria-hidden size={13} className="text-status-failed" />
                      ) : (
                        <Check aria-hidden size={13} className="text-status-done" />
                      )}
                    </span>
                    <span
                      className={
                        'min-w-0 flex-1 truncate ' +
                        (isFailed
                          ? 'text-status-failed'
                          : isRunning
                            ? 'text-text-primary'
                            : 'text-text-secondary')
                      }
                      title={act.note ? `${act.label} · ${act.note}` : act.label}
                    >
                      {act.label}
                      {act.note ? <span className="text-text-muted"> · {act.note}</span> : null}
                    </span>
                    {durationText && (
                      <span className="shrink-0 text-text-muted tabular-nums">{durationText}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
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
