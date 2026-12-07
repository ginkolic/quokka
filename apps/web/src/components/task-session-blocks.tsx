// Single-session task timeline blocks (DESIGN 4, 8, 9, 11, 14):
// Unified user turn bubbles (Turn 1 = Turn 2+), collapsible thought blocks, bubble-free streaming
// and settled prose, and quiet conversation-style collapsed tool groups (matching ChatActivityGroup).
import {
  cleanStepTitle,
  compactStepTitle,
  inferTaskStepCategory,
  type TaskSessionBlock,
} from '@quokka/client-core';
import type { Task, TaskStep, TaskStepCategory, TaskTurn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  Brain,
  CaretDown,
  CaretRight,
  Check,
  FileText,
  Globe,
  MagnifyingGlass,
  PencilSimple,
  Plug,
  Terminal,
  XCircle,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useSmoothStream } from '../lib/use-smooth-stream.ts';
import { RichText } from './rich-text.tsx';
import { TaskReplyBlock } from './task-detail-parts.tsx';
import { CollapsibleText, OutsideWorkspaceTag, WorkingRing } from './ui.tsx';

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function originShortLabel(task: Pick<Task, 'origin'>): string | undefined {
  switch (task.origin?.kind) {
    case 'manual':
      return t('task.session.originManual');
    case 'assistant':
      return t('task.session.originFromAssistant');
    case 'needs-you':
      return t('task.session.originFromNeedsYou');
    case 'routine':
      return t('task.session.originFromRoutine');
    default:
      return undefined;
  }
}

/**
 * Unified right-aligned user bubble for every turn (Turn 1 and Turn 2+, DESIGN 4).
 * Turn 1 includes a quiet origin/time caption; resumed turns render as a calm divider.
 */
export function TaskTurnUserBubble({
  task,
  turn,
  isFirst,
  embedded = false,
}: {
  task: Pick<Task, 'origin' | 'repository'>;
  turn: TaskTurn;
  isFirst: boolean;
  embedded?: boolean;
}) {
  if (!isFirst && (turn.resumed || turn.prompt === t('task.step.resumed'))) {
    return (
      <div className="flex items-center justify-center gap-2 py-1 text-caption text-text-muted">
        <span className="h-px flex-1 bg-line" aria-hidden />
        <span>
          {t('task.step.resumed')} · {formatClock(turn.at)}
          {turn.sessionFresh ? ` · ${t('task.turnSessionFresh')}` : ''}
        </span>
        <span className="h-px flex-1 bg-line" aria-hidden />
      </div>
    );
  }

  const captionParts: string[] = [];
  if (isFirst) {
    captionParts.push(originShortLabel(task) ?? t('task.turnYou'));
  } else {
    captionParts.push(t('task.turnYou'));
  }
  const time = formatClock(turn.at);
  if (time) captionParts.push(time);
  if (turn.interruptedPrev) captionParts.push(t('task.turnInterrupted'));
  if (turn.sessionFresh) captionParts.push(t('task.turnSessionFresh'));

  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <span className="inline-flex flex-wrap items-center justify-end gap-1.5 text-caption text-text-muted">
        <span>{captionParts.join(' · ')}</span>
      </span>
      <div
        className={
          'min-w-0 rounded-sheet bg-accent-soft px-4 py-2.5 text-text-primary ' +
          (embedded ? 'max-w-[92%]' : 'max-w-[85%]')
        }
      >
        <CollapsibleText
          text={turn.prompt}
          maxChars={500}
          maxLines={10}
          clampClass="line-clamp-10"
          textClassName="whitespace-pre-wrap text-text-primary"
          buttonClassName="-ml-3 -mb-1 px-3"
        />
      </div>
    </div>
  );
}

/** Collapsible model reasoning block (DESIGN 4): calm, quiet, expanded on demand. */
export function TaskThoughtBlock({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    if (!streaming) setOpen(false);
  }, [streaming]);

  return (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex min-h-9 items-center gap-2 self-start rounded-button px-2 py-1 text-caption font-medium text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-secondary"
      >
        {streaming ? (
          <WorkingRing size="xs" tone="muted" />
        ) : (
          <Brain aria-hidden size={14} className="shrink-0" />
        )}
        <span className={streaming ? 'qk-breath-label' : undefined}>
          {t(streaming ? 'task.session.thinkingLive' : 'task.session.thoughtTitle')}
        </span>
        <CaretRight
          aria-hidden
          size={12}
          className={
            'shrink-0 transition-transform motion-reduce:transition-none ' +
            (open ? 'rotate-90' : '')
          }
        />
      </button>
      {open && (
        <div className="mt-1 ml-2.5 border-l-2 border-line pl-3 text-secondary whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary">
          {text}
        </div>
      )}
    </div>
  );
}

/** Live or committed bubble-free assistant prose block in the task session stream (DESIGN 4, 8). */
export function TaskStreamTextBlock({
  text,
  streaming = false,
  isTurnConclusion = false,
  onStreamAdvance,
}: {
  text: string;
  streaming?: boolean;
  isTurnConclusion?: boolean;
  onStreamAdvance?: (() => void) | undefined;
}) {
  const displayed = useSmoothStream(
    text,
    streaming,
    onStreamAdvance ? { onAdvance: onStreamAdvance } : undefined,
  );

  if (streaming) {
    return (
      <div className="min-w-0 rounded-card bg-surface-card p-4 tablet:rounded-none tablet:bg-transparent tablet:p-0">
        <RichText reading nested streaming showCaret>
          {displayed}
        </RichText>
      </div>
    );
  }

  if (isTurnConclusion) {
    return <TaskReplyBlock content={text} />;
  }

  return (
    <div className="min-w-0 rounded-card bg-surface-card p-4 tablet:rounded-none tablet:bg-transparent tablet:p-0">
      <RichText reading nested>
        {text}
      </RichText>
    </div>
  );
}

function StepCategoryIcon({
  category,
  status,
}: {
  category: TaskStepCategory | undefined;
  status: TaskStep['status'];
}) {
  if (status === 'running') return <WorkingRing size="xs" tone="accent" />;
  if (status === 'failed') {
    return <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />;
  }
  switch (category) {
    case 'edit':
      return <PencilSimple aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'command':
      return <Terminal aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'search':
      return <MagnifyingGlass aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'web':
      return <Globe aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'mcp':
      return <Plug aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'read':
      return <FileText aria-hidden size={15} className="shrink-0 text-text-muted" />;
    default:
      return <Check aria-hidden size={14} className="shrink-0 text-status-done" />;
  }
}

function StepOutputBlock({ output, failed }: { output: string; failed: boolean }) {
  return (
    <pre
      tabIndex={0}
      className={
        'mt-1 mb-1 ml-6 max-h-56 overflow-auto rounded-mark bg-surface-sunken px-3 py-2 font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] ' +
        (failed ? 'text-status-failed' : 'text-text-secondary')
      }
    >
      {output}
    </pre>
  );
}

/**
 * Quiet, borderless collapsible disclosure for a contiguous run of tool steps, matching
 * Conversation's ChatActivityGroup visual grammar (DESIGN 1, 4, 8):
 * - Single quiet line at rest (never a wall of flat bordered cards).
 * - Expanding reveals a left-hairline indented step list with on-demand output inspection.
 * - Single failed steps surface in status.failed with their error output expanded for clarity.
 */
export function TaskToolGroupBlock({
  steps,
  running,
  failedCount,
  liveOutputs,
  compact = false,
}: {
  steps: readonly TaskStep[];
  running: boolean;
  failedCount: number;
  liveOutputs?: Readonly<Record<number, string>> | undefined;
  compact?: boolean;
}) {
  const isSingle = steps.length === 1;
  const singleStep = isSingle ? steps[0]! : undefined;
  const singleOutput = singleStep ? (liveOutputs?.[singleStep.id] ?? singleStep.detail) : undefined;
  const singleFailed = Boolean(singleStep && singleStep.status === 'failed');

  const [open, setOpen] = useState(() => Boolean(singleFailed && singleOutput?.trim()));
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  const labelOf = (step: TaskStep) =>
    compact ? compactStepTitle(step.title) : cleanStepTitle(step.title);

  if (singleStep) {
    const cleanTitle = cleanStepTitle(singleStep.title);
    const label = labelOf(singleStep);
    const hasOutput = Boolean(singleOutput?.trim());
    const category = inferTaskStepCategory(singleStep);
    const headline = singleFailed ? t('assistant.activity.failedSingle', { label }) : label;

    return (
      <div className="flex min-w-0 flex-col gap-1">
        {hasOutput ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className={
              'inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 self-start rounded-row px-1 text-left text-secondary transition-colors hover:text-text-primary ' +
              (singleFailed ? 'text-status-failed' : 'text-text-secondary')
            }
            title={cleanTitle}
          >
            <StepCategoryIcon category={category} status={singleStep.status} />
            <span className="min-w-0 truncate">{headline}</span>
            {singleStep.outsideWorkspace && <OutsideWorkspaceTag />}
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
          <div
            className={
              'inline-flex min-h-9 max-w-full items-center gap-2 px-1 text-secondary ' +
              (singleFailed ? 'text-status-failed' : 'text-text-secondary')
            }
            title={cleanTitle}
          >
            <StepCategoryIcon category={category} status={singleStep.status} />
            <span className="min-w-0 truncate">{headline}</span>
            {singleStep.outsideWorkspace && <OutsideWorkspaceTag />}
          </div>
        )}
        {hasOutput && open && <StepOutputBlock output={singleOutput!} failed={singleFailed} />}
      </div>
    );
  }

  const hasFailed = !running && failedCount > 0;
  const latestRunning = steps.findLast((s) => s.status === 'running');
  const latestFailed = steps.findLast((s) => s.status === 'failed');
  const latestStep = steps.at(-1)!;

  const summaryText = running
    ? latestRunning
      ? t('task.session.toolGroupCurrent', {
          current: labelOf(latestRunning),
          count: steps.length,
        })
      : t('task.session.toolGroupRunning', { count: steps.length })
    : hasFailed
      ? t('assistant.activity.failedSummary', {
          total: steps.length,
          failed: failedCount,
          label: labelOf(latestFailed ?? latestStep),
        })
      : t('task.session.toolGroupDone', {
          count: steps.length,
          latest: labelOf(latestStep),
        });

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')}
        onClick={() => setOpen((v) => !v)}
        className={
          'inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 self-start rounded-row px-1 text-left text-secondary transition-colors hover:text-text-primary ' +
          (hasFailed ? 'text-status-failed' : 'text-text-secondary')
        }
      >
        {running ? (
          <WorkingRing size="xs" tone="accent" />
        ) : hasFailed ? (
          <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
        ) : (
          <Check aria-hidden size={16} className="shrink-0 text-status-done" />
        )}
        <span className="min-w-0 truncate">{summaryText}</span>
        <CaretDown
          aria-hidden
          size={16}
          className={
            'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
            (open ? 'rotate-180' : '')
          }
        />
      </button>
      {open && (
        <ul className="mb-1 ml-2 flex min-w-0 flex-col gap-0.5 border-l border-line pl-4">
          {steps.map((step) => {
            const cleanTitle = cleanStepTitle(step.title);
            const label = labelOf(step);
            const output = liveOutputs?.[step.id] ?? step.detail;
            const hasOutput = Boolean(output?.trim());
            const isFailed = step.status === 'failed';
            const category = inferTaskStepCategory(step);
            const detailOpen = openStepIds[step.id] ?? (isFailed && hasOutput);

            return (
              <li key={step.id} className="flex min-w-0 flex-col">
                <div className="flex min-h-8 min-w-0 items-center gap-2 text-secondary">
                  {hasOutput ? (
                    <button
                      type="button"
                      aria-expanded={detailOpen}
                      onClick={() =>
                        setOpenStepIds((prev) => ({ ...prev, [step.id]: !detailOpen }))
                      }
                      className="inline-flex min-h-9 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-row py-1 text-left transition-colors hover:text-text-primary"
                      title={cleanTitle}
                    >
                      <StepCategoryIcon category={category} status={step.status} />
                      <span
                        className={
                          'min-w-0 ' +
                          (detailOpen ? 'break-words ' : 'truncate ') +
                          (isFailed ? 'text-status-failed' : 'text-text-secondary')
                        }
                      >
                        {label}
                      </span>
                      {step.outsideWorkspace && <OutsideWorkspaceTag />}
                      <CaretDown
                        aria-hidden
                        size={14}
                        className={
                          'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                          (detailOpen ? 'rotate-180' : '')
                        }
                      />
                    </button>
                  ) : (
                    <div
                      className="inline-flex min-h-8 min-w-0 max-w-full items-center gap-2 py-1"
                      title={cleanTitle}
                    >
                      <StepCategoryIcon category={category} status={step.status} />
                      <span
                        className={
                          'min-w-0 truncate ' +
                          (isFailed ? 'text-status-failed' : 'text-text-secondary')
                        }
                      >
                        {label}
                      </span>
                      {step.outsideWorkspace && <OutsideWorkspaceTag />}
                    </div>
                  )}
                </div>
                {hasOutput && detailOpen && <StepOutputBlock output={output!} failed={isFailed} />}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Render a single block from `buildTaskSessionStream`. */
export function TaskSessionBlockItem({
  block,
  isTurnConclusion,
  compact = false,
  onStreamAdvance,
}: {
  block: TaskSessionBlock;
  isTurnConclusion: boolean;
  compact?: boolean;
  onStreamAdvance?: (() => void) | undefined;
}) {
  switch (block.kind) {
    case 'thought':
      return <TaskThoughtBlock text={block.text} streaming={Boolean(block.streaming)} />;
    case 'text':
      return (
        <TaskStreamTextBlock
          text={block.text}
          streaming={Boolean(block.streaming)}
          isTurnConclusion={isTurnConclusion}
          onStreamAdvance={onStreamAdvance}
        />
      );
    case 'tool-group':
      return (
        <TaskToolGroupBlock
          steps={block.steps}
          running={block.running}
          failedCount={block.failedCount}
          liveOutputs={block.liveOutputs}
          compact={compact}
        />
      );
  }
}
