// Conversation live-reply brand indicator and settled failure notices (DESIGN 1, 2, 4, 8, 9, 11).
// Routine tool calls are hidden from settled conversation turns; only failed steps remain visible
// so tool failures are never silently swallowed. While the assistant is actively replying, a
// calm eating-leaf Quokka mark signals live work and gently reveals a tool-agnostic phase label
// and elapsed seconds once a turn takes longer than ~2.5s.
import {
  formatActivityDuration,
  summarizeActivity,
  type LiveReplyPhase,
} from '@quokka/client-core';
import type { ChatActivity, ChatActivityTarget } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowUpRight, CaretDown, XCircle } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { taskPath } from '../lib/router.ts';
import { useShell } from '../lib/shell-context.ts';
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
}: {
  phase: LiveReplyPhase;
  since: string | number | undefined;
  delayMs?: number;
}) {
  const showLabel = useDelayedBusy(true, delayMs);
  const elapsedSince = since ?? phase.startedAt;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="inline-flex min-h-8 items-center gap-3"
    >
      <QuokkaEatingMark size={28} />
      {showLabel ? (
        <span className="qk-enter inline-flex items-center gap-2 text-secondary text-text-secondary">
          <span className="qk-breath-label">{phase.label}</span>
          <LiveElapsed since={elapsedSince} thresholdSec={3} prefix="· " />
        </span>
      ) : (
        <span className="sr-only">{phase.label}</span>
      )}
    </div>
  );
}

function TargetLink({ target }: { target: ChatActivityTarget }) {
  const { openTaskPanel } = useShell();
  if (target.kind === 'task' && target.id) {
    const id = target.id;
    return (
      <a
        href={taskPath(id)}
        onClick={(event) => {
          event.stopPropagation();
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          openTaskPanel(id, 'chat');
        }}
        className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-mark px-2 text-secondary font-medium text-accent transition-colors hover:bg-accent-soft"
      >
        {t('assistant.activity.openTask')}
        <ArrowUpRight aria-hidden size={16} className="shrink-0" />
      </a>
    );
  }
  if (target.kind === 'url' && target.url) {
    return (
      <a
        href={target.url}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => event.stopPropagation()}
        className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-mark px-2 text-secondary font-medium text-accent transition-colors hover:bg-accent-soft"
      >
        {t('assistant.activity.openLink')}
        <ArrowUpRight aria-hidden size={16} className="shrink-0" />
      </a>
    );
  }
  return null;
}

function StepDetailBlock({ detail }: { detail: string }) {
  return (
    <div
      tabIndex={0}
      className="ml-6 min-w-0 max-h-60 overflow-auto rounded-mark bg-surface-sunken px-3 py-2 text-secondary whitespace-pre-wrap [overflow-wrap:anywhere] text-status-failed"
    >
      {detail}
    </div>
  );
}

function FailedStepRow({ step }: { step: ChatActivity }) {
  const [open, setOpen] = useState(true);
  const time = formatActivityDuration(step.durationMs);

  return (
    <li className="flex flex-col gap-1">
      <div className="flex min-h-8 min-w-0 items-center gap-2 text-secondary">
        {step.detail ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-row py-1 text-left transition-colors hover:text-text-primary"
          >
            <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
            <span className={`min-w-0 ${open ? 'break-words' : 'truncate'} text-status-failed`}>
              {step.label}
            </span>
            {step.note && (
              <span
                title={step.note}
                className="max-w-36 shrink-0 truncate text-text-muted tabular-nums"
              >
                · {step.note}
              </span>
            )}
            {time && (
              <span className="shrink-0 font-mono text-text-muted tabular-nums">· {time}</span>
            )}
            <CaretDown
              aria-hidden
              size={16}
              className={
                'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                (open ? 'rotate-180' : '')
              }
            />
          </button>
        ) : (
          <div className="inline-flex min-h-8 min-w-0 max-w-full items-center gap-2 py-1">
            <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
            <span className="min-w-0 truncate text-status-failed" title={step.label}>
              {step.label}
            </span>
            {step.note && (
              <span
                title={step.note}
                className="max-w-36 shrink-0 truncate text-text-muted tabular-nums"
              >
                · {step.note}
              </span>
            )}
            {time && (
              <span className="shrink-0 font-mono text-text-muted tabular-nums">· {time}</span>
            )}
          </div>
        )}
        {step.target && <TargetLink target={step.target} />}
      </div>
      {step.detail && open && <StepDetailBlock detail={step.detail} />}
    </li>
  );
}

/**
 * Quiet, borderless failure notice for settled assistant turns (DESIGN 1, 4, 8).
 * Only failed steps are rendered; routine completed or waiting steps are never displayed here.
 */
export function ChatActivityGroup({
  activities,
  trailing,
}: {
  activities: ChatActivity[];
  /** Optional inline action beside the header. */
  trailing?: ReactNode;
}) {
  const failedActivities = activities.filter((step) => step.status === 'failed');
  const summary = summarizeActivity(failedActivities);
  const [open, setOpen] = useState(() => summary?.total === 1);

  if (!summary) return null;

  const totalTime = formatActivityDuration(summary.totalDurationMs);

  if (summary.total === 1) {
    const only = failedActivities[0]!;
    const headline = t('assistant.activity.failedSingle', { label: only.label });

    return (
      <div className="-mb-1 flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          {only.detail ? (
            <button
              type="button"
              aria-expanded={open}
              aria-label={
                open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')
              }
              onClick={() => setOpen((v) => !v)}
              className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-row text-left text-secondary text-status-failed transition-colors hover:text-text-secondary"
            >
              <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
              <span className="min-w-0 truncate">{headline}</span>
              {only.note && (
                <span
                  title={only.note}
                  className="max-w-36 shrink-0 truncate text-text-muted tabular-nums"
                >
                  · {only.note}
                </span>
              )}
              {totalTime && (
                <span className="shrink-0 font-mono text-text-muted tabular-nums">
                  · {totalTime}
                </span>
              )}
              <CaretDown
                aria-hidden
                size={16}
                className={
                  'shrink-0 transition-transform motion-reduce:transition-none ' +
                  (open ? 'rotate-180' : '')
                }
              />
            </button>
          ) : (
            <div
              className="inline-flex min-h-11 max-w-full items-center gap-2 text-secondary text-status-failed"
              title={headline}
            >
              <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
              <span className="min-w-0 truncate">{headline}</span>
              {only.note && (
                <span
                  title={only.note}
                  className="max-w-36 shrink-0 truncate text-text-muted tabular-nums"
                >
                  · {only.note}
                </span>
              )}
              {totalTime && (
                <span className="shrink-0 font-mono text-text-muted tabular-nums">
                  · {totalTime}
                </span>
              )}
            </div>
          )}
          {only.target && <TargetLink target={only.target} />}
          {trailing}
        </div>
        {only.detail && open && <StepDetailBlock detail={only.detail} />}
      </div>
    );
  }

  const headerText = t('assistant.activity.failedSummary', {
    total: summary.total,
    failed: summary.failedCount,
    label: summary.highlight.label,
  });

  return (
    <div className="-mb-1 flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-row text-left text-secondary text-status-failed transition-colors hover:text-text-secondary"
        >
          <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
          <span className="min-w-0 truncate">{headerText}</span>
          {totalTime && <span className="shrink-0 text-text-muted">· {totalTime}</span>}
          <CaretDown
            aria-hidden
            size={16}
            className={
              'shrink-0 transition-transform motion-reduce:transition-none ' +
              (open ? 'rotate-180' : '')
            }
          />
        </button>
        {trailing}
      </div>
      {open && (
        <ul className="mb-2 ml-2 flex flex-col gap-1 border-l border-line pl-4">
          {failedActivities.map((step, i) => (
            <FailedStepRow key={`${step.tool}-${i}`} step={step} />
          ))}
        </ul>
      )}
    </div>
  );
}
