// Single-session task timeline blocks (DESIGN 4, 8, 9, 11, 14):
// Unified user turn bubbles (Turn 1 = Turn 2+), bubble-free streaming and settled prose,
// conversation-aligned failed-only inline tool notices (matching ChatActivityGroup), and a
// reusable step list for the secondary TaskInfo inspector dialog.
import { Dialog } from '@base-ui/react/dialog';
import {
  attachmentUrl,
  cleanStepTitle,
  compactStepTitle,
  inferTaskStepCategory,
  type TaskSessionBlock,
} from '@quokka/client-core';
import type { Task, TaskStep, TaskStepCategory, TaskTurn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  CaretDown,
  CaretRight,
  Check,
  FileText,
  Globe,
  MagnifyingGlass,
  PencilSimple,
  Plug,
  Terminal,
  X,
  XCircle,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { isImageChatAttachment } from '../lib/image.ts';
import { useSmoothStream } from '../lib/use-smooth-stream.ts';
import { RichText } from './rich-text.tsx';
import { TaskReplyBlock } from './task-detail-parts.tsx';
import {
  AttachmentGallery,
  backdropClass,
  CollapsibleText,
  dialogPopupMotionClass,
  OutsideWorkspaceTag,
  WorkingRing,
} from './ui.tsx';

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
  onPreviewImage,
}: {
  task: Pick<Task, 'origin' | 'repository'>;
  turn: TaskTurn;
  isFirst: boolean;
  embedded?: boolean;
  onPreviewImage?: ((src: string) => void) | undefined;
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

  const attachments = turn.attachments ?? [];

  return (
    <div className="flex min-w-0 flex-col items-end gap-1.5">
      <span className="inline-flex flex-wrap items-center justify-end gap-1.5 text-caption text-text-muted">
        <span>{captionParts.join(' · ')}</span>
      </span>
      {attachments.length > 0 && (
        <AttachmentGallery
          align="end"
          attachments={attachments.map((att) => ({
            id: att.id,
            kind: isImageChatAttachment(att) ? 'image' : 'file',
            url: attachmentUrl(att.id),
            ...(att.filename ? { filename: att.filename } : {}),
            bytes: att.bytes,
            width: att.width,
            height: att.height,
          }))}
          onPreview={(src) => onPreviewImage?.(src)}
        />
      )}
      {turn.prompt.trim() && (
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
 * Quiet, borderless failure notice for tool steps in the main task stream, matching Conversation's
 * `ChatActivityGroup` (DESIGN 1, 4, 8): routine running or completed tool calls are omitted from
 * the main timeline and remain inspectable via the inspector's Execution Steps dialog; only failed
 * tool steps surface inline so errors are never silently swallowed.
 */
export function TaskToolGroupBlock({
  steps,
  liveOutputs,
  compact = false,
}: {
  steps: readonly TaskStep[];
  running?: boolean;
  failedCount?: number;
  liveOutputs?: Readonly<Record<number, string>> | undefined;
  compact?: boolean;
}) {
  const failedSteps = steps.filter((step) => step.status === 'failed');
  const isSingle = failedSteps.length === 1;
  const singleStep = isSingle ? failedSteps[0]! : undefined;
  const singleOutput = singleStep ? (liveOutputs?.[singleStep.id] ?? singleStep.detail) : undefined;

  const [open, setOpen] = useState(() => Boolean(singleStep && singleOutput?.trim()));
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  if (failedSteps.length === 0) return null;

  const labelOf = (step: TaskStep) =>
    compact ? compactStepTitle(step.title) : cleanStepTitle(step.title);

  if (singleStep) {
    const cleanTitle = cleanStepTitle(singleStep.title);
    const label = labelOf(singleStep);
    const hasOutput = Boolean(singleOutput?.trim());
    const headline = t('assistant.activity.failedSingle', { label });

    return (
      <div className="flex min-w-0 flex-col gap-1">
        {hasOutput ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={
              open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')
            }
            onClick={() => setOpen((v) => !v)}
            className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 self-start rounded-row px-1 text-left text-secondary text-status-failed transition-colors hover:text-text-secondary"
            title={cleanTitle}
          >
            <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
            <span className="min-w-0 truncate">{headline}</span>
            {singleStep.outsideWorkspace && <OutsideWorkspaceTag />}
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
            className="inline-flex min-h-11 max-w-full items-center gap-2 px-1 text-secondary text-status-failed"
            title={cleanTitle}
          >
            <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
            <span className="min-w-0 truncate">{headline}</span>
            {singleStep.outsideWorkspace && <OutsideWorkspaceTag />}
          </div>
        )}
        {hasOutput && open && <StepOutputBlock output={singleOutput!} failed />}
      </div>
    );
  }

  const latestFailed = failedSteps.at(-1)!;
  const headerText = t('assistant.activity.failedSummary', {
    total: failedSteps.length,
    failed: failedSteps.length,
    label: labelOf(latestFailed),
  });

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 self-start rounded-row px-1 text-left text-secondary text-status-failed transition-colors hover:text-text-secondary"
      >
        <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
        <span className="min-w-0 truncate">{headerText}</span>
        <CaretDown
          aria-hidden
          size={16}
          className={
            'shrink-0 transition-transform motion-reduce:transition-none ' +
            (open ? 'rotate-180' : '')
          }
        />
      </button>
      {open && (
        <ul className="mb-1 ml-2 flex min-w-0 flex-col gap-1 border-l border-line pl-4">
          {failedSteps.map((step) => {
            const cleanTitle = cleanStepTitle(step.title);
            const label = labelOf(step);
            const output = liveOutputs?.[step.id] ?? step.detail;
            const hasOutput = Boolean(output?.trim());
            const detailOpen = openStepIds[step.id] ?? hasOutput;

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
                      className="inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-row py-1 text-left transition-colors hover:text-text-primary"
                      title={cleanTitle}
                    >
                      <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
                      <span
                        className={
                          'min-w-0 text-status-failed ' + (detailOpen ? 'break-words' : 'truncate')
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
                      <XCircle aria-hidden size={16} className="shrink-0 text-status-failed" />
                      <span className="min-w-0 truncate text-status-failed">{label}</span>
                      {step.outsideWorkspace && <OutsideWorkspaceTag />}
                    </div>
                  )}
                </div>
                {hasOutput && detailOpen && <StepOutputBlock output={output!} failed />}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * Full execution step list rendered on demand inside the right-rail Execution Steps inspector
 * dialog (DESIGN 4, 14): keeps the main stream calm while preserving diagnostic auditability.
 */
export function TaskStepsList({
  steps,
  liveOutputs,
}: {
  steps: readonly TaskStep[];
  liveOutputs?: Readonly<Record<number, string>> | undefined;
}) {
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  if (steps.length === 0) {
    return <p className="text-secondary text-text-muted">{t('task.session.stepsEmpty')}</p>;
  }

  const turnNumbers = [...new Set(steps.map((s) => s.turn ?? 1))].sort((a, b) => a - b);
  const multiTurn = turnNumbers.length > 1;

  const renderList = (list: readonly TaskStep[]) => (
    <ul className="flex min-w-0 flex-col divide-y divide-line">
      {list.map((step) => {
        const cleanTitle = cleanStepTitle(step.title);
        const output = liveOutputs?.[step.id] ?? step.detail;
        const hasOutput = Boolean(output?.trim());
        const isFailed = step.status === 'failed';
        const category = inferTaskStepCategory(step);
        const detailOpen = openStepIds[step.id] ?? (isFailed && hasOutput);
        const time = formatClock(step.at);

        return (
          <li key={step.id} className="flex min-w-0 flex-col py-1.5">
            <div className="flex min-h-9 min-w-0 items-center justify-between gap-2 text-secondary">
              {hasOutput ? (
                <button
                  type="button"
                  aria-expanded={detailOpen}
                  onClick={() => setOpenStepIds((prev) => ({ ...prev, [step.id]: !detailOpen }))}
                  className="inline-flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-row py-1 text-left transition-colors hover:text-text-primary"
                  title={cleanTitle}
                >
                  <StepCategoryIcon category={category} status={step.status} />
                  <span
                    className={
                      'min-w-0 flex-1 ' +
                      (detailOpen ? 'break-words ' : 'truncate ') +
                      (isFailed ? 'text-status-failed' : 'text-text-primary')
                    }
                  >
                    {cleanTitle}
                  </span>
                  {step.outsideWorkspace && <OutsideWorkspaceTag />}
                  {time && (
                    <span className="shrink-0 text-caption text-text-muted tabular-nums">
                      {time}
                    </span>
                  )}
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
                  className="inline-flex min-h-9 min-w-0 flex-1 items-center gap-2 py-1"
                  title={cleanTitle}
                >
                  <StepCategoryIcon category={category} status={step.status} />
                  <span
                    className={
                      'min-w-0 flex-1 [overflow-wrap:anywhere] ' +
                      (isFailed ? 'text-status-failed' : 'text-text-primary')
                    }
                  >
                    {cleanTitle}
                  </span>
                  {step.outsideWorkspace && <OutsideWorkspaceTag />}
                  {time && (
                    <span className="shrink-0 text-caption text-text-muted tabular-nums">
                      {time}
                    </span>
                  )}
                </div>
              )}
            </div>
            {hasOutput && detailOpen && <StepOutputBlock output={output!} failed={isFailed} />}
          </li>
        );
      })}
    </ul>
  );

  if (!multiTurn) return renderList(steps);

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {turnNumbers.map((num) => (
        <section key={num} className="flex min-w-0 flex-col gap-2">
          <h3 className="text-caption font-semibold text-text-muted">
            {t('task.session.stepsTurnHeading', { num })}
          </h3>
          {renderList(steps.filter((s) => (s.turn ?? 1) === num))}
        </section>
      ))}
    </div>
  );
}

/**
 * Quiet secondary metadata row inside `TaskInfoSection` (`执行步骤 · N 步 ›`) opening a clean
 * modal dialog with the full per-turn execution step record (DESIGN 1.1, 4, 14).
 */
export function TaskStepsInfoRow({
  steps,
  liveOutputs,
}: {
  steps: readonly TaskStep[];
  liveOutputs?: Readonly<Record<number, string>> | undefined;
}) {
  const [open, setOpen] = useState(false);

  if (steps.length === 0) return null;

  const failedCount = steps.filter((s) => s.status === 'failed').length;
  const valueLabel =
    failedCount > 0
      ? t('task.session.stepsCountFailed', { count: steps.length, failed: failedCount })
      : t('task.session.stepsCount', { count: steps.length });

  return (
    <>
      <div className="flex items-center justify-between gap-3 py-1.5 text-secondary">
        <dt className="shrink-0 text-text-muted">{t('task.session.stepsLabel')}</dt>
        <dd className="min-w-0 text-right">
          <button
            type="button"
            aria-label={t('task.session.stepsOpenAria', { count: steps.length })}
            onClick={() => setOpen(true)}
            className={
              'inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-mark font-medium tabular-nums transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ' +
              (failedCount > 0 ? 'text-status-failed' : 'text-text-primary')
            }
          >
            <span>{valueLabel}</span>
            <CaretRight aria-hidden size={14} className="shrink-0 text-text-muted" />
          </button>
        </dd>
      </div>

      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={backdropClass} />
          <Dialog.Popup
            className={`fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[min(calc(100vw-32px),720px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-sheet border border-line bg-surface-card text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
          >
            <div className="flex min-h-14 items-center justify-between gap-3 border-b border-line px-4">
              <div className="min-w-0">
                <Dialog.Title className="truncate text-heading font-semibold">
                  {t('task.session.stepsDialogTitle')}
                </Dialog.Title>
                <p className="text-caption text-text-muted tabular-nums">{valueLabel}</p>
              </div>
              <Dialog.Close
                aria-label={t('detail.close')}
                title={t('detail.close')}
                className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                <X aria-hidden size={20} />
              </Dialog.Close>
            </div>
            <div className="min-w-0 flex-1 overflow-y-auto px-4 py-3">
              <TaskStepsList steps={steps} liveOutputs={liveOutputs} />
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

/** Render a single block from `buildTaskSessionStream` in the main calm stream. */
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
      return null;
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
