// Single-session task timeline blocks and composer cockpit (DESIGN 4, 8, 9, 11, 14):
// Unified user turn bubbles (Turn 1 = Turn 2+), collapsible thought blocks, bubble-free streaming
// and settled prose, signal-filtered exploratory tool groups, individual edit/command/failed tool
// steps with live output, and the per-turn model/thinking cockpit popover.
import { Popover } from '@base-ui/react/popover';
import {
  cleanStepTitle,
  compactStepTitle,
  taskMandateLabel,
  workerModels,
  type TaskSessionBlock,
} from '@quokka/client-core';
import type {
  Task,
  TaskStep,
  TaskStepCategory,
  TaskTurn,
  WorkerModelCatalog,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  Brain,
  CaretDown,
  CaretRight,
  Check,
  FileText,
  Globe,
  LockSimple,
  MagnifyingGlass,
  PencilSimple,
  Plug,
  SlidersHorizontal,
  Terminal,
  WarningCircle,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { useSmoothStream } from '../lib/use-smooth-stream.ts';
import { RichText } from './rich-text.tsx';
import { TaskReplyBlock } from './task-detail-parts.tsx';
import { CollapsibleText, OutsideWorkspaceTag, WorkingRing } from './ui.tsx';

const THINKING_LABEL_KEYS = {
  none: 'thinking.none',
  off: 'thinking.off',
  minimal: 'thinking.minimal',
  low: 'thinking.low',
  medium: 'thinking.medium',
  high: 'thinking.high',
  xhigh: 'thinking.xhigh',
  max: 'thinking.max',
  ultra: 'thinking.ultra',
} as const;

export function formatThinkingLevel(level: string): string {
  const key = THINKING_LABEL_KEYS[level as keyof typeof THINKING_LABEL_KEYS];
  return key ? t(key) : level;
}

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
 * Turn 1 includes a quiet caption with origin and mandate; resumed turns render as a calm divider.
 */
export function TaskTurnUserBubble({
  task,
  turn,
  isFirst,
  embedded = false,
}: {
  task: Pick<Task, 'origin' | 'mandate' | 'repository'>;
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
    const origin = originShortLabel(task);
    if (origin) captionParts.push(origin);
    captionParts.push(taskMandateLabel(task));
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
        {isFirst && <LockSimple aria-hidden size={12} className="shrink-0" />}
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
    return <WarningCircle aria-hidden size={16} className="shrink-0 text-status-failed" />;
  }
  switch (category) {
    case 'edit':
      return <PencilSimple aria-hidden size={15} className="shrink-0 text-accent" />;
    case 'command':
      return <Terminal aria-hidden size={15} className="shrink-0 text-text-secondary" />;
    case 'search':
      return <MagnifyingGlass aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'web':
      return <Globe aria-hidden size={15} className="shrink-0 text-text-muted" />;
    case 'mcp':
      return <Plug aria-hidden size={15} className="shrink-0 text-text-secondary" />;
    case 'read':
      return <FileText aria-hidden size={15} className="shrink-0 text-text-muted" />;
    default:
      return <Check aria-hidden size={14} className="shrink-0 text-status-done" />;
  }
}

/**
 * Signal-filtered collapsible strip for consecutive read / search / web exploratory steps
 * (DESIGN 4): stays compact at rest and expands on click to show every step cleanly.
 */
export function TaskToolGroupBlock({
  steps,
  running,
  compact = false,
}: {
  steps: readonly TaskStep[];
  running: boolean;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  const latestRunning = steps.findLast((s) => s.status === 'running');
  const summaryText = running
    ? latestRunning
      ? steps.length > 1
        ? t('task.session.readGroupCurrent', {
            current: compact
              ? compactStepTitle(latestRunning.title)
              : cleanStepTitle(latestRunning.title),
            count: steps.length,
          })
        : compact
          ? compactStepTitle(latestRunning.title)
          : cleanStepTitle(latestRunning.title)
      : t('task.session.readGroupRunning', { count: steps.length })
    : steps.length === 1
      ? compact
        ? compactStepTitle(steps[0]!.title)
        : cleanStepTitle(steps[0]!.title)
      : t('task.session.readGroupDone', { count: steps.length });

  return (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-row px-2 py-1.5 text-left text-secondary text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
      >
        {running ? (
          <WorkingRing size="xs" tone="accent" />
        ) : (
          <MagnifyingGlass aria-hidden size={15} className="shrink-0 text-text-muted" />
        )}
        <span className="min-w-0 flex-1 truncate">{summaryText}</span>
        <CaretRight
          aria-hidden
          size={14}
          className={
            'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
            (open ? 'rotate-90' : '')
          }
        />
      </button>
      {open && (
        <ul className="mt-1 ml-2.5 flex min-w-0 flex-col gap-0.5 border-l border-line pl-3">
          {steps.map((step) => {
            const label = compact ? compactStepTitle(step.title) : cleanStepTitle(step.title);
            const hasDetail = Boolean(step.detail?.trim());
            const detailOpen = Boolean(openStepIds[step.id]);
            return (
              <li key={step.id} className="flex min-w-0 flex-col">
                <div className="flex min-w-0 items-center gap-2 py-1 text-caption text-text-secondary">
                  {step.status === 'running' ? (
                    <WorkingRing size="xs" tone="accent" />
                  ) : (
                    <Check aria-hidden size={12} className="shrink-0 text-text-muted" />
                  )}
                  {hasDetail ? (
                    <button
                      type="button"
                      aria-expanded={detailOpen}
                      onClick={() =>
                        setOpenStepIds((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                      }
                      className="min-w-0 flex-1 truncate text-left transition-colors hover:text-text-primary"
                      title={cleanStepTitle(step.title)}
                    >
                      {label}
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate" title={cleanStepTitle(step.title)}>
                      {label}
                    </span>
                  )}
                </div>
                {hasDetail && detailOpen && (
                  <pre className="mt-1 mb-1 max-h-48 overflow-auto rounded-row bg-surface-sunken px-3 py-2 font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary">
                    {step.detail}
                  </pre>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * Individual scannable tool step card for high-signal operations: edit, command, mcp, failed,
 * or outside-workspace access. Supports streaming live command output while running (DESIGN 4).
 */
export function TaskToolStepBlock({
  step,
  category,
  liveOutput,
  compact = false,
}: {
  step: TaskStep;
  category: TaskStepCategory | undefined;
  liveOutput?: string | undefined;
  compact?: boolean;
}) {
  const output = liveOutput ?? step.detail;
  const hasOutput = Boolean(output?.trim());
  const [open, setOpen] = useState(
    () => Boolean(liveOutput) || (step.status === 'failed' && Boolean(step.detail)),
  );
  useEffect(() => {
    if (liveOutput) setOpen(true);
  }, [liveOutput]);

  const cleanTitle = cleanStepTitle(step.title);
  const displayTitle = compact ? compactStepTitle(step.title) : cleanTitle;
  const isFailed = step.status === 'failed';

  return (
    <div
      className={
        'flex min-w-0 flex-col overflow-hidden rounded-row border transition-colors ' +
        (isFailed ? 'border-status-failed/40 bg-status-failed-soft' : 'border-line bg-surface-card')
      }
    >
      {hasOutput ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-h-10 w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-sunken"
        >
          <StepCategoryIcon category={category} status={step.status} />
          <span
            className={
              'min-w-0 flex-1 truncate font-mono text-caption ' +
              (isFailed ? 'font-medium text-status-failed' : 'text-text-primary')
            }
            title={cleanTitle}
          >
            {displayTitle}
          </span>
          {step.outsideWorkspace && <OutsideWorkspaceTag />}
          <CaretDown
            aria-hidden
            size={14}
            className={
              'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
              (open ? 'rotate-180' : '')
            }
          />
        </button>
      ) : (
        <div className="flex min-h-10 w-full min-w-0 items-center gap-2.5 px-3 py-2">
          <StepCategoryIcon category={category} status={step.status} />
          <span
            className={
              'min-w-0 flex-1 truncate font-mono text-caption ' +
              (isFailed ? 'font-medium text-status-failed' : 'text-text-primary')
            }
            title={cleanTitle}
          >
            {displayTitle}
          </span>
          {step.outsideWorkspace && <OutsideWorkspaceTag />}
        </div>
      )}
      {hasOutput && open && (
        <pre className="max-h-56 overflow-auto border-t border-line bg-surface-sunken px-3 py-2 font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary">
          {output}
        </pre>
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
      return <TaskToolGroupBlock steps={block.steps} running={block.running} compact={compact} />;
    case 'tool-step':
      return (
        <TaskToolStepBlock
          step={block.step}
          category={block.category}
          liveOutput={block.liveOutput}
          compact={compact}
        />
      );
  }
}

/**
 * Quiet composer cockpit footer control (DESIGN 4): displays `runtime · model · thinking` and
 * opens a lightweight popover to override model / thinking for the next turn.
 */
export function TaskCockpitModelPicker({
  task,
  selectedModel,
  selectedThinking,
  disabled,
  onChange,
}: {
  task: Pick<Task, 'runtime' | 'model' | 'thinking'>;
  selectedModel: string | undefined;
  selectedThinking: string | undefined;
  disabled?: boolean;
  onChange: (next: { model: string | undefined; thinking: string | undefined }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<WorkerModelCatalog | undefined>();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setCatalog(undefined);
  }, [task.runtime]);

  useEffect(() => {
    if (!open || catalog || loading) return;
    let active = true;
    setLoading(true);
    void workerModels(task.runtime).then((res) => {
      if (!active) return;
      setLoading(false);
      if (res.ok) setCatalog(res.value);
    });
    return () => {
      active = false;
    };
  }, [open, catalog, loading, task.runtime]);

  const effectiveModel = selectedModel ?? task.model;
  const effectiveThinking = selectedThinking ?? task.thinking;
  const label = [
    task.runtime,
    effectiveModel,
    effectiveThinking
      ? t('task.session.thinkingShort', { level: formatThinkingLevel(effectiveThinking) })
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const modelList = catalog?.models ?? [];
  const activeModelMeta =
    modelList.find((m) => m.id === effectiveModel) ?? modelList.find((m) => m.isDefault);
  const thinkingLevels: readonly string[] =
    activeModelMeta?.thinking && activeModelMeta.thinking.length > 0
      ? activeModelMeta.thinking
      : ['low', 'medium', 'high'];

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        disabled={disabled}
        aria-label={t('task.session.modelPickerAria')}
        className="inline-flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-button px-2 py-1 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-default disabled:opacity-50"
      >
        <SlidersHorizontal aria-hidden size={14} className="shrink-0 text-text-muted" />
        <span className="truncate font-mono">{label}</span>
        <CaretDown aria-hidden size={12} className="shrink-0 text-text-muted" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8} className="z-50">
          <Popover.Popup className="flex w-72 max-w-[calc(100vw-32px)] flex-col gap-3 rounded-sheet border border-line bg-surface-card p-3 text-text-primary shadow-overlay">
            <div className="flex flex-col gap-1.5">
              <span className="text-caption font-medium text-text-muted">
                {t('task.session.nextTurnModel')}
              </span>
              {loading ? (
                <p className="inline-flex items-center gap-2 py-1 text-caption text-text-muted">
                  <WorkingRing size="xs" tone="muted" />
                  {t('common.loading')}
                </p>
              ) : (
                <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
                  <button
                    type="button"
                    onClick={() => onChange({ model: undefined, thinking: selectedThinking })}
                    className={
                      'flex min-h-9 items-center justify-between gap-2 rounded-row px-2.5 text-left text-caption transition-colors ' +
                      (selectedModel === undefined
                        ? 'bg-accent-soft font-medium text-text-primary'
                        : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                    }
                  >
                    <span className="truncate">{t('task.session.followCliDefault')}</span>
                    {selectedModel === undefined && (
                      <Check aria-hidden size={14} className="shrink-0 text-accent" />
                    )}
                  </button>
                  {modelList.map((m) => {
                    const active = selectedModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => onChange({ model: m.id, thinking: selectedThinking })}
                        className={
                          'flex min-h-9 items-center justify-between gap-2 rounded-row px-2.5 text-left font-mono text-caption transition-colors ' +
                          (active
                            ? 'bg-accent-soft font-medium text-text-primary'
                            : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                        }
                      >
                        <span className="truncate">{m.name || m.id}</span>
                        {active && <Check aria-hidden size={14} className="shrink-0 text-accent" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {thinkingLevels.length > 0 && (
              <div className="flex flex-col gap-1.5 border-t border-line pt-2.5">
                <span className="text-caption font-medium text-text-muted">
                  {t('task.session.nextTurnThinking')}
                </span>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() => onChange({ model: selectedModel, thinking: undefined })}
                    className={
                      'min-h-8 rounded-button px-2.5 text-caption transition-colors ' +
                      (selectedThinking === undefined
                        ? 'bg-accent-soft font-medium text-text-primary'
                        : 'bg-surface-sunken text-text-secondary hover:text-text-primary')
                    }
                  >
                    {t('task.session.followCliDefault')}
                  </button>
                  {thinkingLevels.map((level) => {
                    const active = selectedThinking === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        onClick={() => onChange({ model: selectedModel, thinking: level })}
                        className={
                          'min-h-8 rounded-button px-2.5 text-caption transition-colors ' +
                          (active
                            ? 'bg-accent-soft font-medium text-text-primary'
                            : 'bg-surface-sunken text-text-secondary hover:text-text-primary')
                        }
                      >
                        {formatThinkingLevel(level)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
