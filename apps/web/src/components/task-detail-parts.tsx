// Modular subcomponents for TaskPage (DESIGN 2, 4, 8, 12, 14): watchdog alert banner, unified
// initial goal disclosure, bubble-free worker reply block with copy action, workspace file preview
// dialog, delivery/recovery cards, compact sticky top bar, and context rail metadata.
import { Dialog } from '@base-ui/react/dialog';
import {
  approvalModeText,
  approvalReasonText,
  cacheHitPercent,
  classifyTaskFilePreview,
  clockTime,
  formatTokens,
  isGithubRepo,
  repositoryLabel,
  isPendingNextTask,
  isWatchingTask,
  plainGoalPreview,
  runtimeLimitNote,
  shouldShowWorkspaceRow,
  taskBoundaryMessage,
  taskFileDownloadUrl,
  taskRounds,
} from '@quokka/client-core';
import type {
  AuditEntry,
  ChatMessage,
  NeedsYouItem,
  Task,
  TaskFileContent,
  TaskStep,
  TaskUsageSummary,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowSquareOut,
  CaretDown,
  CaretRight,
  Check,
  Copy,
  DownloadSimple,
  Info,
  LockSimple,
  Repeat,
  Trash,
  Warning,
  X,
} from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { onLinkClick, PATHS, type PagePlace } from '../lib/router.ts';
import { splitReport } from '../lib/task-report.ts';
import { RichText } from './rich-text.tsx';
import { StatusMark, StatusWord } from './task-parts.tsx';
import {
  Alert,
  backdropClass,
  BackLink,
  Button,
  cardClass,
  CollapsibleText,
  dialogPopupMotionClass,
  MetaLine,
  type SettleGuard,
} from './ui.tsx';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Calm copy-to-clipboard icon button with snappy confirmation (DESIGN 9, 11, 14). */
export function CopyIconButton({
  text,
  label,
  copiedLabel,
  className = '',
}: {
  text: string;
  label: string;
  copiedLabel: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? copiedLabel : label}
      title={copied ? copiedLabel : label}
      data-copied={copied ? 'true' : undefined}
      className={
        'inline-flex size-11 shrink-0 items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary ' +
        className
      }
    >
      {copied ? (
        <Check aria-hidden size={16} className="qk-pop text-status-done" />
      ) : (
        <Copy aria-hidden size={16} />
      )}
    </button>
  );
}

/** Active watchdog anomaly banner (stalled task or repeated tool-failure loop, PRODUCT 3.2). */
export function TaskWatchdogBanner({ alert }: { alert: NeedsYouItem }) {
  return (
    <section
      role="status"
      aria-label={t('task.p4.watchdogTitle')}
      className="flex items-start gap-3 rounded-card border border-status-needs-you/40 bg-status-needs-you-soft px-4 py-3 text-text-primary"
    >
      <Warning aria-hidden size={20} className="mt-0.5 shrink-0 text-status-needs-you" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-secondary font-semibold [overflow-wrap:anywhere] text-text-primary">
          {alert.title}
        </p>
        <p className="text-secondary [overflow-wrap:anywhere] text-text-secondary">{alert.why}</p>
      </div>
    </section>
  );
}

/** Max height for an active first-turn initial goal before offering "展开全文" (DESIGN 4). */
const GOAL_CLAMP_PX = 160;
const GOAL_BOTTOM_FADE_MASK = 'linear-gradient(to bottom, currentColor 70%, transparent)';

function ClampedGoalMarkdown({ content }: { content: string }) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [content]);

  useEffect(() => {
    const el = innerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const check = () => setOverflows(el.scrollHeight > GOAL_CLAMP_PX + 24);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [content]);

  const clamped = overflows && !expanded;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div
        className="min-w-0 overflow-hidden"
        style={clamped ? { maxHeight: GOAL_CLAMP_PX, maskImage: GOAL_BOTTOM_FADE_MASK } : undefined}
      >
        <div ref={innerRef} className="text-text-primary">
          <RichText nested>{content}</RichText>
        </div>
      </div>
      {overflows && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex min-h-11 items-center gap-1 self-start text-secondary font-medium text-text-secondary transition-colors hover:text-text-primary"
        >
          {t(expanded ? 'task.p4.reportCollapse' : 'task.p4.reportExpand')}
          <CaretDown
            aria-hidden
            size={16}
            className={
              'transition-transform motion-reduce:transition-none ' + (expanded ? 'rotate-180' : '')
            }
          />
        </button>
      )}
    </div>
  );
}

/**
 * Unified initial goal disclosure across every task state (DESIGN 4):
 * - On an active first-turn task (`expandedByDefault`), shows the Markdown goal clamped by height
 *   and the mandate boundary calmly.
 * - On waiting, ended, or multi-turn tasks, folds cleanly into a one-line disclosure above Turn 1.
 */
export function TaskInitialGoal({
  task,
  expandedByDefault = false,
  resetKey,
}: {
  task: Pick<Task, 'goal' | 'repository'>;
  expandedByDefault?: boolean;
  resetKey?: string | undefined;
}) {
  const [open, setOpen] = useState(expandedByDefault);
  useEffect(() => {
    setOpen(expandedByDefault);
  }, [resetKey, expandedByDefault]);

  const boundary = taskBoundaryMessage(task);

  if (expandedByDefault) {
    return (
      <section aria-label={t('task.p4.askedTitle')} className="flex min-w-0 flex-col gap-2">
        <h2 className="px-1 text-secondary font-medium text-text-muted tablet:px-0">
          {t('task.p4.askedTitle')}
        </h2>
        <div className="flex min-w-0 flex-col gap-3 rounded-card bg-surface-card p-4 tablet:border tablet:border-line tablet:px-5 tablet:py-4">
          <ClampedGoalMarkdown content={task.goal} />
          <p className="flex items-start gap-2 text-secondary text-text-secondary">
            <LockSimple aria-hidden size={16} className="mt-1 shrink-0" />
            <span>{boundary}</span>
          </p>
        </div>
      </section>
    );
  }

  const previewGoal = plainGoalPreview(task.goal);

  return (
    <section
      aria-label={t('task.goalLabel')}
      className="flex min-w-0 flex-col overflow-hidden rounded-card bg-surface-card tablet:rounded-none tablet:bg-transparent"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group flex min-h-11 w-full min-w-0 items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-surface-sunken tablet:px-0 tablet:hover:bg-transparent"
      >
        <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
          <span className="shrink-0 text-caption font-medium text-text-muted">
            {t('task.goalLabel')}
          </span>
          {!open && previewGoal && (
            <span className="min-w-0 flex-1 truncate text-secondary text-text-secondary transition-colors tablet:group-hover:text-text-primary">
              {previewGoal}
            </span>
          )}
        </span>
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
        <div className="flex min-w-0 flex-col gap-2 border-t border-line px-4 py-3.5 tablet:border-t-0 tablet:px-0 tablet:pt-1">
          <div className="min-w-0 text-text-primary">
            <RichText nested compact>
              {task.goal}
            </RichText>
          </div>
          <p className="flex items-start gap-2 text-caption text-text-muted">
            <LockSimple aria-hidden size={16} className="mt-0.5 shrink-0" />
            <span>{boundary}</span>
          </p>
        </div>
      )}
    </section>
  );
}

/**
 * Collapsible container that starts hidden on SSR/initial paint and upgrades the DOM attribute to
 * `hidden="until-found"` on the client so browser Find-in-page reveals folded items and syncs
 * React disclosure state via `beforematch`. Never places display/padding/border styles on the
 * hidden host itself (child wrappers carry layout styles).
 */
export function FoldableRegion({
  hidden,
  onReveal,
  children,
}: {
  hidden: boolean;
  onReveal: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onRevealRef = useRef(onReveal);
  onRevealRef.current = onReveal;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (hidden) {
      el.setAttribute('hidden', 'until-found');
    } else {
      el.removeAttribute('hidden');
    }
  }, [hidden]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !hidden) return;
    const handleMatch = () => onRevealRef.current();
    el.addEventListener('beforematch', handleMatch);
    return () => el.removeEventListener('beforematch', handleMatch);
  }, [hidden]);

  return (
    <div ref={ref} hidden={hidden || undefined}>
      {children}
    </div>
  );
}

/**
 * Bubble-free worker conclusion/reply block (DESIGN 4, 8):
 * Renders worker output directly on the page surface on desktop (or inside a borderless card on
 * phone `surface.grouped`) with a quiet Copy button and optional label.
 */
export function TaskReplyBlock({
  label,
  content,
}: {
  label?: string | undefined;
  content: string;
}) {
  const report = useMemo(() => splitReport(content), [content]);
  const hasSections = report.sections.length > 0;
  // Sections start open so conclusions are readable immediately; users can still collapse any section.
  const [openSections, setOpenSections] = useState<Record<number, boolean>>({});
  useEffect(() => setOpenSections({}), [content]);
  const isOpen = (idx: number) => openSections[idx] ?? true;
  const toggle = (idx: number) => setOpenSections((prev) => ({ ...prev, [idx]: !isOpen(idx) }));

  return (
    <section aria-label={label ?? t('task.result')} className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2 px-1 tablet:px-0">
        {label ? (
          <h2 className="text-heading font-semibold text-text-primary">{label}</h2>
        ) : (
          <span />
        )}
        <CopyIconButton
          text={content}
          label={t('task.p4.copyConclusion')}
          copiedLabel={t('task.p4.copiedConclusion')}
          className="-mr-2"
        />
      </div>
      <div className="flex min-w-0 flex-col gap-4 rounded-card bg-surface-card p-4 tablet:rounded-none tablet:bg-transparent tablet:p-0">
        {hasSections ? (
          report.intro && (
            <RichText reading nested>
              {report.intro}
            </RichText>
          )
        ) : (
          <ClampedReport content={content} />
        )}
        {hasSections && (
          <div className="flex min-w-0 flex-col gap-1">
            {report.intro && (
              <h3 className="text-caption text-text-muted">{t('task.p4.reportSectionsLabel')}</h3>
            )}
            <ul className="flex min-w-0 flex-col divide-y divide-line border-y border-line">
              {report.sections.map((section, idx) => {
                const open = isOpen(idx);
                return (
                  <li key={idx} className="min-w-0">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => toggle(idx)}
                      className="flex min-h-11 w-full min-w-0 items-center gap-2 py-2 text-left text-body text-text-primary transition-colors hover:text-accent"
                    >
                      <CaretRight
                        aria-hidden
                        size={16}
                        className={
                          'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                          (open ? 'rotate-90' : '')
                        }
                      />
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        {section.title}
                      </span>
                    </button>
                    {section.body && (
                      <FoldableRegion hidden={!open} onReveal={() => toggle(idx)}>
                        <div className="min-w-0 pt-1 pb-4 pl-6">
                          <RichText reading nested>
                            {section.body}
                          </RichText>
                        </div>
                      </FoldableRegion>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

/** Height a report without sections shows before "展开全文" (DESIGN 4: result clear). */
const REPORT_CLAMP_PX = 480;

/** A long report with no headings to fold by: the first screen, then a quiet expand. */
function ClampedReport({ content }: { content: string }) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [content]);

  useEffect(() => {
    const el = innerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const check = () => setOverflows(el.scrollHeight > REPORT_CLAMP_PX + 48);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [content]);

  const clamped = overflows && !expanded;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div
        className="min-w-0 overflow-hidden"
        style={clamped ? { maxHeight: REPORT_CLAMP_PX } : undefined}
      >
        <div ref={innerRef}>
          <RichText reading nested>
            {content}
          </RichText>
        </div>
      </div>
      {overflows && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex min-h-11 items-center gap-1 self-start text-secondary font-medium text-text-secondary transition-colors hover:text-text-primary"
        >
          {t(expanded ? 'task.p4.reportCollapse' : 'task.p4.reportExpand')}
          <CaretDown
            aria-hidden
            size={16}
            className={
              'transition-transform motion-reduce:transition-none ' + (expanded ? 'rotate-180' : '')
            }
          />
        </button>
      )}
    </div>
  );
}

/**
 * Inline danger confirmation for workspace cleanup / deleting partial results (rule 4.4.2).
 * A failed cleanup says so right here, next to the button that was pressed (DESIGN 13).
 */
export function InlineWorkspaceCleanup({
  standaloneDirty,
  quiet = false,
  confirming,
  busy,
  disabled,
  error,
  settle,
  onAsk,
  onCancel,
  onConfirm,
}: {
  standaloneDirty: boolean;
  /** In the rail: a plain text trigger; the danger button appears only in the confirmation. */
  quiet?: boolean;
  confirming: boolean;
  busy: boolean;
  disabled: boolean;
  error?: string | undefined;
  settle: SettleGuard;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (confirming) {
    return (
      <div role="alert" className="flex flex-col gap-2 rounded-card bg-surface-sunken px-4 py-3">
        <p className="text-body text-text-primary">
          {t(standaloneDirty ? 'task.p4.deletePartialConfirm' : 'task.p4.cleanWorkspaceConfirm')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="danger"
            loading={busy}
            loadingLabel={t('task.cleaning')}
            disabled={disabled}
            onClick={settle.guard(onConfirm, { moves: true })}
          >
            {t(
              standaloneDirty
                ? 'task.p4.deletePartialConfirmBtn'
                : 'task.p4.cleanWorkspaceConfirmBtn',
            )}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={settle.guard(onCancel, { moves: true })}>
            {t('common.cancel')}
          </Button>
        </div>
        <Alert message={error} />
      </div>
    );
  }

  if (quiet) {
    return (
      <div className="flex min-w-0 flex-col items-end gap-2">
        <button
          type="button"
          disabled={busy || disabled}
          onClick={settle.guard(onAsk, { moves: true })}
          className="-mr-2 inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-button px-2 text-secondary font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-default disabled:opacity-50"
        >
          {t(standaloneDirty ? 'task.p4.deletePartial' : 'task.p4.workspaceCleanShort')}
        </button>
        <Alert message={error} />
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Button
        variant="danger"
        disabled={busy || disabled}
        onClick={settle.guard(onAsk, { moves: true })}
      >
        <Trash aria-hidden size={16} />
        {t(standaloneDirty ? 'task.p4.deletePartial' : 'task.workspaceCleanNow')}
      </Button>
      <Alert message={error} />
    </div>
  );
}

type ActiveFilePreview =
  | { kind: 'markdown' | 'text'; file: TaskFileContent }
  | { kind: 'image'; path: string; size: number; src: string };

export type TaskFilePreviewTarget = ActiveFilePreview | TaskFileContent;

/** Shared modal dialog for previewing a text, markdown, or image file inside a task workspace. */
export function TaskFilePreviewDialog({
  taskId,
  preview,
  onClose,
}: {
  taskId: string;
  preview: TaskFilePreviewTarget | undefined;
  onClose: () => void;
}) {
  const normalized: ActiveFilePreview | undefined = preview
    ? 'kind' in preview
      ? preview
      : {
          kind: classifyTaskFilePreview(preview.path) === 'markdown' ? 'markdown' : 'text',
          file: preview,
        }
    : undefined;

  return (
    <Dialog.Root open={normalized !== undefined} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className={backdropClass} />
        <Dialog.Popup
          className={`fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[min(calc(100vw-32px),820px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-sheet border border-line bg-surface-card text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
        >
          {normalized && (
            <>
              <div className="flex min-h-14 items-center justify-between gap-3 border-b border-line px-4">
                <div className="min-w-0">
                  <Dialog.Title className="truncate font-mono text-secondary font-semibold">
                    {normalized.kind === 'image' ? normalized.path : normalized.file.path}
                  </Dialog.Title>
                  <p className="text-caption text-text-muted">
                    {formatBytes(
                      normalized.kind === 'image' ? normalized.size : normalized.file.size,
                    )}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <a
                    href={taskFileDownloadUrl(
                      taskId,
                      normalized.kind === 'image' ? normalized.path : normalized.file.path,
                    )}
                    download
                    aria-label={`${t('task.downloadFile')} ${normalized.kind === 'image' ? normalized.path : normalized.file.path}`}
                    title={t('task.downloadFile')}
                    className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <DownloadSimple aria-hidden size={20} />
                  </a>
                  <Dialog.Close
                    aria-label={t('detail.close')}
                    title={t('detail.close')}
                    className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={20} />
                  </Dialog.Close>
                </div>
              </div>
              <div className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto p-5">
                {normalized.kind === 'image' ? (
                  <img
                    src={normalized.src}
                    alt={normalized.path}
                    className="mx-auto block max-h-[68vh] max-w-full rounded-card object-contain"
                  />
                ) : normalized.kind === 'markdown' ? (
                  <RichText>{normalized.file.content}</RichText>
                ) : (
                  <pre className="font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] text-text-primary">
                    {normalized.file.content}
                  </pre>
                )}
                {normalized.kind !== 'image' && normalized.file.truncated && (
                  <p className="mt-3 text-caption text-text-muted">{t('task.filesTruncated')}</p>
                )}
              </div>
            </>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Section headings in the context rail: set apart from the label/value rows under them (DESIGN 6). */
export const railHeadingClass = 'px-1 text-secondary font-semibold text-text-secondary tablet:px-0';

/** Unified failed / stopped recovery card at the top of the main timeline. */
export function TaskRecoveryCard({
  task,
  hasFileChanges,
  toolStepCount,
  failedDetail,
  otherWorker,
  showAsk,
  offline,
  rawLogOpen,
  onToggleRawLog,
  canCleanWorkspace,
  isStandaloneDirty,
  confirmClean,
  cleanError,
  actionBusy,
  actionSettle,
  cleanSettle,
  onRetry,
  onTryOtherWorker,
  onResume,
  onAskClean,
  onCancelClean,
  onConfirmClean,
}: {
  task: Task;
  hasFileChanges: boolean;
  toolStepCount: number;
  failedDetail: string | undefined;
  otherWorker: string | undefined;
  showAsk: boolean;
  offline: boolean;
  rawLogOpen: boolean;
  onToggleRawLog: () => void;
  canCleanWorkspace: boolean;
  isStandaloneDirty: boolean;
  confirmClean: boolean;
  /** Why the last cleanup failed, shown next to its button. */
  cleanError?: string | undefined;
  actionBusy: string | undefined;
  actionSettle: SettleGuard;
  cleanSettle: SettleGuard;
  onRetry: () => void;
  onTryOtherWorker: () => void;
  onResume: () => void;
  onAskClean: () => void;
  onCancelClean: () => void;
  onConfirmClean: () => void;
}) {
  if (task.status === 'failed') {
    const showActions =
      !offline &&
      (Boolean(task.canResume) ||
        task.canRunAgain !== false ||
        (Boolean(otherWorker && showAsk) && task.workspaceState === 'cleaned') ||
        Boolean(failedDetail));

    return (
      <section aria-label={t('task.p4.failedTitle')} className="flex min-w-0 flex-col gap-2">
        <h2 className="px-1 text-secondary font-medium text-text-muted tablet:px-0">
          {t('task.p4.failedTitle')}
        </h2>
        <div className={`${cardClass} flex min-w-0 flex-col gap-3 p-4 tablet:px-6 tablet:py-5`}>
          <CollapsibleText
            text={task.error ?? t('task.failed')}
            maxChars={300}
            maxLines={6}
            clampClass="line-clamp-6"
            textClassName="text-body text-text-primary"
          />
          {!hasFileChanges && task.pushState !== 'pushed' && (
            <p className="text-secondary text-text-secondary">{t('task.p4.failedNoChanges')}</p>
          )}
          {showActions && (
            <div className="flex flex-wrap items-center gap-2">
              {Boolean(task.canResume) ? (
                <Button
                  variant="primary"
                  loading={actionBusy === 'resume'}
                  loadingLabel={t('task.resuming')}
                  disabled={actionBusy !== undefined}
                  onClick={actionSettle.guard(onResume, { moves: true })}
                >
                  {t('task.p4.resumeTask')}
                </Button>
              ) : (
                task.canRunAgain !== false && (
                  <Button
                    variant="primary"
                    loading={actionBusy === 'retry'}
                    loadingLabel={t('task.retrying')}
                    disabled={actionBusy !== undefined}
                    onClick={actionSettle.guard(onRetry, { moves: true })}
                  >
                    {t(task.sessionResumeFailed ? 'task.p4.continueFreshSession' : 'task.p4.retry')}
                  </Button>
                )
              )}
              {Boolean(task.canResume) && task.canRunAgain !== false && (
                <Button
                  variant="secondary"
                  loading={actionBusy === 'retry'}
                  loadingLabel={t('task.retrying')}
                  disabled={actionBusy !== undefined}
                  onClick={actionSettle.guard(onRetry, { moves: true })}
                >
                  {t('task.p4.retry')}
                </Button>
              )}
              {/* In the kept workspace the other agent just goes on; without one the assistant
                  starts a new task, so it has to be able to answer. */}
              {otherWorker &&
                (task.canRunAgain !== false || (showAsk && task.workspaceState === 'cleaned')) && (
                  <Button
                    variant="secondary"
                    loading={actionBusy === 'other'}
                    disabled={actionBusy !== undefined}
                    onClick={actionSettle.guard(onTryOtherWorker, { moves: true })}
                  >
                    {t('task.p4.tryOtherWorker', { runtime: otherWorker })}
                  </Button>
                )}
              {failedDetail && (
                <Button variant="ghost" aria-expanded={rawLogOpen} onClick={onToggleRawLog}>
                  {t(rawLogOpen ? 'task.p4.hideRawLog' : 'task.p4.viewRawLog')}
                </Button>
              )}
            </div>
          )}
          {rawLogOpen && failedDetail && (
            <pre
              tabIndex={0}
              className="max-h-64 overflow-auto rounded-mark bg-surface-sunken p-3 font-mono text-caption whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary"
            >
              {failedDetail}
            </pre>
          )}
        </div>
      </section>
    );
  }

  if (task.status === 'stopped') {
    const summaryText =
      task.summary && task.summary !== t('task.stopped')
        ? task.summary
        : toolStepCount > 0
          ? t('task.p4.stoppedAfterSteps', { count: toolStepCount })
          : t('task.stopped');

    return (
      <section aria-label={t('task.p4.stoppedTitle')} className="flex min-w-0 flex-col gap-2">
        <h2 className="px-1 text-secondary font-medium text-text-muted tablet:px-0">
          {t('task.p4.stoppedTitle')}
        </h2>
        <div className={`${cardClass} flex min-w-0 flex-col gap-3 p-4 tablet:px-6 tablet:py-5`}>
          <CollapsibleText
            text={summaryText}
            maxChars={300}
            maxLines={6}
            clampClass="line-clamp-6"
            textClassName="text-body text-text-primary"
          />
          {(Boolean(task.canResume) || canCleanWorkspace) && (
            <div className="flex flex-wrap items-center gap-2">
              {Boolean(task.canResume) && !confirmClean && !offline && (
                <Button
                  variant="secondary"
                  loading={actionBusy === 'resume'}
                  loadingLabel={t('task.resuming')}
                  disabled={actionBusy !== undefined}
                  onClick={cleanSettle.guard(onResume, { moves: true })}
                >
                  {t('task.p4.resumeTask')}
                </Button>
              )}
              {canCleanWorkspace && (
                <InlineWorkspaceCleanup
                  standaloneDirty={isStandaloneDirty}
                  confirming={confirmClean}
                  busy={actionBusy === 'clean'}
                  disabled={actionBusy !== undefined || offline}
                  error={cleanError}
                  settle={cleanSettle}
                  onAsk={onAskClean}
                  onCancel={onCancelClean}
                  onConfirm={onConfirmClean}
                />
              )}
            </div>
          )}
        </div>
      </section>
    );
  }

  return null;
}

/** Structured task metadata, boundary, audit link, and workspace cleanup for the context rail. */
function TaskUsageInfoRow({ usage }: { usage: TaskUsageSummary }) {
  const [open, setOpen] = useState(false);

  if (!usage.reported) {
    return (
      <div className="flex items-baseline justify-between gap-3 py-2.5 text-secondary">
        <dt className="shrink-0 text-text-muted">{t('task.usage.label')}</dt>
        <dd className="min-w-0 text-right text-text-muted" title={t('task.usage.unreportedNote')}>
          {t('task.usage.unreported')}
        </dd>
      </div>
    );
  }

  const hitRate = cacheHitPercent(usage);
  const detailLine =
    usage.cacheWrite > 0
      ? t('task.usage.detailLineWithWrite', {
          input: formatTokens(usage.input),
          cache: formatTokens(usage.cacheRead),
          write: formatTokens(usage.cacheWrite),
          output: formatTokens(usage.output),
        })
      : t('task.usage.detailLine', {
          input: formatTokens(usage.input),
          cache: formatTokens(usage.cacheRead),
          output: formatTokens(usage.output),
        });
  const callsLine =
    hitRate !== undefined
      ? t('task.usage.detailCallsWithRate', { calls: usage.calls, rate: hitRate })
      : t('task.usage.detailCalls', { calls: usage.calls });

  return (
    <div className="flex flex-col gap-1.5 py-2.5 text-secondary">
      <div className="flex items-center justify-between gap-3">
        <dt className="shrink-0 text-text-muted">{t('task.usage.label')}</dt>
        <dd className="min-w-0 text-right">
          <button
            type="button"
            aria-expanded={open}
            aria-label={t('task.usage.toggleAria')}
            onClick={() => setOpen((prev) => !prev)}
            className="inline-flex min-h-8 items-center gap-1 rounded-mark font-medium tabular-nums text-text-primary transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span>{formatTokens(usage.total)}</span>
            {open ? (
              <CaretDown aria-hidden size={14} className="text-text-muted" />
            ) : (
              <CaretRight aria-hidden size={14} className="text-text-muted" />
            )}
          </button>
        </dd>
      </div>
      {open && (
        <div className="rounded-row bg-surface-sunken px-3 py-2 font-mono text-caption tabular-nums text-text-secondary">
          <p>{detailLine}</p>
          <p className="mt-0.5 text-text-muted">{callsLine}</p>
          {usage.unreportedTurns && usage.unreportedTurns > 0 ? (
            <p className="mt-0.5 text-text-muted">
              {t('task.usage.partialUnreported', { count: usage.unreportedTurns })}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

function TaskStartupAuditRow({ entry }: { entry: AuditEntry }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const reason = approvalReasonText(entry.reasonCode);
  const mode = approvalModeText(entry.approvalMode);
  const summary = mode ?? reason?.short;
  if (!summary) return null;

  return (
    <div className="flex flex-col gap-1.5 py-1.5 text-secondary">
      <div className="flex items-center justify-between gap-3">
        <dt className="shrink-0 text-text-muted">{t('task.p4.proposalAuditLabel')}</dt>
        <dd className="min-w-0 text-right">
          {reason ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailId}
              aria-label={t('task.p4.proposalAuditToggleAria')}
              onClick={() => setOpen((prev) => !prev)}
              className="inline-flex min-h-11 items-center gap-1 rounded-mark font-medium text-text-primary transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <span className="min-w-0 truncate">{summary}</span>
              {open ? (
                <CaretDown aria-hidden size={14} className="shrink-0 text-text-muted" />
              ) : (
                <CaretRight aria-hidden size={14} className="shrink-0 text-text-muted" />
              )}
            </button>
          ) : (
            <span className="inline-flex min-h-11 items-center font-medium text-text-primary">
              {summary}
            </span>
          )}
        </dd>
      </div>
      {open && reason && (
        <div
          id={detailId}
          className="flex flex-col gap-1 rounded-row bg-surface-sunken px-3 py-2 text-caption text-text-secondary"
        >
          {mode && <p className="font-medium text-text-primary">{reason.short}</p>}
          <p className="[overflow-wrap:anywhere]">{reason.detail}</p>
        </div>
      )}
    </div>
  );
}

export { runtimeLimitNote };

export function TaskInfoSection({
  task,
  runtimeLabel,
  over,
  hasChanges = false,
  hasFiles = false,
  startupAudit,
  stepsRow,
}: {
  task: Task;
  runtimeLabel: string;
  over: boolean;
  hasChanges?: boolean;
  hasFiles?: boolean;
  startupAudit?: AuditEntry | undefined;
  stepsRow?: ReactNode | undefined;
}) {
  const limitNote = runtimeLimitNote(task);
  const turnCount = taskRounds(task);
  // A single turn with its context kept says nothing the composer doesn't (DESIGN 1.1).
  const sessionText =
    turnCount > 1 && task.sessionKept
      ? `${t('task.p4.turnsCount', { count: turnCount })} · ${t('task.p4.sessionKeptValue')}`
      : turnCount > 1
        ? t('task.p4.turnsCount', { count: turnCount })
        : undefined;
  const [limitOpen, setLimitOpen] = useState(false);
  const limitId = useId();
  const showWorkspace = shouldShowWorkspaceRow(task, { hasChanges, hasFiles });
  const workspaceText = !showWorkspace
    ? undefined
    : over && task.workspaceState === 'cleaned'
      ? t('task.p4.workspaceCleanedShort')
      : task.workspaceState === 'kept-unpushed'
        ? t('task.workspaceKeptUnpushed')
        : task.workspaceState === 'kept-dirty'
          ? t('task.workspaceKeptDirty')
          : undefined;

  return (
    <section aria-label={t('task.p4.infoTitle')} className="flex min-w-0 flex-col gap-3">
      <h2 className={railHeadingClass}>{t('task.p4.infoTitle')}</h2>

      <dl className="divide-y divide-line rounded-card bg-surface-card px-4 tablet:divide-y-0 tablet:rounded-none tablet:bg-transparent tablet:px-0">
        {(isPendingNextTask(task) || isWatchingTask(task)) && (
          <div className="flex items-baseline justify-between gap-3 py-2.5 text-secondary">
            <dt className="shrink-0 text-text-muted">{t('task.closure.statusLabel')}</dt>
            <dd
              className={
                'min-w-0 text-right font-semibold [overflow-wrap:anywhere] ' +
                (isPendingNextTask(task) ? 'text-status-needs-you' : 'text-accent')
              }
            >
              {isPendingNextTask(task)
                ? t('task.closure.pendingTitle')
                : task.closure?.watch?.summary || t('task.closure.watchingTitle')}
            </dd>
          </div>
        )}
        <div className="flex flex-col py-0.5 text-secondary">
          <div className="flex min-h-11 items-center justify-between gap-3">
            <dt className="shrink-0 text-text-muted">{t('task.workerLabel')}</dt>
            <dd className="flex min-w-0 items-center justify-end text-right [overflow-wrap:anywhere] text-text-primary">
              {limitNote ? (
                <button
                  type="button"
                  aria-expanded={limitOpen}
                  aria-controls={limitId}
                  title={t('task.p4.mandateNoteToggle')}
                  onClick={() => setLimitOpen((v) => !v)}
                  className="-mr-2 inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-button px-2 text-text-primary transition-colors hover:bg-surface-sunken"
                >
                  <span>{runtimeLabel}</span>
                  <Info aria-hidden size={16} className="shrink-0 text-text-muted" />
                  <span className="sr-only">{t('task.p4.mandateNoteToggle')}</span>
                </button>
              ) : (
                runtimeLabel
              )}
            </dd>
          </div>
          {limitNote && limitOpen && (
            <p
              id={limitId}
              className="pb-2 text-caption [overflow-wrap:anywhere] text-text-secondary"
            >
              {limitNote}
            </p>
          )}
        </div>

        {task.branch && (
          <div className="flex items-center justify-between gap-2 py-0.5 text-secondary">
            <dt className="shrink-0 text-text-muted">{t('task.branch')}</dt>
            <dd className="-mr-3 flex min-w-0 items-center justify-end">
              <span className="min-w-0 truncate font-mono text-text-primary" title={task.branch}>
                {task.branch}
              </span>
              <CopyIconButton
                text={task.branch}
                label={t('task.p4.copyBranch')}
                copiedLabel={t('task.p4.copiedBranch')}
              />
            </dd>
          </div>
        )}

        {sessionText && (
          <div className="flex items-baseline justify-between gap-3 py-2.5 text-secondary">
            <dt className="shrink-0 text-text-muted">{t('task.p4.sessionKeptLabel')}</dt>
            <dd className="min-w-0 text-right text-text-primary">{sessionText}</dd>
          </div>
        )}

        {task.usage && <TaskUsageInfoRow usage={task.usage} />}

        {stepsRow}

        {startupAudit && <TaskStartupAuditRow entry={startupAudit} />}

        {workspaceText && (
          <div className="flex items-baseline justify-between gap-3 py-2.5 text-secondary">
            <dt className="shrink-0 text-text-muted">{t('task.p4.workspaceLabel')}</dt>
            <dd className="min-w-0 text-right text-text-primary">{workspaceText}</dd>
          </div>
        )}
      </dl>
    </section>
  );
}

/**
 * Compact inline task header metadata strip (DESIGN 4): replaces the permanent right metadata
 * rail with one understated wrapping line directly beneath the task title, expanding Token usage,
 * external CLI sandbox notes, or startup approval details inline (zero popovers) and opening
 * Execution Steps directly in the zero-modal workbench.
 */
export function TaskHeaderMetaStrip({
  task,
  lineup,
  runtimeLabel,
  headerTime,
  over,
  hasChanges = false,
  hasFiles = false,
  startupAudit,
  toolSteps,
  effectiveBack,
  originChatMsg,
  onOpenSteps,
  onSaveAsRoutine,
}: {
  task: Task;
  /** The agents in turn, in place of the one worker, for a task with several. */
  lineup?: ReactNode;
  runtimeLabel: string;
  headerTime: string;
  over: boolean;
  hasChanges?: boolean;
  hasFiles?: boolean;
  startupAudit?: AuditEntry | undefined;
  toolSteps: readonly TaskStep[];
  effectiveBack?: PagePlace | undefined;
  originChatMsg?: ChatMessage | undefined;
  onOpenSteps: () => void;
  /** Optional 1-click handoff to Conversation to turn a completed task into a recurring Routine. */
  onSaveAsRoutine?: (() => void) | undefined;
}) {
  const [expandedDetail, setExpandedDetail] = useState<'usage' | 'limit' | 'audit' | null>(null);
  const [branchCopied, setBranchCopied] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();

  useEffect(() => {
    setExpandedDetail(null);
    setDetailsOpen(false);
    setBranchCopied(false);
  }, [task.id]);

  const toggleDetail = (kind: 'usage' | 'limit' | 'audit') =>
    setExpandedDetail((prev) => (prev === kind ? null : kind));

  const githubRepo = isGithubRepo(task.repository) ? task.repository : undefined;
  const limitNote = runtimeLimitNote(task);
  const turnCount = taskRounds(task);
  const sessionText =
    turnCount > 1 && task.sessionKept
      ? `${t('task.p4.turnsCount', { count: turnCount })} · ${t('task.p4.sessionKeptValue')}`
      : turnCount > 1
        ? t('task.p4.turnsCount', { count: turnCount })
        : undefined;

  const showWorkspace = shouldShowWorkspaceRow(task, { hasChanges, hasFiles });
  const workspaceText = !showWorkspace
    ? undefined
    : over && task.workspaceState === 'cleaned'
      ? t('task.p4.workspaceCleanedShort')
      : task.workspaceState === 'kept-unpushed'
        ? t('task.workspaceKeptUnpushed')
        : task.workspaceState === 'kept-dirty'
          ? t('task.workspaceKeptDirty')
          : undefined;

  const auditReason = startupAudit ? approvalReasonText(startupAudit.reasonCode) : undefined;
  const auditMode = startupAudit ? approvalModeText(startupAudit.approvalMode) : undefined;
  const auditSummary = auditMode ?? auditReason?.short;

  const actualToolSteps = toolSteps.filter((s) => s.kind !== 'thought' && s.kind !== 'text');
  const toolCount = actualToolSteps.length;
  const failedSteps = actualToolSteps.filter((s) => s.status === 'failed').length;
  const stepsValueLabel =
    toolCount > 0
      ? failedSteps > 0
        ? t('task.session.stepsCountFailed', { count: toolCount, failed: failedSteps })
        : t('task.session.stepsCount', { count: toolCount })
      : t('task.session.stepsProcessOnly');
  const stepsOpenAria =
    toolCount > 0
      ? t('task.session.stepsOpenAria', { count: toolCount })
      : t('task.session.stepsProcessOpenAria');

  const usage = task.usage;
  const hitRate = usage?.reported ? cacheHitPercent(usage) : undefined;
  const usageDetailLine = usage?.reported
    ? usage.cacheWrite > 0
      ? t('task.usage.detailLineWithWrite', {
          input: formatTokens(usage.input),
          cache: formatTokens(usage.cacheRead),
          write: formatTokens(usage.cacheWrite),
          output: formatTokens(usage.output),
        })
      : t('task.usage.detailLine', {
          input: formatTokens(usage.input),
          cache: formatTokens(usage.cacheRead),
          output: formatTokens(usage.output),
        })
    : undefined;
  const usageCallsLine = usage?.reported
    ? hitRate !== undefined
      ? t('task.usage.detailCallsWithRate', { calls: usage.calls, rate: hitRate })
      : t('task.usage.detailCalls', { calls: usage.calls })
    : undefined;

  const handleCopyBranch = () => {
    if (!task.branch || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(task.branch).then(() => {
      setBranchCopied(true);
      window.setTimeout(() => setBranchCopied(false), 1600);
    });
  };

  const hasInteractiveMeta = Boolean(usage || (startupAudit && auditSummary) || workspaceText);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {/* At a glance: how it stands, who does it, for how long, and what it did. */}
      <div className="flex flex-wrap items-center gap-x-2.5 text-secondary text-text-secondary tablet:gap-x-4">
        <StatusWord status={task.status} verbose />
        <span className="min-w-0 [overflow-wrap:anywhere]">{lineup ?? runtimeLabel}</span>
        <span className="tabular-nums">{headerTime}</span>
        {toolSteps.length > 0 && (
          <button
            type="button"
            aria-label={stepsOpenAria}
            onClick={onOpenSteps}
            className={
              'inline-flex min-h-11 cursor-pointer items-center gap-1 tabular-nums transition-colors ' +
              // A step that failed on the way to a finished task is a detail, not its outcome.
              (failedSteps > 0 && task.status === 'failed'
                ? 'text-status-failed'
                : 'text-text-secondary hover:text-text-primary')
            }
          >
            <span>{t('task.session.stepsLabel')}</span>
            <span>{stepsValueLabel}</span>
            <CaretRight aria-hidden size={12} className="shrink-0 text-text-muted" />
          </button>
        )}
        <button
          type="button"
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          onClick={() => setDetailsOpen((open) => !open)}
          className="inline-flex min-h-11 cursor-pointer items-center gap-1 transition-colors hover:text-text-primary"
        >
          {t('task.p4.details')}
          <CaretDown
            aria-hidden
            size={14}
            className={
              'text-text-muted transition-transform motion-reduce:transition-none ' +
              (detailsOpen ? 'rotate-180' : '')
            }
          />
        </button>
        {/* Only set when it was cleaned up or holds work that exists nowhere else. */}
        {workspaceText && <span className="[overflow-wrap:anywhere]">{workspaceText}</span>}
      </div>

      <div
        id={detailsId}
        hidden={!detailsOpen}
        className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-caption text-text-secondary [&[hidden]]:hidden"
      >
        {/* Group 1: Calm factual context (repo · branch · worker · time) */}
        <MetaLine
          className="text-caption text-text-secondary"
          items={[
            githubRepo ? (
              <a
                href={`https://github.com/${githubRepo}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-w-0 max-w-full items-center gap-1 py-0.5 font-mono [overflow-wrap:anywhere] text-accent hover:underline pointer-coarse:min-h-11"
              >
                <span>{githubRepo}</span>
                <ArrowSquareOut aria-hidden size={13} className="shrink-0" />
              </a>
            ) : task.repository ? (
              <span className="min-w-0 max-w-full font-mono [overflow-wrap:anywhere]">
                {repositoryLabel(task.repository)}
              </span>
            ) : task.repositories?.length ? (
              <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">
                {task.project
                  ? t('task.repos.whereProject', {
                      project: task.project,
                      count: task.repositories.length,
                    })
                  : t('task.repos.where', { count: task.repositories.length })}
              </span>
            ) : (
              <span className="text-text-muted">{t('task.standaloneWorkspace')}</span>
            ),

            task.branch && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                <span
                  className="max-w-44 truncate font-mono text-text-secondary"
                  title={task.branch}
                >
                  {task.branch}
                </span>
                <button
                  type="button"
                  onClick={handleCopyBranch}
                  aria-label={branchCopied ? t('task.p4.copiedBranch') : t('task.p4.copyBranch')}
                  title={branchCopied ? t('task.p4.copiedBranch') : t('task.p4.copyBranch')}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-mark text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary pointer-coarse:size-11"
                >
                  {branchCopied ? (
                    <Check aria-hidden size={13} className="qk-pop text-status-done" />
                  ) : (
                    <Copy aria-hidden size={13} />
                  )}
                </button>
              </span>
            ),

            limitNote ? (
              <button
                type="button"
                aria-expanded={expandedDetail === 'limit'}
                title={t('task.p4.mandateNoteToggle')}
                onClick={() => toggleDetail('limit')}
                className={
                  'inline-flex cursor-pointer items-center gap-1 rounded-mark px-1 py-0.5 font-mono transition-colors pointer-coarse:min-h-11 ' +
                  (expandedDetail === 'limit'
                    ? 'bg-surface-sunken text-text-primary'
                    : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                }
              >
                <span>{lineup ?? runtimeLabel}</span>
                <Info aria-hidden size={13} className="shrink-0 text-text-muted" />
                <span className="sr-only">{t('task.p4.mandateNoteToggle')}</span>
              </button>
            ) : null,

            sessionText && <span className="text-text-muted">{sessionText}</span>,

            task.origin?.kind === 'assistant' && effectiveBack !== 'chat' && (
              <a
                href={PATHS.chat}
                onClick={onLinkClick('chat')}
                title={
                  originChatMsg
                    ? t('task.p4.originFromChat', { time: clockTime(originChatMsg.at) })
                    : t('task.p4.originFromChatBare')
                }
                className="inline-flex items-center gap-0.5 py-0.5 text-accent hover:underline pointer-coarse:min-h-11"
              >
                <span>{t('task.p4.originChatShort')}</span>
                <CaretRight aria-hidden size={12} />
              </a>
            ),

            task.origin && task.origin.kind !== 'assistant' && task.origin.url && (
              <a
                href={task.origin.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-w-0 max-w-full items-center gap-1 py-0.5 text-accent hover:underline pointer-coarse:min-h-11"
              >
                <span className="min-w-0 truncate">{task.origin.label}</span>
                <ArrowSquareOut aria-hidden size={13} className="shrink-0" />
              </a>
            ),
          ]}
        />

        {/* Group 2: Quiet inspectable metadata triggers (Tokens, Execution Steps, Approval Mode, Workspace) */}
        {hasInteractiveMeta && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {usage &&
              (usage.reported ? (
                <button
                  type="button"
                  aria-expanded={expandedDetail === 'usage'}
                  aria-label={t('task.usage.toggleAria')}
                  onClick={() => toggleDetail('usage')}
                  className={
                    '-mx-1 inline-flex cursor-pointer items-center gap-0.5 rounded-mark px-1 py-0.5 tabular-nums transition-colors pointer-coarse:min-h-11 ' +
                    (expandedDetail === 'usage'
                      ? 'bg-surface-sunken text-text-primary'
                      : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                  }
                >
                  <span>{t('task.usage.turnTokens', { tokens: formatTokens(usage.total) })}</span>
                  <CaretDown
                    aria-hidden
                    size={12}
                    className={
                      'text-text-muted transition-transform motion-reduce:transition-none ' +
                      (expandedDetail === 'usage' ? 'rotate-180' : '')
                    }
                  />
                </button>
              ) : (
                <span className="text-text-muted" title={t('task.usage.unreportedNote')}>
                  {t('task.usage.unreported')}
                </span>
              ))}

            {startupAudit &&
              auditSummary &&
              (auditReason ? (
                <button
                  type="button"
                  aria-expanded={expandedDetail === 'audit'}
                  aria-label={t('task.p4.proposalAuditToggleAria')}
                  onClick={() => toggleDetail('audit')}
                  className={
                    '-mx-1 inline-flex cursor-pointer items-center gap-1 rounded-mark px-1 py-0.5 transition-colors pointer-coarse:min-h-11 ' +
                    (expandedDetail === 'audit'
                      ? 'bg-surface-sunken text-text-primary'
                      : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                  }
                >
                  <span className="text-text-muted">{t('task.p4.proposalAuditLabel')}</span>
                  <span className="font-medium text-text-primary">{auditSummary}</span>
                  <CaretDown
                    aria-hidden
                    size={12}
                    className={
                      'text-text-muted transition-transform motion-reduce:transition-none ' +
                      (expandedDetail === 'audit' ? 'rotate-180' : '')
                    }
                  />
                </button>
              ) : (
                <span className="inline-flex items-center gap-1">
                  <span className="text-text-muted">{t('task.p4.proposalAuditLabel')}</span>
                  <span className="font-medium text-text-primary">{auditSummary}</span>
                </span>
              ))}
          </div>
        )}
        {task.status === 'done' && onSaveAsRoutine && (
          <button
            type="button"
            onClick={onSaveAsRoutine}
            className="-mx-1 inline-flex cursor-pointer items-center gap-1 rounded-mark px-1.5 py-0.5 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary pointer-coarse:min-h-11"
          >
            <Repeat aria-hidden size={13} className="shrink-0" />
            <span>{t('task.saveAsRoutine')}</span>
          </button>
        )}
      </div>

      {/* Inline expandable detail strip (zero popovers, zero modals) */}
      {detailsOpen && expandedDetail === 'usage' && usage?.reported && (
        <div className="rounded-row border border-line bg-surface-sunken px-3 py-2 font-mono text-caption tabular-nums text-text-secondary">
          <p>{usageDetailLine}</p>
          <p className="mt-0.5 text-text-muted">{usageCallsLine}</p>
          {usage.unreportedTurns && usage.unreportedTurns > 0 ? (
            <p className="mt-0.5 text-text-muted">
              {t('task.usage.partialUnreported', { count: usage.unreportedTurns })}
            </p>
          ) : null}
        </div>
      )}

      {detailsOpen && expandedDetail === 'limit' && limitNote && (
        <p className="rounded-row border border-line bg-surface-sunken px-3 py-2 text-caption [overflow-wrap:anywhere] text-text-secondary">
          {limitNote}
        </p>
      )}

      {detailsOpen && expandedDetail === 'audit' && auditReason && (
        <div className="flex flex-col gap-0.5 rounded-row border border-line bg-surface-sunken px-3 py-2 text-caption text-text-secondary">
          {auditMode && <p className="font-medium text-text-primary">{auditReason.short}</p>}
          <p className="[overflow-wrap:anywhere]">{auditReason.detail}</p>
        </div>
      )}
    </div>
  );
}

/**
 * Quiet compact sticky bar revealed only once the hero header scrolls out of view (DESIGN 1.1, 4).
 * Never duplicates BackLink (owned by QuokkaTopBar) or Stop (merged into the bottom composer).
 */
export function TaskStickyBar({
  task,
  embedded,
  hideBack = false,
  effectiveBack,
  hasHistory,
  trailing,
}: {
  task: Task;
  embedded: boolean;
  hideBack?: boolean;
  effectiveBack: PagePlace | undefined;
  hasHistory: boolean;
  trailing?: ReactNode | undefined;
}) {
  return (
    <div className="sticky top-0 z-20 border-b border-line bg-surface-grouped tablet:bg-surface-page">
      <div
        className={
          'mx-auto flex min-h-12 w-full items-center gap-3 ' +
          (embedded ? 'px-4' : 'max-w-(--qk-reading-width) px-4 tablet:px-8')
        }
      >
        {!embedded && !hideBack && effectiveBack && (
          <BackLink from={effectiveBack} hasHistory={hasHistory} className="shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <StatusMark status={task.status} />
          <span className="min-w-0 truncate text-secondary font-semibold text-text-primary">
            {task.title}
          </span>
        </div>
        {trailing && <div className="flex shrink-0 items-center gap-1">{trailing}</div>}
      </div>
    </div>
  );
}
