// Task detail page (DESIGN 2, 4, 8, 13; Today redesign §5.6): container-query two-column desktop
// layout (reading-width chronological timeline + sticky context/artifacts rail), unified 3-slot
// structure across all 6 states, sticky compact top bar on scroll, fixed bottom composer dock,
// per-file DiffView, and watchdog alerts.
import { Dialog } from '@base-ui/react/dialog';
import {
  auditPage,
  canAskAssistant,
  cancelQueuedInstruction,
  cleanStepTitle,
  cleanTaskWorkspace,
  clockTime,
  composerPlaceholder,
  fetchTaskAutoAllowedCounts,
  compactStepTitle,
  dayAndTime,
  dayKey,
  defaultDiffPreviewMode,
  filterToolSteps,
  findTaskStartupAudit,
  formatTokens,
  instructTask,
  isGithubRepo,
  isPendingNextTask,
  isProseFile,
  mergeTaskSteps,
  parseDiffFiles,
  parseDiffLines,
  previewableSourceFilePath,
  promoteQueuedInstruction,
  resumeTask,
  safeSourceExternalUrl,
  selectTaskPlanWindow,
  selectTaskSourcesWindow,
  selectTaskWatchdogAlert,
  selectVisibleTaskSteps,
  stopTask,
  taskDiff,
  taskElapsedMs,
  taskFile,
  taskFiles,
  taskOriginMessage,
  taskSteps,
  taskTurns,
  taskTurnView,
  uploadAttachment,
  type DiffFile,
  type NeedsYouState,
  type ParsedDiff,
  type TaskAutoAllowedCounts,
} from '@quokka/client-core';
import type {
  Approval,
  AuditEntry,
  ChatAttachment,
  Task,
  TaskDiff,
  TaskFile,
  TaskFileContent,
  TaskResearch,
  TaskResearchPlanStep,
  TaskStep,
  TaskTurn,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowSquareOut,
  ArrowUp,
  ArrowUUpLeft,
  CaretDown,
  CaretRight,
  Check,
  FileText,
  GitDiff,
  LockSimple,
  MagnifyingGlassMinus,
  Paperclip,
  X,
} from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApprovalCard, SettledCard } from '../components/approval-card.tsx';
import { EmptyState, SignedOut, SkeletonRows } from '../components/parts.tsx';
import { RichText } from '../components/rich-text.tsx';
import {
  FoldableRegion,
  railHeadingClass,
  TaskFilePreviewDialog,
  TaskInfoSection,
  TaskInitialGoal,
  TaskRecoveryCard,
  TaskReplyBlock,
  TaskStickyBar,
  TaskWatchdogBanner,
  WorkspaceFilesCard,
} from '../components/task-detail-parts.tsx';
import {
  ended,
  extractTaskResearchData,
  formatResearchSourceMeta,
  StatusWord,
} from '../components/task-parts.tsx';
import { TaskReposCard } from '../components/task-repos-card.tsx';
import { TaskNextCard } from '../components/task-next-card.tsx';
import { useShell } from '../lib/shell-context.ts';
import {
  Alert,
  backdropClass,
  BackLink,
  Button,
  cardClass,
  CollapsibleText,
  dialogPopupMotionClass,
  ImagePreviewDialog,
  OfflineBanner,
  ScrollToBottomButton,
  SegmentedControl,
  useScrollAway,
  useSettle,
  WorkingRing,
  type SettleGuard,
  OutsideWorkspaceTag,
} from '../components/ui.tsx';
import {
  ACCEPTED_CHAT_ATTACHMENTS,
  isImageChatAttachment,
  MAX_ATTACHMENTS,
  normalizeImageMime,
  prepareAttachmentForUpload,
} from '../lib/image.ts';
import {
  backLinkTarget,
  navigateTo,
  onLinkClick,
  openedFrom,
  PATHS,
  routeOf,
  type Place,
} from '../lib/router.ts';
import { useSettledCards } from '../lib/settled-cards.ts';
import { duration } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';
import { setAssistantPrefill } from './chat.tsx';

const THINKING_LABELS = {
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

const TWO_COL_MIN_WIDTH = 920;

function formatThinking(level: string): string {
  const key = THINKING_LABELS[level as keyof typeof THINKING_LABELS];
  return key ? t(key) : level;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatTaskHeaderTime(
  task: Task,
  steps: readonly TaskStep[] | undefined,
  now: number,
): string {
  const over = ended(task);
  const pendingNext = isPendingNextTask(task);
  const sameDay = dayKey(task.updatedAt) === dayKey(new Date(now).toISOString());
  const when = sameDay ? clockTime(task.updatedAt) : dayAndTime(task.updatedAt, now);

  if (pendingNext) {
    if (task.durationMs !== undefined && task.durationMs >= 1000) {
      return t('task.closure.turnEndedWithDuration', { when, time: duration(task.durationMs) });
    }
    return t('task.closure.turnEndedAt', { when });
  }

  if (!over) {
    const elapsed = taskElapsedMs(task, now);
    if (elapsed < 60_000 && (task.turnCount ?? 1) <= 1 && (steps?.length ?? 0) <= 2) {
      return t('task.p4.justStarted');
    }
    const multi = (task.turnCount ?? 1) > 1;
    return t(multi ? 'task.elapsedTurn' : 'task.elapsed', { time: duration(elapsed) });
  }

  if (task.status === 'done') {
    if (task.durationMs !== undefined && task.durationMs >= 1000) {
      return t('task.p4.doneTimeWithDuration', { when, time: duration(task.durationMs) });
    }
    return when;
  }

  if (task.status === 'failed') {
    const toolSteps = filterToolSteps([...(steps ?? [])]);
    const failedIdx = toolSteps.findIndex((s) => s.status === 'failed');
    if (failedIdx >= 0) {
      return t('task.p4.failedAtStep', { when, step: failedIdx + 1 });
    }
    return when;
  }

  return when;
}

/** Read task steps once per task/turn/status transition, then merge SSE liveSteps incrementally. */
function useSteps(
  task: Task | undefined,
  live: TaskStep[] | undefined,
  initial?: TaskStep[],
): TaskStep[] | undefined {
  const [fetched, setFetched] = useState<TaskStep[] | undefined>(initial);
  const id = task?.id;
  const status = task?.status;
  const turns = task?.turnCount ?? 0;
  useEffect(() => {
    if (!id || initial !== undefined) return;
    let current = true;
    void taskSteps(id).then((result) => {
      if (current && result.ok) setFetched(result.value);
    });
    return () => {
      current = false;
    };
  }, [id, status, turns, initial]);
  return useMemo(() => mergeTaskSteps(fetched, live), [fetched, live]);
}

/** Read multi-turn records whenever task status, turnCount, or summary changes. */
function useTurns(
  task: Task | undefined,
  initial?: TaskTurn[],
  refreshKey = 0,
): [
  TaskTurn[] | undefined,
  (updater: (prev: TaskTurn[] | undefined) => TaskTurn[] | undefined) => void,
] {
  const [turns, setTurns] = useState<TaskTurn[] | undefined>(initial);
  const id = task?.id;
  const status = task?.status;
  const count = task?.turnCount ?? 0;
  const summary = task?.summary;
  const updatedAt = task?.updatedAt;
  useEffect(() => {
    if (initial !== undefined) {
      setTurns(initial);
      return;
    }
    setTurns(undefined);
  }, [id, initial]);
  useEffect(() => {
    if (!id || initial !== undefined) return;
    let current = true;
    void taskTurns(id).then((result) => {
      if (current && result.ok) setTurns(result.value);
    });
    return () => {
      current = false;
    };
  }, [id, status, count, summary, updatedAt, refreshKey, initial]);
  return [initial ?? turns, setTurns];
}

/**
 * Read git diff on task open, on status/turn/workspace changes, and debounced when tool steps
 * finish during an active run so newly written files appear live without polling on every read.
 */
function useDiff(
  task: Task | undefined,
  steps: TaskStep[] | undefined,
  initial?: TaskDiff,
): TaskDiff | undefined {
  const [diff, setDiff] = useState<TaskDiff | undefined>(initial);
  const id = task?.id;
  const hasRepo = Boolean(task?.branch || task?.repository || task?.repositories?.length);
  const status = task?.status;
  const count = task?.turnCount ?? 0;
  const ws = task?.workspaceState;
  const toolDoneCount = useMemo(
    () => (steps ?? []).filter((s) => s.kind === 'tool' && s.status === 'done').length,
    [steps],
  );

  useEffect(() => {
    if (initial !== undefined) {
      setDiff(initial);
      return;
    }
    if (!id || !hasRepo || ws === 'cleaned') {
      setDiff(undefined);
      return;
    }
    let current = true;
    void taskDiff(id).then((result) => {
      if (current && result.ok) setDiff(result.value);
    });
    return () => {
      current = false;
    };
  }, [id, hasRepo, status, count, ws, initial]);

  useEffect(() => {
    if (
      initial !== undefined ||
      !id ||
      !hasRepo ||
      ws === 'cleaned' ||
      status !== 'running' ||
      toolDoneCount === 0
    ) {
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      void taskDiff(id).then((result) => {
        if (current && result.ok) setDiff(result.value);
      });
    }, 1200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [id, hasRepo, ws, status, toolDoneCount, initial]);

  return diff;
}

/** Read workspace files for standalone (non-repository) tasks. */
function useWorkspaceFiles(task: Task | undefined): TaskFile[] | undefined {
  const [files, setFiles] = useState<TaskFile[] | undefined>();
  const id = task?.id;
  const standalone = Boolean(
    task && !task.branch && !task.repository && !task.repositories?.length,
  );
  const status = task?.status;
  const count = task?.turnCount ?? 0;
  const ws = task?.workspaceState;
  useEffect(() => {
    if (!id || !standalone || ws === 'cleaned') {
      setFiles(undefined);
      return;
    }
    let current = true;
    void taskFiles(id).then((result) => {
      if (current && result.ok) setFiles(result.value);
    });
    return () => {
      current = false;
    };
  }, [id, standalone, status, count, ws]);
  return files;
}

/**
 * Count a finished task's auto-allowed steps on the daemon, over its whole record and split by
 * where they landed (#203), for the TaskDone summary link.
 */
function useTaskAutoAuditCounts(task: Task | undefined): TaskAutoAllowedCounts | undefined {
  const [counts, setCounts] = useState<TaskAutoAllowedCounts | undefined>();
  const id = task?.id;
  const isDone = task?.status === 'done';
  useEffect(() => {
    if (!id || !isDone) {
      setCounts(undefined);
      return;
    }
    let current = true;
    void fetchTaskAutoAllowedCounts((q) => auditPage(q), id).then((res) => {
      if (current && res.ok) setCounts(res.value);
    });
    return () => {
      current = false;
    };
  }, [id, isDone]);
  return counts;
}

/** Read task-scoped startup proposal/approval audit entry for the task detail metadata section (#183). */
function useTaskStartupAudit(task: Task | undefined, initial?: AuditEntry): AuditEntry | undefined {
  const [entry, setEntry] = useState<AuditEntry | undefined>(initial);
  const id = task?.id;
  useEffect(() => {
    if (initial !== undefined) {
      setEntry(initial);
      return;
    }
    if (!id) {
      setEntry(undefined);
      return;
    }
    let current = true;
    void auditPage({ taskId: id, limit: 30 }).then((res) => {
      if (!current || !res.ok) return;
      setEntry(findTaskStartupAudit(res.value.entries));
    });
    return () => {
      current = false;
    };
  }, [id, initial]);
  return initial ?? entry;
}

const PHONE_MEDIA_QUERY = '(max-width: 639px)';

function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(PHONE_MEDIA_QUERY).matches : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(PHONE_MEDIA_QUERY);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return phone;
}

/**
 * Parse `git diff --stat` lines (either from TaskDiff.stat or a push approval preview) into
 * per-file added/removed rows when a full unified patch is unavailable.
 */
export function parseDiffStatFiles(raw: string | undefined): ParsedDiff {
  if (!raw) return { files: [], added: 0, removed: 0 };
  const files: DiffFile[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*([^|\r\n]+?)\s+\|\s+(\d+)\s+(\+*)(-*)\s*$/);
    if (!match) continue;
    const path = match[1]!.trim();
    const total = Number(match[2]);
    const plus = match[3]!.length;
    const minus = match[4]!.length;
    if (!path || !Number.isFinite(total)) continue;

    let added = 0;
    let removed = 0;
    if (plus + minus === 0) {
      added = 0;
      removed = 0;
    } else if (plus + minus === total) {
      added = plus;
      removed = minus;
    } else if (minus === 0) {
      added = total;
    } else if (plus === 0) {
      removed = total;
    } else {
      added = Math.round((total * plus) / (plus + minus));
      removed = Math.max(0, total - added);
    }
    files.push({ path, added, removed, lines: [], status: 'modified' });
    totalAdded += added;
    totalRemoved += removed;
  }

  return { files, added: totalAdded, removed: totalRemoved };
}

function splitFilePath(path: string): { name: string; dir: string } {
  const idx = path.lastIndexOf('/');
  if (idx < 0) return { name: path, dir: '' };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx + 1) };
}

/** Soft-amber short approval card for phone task detail (PhoneTask, Today redesign §5.2/§5.6). */
function PhoneTaskApprovalCard({ approval }: { approval: Approval }) {
  const irreversible = approval.confirmFloor || !approval.reversible;
  const effectText = t(irreversible ? 'approval.irreversible' : 'approval.reversible');
  const meta = approval.why
    ? t('task.p4.approvalMeta', { effect: effectText, why: approval.why })
    : effectText;
  const href = `/today?approval=${encodeURIComponent(approval.id)}`;

  return (
    <article
      aria-label={approval.what}
      className="flex flex-col gap-4 rounded-card bg-status-needs-you-soft p-4"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <h2 className="line-clamp-2 text-heading font-semibold [overflow-wrap:anywhere] text-text-primary">
          {approval.what}
        </h2>
        <span className="inline-flex min-w-0 items-start gap-2 text-secondary text-text-secondary">
          {irreversible ? (
            <LockSimple aria-hidden size={16} className="mt-1 shrink-0" />
          ) : (
            <ArrowUUpLeft aria-hidden size={16} className="mt-1 shrink-0" />
          )}
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{meta}</span>
        </span>
      </div>
      <a
        href={href}
        onClick={onLinkClick(href, 'tasks')}
        className="flex min-h-12 items-center justify-center rounded-full bg-accent text-body font-semibold text-accent-on transition-opacity hover:opacity-90"
      >
        {t('task.p4.reviewAndDecide')}
      </a>
    </article>
  );
}

/** Files listed before "查看全部" in a task's changes. */
const DIFF_FILES_SHOWN = 5;

/** A changed file on one line: its name, then its folder muted; the whole path on hover. */
const diffFileNameClass = 'flex min-w-0 flex-1 items-baseline gap-2 font-mono text-secondary';

function DiffCounts({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-2 font-mono text-secondary tabular-nums">
      {added > 0 && <span className="text-diff-added">+{added}</span>}
      {removed > 0 && <span className="text-diff-removed">−{removed}</span>}
    </span>
  );
}

function isMarkdownDiffFile(file: Pick<DiffFile, 'path' | 'status'>): boolean {
  const lower = file.path.toLowerCase();
  return (lower.endsWith('.md') || lower.endsWith('.markdown')) && file.status !== 'deleted';
}

function PatchBlock({
  lines,
  unbounded = false,
  wrapLines = false,
}: {
  lines: string[];
  unbounded?: boolean;
  wrapLines?: boolean;
}) {
  const parsed = useMemo(() => parseDiffLines(lines), [lines]);
  return (
    <div
      tabIndex={0}
      className={
        'bg-surface-sunken py-2 font-mono text-caption ' +
        (wrapLines ? 'overflow-x-hidden ' : 'overflow-x-auto ') +
        (unbounded ? '' : 'max-h-96 overflow-y-auto')
      }
    >
      <div className={wrapLines ? 'min-w-0' : 'min-w-max'}>
        {parsed.map((line, i) => {
          const rowCls =
            line.kind === 'add'
              ? 'bg-diff-added/10 text-diff-added'
              : line.kind === 'remove'
                ? 'bg-diff-removed/10 text-diff-removed'
                : line.kind === 'hunk'
                  ? 'bg-surface-card/60 text-text-muted'
                  : 'text-text-primary';
          return (
            <div key={i} className={`flex px-2 leading-5 ${rowCls}`}>
              <span
                aria-hidden
                className="w-9 shrink-0 pr-2 text-right text-text-muted/70 select-none"
              >
                {line.oldNum ?? ''}
              </span>
              <span
                aria-hidden
                className="w-9 shrink-0 pr-3 text-right text-text-muted/70 select-none"
              >
                {line.newNum ?? ''}
              </span>
              <span
                className={
                  wrapLines
                    ? 'min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]'
                    : 'whitespace-pre'
                }
              >
                {line.text || ' '}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

type PreviewCacheEntry =
  | { state: 'loading' }
  | { state: 'ready'; file: TaskFileContent }
  | { state: 'error'; message: string };

function DiffFileBody({
  file,
  unbounded = false,
  previewMode,
  previewEntry,
}: {
  file: DiffFile;
  unbounded?: boolean;
  previewMode: boolean;
  previewEntry?: PreviewCacheEntry | undefined;
}) {
  const canPreviewMd = isMarkdownDiffFile(file);
  if (canPreviewMd && previewMode) {
    return (
      <div
        className={
          'min-w-0 border-t border-line bg-surface-card p-5 ' +
          (!unbounded ? 'max-h-96 overflow-y-auto' : '')
        }
      >
        {!previewEntry || previewEntry.state === 'loading' ? (
          <p className="inline-flex items-center gap-2 text-caption text-text-muted">
            <WorkingRing size="xs" tone="accent" />
            {t('task.diffLoadingPreview')}
          </p>
        ) : previewEntry.state === 'error' ? (
          <p className="text-caption text-status-failed">{previewEntry.message}</p>
        ) : (
          <>
            <RichText>{previewEntry.file.content}</RichText>
            {previewEntry.file.truncated && (
              <p className="mt-3 text-caption text-text-muted">{t('task.filesTruncated')}</p>
            )}
          </>
        )}
      </div>
    );
  }
  return <PatchBlock lines={file.lines} unbounded={unbounded} wrapLines={isProseFile(file.path)} />;
}

function MdModeToggle({
  previewMode,
  onTogglePreview,
}: {
  previewMode: boolean;
  onTogglePreview: (mode: boolean) => void;
}) {
  return (
    <SegmentedControl
      surface="page"
      aria-label={t('task.diffPreviewMode')}
      value={previewMode ? 'preview' : 'source'}
      onChange={(next) => onTogglePreview(next === 'preview')}
      options={[
        { value: 'source', label: t('task.diffSourceMode') },
        { value: 'preview', label: t('task.diffPreviewMode') },
      ]}
      className="shrink-0"
    />
  );
}

function DiffFileSection({
  file,
  isOpen,
  onToggle,
  unbounded = false,
  previewMode,
  onTogglePreview,
  previewEntry,
  sectionRef,
}: {
  file: DiffFile;
  isOpen: boolean;
  onToggle: () => void;
  unbounded?: boolean;
  previewMode: boolean;
  onTogglePreview: (mode: boolean) => void;
  previewEntry?: PreviewCacheEntry | undefined;
  sectionRef?: ((el: HTMLDivElement | null) => void) | undefined;
}) {
  const canPreviewMd = isMarkdownDiffFile(file);
  const statusLabel =
    file.status === 'added'
      ? t('task.diffAddedBadge')
      : file.status === 'deleted'
        ? t('task.diffDeletedBadge')
        : undefined;

  return (
    <div ref={sectionRef}>
      <div className="flex min-h-11 flex-wrap items-center gap-2 bg-surface-card px-4 py-1 transition-colors hover:bg-surface-sunken">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-3 py-2 text-left text-secondary"
        >
          <span className="min-w-0 flex-1 font-mono break-all text-text-primary" title={file.path}>
            {file.path}
          </span>
          {statusLabel && (
            <span
              className={
                'shrink-0 rounded-mark px-1.5 py-0.5 text-caption ' +
                (file.status === 'added'
                  ? 'bg-diff-added/10 text-diff-added'
                  : 'bg-diff-removed/10 text-diff-removed')
              }
            >
              {statusLabel}
            </span>
          )}
          <DiffCounts added={file.added} removed={file.removed} />
        </button>
        {canPreviewMd && isOpen && (
          <MdModeToggle previewMode={previewMode} onTogglePreview={onTogglePreview} />
        )}
      </div>
      {isOpen && (
        <DiffFileBody
          file={file}
          unbounded={unbounded}
          previewMode={previewMode}
          previewEntry={previewEntry}
        />
      )}
    </div>
  );
}

/**
 * Per-file collapsible DiffView (DESIGN 4): shows file count + diff.added/diff.removed totals in
 * its header, adapts to container width via `@container task`, opens directly into the fullscreen
 * modal at the clicked file when placed in the desktop right rail, and folds inline in single-col.
 */
function DiffView({
  taskId,
  diff,
  parsed,
  taskTitle,
  openModalSignal = 0,
  preferModalInRail = false,
}: {
  taskId: string;
  diff: TaskDiff;
  parsed: ParsedDiff;
  taskTitle: string;
  openModalSignal?: number;
  /** When true (two-column right rail), clicking a file opens fullscreen jumped to that file. */
  preferModalInRail?: boolean;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [openFiles, setOpenFiles] = useState<Record<string, boolean>>({});
  const [modalOpenFiles, setModalOpenFiles] = useState<Record<string, boolean>>({});
  const [previewModes, setPreviewModes] = useState<Record<string, boolean>>({});
  const [previewCache, setPreviewCache] = useState<Record<string, PreviewCacheEntry>>({});
  const requestedPreviewsRef = useRef<Set<string>>(new Set());
  const modalFileRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (openModalSignal > 0) setFullscreen(true);
  }, [openModalSignal]);

  useEffect(() => {
    requestedPreviewsRef.current = new Set();
    setPreviewCache({});
    setPreviewModes({});
    setShowAllFiles(false);
  }, [taskId, diff.patch]);

  const loadPreview = (path: string) => {
    if (requestedPreviewsRef.current.has(path)) return;
    requestedPreviewsRef.current.add(path);
    setPreviewCache((prev) => ({ ...prev, [path]: { state: 'loading' } }));
    void taskFile(taskId, path).then((res) => {
      setPreviewCache((prev) => ({
        ...prev,
        [path]: res.ok
          ? { state: 'ready', file: res.value }
          : { state: 'error', message: res.message ?? t('task.filesNotFound') },
      }));
    });
  };

  // Automatically fetch rendered Markdown for any opened file whose effective mode is preview
  // (including newly added `.md`/`.markdown` files that default to preview per DESIGN 4).
  useEffect(() => {
    for (let idx = 0; idx < parsed.files.length; idx++) {
      const file = parsed.files[idx]!;
      if (!isMarkdownDiffFile(file)) continue;
      const preview = previewModes[file.path] ?? defaultDiffPreviewMode(file);
      if (!preview) continue;
      const openInline = !preferModalInRail && Boolean(openFiles[file.path]);
      const openInModal =
        fullscreen && (modalOpenFiles[file.path] ?? (parsed.files.length <= 6 || idx < 3));
      if (openInline || openInModal) {
        loadPreview(file.path);
      }
    }
  }, [
    fullscreen,
    openFiles,
    modalOpenFiles,
    previewModes,
    parsed.files,
    preferModalInRail,
    taskId,
    diff.patch,
  ]);

  const hasFiles = parsed.files.length > 0;
  const hasPatch = Boolean(diff.patch.trim()) && parsed.files.some((f) => f.lines.length > 0);
  if (!hasFiles && !diff.stat && !diff.patch) return null;

  const effectivePreviewMode = (file: DiffFile) =>
    previewModes[file.path] ?? defaultDiffPreviewMode(file);

  const setFilePreviewMode = (path: string, mode: boolean) => {
    setPreviewModes((prev) => ({ ...prev, [path]: mode }));
    if (mode) loadPreview(path);
  };

  const isInlineOpen = (path: string) => openFiles[path] ?? false;
  const toggleInlineFile = (path: string) =>
    setOpenFiles((prev) => ({ ...prev, [path]: !isInlineOpen(path) }));

  const defaultModalExpanded = (idx: number) => parsed.files.length <= 6 || idx < 3;
  const isModalOpen = (path: string, idx: number) =>
    modalOpenFiles[path] ?? defaultModalExpanded(idx);
  const toggleModalFile = (path: string, idx: number) =>
    setModalOpenFiles((prev) => ({ ...prev, [path]: !isModalOpen(path, idx) }));

  const allModalExpanded =
    hasFiles && parsed.files.every((file, idx) => isModalOpen(file.path, idx));
  const toggleAllModal = () => {
    const next = !allModalExpanded;
    const map: Record<string, boolean> = {};
    for (const file of parsed.files) map[file.path] = next;
    setModalOpenFiles(map);
  };

  const jumpToModalFile = (path: string) => {
    setModalOpenFiles((prev) => ({ ...prev, [path]: true }));
    requestAnimationFrame(() => {
      const reduced =
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      modalFileRefs.current[path]?.scrollIntoView({
        behavior: reduced ? 'auto' : 'smooth',
        block: 'start',
      });
    });
  };

  const handleFilePress = (path: string) => {
    if (preferModalInRail && hasPatch) {
      setFullscreen(true);
      setModalOpenFiles((prev) => ({ ...prev, [path]: true }));
      window.setTimeout(() => jumpToModalFile(path), 60);
      return;
    }
    toggleInlineFile(path);
  };

  const renderFiles = (inModal: boolean) => (
    <div className="divide-y divide-line">
      {hasFiles ? (
        parsed.files.map((file, idx) => (
          <DiffFileSection
            key={file.path}
            file={file}
            isOpen={inModal ? isModalOpen(file.path, idx) : isInlineOpen(file.path)}
            onToggle={() =>
              inModal ? toggleModalFile(file.path, idx) : toggleInlineFile(file.path)
            }
            unbounded={inModal}
            previewMode={effectivePreviewMode(file)}
            onTogglePreview={(mode) => setFilePreviewMode(file.path, mode)}
            previewEntry={previewCache[file.path]}
            sectionRef={
              inModal
                ? (el) => {
                    modalFileRefs.current[file.path] = el;
                  }
                : undefined
            }
          />
        ))
      ) : (
        <div className="p-4">
          {diff.stat && (
            <pre
              tabIndex={0}
              className="overflow-x-auto rounded-mark bg-surface-sunken p-3 font-mono text-caption whitespace-pre text-text-secondary"
            >
              {diff.stat}
            </pre>
          )}
        </div>
      )}
      {diff.truncated && (
        <p className="px-4 py-2 text-caption text-text-muted">{t('task.diffTruncated')}</p>
      )}
    </div>
  );

  return (
    <>
      <section aria-label={t('task.p4.changesTitle')} className="flex min-w-0 flex-col gap-2">
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-2 px-1 tablet:px-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <h2 className="text-secondary font-semibold text-text-secondary">
              {hasFiles
                ? `${t('task.p4.changesTitle')} · ${t('task.p4.diffSummary', { count: parsed.files.length })}`
                : t('task.p4.changesTitle')}
            </h2>
            {hasFiles && <DiffCounts added={parsed.added} removed={parsed.removed} />}
          </div>
          {hasPatch && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              aria-label={t('task.diffFullscreen')}
              title={t('task.diffFullscreen')}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-button px-2.5 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <GitDiff aria-hidden size={16} />
              <span>{t('task.diffViewFull')}</span>
            </button>
          )}
        </div>

        {/* File list: one line per file (name, then its folder muted), the first few only */}
        <div className="flex min-w-0 flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-card tablet:rounded-none tablet:border-y tablet:border-line tablet:bg-transparent">
          {hasFiles ? (
            (showAllFiles ? parsed.files : parsed.files.slice(0, DIFF_FILES_SHOWN)).map((file) => {
              const { name, dir } = splitFilePath(file.path);
              const expandable = file.lines.length > 0;
              const isOpen = expandable && !preferModalInRail && isInlineOpen(file.path);
              const canPreviewMd = expandable && isMarkdownDiffFile(file);
              const previewMode = effectivePreviewMode(file);
              return (
                <div key={file.path} className="min-w-0">
                  <div className="flex min-h-11 flex-wrap items-center gap-2 px-4 py-1 tablet:px-0">
                    {expandable ? (
                      <button
                        type="button"
                        aria-expanded={preferModalInRail ? undefined : isOpen}
                        onClick={() => handleFilePress(file.path)}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 py-2 text-left transition-opacity hover:opacity-80"
                      >
                        <span className={diffFileNameClass} title={file.path}>
                          <span className="min-w-0 shrink truncate text-text-primary">{name}</span>
                          {dir && (
                            <span className="min-w-0 flex-1 truncate text-caption text-text-muted">
                              {dir}
                            </span>
                          )}
                        </span>
                        <DiffCounts added={file.added} removed={file.removed} />
                      </button>
                    ) : (
                      <div className="flex min-h-11 min-w-0 flex-1 items-center gap-3 py-2">
                        <span className={diffFileNameClass} title={file.path}>
                          <span className="min-w-0 shrink truncate text-text-primary">{name}</span>
                          {dir && (
                            <span className="min-w-0 flex-1 truncate text-caption text-text-muted">
                              {dir}
                            </span>
                          )}
                        </span>
                        <DiffCounts added={file.added} removed={file.removed} />
                      </div>
                    )}
                    {canPreviewMd && isOpen && (
                      <MdModeToggle
                        previewMode={previewMode}
                        onTogglePreview={(mode) => setFilePreviewMode(file.path, mode)}
                      />
                    )}
                  </div>
                  {isOpen && (
                    <div className="mx-4 mb-3 overflow-hidden rounded-row border border-line tablet:mx-0">
                      <DiffFileBody
                        file={file}
                        previewMode={previewMode}
                        previewEntry={previewCache[file.path]}
                      />
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            <div className="p-4 tablet:px-0">
              {diff.stat && (
                <pre
                  tabIndex={0}
                  className="overflow-x-auto rounded-mark bg-surface-sunken p-3 font-mono text-caption whitespace-pre text-text-secondary"
                >
                  {diff.stat}
                </pre>
              )}
            </div>
          )}
          {hasFiles && parsed.files.length > DIFF_FILES_SHOWN && !showAllFiles && (
            <button
              type="button"
              onClick={() =>
                preferModalInRail && hasPatch ? setFullscreen(true) : setShowAllFiles(true)
              }
              className="flex min-h-11 items-center gap-1 px-4 text-left text-secondary font-medium text-text-secondary transition-colors hover:text-text-primary tablet:px-0"
            >
              {t('task.p4.diffShowAll', { count: parsed.files.length })}
              <CaretRight aria-hidden size={16} />
            </button>
          )}
          {diff.truncated && (
            <p className="px-4 py-2 text-caption text-text-muted tablet:px-0">
              {t('task.diffTruncated')}
            </p>
          )}
        </div>
      </section>

      <Dialog.Root open={fullscreen} onOpenChange={setFullscreen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={backdropClass} />
          <Dialog.Popup
            className={`fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[min(calc(100vw-32px),960px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-sheet border border-line bg-surface-card text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
          >
            <div className="flex min-h-14 items-center justify-between gap-3 border-b border-line px-4">
              <div className="min-w-0">
                <Dialog.Title className="truncate font-semibold">{taskTitle}</Dialog.Title>
                {hasFiles && (
                  <p className="inline-flex items-center gap-2 text-caption text-text-muted">
                    <span>{t('task.diffFilesCount', { count: parsed.files.length })}</span>
                    <DiffCounts added={parsed.added} removed={parsed.removed} />
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {parsed.files.length > 1 && (
                  <button
                    type="button"
                    onClick={toggleAllModal}
                    className="min-h-11 rounded-button px-3 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    {t(allModalExpanded ? 'task.diffCollapseAll' : 'task.diffExpandAll')}
                  </button>
                )}
                <Dialog.Close
                  aria-label={t('detail.close')}
                  title={t('detail.close')}
                  className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <X aria-hidden size={20} />
                </Dialog.Close>
              </div>
            </div>
            {parsed.files.length > 1 && (
              <nav
                aria-label={t('task.diffJumpToFile')}
                className="pa-no-scrollbar flex items-center gap-1.5 overflow-x-auto border-b border-line bg-surface-page px-4 py-2"
              >
                {parsed.files.map((file) => {
                  const name = file.path.split('/').at(-1) ?? file.path;
                  return (
                    <button
                      key={file.path}
                      type="button"
                      title={file.path}
                      onClick={() => jumpToModalFile(file.path)}
                      className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-button border border-line bg-surface-card px-2.5 text-caption transition-colors hover:bg-surface-sunken"
                    >
                      <span className="max-w-44 truncate font-mono text-text-primary">{name}</span>
                      <DiffCounts added={file.added} removed={file.removed} />
                    </button>
                  );
                })}
              </nav>
            )}
            <div className="flex-1 overflow-y-auto">{renderFiles(true)}</div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function CardFoldToggle({
  expanded,
  label,
  edge,
  onToggle,
}: {
  expanded: boolean;
  label: string;
  edge: 'top' | 'bottom';
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={
        'flex min-h-11 w-full cursor-pointer items-center gap-2 px-4 text-left text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary tablet:px-5 ' +
        (edge === 'top' ? 'border-b border-line' : 'border-t border-line')
      }
    >
      <CaretDown
        aria-hidden
        size={16}
        className={
          'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
          (expanded ? 'rotate-180' : '')
        }
      />
      <span>{label}</span>
    </button>
  );
}

/**
 * Compact, foldable step timeline unified across ALL task states (DESIGN 4, 10, 14):
 * - While active (`defaultCollapsed = false`), shows a summary plus at most the latest 3 steps.
 * - Once ended or folded (`defaultCollapsed = true`), collapses behind one calm summary bar with
 *   status icons, timestamps, and expandable per-step detail once opened.
 */
function ProgressStepsCard({
  heading,
  summaryLabel,
  steps,
  currentStep,
  running,
  defaultCollapsed = false,
  compact = false,
  waitingStep,
  resetKey,
}: {
  heading?: string | undefined;
  summaryLabel?: string | undefined;
  steps: readonly TaskStep[];
  currentStep?: string | undefined;
  running: boolean;
  defaultCollapsed?: boolean;
  /** Narrow surface (e.g. 420px embedded side panel): compact deep file paths so filenames stay visible. */
  compact?: boolean;
  waitingStep?: { title: string; subtitle: string } | undefined;
  resetKey?: string | undefined;
}) {
  const listId = useId();
  const [expandedAll, setExpandedAll] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  useEffect(() => {
    setExpanded({});
    setExpandedAll(false);
  }, [resetKey]);

  const toolSteps = useMemo(() => filterToolSteps([...steps]), [steps]);

  useEffect(() => {
    if (defaultCollapsed) setExpandedAll(false);
  }, [defaultCollapsed]);

  const cleanCurrent = currentStep
    ? compact
      ? compactStepTitle(currentStep)
      : cleanStepTitle(currentStep)
    : undefined;
  const view = useMemo(
    () =>
      selectVisibleTaskSteps({
        toolSteps,
        currentStep,
        running,
        defaultCollapsed,
        expandedAll,
      }),
    [toolSteps, currentStep, running, defaultCollapsed, expandedAll],
  );

  if (view.totalCount === 0 && !waitingStep) return null;

  const showList =
    view.visibleSteps.length > 0 || view.showSyntheticCurrent || Boolean(waitingStep);
  const summaryText =
    summaryLabel ??
    (view.totalCount > 0 ? t('task.p4.stepsExecuted', { count: view.totalCount }) : undefined);
  const toggleLabel = defaultCollapsed
    ? t(expandedAll ? 'task.p4.stepsHideProcess' : 'task.p4.stepsShowProcess')
    : t(expandedAll ? 'task.p4.stepsCollapse' : 'task.p4.stepsExpandAll', {
        count: view.totalCount,
      });

  return (
    <section
      aria-label={heading ?? summaryText ?? t('task.p4.progressTitle')}
      data-steps-collapsed={defaultCollapsed && !expandedAll ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2"
    >
      {heading && (
        <h2 className="px-1 text-secondary font-medium text-text-muted tablet:px-0">{heading}</h2>
      )}
      <div className="rounded-card bg-surface-card p-4 tablet:border tablet:border-line tablet:px-5">
        {summaryText && (
          <div
            className={
              'flex min-h-11 flex-wrap items-center justify-between gap-2 ' +
              (showList ? 'mb-3 border-b border-line pb-2' : '')
            }
          >
            {defaultCollapsed && view.canToggle ? (
              <button
                type="button"
                aria-expanded={expandedAll}
                aria-controls={listId}
                onClick={() => setExpandedAll((v) => !v)}
                className="-mx-2 flex min-h-11 min-w-0 flex-1 cursor-pointer items-center justify-between gap-3 rounded-row px-2 text-left transition-colors hover:bg-surface-sunken"
              >
                <span className="min-w-0 truncate text-secondary font-medium text-text-primary tabular-nums">
                  {summaryText}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1.5 text-secondary text-text-secondary">
                  <span>{toggleLabel}</span>
                  <CaretDown
                    aria-hidden
                    size={16}
                    className={
                      'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                      (expandedAll ? 'rotate-180' : '')
                    }
                  />
                </span>
              </button>
            ) : (
              <>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-secondary">
                  <span className="font-medium text-text-secondary tabular-nums">
                    {summaryText}
                  </span>
                  {view.hiddenCount > 0 && (
                    <span className="text-caption text-text-muted tabular-nums">
                      · {t('task.p4.stepsHiddenHint', { count: view.hiddenCount })}
                    </span>
                  )}
                </div>
                {view.canToggle && (
                  <button
                    type="button"
                    aria-expanded={expandedAll}
                    aria-controls={listId}
                    onClick={() => setExpandedAll((v) => !v)}
                    className="-mr-2 inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-row px-2 text-secondary text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <span>{toggleLabel}</span>
                    <CaretDown
                      aria-hidden
                      size={16}
                      className={
                        'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                        (expandedAll ? 'rotate-180' : '')
                      }
                    />
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {showList && (
          <ol id={listId} className="flex flex-col gap-1">
            {view.visibleSteps.map((step) => {
              const fullTitle = cleanStepTitle(step.title);
              const title = compact ? compactStepTitle(step.title) : fullTitle;
              const isOpen = expanded[step.id] ?? false;
              const failed = step.status === 'failed';
              const clock = formatClock(step.at);
              const icon =
                step.status === 'done' ? (
                  <Check aria-hidden size={16} className="text-status-done" />
                ) : failed ? (
                  <X aria-hidden size={16} className="text-status-failed" />
                ) : (
                  <span
                    aria-hidden
                    className="qk-working-ring size-3 rounded-full border-2 border-accent"
                  />
                );

              return (
                <li key={step.id} className="flex min-w-0 flex-col">
                  {step.detail && !failed ? (
                    <>
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setExpanded((prev) => ({ ...prev, [step.id]: !isOpen }))}
                        className="-mx-2 flex min-h-11 w-[calc(100%+16px)] cursor-pointer items-center gap-3 rounded-row px-2 text-left text-body text-text-primary transition-colors hover:bg-surface-sunken"
                      >
                        <span className="flex size-5 shrink-0 items-center justify-center">
                          {icon}
                        </span>
                        <span
                          className={
                            'min-w-0 flex-1 [overflow-wrap:anywhere] ' +
                            (isOpen ? '' : 'line-clamp-2')
                          }
                          title={fullTitle}
                        >
                          {title}
                        </span>
                        {step.outsideWorkspace && <OutsideWorkspaceTag />}
                        {clock && (
                          <time
                            dateTime={step.at}
                            className="shrink-0 text-caption text-text-muted tabular-nums"
                          >
                            {clock}
                          </time>
                        )}
                        <CaretDown
                          aria-hidden
                          size={16}
                          className={
                            'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                            (isOpen ? 'rotate-180' : '')
                          }
                        />
                      </button>
                      {isOpen && (
                        <p
                          tabIndex={0}
                          className="mt-1 ml-8 max-h-60 overflow-auto rounded-mark bg-surface-sunken p-2 font-mono text-secondary whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary"
                        >
                          {step.detail}
                        </p>
                      )}
                    </>
                  ) : (
                    <div className="flex min-h-9 items-start gap-3 py-1.5">
                      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
                        {icon}
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col">
                        <div className="flex items-baseline justify-between gap-2">
                          <span
                            className="min-w-0 flex-1 line-clamp-2 text-body [overflow-wrap:anywhere] text-text-primary"
                            title={fullTitle}
                          >
                            {title}
                          </span>
                          {step.outsideWorkspace && <OutsideWorkspaceTag />}
                          {clock && (
                            <time
                              dateTime={step.at}
                              className="shrink-0 text-caption text-text-muted tabular-nums"
                            >
                              {clock}
                            </time>
                          )}
                        </div>
                        {failed && step.detail && (
                          <div className="mt-1 flex min-w-0 flex-col items-start gap-1">
                            <p
                              tabIndex={0}
                              className={
                                'w-full min-w-0 font-mono text-secondary whitespace-pre-wrap [overflow-wrap:anywhere] text-status-failed ' +
                                (isOpen ? '' : 'max-h-48 overflow-auto')
                              }
                            >
                              {step.detail}
                            </p>
                            {(step.detail.length > 240 || step.detail.split('\n').length > 6) && (
                              <Button
                                type="button"
                                variant="ghost"
                                aria-expanded={isOpen}
                                onClick={() =>
                                  setExpanded((prev) => ({ ...prev, [step.id]: !isOpen }))
                                }
                                className="-ml-3 px-3"
                              >
                                {t(isOpen ? 'common.showLess' : 'common.showMore')}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
            {view.showSyntheticCurrent && cleanCurrent && (
              <li className="flex items-start gap-3">
                <span className="flex h-6 w-5 shrink-0 items-center justify-center">
                  <span
                    aria-hidden
                    className="qk-working-ring size-3 rounded-full border-2 border-accent"
                  />
                </span>
                <span
                  className="min-w-0 flex-1 line-clamp-2 text-body [overflow-wrap:anywhere] text-text-primary"
                  title={cleanCurrent}
                >
                  {cleanCurrent}
                </span>
              </li>
            )}
            {waitingStep && (
              <li className="flex items-start gap-3">
                <span className="flex h-6 w-5 shrink-0 items-center justify-center">
                  <span aria-hidden className="size-2 rounded-full bg-status-needs-you" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="break-words text-body text-text-primary">
                    {waitingStep.title}
                  </span>
                  <span className="text-secondary text-status-needs-you">
                    {waitingStep.subtitle}
                  </span>
                </span>
              </li>
            )}
          </ol>
        )}
      </div>
    </section>
  );
}

/** Structured research plan progress (TaskResearch / PhoneTaskResearch boards, #111). */
function ResearchPlanCard({
  heading,
  plan,
  resetKey,
}: {
  heading: string;
  plan: readonly TaskResearchPlanStep[];
  resetKey?: string | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    setShowAll(false);
  }, [resetKey]);

  const planWindow = useMemo(() => selectTaskPlanWindow(plan), [plan]);

  if (plan.length === 0) return null;

  const renderPlanStep = (step: TaskResearchPlanStep, idx: number) => (
    <li key={idx} className="flex items-start gap-3">
      <span className="flex h-6 w-5 shrink-0 items-center justify-center">
        {step.status === 'done' ? (
          <Check aria-hidden size={16} className="text-status-done" />
        ) : step.status === 'current' ? (
          <span
            aria-hidden
            className="qk-working-ring size-3 rounded-full border-2 border-accent"
          />
        ) : (
          <span aria-hidden className="size-2 rounded-full bg-line" />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className={
            'break-words text-body ' +
            (step.status === 'planned' ? 'text-text-muted' : 'text-text-primary')
          }
        >
          {step.text}
        </span>
        {step.detail && (
          <span
            className={
              'break-words text-secondary ' +
              (step.status === 'planned' ? 'text-text-muted' : 'text-text-secondary')
            }
          >
            {step.detail}
          </span>
        )}
      </span>
    </li>
  );

  const before = planWindow.foldable ? plan.slice(0, planWindow.start) : [];
  const focused = planWindow.foldable ? plan.slice(planWindow.start, planWindow.end) : plan;
  const after = planWindow.foldable ? plan.slice(planWindow.end) : [];

  return (
    <section aria-label={heading} className="flex min-w-0 flex-col gap-2">
      <h2 className="px-1 text-secondary font-medium text-text-muted tablet:px-0">{heading}</h2>
      {planWindow.foldable ? (
        <div className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line">
          {showAll && (
            <CardFoldToggle
              edge="top"
              expanded
              label={t('task.p4.sectionCollapse')}
              onToggle={() => setShowAll(false)}
            />
          )}
          <div className="p-4 tablet:px-5">
            {before.length > 0 && (
              <FoldableRegion hidden={!showAll} onReveal={() => setShowAll(true)}>
                <ol className="flex flex-col gap-2 pb-2">
                  {before.map((step, i) => renderPlanStep(step, i))}
                </ol>
              </FoldableRegion>
            )}
            <ol className="flex flex-col gap-2">
              {focused.map((step, i) => renderPlanStep(step, planWindow.start + i))}
            </ol>
            {after.length > 0 && (
              <FoldableRegion hidden={!showAll} onReveal={() => setShowAll(true)}>
                <ol className="flex flex-col gap-2 pt-2">
                  {after.map((step, i) => renderPlanStep(step, planWindow.end + i))}
                </ol>
              </FoldableRegion>
            )}
          </div>
          <CardFoldToggle
            edge="bottom"
            expanded={showAll}
            label={
              showAll
                ? t('task.p4.sectionCollapse')
                : t('task.p4.progressExpandAll', { count: plan.length })
            }
            onToggle={() => setShowAll((v) => !v)}
          />
        </div>
      ) : (
        <div className="rounded-card bg-surface-card p-4 tablet:border tablet:border-line tablet:px-5">
          <ol className="flex flex-col gap-2">
            {plan.map((step, idx) => renderPlanStep(step, idx))}
          </ol>
        </div>
      )}
    </section>
  );
}

/** Interim structured research findings shown in the main column while researching/stopped. */
function ResearchFindingsCard({ data }: { data: TaskResearch }) {
  const findings = data.findings ?? [];
  if (findings.length === 0) return null;

  return (
    <section aria-label={t('task.p4.findingsTitle')} className="flex min-w-0 flex-col gap-2">
      <h2 className="px-1 text-secondary font-medium text-text-muted tablet:px-0">
        {t('task.p4.findingsTitle')}
      </h2>
      <div className="flex flex-col gap-3 rounded-card bg-surface-card p-4 tablet:border tablet:border-line tablet:px-5">
        <ul className="flex list-disc flex-col gap-2 pl-5 text-body text-text-primary">
          {findings.map((finding, idx) => (
            <li key={idx} className="[overflow-wrap:anywhere]">
              {finding}
            </li>
          ))}
        </ul>
        {data.caveat && (
          <p className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
            {data.caveat}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * Read sources section in the right context rail (DESIGN 4): stays inspectable even after a task
 * finishes (collapsed behind a quiet one-line summary once ended/waiting, windowed while running).
 * External http(s) URLs open in a new tab/browser; workspace files open the inline file preview.
 */
function ResearchSourcesCard({
  taskId,
  data,
  canPreviewWorkspace,
  hasRepository,
  workspaceFiles,
  collapsedByDefault = false,
  resetKey,
}: {
  taskId: string;
  data: TaskResearch;
  canPreviewWorkspace: boolean;
  hasRepository: boolean;
  workspaceFiles?: TaskFile[] | undefined;
  collapsedByDefault?: boolean;
  resetKey?: string | undefined;
}) {
  const [sectionOpen, setSectionOpen] = useState(!collapsedByDefault);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [preview, setPreview] = useState<TaskFileContent | undefined>();
  const [loadingPath, setLoadingPath] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    setSectionOpen(!collapsedByDefault);
    setSourcesExpanded(false);
    setPreview(undefined);
    setLoadingPath(undefined);
    setError(undefined);
  }, [resetKey, collapsedByDefault]);

  const sources = data.sources ?? [];
  const sourcesWindow = useMemo(() => selectTaskSourcesWindow(sources.length), [sources.length]);
  if (sources.length === 0) return null;

  const visibleSources = sourcesWindow.foldable
    ? sources.slice(0, sourcesWindow.visibleCount)
    : sources;
  const hiddenSources = sourcesWindow.foldable ? sources.slice(sourcesWindow.visibleCount) : [];

  const openFile = async (path: string) => {
    setLoadingPath(path);
    setError(undefined);
    const res = await taskFile(taskId, path);
    setLoadingPath(undefined);
    if (res.ok) setPreview(res.value);
    else setError(res.message ?? t('task.filesNotFound'));
  };

  const renderSourceRow = (src: NonNullable<TaskResearch['sources']>[number], idx: number) => {
    const externalUrl = safeSourceExternalUrl(src.url);
    if (externalUrl) {
      return (
        <a
          key={idx}
          href={externalUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t('task.p4.sourceOpenExternal', { ref: src.ref })}
          className="group flex min-h-11 items-center justify-between gap-2 px-4 py-2 transition-colors hover:bg-surface-sunken"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 font-mono text-secondary [overflow-wrap:anywhere] text-text-primary transition-colors group-hover:text-accent">
              {src.ref}
            </span>
            <span className="min-w-0 text-caption [overflow-wrap:anywhere] text-text-secondary">
              {formatResearchSourceMeta(src)}
            </span>
          </span>
          <ArrowSquareOut
            aria-hidden
            size={16}
            className="shrink-0 text-text-muted transition-colors group-hover:text-accent"
          />
        </a>
      );
    }

    const previewPath = previewableSourceFilePath(src, {
      canPreviewWorkspace,
      workspaceFiles,
      hasRepository,
    });
    if (previewPath) {
      const busy = loadingPath === previewPath;
      return (
        <button
          key={idx}
          type="button"
          disabled={busy}
          aria-busy={busy || undefined}
          aria-label={t('task.p4.sourcePreviewFile', { ref: src.ref })}
          onClick={() => void openFile(previewPath)}
          className="group flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 px-4 py-2 text-left transition-colors hover:bg-surface-sunken disabled:opacity-60"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 font-mono text-secondary [overflow-wrap:anywhere] text-text-primary">
              {src.ref}
            </span>
            <span className="min-w-0 text-caption [overflow-wrap:anywhere] text-text-secondary">
              {busy ? t('common.loading') : formatResearchSourceMeta(src)}
            </span>
          </span>
          {busy ? (
            <WorkingRing size="sm" tone="accent" />
          ) : (
            <FileText
              aria-hidden
              size={16}
              className="shrink-0 text-text-muted transition-colors group-hover:text-text-primary"
            />
          )}
        </button>
      );
    }

    return (
      <div key={idx} className="flex min-h-11 flex-col justify-center gap-0.5 px-4 py-2">
        <span className="min-w-0 font-mono text-secondary [overflow-wrap:anywhere] text-text-primary">
          {src.ref}
        </span>
        <span className="min-w-0 text-caption [overflow-wrap:anywhere] text-text-secondary">
          {formatResearchSourceMeta(src)}
        </span>
      </div>
    );
  };

  return (
    <>
      <section
        aria-label={t('task.p4.sourcesTitle', { count: sources.length })}
        className="flex min-w-0 flex-col gap-2"
      >
        <h2 className={railHeadingClass}>{t('task.p4.sourcesTitle', { count: sources.length })}</h2>
        <Alert message={error} />

        {collapsedByDefault && !sectionOpen ? (
          <button
            type="button"
            aria-expanded={false}
            onClick={() => setSectionOpen(true)}
            className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-card bg-surface-card px-4 text-left text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary tablet:border tablet:border-line"
          >
            <span>{t('task.p4.sourcesCollapsedHint', { count: sources.length })}</span>
            <CaretDown aria-hidden size={16} className="shrink-0 text-text-muted" />
          </button>
        ) : sourcesWindow.foldable ? (
          <div className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line">
            {sourcesExpanded && (
              <CardFoldToggle
                edge="top"
                expanded
                label={t('task.p4.sectionCollapse')}
                onToggle={() => setSourcesExpanded(false)}
              />
            )}
            <div className="py-1">
              <div className="divide-y divide-line">
                {visibleSources.map((src, idx) => renderSourceRow(src, idx))}
              </div>
              <FoldableRegion hidden={!sourcesExpanded} onReveal={() => setSourcesExpanded(true)}>
                <div className="divide-y divide-line border-t border-line">
                  {hiddenSources.map((src, idx) =>
                    renderSourceRow(src, sourcesWindow.visibleCount + idx),
                  )}
                </div>
              </FoldableRegion>
            </div>
            <CardFoldToggle
              edge="bottom"
              expanded={sourcesExpanded}
              label={
                sourcesExpanded
                  ? t('task.p4.sectionCollapse')
                  : t('task.p4.sourcesExpandMore', { count: sourcesWindow.hiddenCount })
              }
              onToggle={() => setSourcesExpanded((v) => !v)}
            />
          </div>
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-card bg-surface-card py-1 tablet:border tablet:border-line">
            {sources.map((src, idx) => renderSourceRow(src, idx))}
          </div>
        )}
      </section>

      <TaskFilePreviewDialog
        taskId={taskId}
        preview={preview}
        onClose={() => setPreview(undefined)}
      />
    </>
  );
}

interface PendingTaskAttachment {
  key: number;
  kind: 'image' | 'file';
  filename: string;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: ChatAttachment;
  error?: string;
}

/**
 * Fixed bottom composer on Task detail (DESIGN 4, 8; Task.dc.html / TaskState.dc.html).
 * Always targets this task; sits outside the scroll area so cards are never clipped.
 */
function TaskComposer({
  task,
  offline,
  isPhone,
  embedded = false,
  onSent,
}: {
  task: Task;
  offline: boolean;
  isPhone: boolean;
  embedded?: boolean;
  onSent?: (sent: { text: string; startedTurn: boolean }) => void;
}) {
  const [text, setText] = useState('');
  const [items, setItems] = useState<PendingTaskAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [previewSrc, setPreviewSrc] = useState<string | undefined>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const inputId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const keyCounter = useRef(0);
  const itemsRef = useRef<PendingTaskAttachment[]>(items);
  itemsRef.current = items;
  const { panelFocusToken } = useShell();
  useEffect(() => {
    if (embedded && panelFocusToken && panelFocusToken > 0) {
      textareaRef.current?.focus();
    }
  }, [embedded, panelFocusToken]);
  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);
  const over = ended(task);
  const uploading = items.some((item) => item.status === 'uploading');
  const readyItems = items.filter(
    (item): item is PendingTaskAttachment & { attachment: ChatAttachment } =>
      item.status === 'ready' && item.attachment !== undefined,
  );
  const hasDraft = text.trim().length > 0 || readyItems.length > 0;
  const blocked = over && task.canRunAgain === false;
  const canAddMore = !offline && !sending && !blocked && items.length < MAX_ATTACHMENTS;
  const ready = hasDraft && !uploading && !sending && !offline;
  const placeholder = composerPlaceholder(task, { phone: isPhone || embedded });

  const addFiles = (list: FileList | File[]) => {
    if (offline || sending || blocked) return;
    const picked = Array.from(list);
    if (picked.length === 0) return;
    const slots = MAX_ATTACHMENTS - itemsRef.current.length;
    if (slots <= 0) {
      setError(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
      return;
    }
    if (picked.length > slots)
      setError(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
    else setError(undefined);
    for (const file of picked.slice(0, slots)) {
      const key = ++keyCounter.current;
      const isImg = normalizeImageMime(file.type) !== undefined;
      const previewUrl = isImg ? URL.createObjectURL(file) : undefined;
      const filename = file.name || (isImg ? 'image.png' : 'file.txt');
      setItems((prev) => [
        ...prev,
        {
          key,
          kind: isImg ? 'image' : 'file',
          filename,
          ...(previewUrl ? { previewUrl } : {}),
          status: 'uploading',
        },
      ]);
      void (async () => {
        try {
          const prepared = await prepareAttachmentForUpload(file);
          const uploaded = await uploadAttachment(prepared.blob, prepared.mimeType, {
            filename: prepared.filename,
          });
          if (!uploaded.ok) {
            const msg =
              uploaded.status === 0
                ? t('assistant.sendFailed')
                : (uploaded.message ?? t('assistant.imageUploadFailed'));
            setItems((prev) =>
              prev.map((item) =>
                item.key === key ? { ...item, status: 'error', error: msg } : item,
              ),
            );
            setError(msg);
            return;
          }
          setItems((prev) =>
            prev.map((item) =>
              item.key === key
                ? {
                    ...item,
                    kind: isImageChatAttachment(uploaded.value) ? 'image' : 'file',
                    filename: uploaded.value.filename ?? item.filename,
                    status: 'ready',
                    attachment: uploaded.value,
                  }
                : item,
            ),
          );
        } catch (err) {
          const code = err instanceof Error ? err.message : '';
          const msg =
            code === 'too_big'
              ? t('assistant.attachmentTooBig')
              : code === 'unsupported'
                ? t('assistant.badAttachment')
                : t('assistant.imageUploadFailed');
          setItems((prev) =>
            prev.map((item) =>
              item.key === key ? { ...item, status: 'error', error: msg } : item,
            ),
          );
          setError(msg);
        }
      })();
    }
  };

  const removeItem = (key: number) => {
    setItems((prev) => {
      const target = prev.find((item) => item.key === key);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.key !== key);
    });
  };

  const send = async (mode: 'queue' | 'interrupt') => {
    const value = text.trim();
    if (sending || uploading || offline || blocked) return;
    if (!value && readyItems.length === 0) return;
    const sentItems = readyItems;
    const attachmentIds = sentItems.map((item) => item.attachment.id);
    setSending(true);
    setError(undefined);
    const result = await instructTask(task.id, value || undefined, {
      mode,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    });
    setSending(false);
    if (result.ok) {
      const sentKeys = new Set(sentItems.map((item) => item.key));
      for (const item of sentItems) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      setText('');
      setItems((prev) => prev.filter((item) => !sentKeys.has(item.key)));
      const allImages = sentItems.length > 0 && sentItems.every((item) => item.kind === 'image');
      const fallbackText =
        value ||
        `[${t(allImages ? 'assistant.imageCount' : 'assistant.attachmentCount', {
          count: sentItems.length,
        })}]`;
      onSent?.({ text: fallbackText, startedTurn: over });
    } else setError(result.status === 0 ? t('task.instruct.offline') : result.message);
  };

  if (blocked) {
    return (
      <p className="rounded-card bg-surface-sunken px-4 py-3 text-secondary text-text-muted">
        {t(
          task.workspaceState === 'cleaned' ? 'task.cleanedCannotRunAgain' : 'task.cannotRunAgain',
        )}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Alert message={error} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send('queue');
        }}
        onDragOver={(event) => {
          if (offline || sending || !event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (event.dataTransfer.files.length > 0) addFiles(event.dataTransfer.files);
        }}
        className={
          'flex min-h-13 flex-col rounded-card bg-surface-card p-1 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:min-h-0 tablet:rounded-sheet tablet:border tablet:p-2 ' +
          (dragging ? 'border-accent' : 'tablet:border-line')
        }
      >
        {dragging && (
          <p className="px-3 pt-1 text-caption text-accent">{t('assistant.dropImages')}</p>
        )}
        {items.length > 0 && (
          <ul className="flex flex-wrap gap-2 px-2 pt-1 pb-1">
            {items.map((item) => (
              <li
                key={item.key}
                className={
                  'flex items-center gap-1 rounded-row border bg-surface-card p-1 ' +
                  (item.status === 'error' ? 'border-status-failed' : 'border-line')
                }
              >
                {item.kind === 'image' && item.previewUrl ? (
                  <button
                    type="button"
                    onClick={() => setPreviewSrc(item.previewUrl)}
                    aria-label={
                      item.status === 'uploading'
                        ? t('assistant.imageUploading')
                        : t('assistant.imagePreview')
                    }
                    className="relative flex size-11 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-mark bg-surface-sunken"
                  >
                    <img
                      src={item.previewUrl}
                      alt={t('assistant.imageAlt')}
                      className={
                        'size-full object-cover ' +
                        (item.status === 'uploading' ? 'opacity-50' : '')
                      }
                    />
                    {item.status === 'uploading' && (
                      <span
                        aria-hidden
                        className="qk-working-ring absolute size-4 rounded-full border-2 border-accent"
                      />
                    )}
                  </button>
                ) : (
                  <span
                    aria-label={
                      item.status === 'uploading' ? t('assistant.fileUploading') : undefined
                    }
                    className="flex min-h-11 items-center gap-2 pl-2 text-secondary text-text-primary"
                  >
                    {item.status === 'uploading' ? (
                      <WorkingRing size="md" tone="accent" />
                    ) : (
                      <FileText aria-hidden size={16} className="shrink-0 text-text-secondary" />
                    )}
                    <span className="max-w-40 truncate font-mono text-caption">
                      {item.filename}
                    </span>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => removeItem(item.key)}
                  aria-label={t('assistant.removeImage')}
                  title={t('assistant.removeImage')}
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <X aria-hidden size={16} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-1">
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPTED_CHAT_ATTACHMENTS}
            multiple
            hidden
            onChange={(event) => {
              if (event.target.files) addFiles(event.target.files);
              event.target.value = '';
            }}
          />
          <button
            type="button"
            disabled={!canAddMore}
            onClick={() => fileInputRef.current?.click()}
            aria-label={t('assistant.attachFile')}
            title={t('assistant.attachFileHint')}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Paperclip aria-hidden size={20} />
          </button>
          <label htmlFor={inputId} className="sr-only">
            {t('task.instruct.label')}
          </label>
          <textarea
            ref={textareaRef}
            id={inputId}
            value={text}
            rows={1}
            maxLength={4000}
            disabled={sending || offline}
            placeholder={placeholder}
            onChange={(event) => setText(event.target.value)}
            onPaste={(event) => {
              const pasted = Array.from(event.clipboardData.items)
                .filter((item) => item.kind === 'file')
                .map((item) => item.getAsFile())
                .filter((file): file is File => file !== null);
              if (pasted.length > 0) {
                event.preventDefault();
                addFiles(pasted);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                void send('queue');
              }
            }}
            className="max-h-32 min-h-11 min-w-0 flex-1 resize-none bg-transparent px-2 py-2.5 text-body [field-sizing:content] placeholder:text-text-muted focus:outline-none disabled:opacity-60"
          />
          {!over && hasDraft && (
            <Button
              type="button"
              variant="ghost"
              disabled={sending || uploading || offline}
              onClick={() => void send('interrupt')}
            >
              {t(
                task.status === 'waiting'
                  ? 'task.composerWithdrawAndRun'
                  : 'task.composerInterrupt',
              )}
            </Button>
          )}
          <button
            type="submit"
            disabled={!ready}
            aria-busy={sending || undefined}
            aria-label={sending ? t('assistant.sending') : t('task.composerSend')}
            title={sending ? t('assistant.sending') : t('task.composerSend')}
            className={
              'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-default ' +
              (ready
                ? 'bg-accent text-accent-on hover:opacity-90'
                : 'bg-surface-sunken text-text-muted')
            }
          >
            {sending ? <WorkingRing size="sm" tone="accent" /> : <ArrowUp aria-hidden size={20} />}
          </button>
        </div>
      </form>
      <ImagePreviewDialog
        src={previewSrc}
        alt={t('assistant.imageAlt')}
        onClose={() => setPreviewSrc(undefined)}
      />
    </div>
  );
}

function TaskSettledCardsInner({ state, taskId }: { state: NeedsYouState; taskId: string }) {
  const settled = useSettledCards(state, (a) => a.taskId === taskId);
  if (settled.length === 0) return null;
  return (
    <ul className="flex flex-col gap-3">
      {settled.map((approval) => (
        <SettledCard key={approval.id} approval={approval} />
      ))}
    </ul>
  );
}

function TaskSettledCards({ state, taskId }: { state: NeedsYouState; taskId: string }) {
  if (typeof window === 'undefined') return null;
  return <TaskSettledCardsInner state={state} taskId={taskId} />;
}

/** Pending approval cards belonging to this task (rendered across all task states so none can hide). */
function TaskPendingCards({
  cards,
  taskTitle,
  conversation,
}: {
  cards: readonly Approval[];
  taskTitle: string;
  conversation: NeedsYouState['assistant'];
}) {
  if (cards.length === 0) return null;
  return (
    <>
      <section aria-label={t('task.waitingHere')} className="flex flex-col gap-3 tablet:hidden">
        {cards.map((approval) => (
          <PhoneTaskApprovalCard key={approval.id} approval={approval} />
        ))}
      </section>
      <section aria-label={t('task.waitingHere')} className="hidden flex-col gap-3 tablet:flex">
        <ul className="flex flex-col gap-3">
          {cards.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              taskTitle={taskTitle}
              onTaskPage
              conversation={conversation}
            />
          ))}
        </ul>
      </section>
    </>
  );
}

export interface TaskPageProps {
  id: string;
  state: NeedsYouState;
  /** Rendered inside the right detail panel rather than as the main page. */
  embedded?: boolean;
  /** Explicit origin override (defaults to current route origin). */
  from?: Place | undefined;
  /** Optional test/SSR fixtures so unit tests can inspect every state synchronously. */
  initialSteps?: TaskStep[] | undefined;
  initialTurns?: TaskTurn[] | undefined;
  initialDiff?: TaskDiff | undefined;
  initialStartupAudit?: AuditEntry | undefined;
  /** Custom clock for pointer-settle tests. */
  settleNow?: (() => number) | undefined;
}

export function TaskPage({
  id,
  state,
  embedded = false,
  from: fromProp,
  initialSteps,
  initialTurns,
  initialDiff,
  initialStartupAudit,
  settleNow,
}: TaskPageProps) {
  const [browserFrom, setBrowserFrom] = useState<Place | undefined>(() =>
    typeof window !== 'undefined' ? openedFrom() : undefined,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setBrowserFrom(openedFrom());
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [id]);

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerSentinelRef = useRef<HTMLDivElement>(null);
  const [twoCol, setTwoCol] = useState(false);
  const [headerStuck, setHeaderStuck] = useState(false);

  // Measure container width so right-rail Ask Assistant and Diff click behavior match `@container task`.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setTwoCol(el.clientWidth >= TWO_COL_MIN_WIDTH);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [id]);

  // Reveal the compact sticky top bar once the hero header scrolls out of view.
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = headerSentinelRef.current;
    if (!root || !sentinel || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setHeaderStuck(
          !entry.isIntersecting && entry.boundingClientRect.top < root.getBoundingClientRect().top,
        );
      },
      { root, threshold: 0 },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [id]);

  const effectiveRoute = routeOf(`/tasks/${encodeURIComponent(id)}`, fromProp ?? browserFrom);
  const isPhone = useIsPhone();
  const now = useNow(15_000);
  const task = state.tasks.find((item) => item.id === id);
  const [turnsRefreshKey, setTurnsRefreshKey] = useState(0);
  const [optimisticQueued, setOptimisticQueued] = useState<{ id: string; text: string }[]>([]);
  const steps = useSteps(task, state.liveSteps?.[id], initialSteps);
  const [turns, setTurns] = useTurns(task, initialTurns, turnsRefreshKey);
  const diff = useDiff(task, steps, initialDiff);
  const cards = useMemo(
    () => (task ? Object.values(state.approvals).filter((a) => a.taskId === task.id) : []),
    [state.approvals, task],
  );
  const watchdogAlert = useMemo(
    () => selectTaskWatchdogAlert(task, state.items),
    [task, state.items],
  );
  const effectiveDiff = useMemo<TaskDiff | undefined>(() => {
    if (diff && (diff.patch.trim() || diff.stat.trim())) return diff;
    const statPreview = cards.find((a) => parseDiffStatFiles(a.preview).files.length > 0)?.preview;
    if (statPreview) {
      return { stat: statPreview, patch: '' };
    }
    return undefined;
  }, [diff, cards]);
  const parsedDiff = useMemo<ParsedDiff | undefined>(() => {
    if (!effectiveDiff) return undefined;
    const fromPatch = parseDiffFiles(effectiveDiff);
    if (fromPatch.files.length > 0) return fromPatch;
    const fromStat = parseDiffStatFiles(effectiveDiff.stat);
    return fromStat.files.length > 0 ? fromStat : undefined;
  }, [effectiveDiff]);
  const files = useWorkspaceFiles(task);
  const autoAuditCounts = useTaskAutoAuditCounts(task);
  const startupAudit = useTaskStartupAudit(task, initialStartupAudit);

  const stopSettle = useSettle(settleNow ? { now: settleNow } : undefined);
  const cleanSettle = useSettle(settleNow ? { now: settleNow } : undefined);
  const actionSettle = useSettle(settleNow ? { now: settleNow } : undefined);

  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [rawLogOpen, setRawLogOpen] = useState(false);
  // Clear optimistic queued items once the server snapshot includes them or the task finishes.
  useEffect(() => {
    if (optimisticQueued.length === 0) return;
    if (!task || ended(task)) {
      setOptimisticQueued([]);
      return;
    }
    const serverTexts = new Set((task.queued ?? []).map((q) => q.text));
    const remaining = optimisticQueued.filter((q) => !serverTexts.has(q.text));
    if (remaining.length !== optimisticQueued.length) setOptimisticQueued(remaining);
  }, [task?.queued, task?.status, optimisticQueued]);
  const [actionBusy, setActionBusy] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  // Cleanup failures show next to the cleanup button, which may sit in the side panel.
  const [cleanError, setCleanError] = useState<string | undefined>();

  useEffect(() => {
    setConfirmStop(false);
    setConfirmClean(false);
    setRawLogOpen(false);
    setActionError(undefined);
    setHeaderStuck(false);
  }, [id]);

  const toolSteps = useMemo(() => filterToolSteps(steps ?? []), [steps]);
  const failedStep = steps?.findLast((s) => s.status === 'failed' && s.detail);
  const researchData = useMemo(() => (task ? extractTaskResearchData(task) : undefined), [task]);
  const originChatMsg = useMemo(
    () => (task ? taskOriginMessage(task, state.assistant?.messages) : undefined),
    [state.assistant, task],
  );
  const otherWorker = useMemo(() => {
    if (!task) return undefined;
    const avail = (state.settings?.workers.runtimes ?? []).filter(
      (w) => !w.unavailable && w.name !== task.runtime,
    );
    return avail[0]?.name;
  }, [state.settings, task]);

  // Before the early returns below, so every render calls the same hooks.
  const { away: scrollAway, scrollToBottom } = useScrollAway(scrollRef, {
    resetKey: task?.id ?? '',
    contentKey: `${turns?.length ?? 0}:${steps?.length ?? 0}:${task?.status ?? ''}`,
  });

  if (!embedded && state.connection === 'signedOut') {
    return (
      <div className="qk-gutter relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <main className="mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col px-4 pt-6 pb-8 tablet:px-8">
          <SignedOut />
        </main>
      </div>
    );
  }

  if (!task) {
    return (
      <div className="qk-gutter relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <main className="mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col px-4 pt-6 pb-8 tablet:px-8">
          {state.items === undefined ? (
            <div aria-busy className={`${cardClass} overflow-hidden`}>
              <SkeletonRows count={2} />
            </div>
          ) : (
            <EmptyState icon={MagnifyingGlassMinus} title={t('task.missing')} />
          )}
        </main>
      </div>
    );
  }

  const over = ended(task);
  const offline = state.connection !== 'live';
  const Heading = embedded ? 'h2' : 'h1';
  const showAsk = canAskAssistant(state.assistant);
  const githubRepo = isGithubRepo(task.repository) ? task.repository : undefined;

  const effectiveBack = fromProp ?? backLinkTarget(effectiveRoute);
  const hasHistory = Boolean(fromProp ?? effectiveRoute.from);

  const { turnEntries, isMultiTurn, activeStepLabel } = taskTurnView(task, turns, steps);
  const headerTime = formatTaskHeaderTime(task, steps, now);
  const runtimeLabel = [
    task.runtime,
    task.model,
    task.thinking ? formatThinking(task.thinking) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const canCleanWorkspace =
    over &&
    (task.workspaceState === 'active' ||
      task.workspaceState === 'kept-unpushed' ||
      task.workspaceState === 'kept-dirty');
  const isStandaloneDirty =
    !task.branch && !task.repository && task.workspaceState === 'kept-dirty';

  const runAction = async (
    key: string,
    call: () => Promise<
      { ok: true; value: unknown } | { ok: false; status: number; message?: string }
    >,
  ) => {
    setActionBusy(key);
    setActionError(undefined);
    const res = await call();
    setActionBusy(undefined);
    if (!res.ok) setActionError(res.status === 0 ? t('task.instruct.offline') : res.message);
    return res.ok;
  };

  const handleStopConfirm = () => {
    setStopping(true);
    void stopTask(task.id).then((res) => {
      setStopping(false);
      setConfirmStop(false);
      if (!res.ok) {
        setActionError(res.status === 0 ? t('task.instruct.offline') : res.message);
      }
    });
  };

  const handleCleanConfirm = () => {
    setActionBusy('clean');
    setActionError(undefined);
    setCleanError(undefined);
    void cleanTaskWorkspace(task.id).then((res) => {
      setActionBusy(undefined);
      if (res.ok) {
        setConfirmClean(false);
        return;
      }
      setCleanError(
        res.status === 0
          ? t('task.instruct.offline')
          : (res.message ?? t('task.workspaceCleanFailed')),
      );
    });
  };
  const handleCleanCancel = () => {
    setConfirmClean(false);
    setCleanError(undefined);
  };

  const handleTryOtherWorker = () => {
    if (!otherWorker) return;
    setAssistantPrefill(
      t('task.p4.tryOtherWorkerPrompt', {
        title: task.title,
        from: task.runtime,
        to: otherWorker,
        goal: task.goal,
      }),
      { kind: 'task', id: task.id, title: task.title },
    );
    navigateTo(PATHS.chat, 'tasks');
  };

  const showLiveResearchFindings = Boolean(
    researchData?.findings?.length &&
    (task.status === 'running' || task.status === 'queued' || task.status === 'stopped'),
  );
  const expandInitialGoal =
    !embedded && !isMultiTurn && (task.status === 'running' || task.status === 'queued');

  return (
    <div
      ref={containerRef}
      className={
        'qk-task-container relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ' +
        (embedded ? 'bg-surface-page' : 'bg-surface-grouped tablet:bg-surface-page')
      }
    >
      {/* Independent scroll viewport so the bottom composer dock never clips cards */}
      <div
        ref={scrollRef}
        className="qk-gutter qk-task-scroll relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        {headerStuck && (
          <TaskStickyBar
            task={task}
            embedded={embedded}
            effectiveBack={effectiveBack}
            hasHistory={hasHistory}
            over={over}
            offline={offline}
            confirmStop={confirmStop}
            stopping={stopping}
            stopSettle={stopSettle}
            onRequestStop={() => setConfirmStop(true)}
            onConfirmStop={handleStopConfirm}
            onCancelStop={() => setConfirmStop(false)}
          />
        )}

        <div
          className={
            'mx-auto w-full ' +
            (embedded
              ? 'px-4 pt-3 pb-6'
              : 'max-w-[calc(var(--qk-reading-width)+352px)] px-4 pt-3 pb-6 tablet:px-8 tablet:pt-6 tablet:pb-8')
          }
        >
          <div className="qk-task-layout">
            {/* LEFT / MAIN READING COLUMN: Header -> Action Zone -> Chronological Turns */}
            <article className="qk-task-main flex flex-col gap-4 tablet:gap-6">
              {!embedded && state.connection === 'reconnecting' && (
                <OfflineBanner message={t('tasks.offline')} />
              )}

              {/* 1. Common Header: ‹ origin (or status in embedded panel) on left; Stop on right */}
              <div className="flex flex-col gap-3 tablet:gap-4">
                <div className="flex flex-wrap items-center gap-2">
                  {!embedded && effectiveBack && (
                    <BackLink from={effectiveBack} hasHistory={hasHistory} />
                  )}
                  {embedded && <StatusWord status={task.status} verbose />}
                  <span className="flex-1" />
                  {!over &&
                    !isPendingNextTask(task) &&
                    (confirmStop ? (
                      <div className="flex items-center gap-1">
                        <Button
                          variant="danger"
                          loading={stopping}
                          loadingLabel={t('task.stopping')}
                          disabled={offline}
                          onClick={stopSettle.guard(handleStopConfirm, { moves: true })}
                        >
                          {t('task.stopConfirm')}
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={stopping}
                          onClick={stopSettle.guard(() => setConfirmStop(false), { moves: true })}
                        >
                          {t('common.cancel')}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="ghost"
                        disabled={offline}
                        onClick={stopSettle.guard(() => setConfirmStop(true), { moves: true })}
                      >
                        {t('task.stop')}
                      </Button>
                    ))}
                </div>

                <header className="flex flex-col gap-2">
                  <Heading
                    className={
                      (embedded ? 'text-title' : 'text-display') +
                      ' font-semibold break-words text-text-primary'
                    }
                  >
                    {task.title}
                  </Heading>

                  {/* Primary meta line: status (when not on embedded action bar) · time · workspace/repo */}
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-secondary text-text-secondary">
                    {!embedded && (
                      <>
                        <StatusWord status={task.status} verbose />
                        <span aria-hidden className="text-text-muted">
                          ·
                        </span>
                      </>
                    )}
                    <span className="tabular-nums">{headerTime}</span>
                    <span aria-hidden className="text-text-muted">
                      ·
                    </span>
                    {githubRepo ? (
                      <a
                        href={`https://github.com/${githubRepo}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex min-w-0 max-w-full items-center gap-1 py-1 font-mono [overflow-wrap:anywhere] text-accent hover:underline pointer-coarse:min-h-11"
                      >
                        {githubRepo}
                        <ArrowSquareOut aria-hidden size={14} className="shrink-0" />
                      </a>
                    ) : task.repository ? (
                      <span className="min-w-0 max-w-full font-mono [overflow-wrap:anywhere]">
                        {task.repository}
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
                      <span>{t('task.standaloneWorkspace')}</span>
                    )}
                    {/* Origin, kept across states (DESIGN 2, 4); Back already says it when opened from there */}
                    {task.origin?.kind === 'assistant' && effectiveBack !== 'chat' && (
                      <>
                        <span aria-hidden className="text-text-muted">
                          ·
                        </span>
                        <a
                          href={PATHS.chat}
                          onClick={onLinkClick('chat', 'tasks')}
                          title={
                            originChatMsg
                              ? t('task.p4.originFromChat', { time: clockTime(originChatMsg.at) })
                              : t('task.p4.originFromChatBare')
                          }
                          className="inline-flex items-center gap-0.5 py-1 text-accent hover:underline pointer-coarse:min-h-11"
                        >
                          {t('task.p4.originChatShort')}
                          <CaretRight aria-hidden size={14} />
                        </a>
                      </>
                    )}
                    {task.origin && task.origin.kind !== 'assistant' && task.origin.url && (
                      <>
                        <span aria-hidden className="text-text-muted">
                          ·
                        </span>
                        <a
                          href={task.origin.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex min-w-0 max-w-full items-center gap-1 py-1 text-accent hover:underline pointer-coarse:min-h-11"
                        >
                          <span className="min-w-0 truncate">{task.origin.label}</span>
                          <ArrowSquareOut aria-hidden size={14} className="shrink-0" />
                        </a>
                      </>
                    )}
                  </div>
                </header>
                <div ref={headerSentinelRef} aria-hidden className="h-px w-full" />
              </div>

              {/* 2. Top Action Zone: Watchdog Alert -> Pending Approvals -> Settled -> Failed/Stopped Recovery */}
              {watchdogAlert && <TaskWatchdogBanner alert={watchdogAlert} />}

              <TaskPendingCards
                cards={cards}
                taskTitle={task.title}
                conversation={state.assistant}
              />

              <TaskSettledCards state={state} taskId={task.id} />

              <TaskNextCard
                task={task}
                offline={offline}
                settle={actionSettle}
                onAssistantHandoff={() => navigateTo(PATHS.chat, 'tasks')}
              />

              <TaskRecoveryCard
                task={task}
                hasFileChanges={Boolean(parsedDiff && parsedDiff.files.length > 0)}
                toolStepCount={toolSteps.length}
                failedDetail={failedStep?.detail}
                otherWorker={otherWorker}
                showAsk={showAsk}
                offline={offline}
                rawLogOpen={rawLogOpen}
                onToggleRawLog={() => setRawLogOpen((v) => !v)}
                canCleanWorkspace={canCleanWorkspace}
                isStandaloneDirty={isStandaloneDirty}
                confirmClean={confirmClean}
                cleanError={cleanError}
                actionBusy={actionBusy}
                actionSettle={actionSettle}
                cleanSettle={cleanSettle}
                onRetry={() =>
                  void runAction('retry', () =>
                    instructTask(
                      task.id,
                      undefined,
                      task.sessionResumeFailed ? { freshSession: true } : undefined,
                    ),
                  )
                }
                onTryOtherWorker={handleTryOtherWorker}
                onResume={() => void runAction('resume', () => resumeTask(task.id))}
                onAskClean={() => setConfirmClean(true)}
                onCancelClean={handleCleanCancel}
                onConfirmClean={handleCleanConfirm}
              />

              <Alert message={actionError} />

              {/* 3. Unified Chronological Timeline: Initial Goal -> Turns (Prompt / Reply / Per-Turn Steps) -> Queued */}
              <TaskInitialGoal
                task={task}
                expandedByDefault={expandInitialGoal}
                resetKey={task.id}
              />

              <div className="flex min-w-0 flex-col gap-5 tablet:gap-6">
                {turnEntries.map((entry) => {
                  const { turn, toolSteps: turnToolSteps, isLatest, isInFlight, isWaiting } = entry;
                  const isFirstTurn = turn.num === 1;
                  const showTurnPlan =
                    isLatest &&
                    Boolean(researchData?.plan && researchData.plan.length > 0) &&
                    (isInFlight || task.status === 'stopped');
                  const waitingStep =
                    isWaiting && cards[0]
                      ? { title: cards[0].what, subtitle: t('task.p4.waitingPushStep') }
                      : undefined;
                  const turnStepsCollapsed =
                    !isInFlight && !(isWaiting && !turn.reply && Boolean(waitingStep));
                  const turnUsageSuffix =
                    turn.usage?.reported && turn.usage.total > 0
                      ? ` · ${t('task.usage.turnTokens', { tokens: formatTokens(turn.usage.total) })}`
                      : '';
                  const turnStepsSummary =
                    (task.status === 'done' || (isWaiting && Boolean(turn.reply)) || !isLatest) &&
                    turnToolSteps.length > 0
                      ? `${t('task.turnSteps', { count: turnToolSteps.length })}${turnUsageSuffix}`
                      : undefined;
                  const turnStepsHeading = isInFlight
                    ? t('task.p4.progressTitle')
                    : isLatest && (task.status === 'failed' || task.status === 'stopped')
                      ? t('task.p4.progressWhereTitle')
                      : undefined;

                  return (
                    <div
                      key={turn.num}
                      className={
                        'flex min-w-0 flex-col gap-4 ' +
                        (!isFirstTurn ? 'border-t border-line pt-5' : '')
                      }
                    >
                      {!isFirstTurn &&
                        (turn.resumed || turn.prompt === t('task.step.resumed') ? (
                          <div className="flex items-center justify-center gap-2 py-1 text-caption text-text-muted">
                            <span className="h-px flex-1 bg-line" aria-hidden />
                            <span>
                              {t('task.step.resumed')} · {formatClock(turn.at)}
                              {turn.sessionFresh ? ` · ${t('task.turnSessionFresh')}` : ''}
                            </span>
                            <span className="h-px flex-1 bg-line" aria-hidden />
                          </div>
                        ) : (
                          <div className="flex min-w-0 flex-col items-end gap-1">
                            <span className="text-caption text-text-muted">
                              {t('task.turnYou')} · {formatClock(turn.at)}
                              {turn.interruptedPrev ? ` · ${t('task.turnInterrupted')}` : ''}
                              {turn.sessionFresh ? ` · ${t('task.turnSessionFresh')}` : ''}
                            </span>
                            <div className="min-w-0 max-w-[85%] rounded-sheet bg-accent-soft px-4 py-2 text-text-primary">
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
                        ))}

                      {turn.stopped && (
                        <p className="text-caption text-text-muted">
                          {task.status === 'done'
                            ? t('task.turn.stoppedPriorKept')
                            : t('task.turn.stoppedBadge')}
                        </p>
                      )}

                      {turn.sessionFresh && (
                        <p className="text-caption text-text-muted">
                          {t('task.turnSessionFreshNotice')}
                        </p>
                      )}

                      {turn.reply && (
                        <TaskReplyBlock
                          label={
                            isFirstTurn
                              ? t('task.p4.conclusionTitle', { runtime: task.runtime })
                              : t('task.p4.turnLabel', { num: turn.num })
                          }
                          content={turn.reply}
                        />
                      )}

                      {showTurnPlan && researchData?.plan ? (
                        <ResearchPlanCard
                          heading={
                            isInFlight
                              ? t('task.p4.progressTitle')
                              : t('task.p4.progressWhereTitle')
                          }
                          plan={researchData.plan}
                          resetKey={`${task.id}:${turn.num}`}
                        />
                      ) : (
                        (turnToolSteps.length > 0 || isInFlight || Boolean(waitingStep)) && (
                          <ProgressStepsCard
                            heading={turnStepsHeading}
                            summaryLabel={turnStepsSummary}
                            steps={turnToolSteps}
                            currentStep={isInFlight ? activeStepLabel : undefined}
                            running={
                              isInFlight && (task.status === 'running' || task.status === 'queued')
                            }
                            defaultCollapsed={turnStepsCollapsed}
                            compact={embedded}
                            waitingStep={!turn.reply ? waitingStep : undefined}
                            resetKey={`${task.id}:${turn.num}`}
                          />
                        )
                      )}
                    </div>
                  );
                })}
              </div>

              {steps === undefined && turns === undefined && state.connection === 'live' && (
                <p
                  role="status"
                  className="inline-flex items-center gap-2 text-caption text-text-muted"
                >
                  <WorkingRing size="xs" tone="muted" />
                  {t('task.loadingDetails')}
                </p>
              )}

              {showLiveResearchFindings && researchData && (
                <ResearchFindingsCard data={researchData} />
              )}

              {/* Queued follow-up bubbles (including optimistic local items before SSE arrives) */}
              {((task.queued && task.queued.length > 0) || optimisticQueued.length > 0) && (
                <section aria-label={t('task.queuedLabel')} className="flex flex-col gap-3">
                  {(task.queued ?? []).map((item) => (
                    <div key={item.id} className="flex min-w-0 flex-col items-end gap-1">
                      <div
                        className={
                          'min-w-0 rounded-sheet bg-accent-soft px-4 py-2 opacity-85 ' +
                          (embedded ? 'max-w-[92%]' : 'max-w-[85%]')
                        }
                      >
                        <CollapsibleText
                          text={item.text}
                          maxChars={200}
                          maxLines={4}
                          clampClass="line-clamp-4"
                          textClassName="whitespace-pre-wrap"
                          buttonClassName="-ml-3 -mb-1 px-3"
                        />
                      </div>
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5 pr-1 text-caption text-text-muted">
                        <span>{t('task.queuedLabel')}</span>
                        <span aria-hidden>·</span>
                        <button
                          type="button"
                          disabled={actionBusy !== undefined || offline}
                          onClick={actionSettle.guard(
                            () =>
                              void runAction(`promote:${item.id}`, () =>
                                promoteQueuedInstruction(task.id, item.id),
                              ),
                            { moves: true },
                          )}
                          className="min-h-8 cursor-pointer rounded-mark px-2 font-medium text-status-needs-you transition-colors hover:bg-surface-sunken disabled:opacity-50"
                        >
                          {t('task.queuedRunNow')}
                        </button>
                        <span aria-hidden>·</span>
                        <button
                          type="button"
                          disabled={actionBusy !== undefined || offline}
                          onClick={actionSettle.guard(
                            () =>
                              void runAction(`cancel:${item.id}`, () =>
                                cancelQueuedInstruction(task.id, item.id),
                              ),
                            { moves: true },
                          )}
                          className="min-h-8 cursor-pointer rounded-mark px-2 font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-50"
                        >
                          {t('task.queuedCancel')}
                        </button>
                      </div>
                    </div>
                  ))}
                  {optimisticQueued.map((item) => (
                    <div key={item.id} className="flex min-w-0 flex-col items-end gap-1">
                      <div
                        className={
                          'min-w-0 rounded-sheet bg-accent-soft px-4 py-2 opacity-80 ' +
                          (embedded ? 'max-w-[92%]' : 'max-w-[85%]')
                        }
                      >
                        <p className="whitespace-pre-wrap text-text-primary">{item.text}</p>
                      </div>
                      <span className="pr-1 text-caption text-text-muted">
                        {t('task.queuedLabel')}
                      </span>
                    </div>
                  ))}
                </section>
              )}
            </article>

            {/* RIGHT / CONTEXT & ARTIFACTS RAIL (sticky on >=920px container; stacks below on narrow) */}
            <aside
              aria-label={t('task.p4.contextRailLabel')}
              data-align={(!embedded && effectiveBack) || !over ? 'title' : undefined}
              className="qk-task-rail flex flex-col gap-5 tablet:gap-6"
            >
              {task.repositories?.length ? (
                <TaskReposCard task={task} files={parsedDiff?.files ?? []} />
              ) : null}

              {effectiveDiff && parsedDiff && (
                <DiffView
                  taskId={task.id}
                  diff={effectiveDiff}
                  parsed={parsedDiff}
                  taskTitle={task.title}
                  preferModalInRail={twoCol}
                />
              )}

              {files && files.length > 0 && (
                <WorkspaceFilesCard taskId={task.id} files={files} resetKey={task.id} />
              )}

              {researchData && (
                <ResearchSourcesCard
                  taskId={task.id}
                  data={researchData}
                  canPreviewWorkspace={
                    task.workspaceState !== 'cleaned' && task.canRunAgain !== false
                  }
                  hasRepository={Boolean(task.repository)}
                  workspaceFiles={files}
                  collapsedByDefault={
                    task.status === 'done' || task.status === 'waiting' || task.status === 'failed'
                  }
                  resetKey={task.id}
                />
              )}

              <TaskInfoSection
                task={task}
                runtimeLabel={runtimeLabel}
                over={over}
                hasChanges={Boolean(parsedDiff && parsedDiff.files.length > 0)}
                hasFiles={Boolean(files && files.length > 0)}
                autoAuditCounts={autoAuditCounts}
                startupAudit={startupAudit}
                canCleanWorkspace={canCleanWorkspace}
                isStandaloneDirty={isStandaloneDirty}
                confirmClean={confirmClean}
                cleanError={cleanError}
                actionBusy={actionBusy}
                offline={offline}
                cleanSettle={cleanSettle}
                onAskClean={() => setConfirmClean(true)}
                onCancelClean={handleCleanCancel}
                onConfirmClean={handleCleanConfirm}
              />
            </aside>
          </div>
        </div>
      </div>

      {/* Fixed Bottom Composer Dock (outside scrollport so cards are never clipped) */}
      <div
        className={
          'relative shrink-0 border-t border-line ' +
          (embedded ? 'bg-surface-page' : 'bg-surface-grouped tablet:bg-surface-page')
        }
      >
        {/* Placed outside .qk-gutter-match (overflow: hidden) so the floating button is never clipped. */}
        {scrollAway && (
          <div className="pointer-events-none absolute inset-x-0 bottom-[calc(100%+12px)] z-20">
            <div
              className={
                embedded
                  ? 'w-full px-4'
                  : 'mx-auto w-full max-w-[calc(var(--qk-reading-width)+352px)] pr-4 pl-16 tablet:px-8'
              }
            >
              <div className={embedded ? '' : 'qk-task-layout'}>
                <div className="qk-task-main flex justify-center">
                  <ScrollToBottomButton visible onClick={scrollToBottom} floating={false} />
                </div>
                {!embedded && <div aria-hidden className="qk-task-dock-spacer" />}
              </div>
            </div>
          </div>
        )}
        <div
          className={
            'qk-gutter-match ' +
            (embedded
              ? 'px-4 pt-2.5 pb-4'
              : 'pt-2 pb-[calc(env(safe-area-inset-bottom)+14px)] tablet:pt-3 tablet:pb-5')
          }
        >
          <div
            className={
              embedded
                ? 'w-full'
                : 'mx-auto w-full max-w-[calc(var(--qk-reading-width)+352px)] pr-4 pl-16 tablet:px-8'
            }
          >
            <div className={embedded ? '' : 'qk-task-layout'}>
              <div className="qk-task-main">
                <TaskComposer
                  task={task}
                  offline={offline}
                  isPhone={isPhone}
                  embedded={embedded}
                  onSent={({ text: sentText, startedTurn }) => {
                    if (startedTurn) {
                      setTurns((prev) => {
                        const base: TaskTurn[] =
                          prev && prev.length > 0
                            ? prev
                            : [
                                {
                                  num: 1,
                                  at: task.createdAt,
                                  prompt: task.goal,
                                  ...(task.summary ? { reply: task.summary } : {}),
                                  finishedAt: task.updatedAt,
                                },
                              ];
                        const lastNum = base.at(-1)?.num ?? 1;
                        return [
                          ...base,
                          { num: lastNum + 1, at: new Date().toISOString(), prompt: sentText },
                        ];
                      });
                    } else {
                      setOptimisticQueued((prev) => [
                        ...prev,
                        { id: `opt-${Date.now()}`, text: sentText },
                      ]);
                    }
                    setTurnsRefreshKey((k) => k + 1);
                  }}
                />
              </div>
              {!embedded && <div aria-hidden className="qk-task-dock-spacer" />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
