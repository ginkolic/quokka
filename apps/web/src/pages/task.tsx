// Task detail page (DESIGN 2, 4, 8, 13): calm single-column reading stream at rest with Scheme A
// inline artifact cards, direct zero-modal split workbench on desktop (in-place sub-view on the
// 420px side panel and phone), compact inline header metadata, and a unified 1-click Stop/Send
// bottom composer.
import { Dialog } from '@base-ui/react/dialog';
import {
  advanceTaskNext,
  agentTurnHeadings,
  assignmentGroups,
  attachmentUrl,
  auditPage,
  buildSaveTaskAsRoutinePrompt,
  buildTaskSessionStream,
  canAskAssistant,
  cancelQueuedInstruction,
  cleanTaskWorkspace,
  clockTime,
  composerPlaceholder,
  dayAndTime,
  dayKey,
  deriveLiveTurnActivity,
  EMPTY_TASK_DRAFTS,
  filterProcessSteps,
  filterToolSteps,
  findTaskStartupAudit,
  formatTokens,
  instructTask,
  isAssignmentPrompt,
  isPendingNextTask,
  mergeTaskSteps,
  otherRuntime,
  parseDiffFiles,
  pendingHandover,
  pickCrossReviewRuntime,
  promoteQueuedInstruction,
  taskLine,
  resolveTaskLivePhase,
  resultCardsTurn,
  resumeTask,
  selectMainStreamBlocks,
  selectTaskWatchdogAlert,
  stopTask,
  taskDiff,
  taskElapsedMs,
  taskFiles,
  taskImageUrl,
  taskLineup,
  taskRounds,
  worksTogether,
  taskOriginMessage,
  taskOutputFiles,
  taskSteps,
  workspaceFileForLink,
  taskTurns,
  uploadAttachment,
  type DiffFile,
  type NeedsYouState,
  type ParsedDiff,
  type TaskDraftSnapshot,
  type TaskDraftStore,
} from '@quokka/client-core';
import type {
  Approval,
  AuditEntry,
  ChatAttachment,
  Task,
  TaskDiff,
  TaskFile,
  TaskResearch,
  TaskStep,
  TaskTurn,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowUp,
  ArrowUUpLeft,
  Code,
  FileText,
  LockSimple,
  MagnifyingGlassMinus,
  Paperclip,
  Repeat,
  ShieldCheck,
  SidebarSimple,
  Stop,
  X,
} from '@phosphor-icons/react';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ApprovalCard, SettledCard } from '../components/approval-card.tsx';
import { ConversationLiveIndicator } from '../components/chat-activity.tsx';
import { MarkdownMediaProvider } from '../components/markdown-context.tsx';
import { EmptyState, SignedOut, SkeletonRows } from '../components/parts.tsx';
import {
  DiffCounts,
  TaskArtifactWorkbench,
  TaskInlineArtifactCards,
  type ArtifactTab,
  type ArtifactWorkbenchState,
  type QuotedDiffLine,
} from '../components/task-artifacts.tsx';
import {
  TaskHeaderMetaStrip,
  TaskRecoveryCard,
  TaskStickyBar,
  TaskWatchdogBanner,
} from '../components/task-detail-parts.tsx';
import { AssignmentSection, HandoverRow, TaskLineup } from '../components/task-lineup.tsx';
import { TaskNextCard } from '../components/task-next-card.tsx';
import {
  ended,
  extractTaskResearchData,
  StatusMark,
  StatusWord,
} from '../components/task-parts.tsx';
import {
  TaskLiveActivityStrip,
  TaskSessionBlockItem,
  TaskTurnUserBubble,
} from '../components/task-session-blocks.tsx';
import {
  Alert,
  AttachmentGallery,
  backdropClass,
  BackLink,
  Button,
  cardClass,
  CollapsibleText,
  dialogPopupMotionClass,
  ImagePreviewDialog,
  OfflineBanner,
  ScrollToBottomButton,
  useScrollAway,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from '../components/ui.tsx';
import {
  ACCEPTED_CHAT_ATTACHMENTS,
  isImageChatAttachment,
  MAX_ATTACHMENTS,
  normalizeImageMime,
  prepareAttachmentForUpload,
} from '../lib/image.ts';
import { useDismissLayer } from '../lib/back-stack.ts';
import {
  backLinkTarget,
  navigateTo,
  onLinkClick,
  openedFrom,
  PATHS,
  routeOf,
  type PagePlace,
} from '../lib/router.ts';
import { useSettledCards } from '../lib/settled-cards.ts';
import { useShell, type PanelHeaderState } from '../lib/shell-context.ts';
import { duration } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';
import { useTimesDropped } from '../lib/use-times-dropped.ts';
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

const SPLIT_MIN_WIDTH = 920;

function formatThinking(level: string): string {
  const key = THINKING_LABELS[level as keyof typeof THINKING_LABELS];
  return key ? t(key) : level;
}

const noopSubscribe = () => () => {};

function useTaskDrafts(taskId: string, store: TaskDraftStore | undefined): TaskDraftSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeTask(taskId, listener) : noopSubscribe()),
    [store, taskId],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getTaskSnapshot(taskId) : EMPTY_TASK_DRAFTS),
    [store, taskId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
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
    if (elapsed < 60_000 && taskRounds(task) <= 1 && (steps?.length ?? 0) <= 2) {
      return t('task.p4.justStarted');
    }
    const multi = taskRounds(task) > 1;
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
  const dropped = useTimesDropped(live);
  useEffect(() => {
    if (!id || initial !== undefined) return;
    let current = true;
    void taskSteps(id).then((result) => {
      if (current && result.ok) setFetched(result.value);
    });
    return () => {
      current = false;
    };
  }, [id, status, turns, initial, dropped]);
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
  }, [id, status, count, summary, refreshKey, initial]);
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

/** Read workspace files for standalone (non-repository) tasks, refreshing live as tools finish. */
function useWorkspaceFiles(
  task: Task | undefined,
  steps?: TaskStep[] | undefined,
): TaskFile[] | undefined {
  const [files, setFiles] = useState<TaskFile[] | undefined>();
  const id = task?.id;
  const standalone = Boolean(
    task && !task.branch && !task.repository && !task.repositories?.length,
  );
  const status = task?.status;
  const count = task?.turnCount ?? 0;
  const ws = task?.workspaceState;
  const toolDoneCount = useMemo(
    () => (steps ?? []).filter((s) => s.kind === 'tool' && s.status === 'done').length,
    [steps],
  );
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

  useEffect(() => {
    if (!id || !standalone || ws === 'cleaned' || status !== 'running' || toolDoneCount === 0) {
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      void taskFiles(id).then((result) => {
        if (current && result.ok) setFiles(result.value);
      });
    }, 1200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [id, standalone, ws, status, toolDoneCount]);

  return files;
}

/** Read task-scoped startup proposal/approval audit entry for header metadata (#183). */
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

/** Soft-amber short approval card for phone task detail (PhoneTask, Today redesign §5.2/§5.6). */
function PhoneTaskApprovalCard({
  approval,
  onReview,
}: {
  approval: Approval;
  onReview?: (() => void) | undefined;
}) {
  const irreversible = approval.confirmFloor || !approval.reversible;
  const effectText = t(irreversible ? 'approval.irreversible' : 'approval.reversible');
  const meta = approval.why
    ? t('task.p4.approvalMeta', { effect: effectText, why: approval.why })
    : effectText;
  const href = `/today?approval=${encodeURIComponent(approval.id)}`;

  return (
    <article
      aria-label={approval.what}
      className="flex flex-col gap-4 rounded-card bg-surface-card p-5"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <h2 className="line-clamp-2 text-heading font-semibold [overflow-wrap:anywhere] text-text-primary">
          {approval.what}
        </h2>
        <span
          className={
            'inline-flex min-w-0 items-start gap-2 text-secondary ' +
            (irreversible ? 'text-status-needs-you' : 'text-text-secondary')
          }
        >
          {irreversible ? (
            <LockSimple aria-hidden size={16} className="mt-1 shrink-0" />
          ) : (
            <ArrowUUpLeft aria-hidden size={16} className="mt-1 shrink-0" />
          )}
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{meta}</span>
        </span>
      </div>
      {onReview ? (
        <button
          type="button"
          onClick={onReview}
          className="flex min-h-12 cursor-pointer items-center justify-center rounded-full bg-accent text-body font-semibold text-accent-on transition-opacity hover:opacity-90"
        >
          {t('task.p4.reviewAndDecide')}
        </button>
      ) : (
        <a
          href={href}
          onClick={onLinkClick(href, openedFrom() ?? 'chat')}
          className="flex min-h-12 items-center justify-center rounded-full bg-accent text-body font-semibold text-accent-on transition-opacity hover:opacity-90"
        >
          {t('task.p4.reviewAndDecide')}
        </a>
      )}
    </article>
  );
}

/** Fallback interim findings shown only when a research task was stopped before any prose reply. */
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
 * Fixed bottom composer on Task detail (DESIGN 4, 8):
 * Merges 1-click Stop (■) and Send (↑) into the single right circular action button (matching
 * Conversation's unified composer), and supports quoting Diff lines (`+ 提问`) cleanly.
 */
function TaskComposer({
  task,
  offline,
  isPhone,
  embedded = false,
  canStop = false,
  stopping = false,
  quotedLine,
  focusToken = 0,
  settle,
  onStop,
  onClearQuote,
  onSent,
}: {
  task: Task;
  settle: SettleGuard;
  offline: boolean;
  isPhone: boolean;
  embedded?: boolean;
  canStop?: boolean;
  stopping?: boolean;
  quotedLine?: QuotedDiffLine | null;
  focusToken?: number;
  onStop?: () => void;
  onClearQuote?: () => void;
  onSent?: (sent: { text: string; startedTurn: boolean; attachments?: ChatAttachment[] }) => void;
}) {
  const [text, setText] = useState('');
  const [items, setItems] = useState<PendingTaskAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [previewSrc, setPreviewSrc] = useState<string | undefined>();
  const [sending, setSending] = useState<'send' | 'handover' | undefined>();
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
    if (focusToken > 0) {
      textareaRef.current?.focus();
    }
  }, [focusToken]);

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
  const showStopAction = canStop && !hasDraft && !uploading && !sending;
  const blocked = over && task.canRunAgain === false;
  const canAddMore = !offline && !sending && !blocked && items.length < MAX_ATTACHMENTS;
  const ready = hasDraft && !uploading && !sending && !offline;
  const placeholder = composerPlaceholder(task, { phone: isPhone || embedded });
  // Waiting between two agents: Send answers the one that just finished, the row passes it on.
  const handover = pendingHandover(task);

  const sendLabel = sending
    ? t('assistant.sending')
    : handover
      ? t('task.handover.sendBack', { runtime: handover.from.runtime })
      : t('task.composerSend');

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

  const send = async (mode: 'queue' | 'interrupt' | 'handover') => {
    const rawValue = text.trim();
    if (sending || uploading || offline || blocked) return;
    if (!rawValue && readyItems.length === 0 && mode !== 'handover') return;
    const formattedValue =
      rawValue && quotedLine
        ? `\`${quotedLine.path}:${quotedLine.line}\`${quotedLine.code ? `\n> ${quotedLine.code}` : ''}\n\n${rawValue}`
        : rawValue;
    const sentItems = readyItems;
    const attachmentIds = sentItems.map((item) => item.attachment.id);
    setSending(mode === 'handover' ? 'handover' : 'send');
    setError(undefined);
    const result = await instructTask(task.id, formattedValue || undefined, {
      ...(mode === 'handover' ? { handover: true } : { mode }),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    });
    setSending(undefined);
    if (result.ok) {
      const sentKeys = new Set(sentItems.map((item) => item.key));
      for (const item of sentItems) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      setText('');
      onClearQuote?.();
      setItems((prev) => prev.filter((item) => !sentKeys.has(item.key)));
      const allImages = sentItems.length > 0 && sentItems.every((item) => item.kind === 'image');
      const fallbackText =
        formattedValue ||
        `[${t(allImages ? 'assistant.imageCount' : 'assistant.attachmentCount', {
          count: sentItems.length,
        })}]`;
      const sentAttachments = sentItems.map((item) => item.attachment);
      // The next agent's turn comes from the daemon, with its part and time.
      if (mode === 'handover') return;
      onSent?.({
        text: fallbackText,
        startedTurn: over || handover !== undefined,
        ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
      });
    } else setError(result.status === 0 ? t('task.instruct.offline') : result.message);
  };

  if (blocked) {
    return (
      <p className="rounded-card bg-surface-sunken px-4 py-3 text-secondary text-text-muted">
        {t(
          task.workspaceState === 'cleaned'
            ? 'task.cleanedCannotRunAgain'
            : task.workspaceState === 'kept-dirty' || task.workspaceState === 'kept-unpushed'
              ? 'task.keptCannotRunAgain'
              : 'task.cannotRunAgain',
        )}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Alert message={error} />
      {handover && (
        <HandoverRow
          headline={task.closure!.headline}
          runtime={handover.toRuntimes}
          withNote={hasDraft}
          busy={sending === 'handover'}
          disabled={offline || uploading || sending !== undefined}
          onHandOver={settle.guard(() => void send('handover'), { moves: true })}
        />
      )}
      {quotedLine && (
        <div className="flex items-center justify-between gap-2 rounded-row border border-line bg-surface-sunken px-3 py-1.5 text-caption text-text-secondary">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Code aria-hidden size={14} className="shrink-0 text-accent" />
            <span className="truncate font-mono text-text-primary">
              {quotedLine.path}:{quotedLine.line}
              {quotedLine.code ? `  ${quotedLine.code}` : ''}
            </span>
          </span>
          <button
            type="button"
            onClick={onClearQuote}
            aria-label={t('task.artifact.removeQuote')}
            title={t('task.artifact.removeQuote')}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-mark text-text-muted transition-colors hover:bg-surface-card hover:text-text-primary"
          >
            <X aria-hidden size={13} />
          </button>
        </div>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (showStopAction) return;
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
            disabled={sending !== undefined || offline}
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
                if (showStopAction) return;
                event.preventDefault();
                void send('queue');
              }
            }}
            className="max-h-32 min-h-11 min-w-0 flex-1 resize-none bg-transparent px-2 py-2.5 text-body [field-sizing:content] placeholder:text-text-muted focus:outline-none disabled:opacity-60"
          />
          {handover && hasDraft && (
            <span className="shrink-0 self-center px-1 text-caption text-text-muted">
              {t('task.handover.sendBack', { runtime: handover.from.runtime })}
            </span>
          )}
          {/* Cutting in would end what every agent is doing, so with several there is only Send. */}
          {canStop && hasDraft && !handover && !worksTogether(task) && (
            <Button
              type="button"
              variant="ghost"
              disabled={sending !== undefined || uploading || offline}
              onClick={() => void send('interrupt')}
            >
              {t(
                task.status === 'waiting'
                  ? 'task.composerWithdrawAndRun'
                  : 'task.composerInterrupt',
              )}
            </Button>
          )}
          {showStopAction ? (
            <button
              type="button"
              disabled={offline || stopping}
              onClick={onStop}
              data-composer-action="stop"
              data-composer-icon="square"
              aria-busy={stopping || undefined}
              aria-label={stopping ? t('task.stopping') : t('task.stop')}
              title={stopping ? t('task.stopping') : t('task.composerStop')}
              className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-text-primary text-surface-card transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-50"
            >
              {stopping ? (
                <WorkingRing size="sm" tone="muted" />
              ) : (
                <Stop weight="fill" aria-hidden size={16} />
              )}
            </button>
          ) : (
            <button
              type="submit"
              disabled={!ready}
              data-composer-action="send"
              data-composer-icon="arrow"
              aria-busy={sending !== undefined || undefined}
              aria-label={sendLabel}
              title={sendLabel}
              className={
                'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-default ' +
                (ready
                  ? handover
                    ? 'bg-text-primary text-surface-card hover:opacity-90'
                    : 'bg-accent text-accent-on hover:opacity-90'
                  : 'bg-surface-sunken text-text-muted')
              }
            >
              {sending ? (
                <WorkingRing size="sm" tone="accent" />
              ) : (
                <ArrowUp aria-hidden size={20} />
              )}
            </button>
          )}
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
  onReviewPhone,
}: {
  cards: readonly Approval[];
  taskTitle: string;
  conversation: NeedsYouState['assistant'];
  onReviewPhone?: ((approvalId: string) => void) | undefined;
}) {
  if (cards.length === 0) return null;
  return (
    <>
      <section aria-label={t('task.waitingHere')} className="flex flex-col gap-3 tablet:hidden">
        {cards.map((approval) => (
          <PhoneTaskApprovalCard
            key={approval.id}
            approval={approval}
            onReview={onReviewPhone ? () => onReviewPhone(approval.id) : undefined}
          />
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
  /** Full page on wide screens, where the shell's top bar already carries the only Back link. */
  wide?: boolean;
  /** Rendered inside the Living Quokka top bar shell (owns the single Back link on every width). */
  inShell?: boolean;
  /** Reports scroll/title state to the wide-screen right panel's single 52px header (DESIGN 2, 4). */
  onPanelHeaderChange?: ((header: PanelHeaderState | undefined) => void) | undefined;
  /** Optional explicit task draft store override (defaults to ShellContext.taskDraftStore). */
  taskDraftStore?: TaskDraftStore | undefined;
  /** Explicit origin override (defaults to current route origin). */
  from?: PagePlace | undefined;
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
  wide = false,
  inShell = false,
  onPanelHeaderChange,
  taskDraftStore: taskDraftStoreProp,
  from: fromProp,
  initialSteps,
  initialTurns,
  initialDiff,
  initialStartupAudit,
  settleNow,
}: TaskPageProps) {
  const { taskDraftStore: shellTaskDraftStore, setTopBarSlot } = useShell();
  const taskDrafts = useTaskDrafts(id, taskDraftStoreProp ?? shellTaskDraftStore);
  const [workbench, setWorkbench] = useState<ArtifactWorkbenchState | null>(null);
  const [decisionApprovalId, setDecisionApprovalId] = useState<string | undefined>();
  const [quotedLine, setQuotedLine] = useState<QuotedDiffLine | null>(null);
  const [composerFocusToken, setComposerFocusToken] = useState(0);
  const [browserFrom, setBrowserFrom] = useState<PagePlace | undefined>(() =>
    typeof window !== 'undefined' ? openedFrom() : undefined,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setBrowserFrom(openedFrom());
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [id]);

  const task = state.tasks.find((item) => item.id === id);
  const hasTask = Boolean(task);

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerSentinelRef = useRef<HTMLDivElement>(null);
  const [canSplit, setCanSplit] = useState(false);
  const [headerStuck, setHeaderStuck] = useState(false);
  const [scrolledFromTop, setScrolledFromTop] = useState(false);

  // Measure container width so desktop split workbench activates cleanly at >=920px.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setCanSplit(el.clientWidth >= SPLIT_MIN_WIDTH);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [id, hasTask]);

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
  }, [id, hasTask, workbench !== null]);

  // Register the zero-modal artifact workbench in the global LIFO dismiss stack (topmost wins on
  // Escape without hijacking dialogs/Hub; phone in-place workbench also responds to OS swipe-back).
  useDismissLayer(
    workbench !== null,
    useCallback(() => setWorkbench(null), []),
    { historyKey: !embedded && !canSplit ? 'task-workbench' : undefined },
  );

  const effectiveRoute = routeOf(`/tasks/${encodeURIComponent(id)}`, fromProp ?? browserFrom);
  const isPhone = useIsPhone();
  const now = useNow(15_000);
  const [turnsRefreshKey, setTurnsRefreshKey] = useState(0);
  const [previewSrc, setPreviewSrc] = useState<string | undefined>();
  const [optimisticQueued, setOptimisticQueued] = useState<
    { id: string; text: string; attachments?: ChatAttachment[] }[]
  >([]);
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
  const files = useWorkspaceFiles(task, steps);
  const outputFiles = useMemo(() => (task ? taskOutputFiles(task, files) : []), [task, files]);
  // A link in a reply to a file this page can show opens it here, in the diff or among the files.
  const markdownMedia = useMemo(() => {
    const changed = parsedDiff?.files.map((file) => file.path) ?? [];
    const tab = changed.length > 0 ? ('diff' as const) : ('files' as const);
    const paths = changed.length > 0 ? changed : outputFiles.map((file) => file.path);
    return {
      taskId: id,
      onPreviewImage: setPreviewSrc,
      fileForLink: (href: string) => workspaceFileForLink(href, paths),
      onOpenFile: (path: string) => setWorkbench({ tab, index: Math.max(0, paths.indexOf(path)) }),
    };
  }, [id, parsedDiff, outputFiles]);
  const startupAudit = useTaskStartupAudit(task, initialStartupAudit);

  const cleanSettle = useSettle(settleNow ? { now: settleNow } : undefined);
  const actionSettle = useSettle(settleNow ? { now: settleNow } : undefined);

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
  const [cleanError, setCleanError] = useState<string | undefined>();

  useEffect(() => {
    setWorkbench(null);
    setDecisionApprovalId(undefined);
    setQuotedLine(null);
    setConfirmClean(false);
    setRawLogOpen(false);
    setActionError(undefined);
    setHeaderStuck(false);
    setScrolledFromTop(false);
  }, [id]);

  const toolSteps = useMemo(() => filterToolSteps(steps ?? []), [steps]);
  const sessionStream = useMemo(
    () => (task ? buildTaskSessionStream({ task, turns, steps, drafts: taskDrafts }) : undefined),
    [task, turns, steps, taskDrafts],
  );
  const processSteps = useMemo(
    () => filterProcessSteps(steps ?? [], sessionStream),
    [steps, sessionStream],
  );
  const failedStep = steps?.findLast((s) => s.status === 'failed' && s.detail);
  const researchData = useMemo(() => (task ? extractTaskResearchData(task) : undefined), [task]);
  const originChatMsg = useMemo(
    () => (task ? taskOriginMessage(task, state.assistant?.messages) : undefined),
    [state.assistant, task],
  );
  const otherWorker = useMemo(() => {
    if (!task) return undefined;
    return otherRuntime(
      task,
      (state.settings?.workers.runtimes ?? []).filter((w) => !w.unavailable).map((w) => w.name),
    );
  }, [state.settings, task]);
  const crossReviewRuntime = useMemo(
    () => (task ? pickCrossReviewRuntime(task, state.settings?.workers.runtimes) : undefined),
    [state.settings, task],
  );

  const hasDiff = Boolean(
    effectiveDiff &&
    parsedDiff &&
    (parsedDiff.files.length > 0 || effectiveDiff.stat.trim() || effectiveDiff.patch.trim()),
  );
  const hasSources = Boolean(researchData?.sources && researchData.sources.length > 0);
  const hasSteps = processSteps.length > 0;
  const hasFiles = !hasDiff && outputFiles.length > 0;
  const hasArtifacts = hasDiff || hasFiles || hasSources;

  // Keep workbench state consistent if diff/sources disappear (e.g., workspace cleanup).
  useEffect(() => {
    if (!workbench) return;
    if (workbench.tab === 'diff' && !hasDiff) setWorkbench(null);
    else if (workbench.tab === 'files' && !hasFiles) setWorkbench(null);
    else if (workbench.tab === 'sources' && !hasSources) setWorkbench(null);
    else if (workbench.tab === 'steps' && !hasSteps) setWorkbench(null);
  }, [workbench, hasDiff, hasFiles, hasSources, hasSteps]);

  // Before the early returns below, so every render calls the same hooks.
  const { away: scrollAway, scrollToBottom } = useScrollAway(scrollRef, {
    resetKey: task?.id ?? '',
    contentKey: `${turns?.length ?? 0}:${steps?.length ?? 0}:${task?.status ?? ''}:${Object.keys(taskDrafts).length}`,
  });
  const scrollAwayRef = useRef(scrollAway);
  scrollAwayRef.current = scrollAway;
  const handleStreamAdvance = useCallback(() => {
    if (!scrollAwayRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, []);

  // A task that is over opens at its answer, not at the question; one at work, at its newest line.
  const openedRef = useRef<string | undefined>(undefined);
  const detailsReady = turns !== undefined && (steps !== undefined || !task?.startedAt);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !task || !detailsReady || openedRef.current === task.id) return;
    openedRef.current = task.id;
    // The person already started reading.
    if (el.scrollTop > 0) return;
    const answers = el.querySelectorAll<HTMLElement>('[data-turn-answer]');
    const answer = answers[answers.length - 1];
    if (!ended(task) && task.status !== 'waiting') el.scrollTop = el.scrollHeight;
    // A short question with its answer right under it already reads well from the top.
    else if (
      answer &&
      answer.getBoundingClientRect().top - el.getBoundingClientRect().top > el.clientHeight / 2
    )
      answer.scrollIntoView({ block: 'start' });
    setScrolledFromTop(el.scrollTop > 4);
  }, [task, detailsReady]);

  const scrollStreamToTop = useCallback(() => {
    const closingInPlace = Boolean(workbench && (embedded || !canSplit));
    if (closingInPlace) {
      setWorkbench(null);
    }
    const scrollNow = () => {
      const el = scrollRef.current;
      if (!el) return;
      const reduced =
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      el.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    };
    if (closingInPlace && typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(scrollNow);
    } else {
      scrollNow();
    }
  }, [workbench, embedded, canSplit]);

  const scrollStreamToEnd = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const reduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }, []);

  const toggleDesktopArtifacts = useCallback(() => {
    setWorkbench((prev) => {
      if (prev) return null;
      if (hasDiff) return { tab: 'diff', index: 0 };
      if (hasFiles) return { tab: 'files', index: 0 };
      if (hasSources) return { tab: 'sources', index: 0 };
      return null;
    });
  }, [hasDiff, hasFiles, hasSources]);

  const workbenchOpen = workbench !== null;
  const diffFileCount = parsedDiff?.files.length ?? 0;
  const diffAdded = parsedDiff?.added ?? 0;
  const diffRemoved = parsedDiff?.removed ?? 0;
  const outputFileCount = outputFiles.length;
  const sourceCount = researchData?.sources?.length ?? 0;

  // Quiet header artifact toggle pill: ONLY on desktop wide container (Phone top-right stays empty!).
  const desktopArtifactToggle = useMemo(() => {
    if (embedded || !canSplit || !hasArtifacts) return null;
    return (
      <button
        type="button"
        aria-expanded={workbenchOpen}
        onClick={toggleDesktopArtifacts}
        className={
          'inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-button border px-2.5 text-caption font-medium transition-colors ' +
          (workbenchOpen
            ? 'border-accent/40 bg-accent-soft text-accent'
            : 'border-line bg-surface-card text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
        }
      >
        <SidebarSimple aria-hidden size={15} />
        {hasDiff ? (
          <>
            <span>
              {diffFileCount > 0
                ? t('task.artifact.headerDiffToggle', { count: diffFileCount })
                : t('task.p4.changesTitle')}
            </span>
            <DiffCounts added={diffAdded} removed={diffRemoved} />
          </>
        ) : (
          <span>
            {hasFiles
              ? t('task.artifact.headerFilesToggle', { count: outputFileCount })
              : t('task.artifact.headerSourcesToggle', { count: sourceCount })}
          </span>
        )}
      </button>
    );
  }, [
    embedded,
    canSplit,
    hasArtifacts,
    workbenchOpen,
    toggleDesktopArtifacts,
    hasDiff,
    diffFileCount,
    diffAdded,
    diffRemoved,
    hasFiles,
    outputFileCount,
    sourceCount,
  ]);

  const inPlaceWorkbenchActive = Boolean((embedded || !canSplit) && workbenchOpen);
  const barScrolled = Boolean(task && (scrolledFromTop || headerStuck || inPlaceWorkbenchActive));
  const showCompactTitle = Boolean(task && (headerStuck || inPlaceWorkbenchActive));
  const taskTitle = task?.title;
  const taskStatus = task?.status;

  // Single-row 52px top bar integration (DESIGN 2, 4): full-page tasks merge scrolled title and
  // desktop artifact toggle into QuokkaTopBar; embedded panel tasks merge into the panel header.
  useEffect(() => {
    if (!inShell || embedded || !setTopBarSlot) return;
    if (!taskTitle || !taskStatus) {
      setTopBarSlot('task', undefined);
      return;
    }
    const titleNode = showCompactTitle ? (
      <button
        type="button"
        onClick={scrollStreamToTop}
        aria-label={t('task.p4.scrollToTop')}
        title={t('task.p4.scrollToTop')}
        className="inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-row px-2 text-left text-secondary font-semibold text-text-primary transition-colors hover:bg-surface-sunken"
      >
        <StatusMark status={taskStatus} />
        <span className="min-w-0 truncate">{taskTitle}</span>
      </button>
    ) : undefined;
    setTopBarSlot('task', {
      scrolled: barScrolled,
      title: titleNode,
      right: desktopArtifactToggle,
    });
  }, [
    inShell,
    embedded,
    setTopBarSlot,
    taskTitle,
    taskStatus,
    showCompactTitle,
    barScrolled,
    desktopArtifactToggle,
    scrollStreamToTop,
  ]);

  useEffect(() => {
    if (!inShell || embedded || !setTopBarSlot) return;
    return () => {
      setTopBarSlot('task', undefined);
    };
  }, [inShell, embedded, setTopBarSlot]);

  useEffect(() => {
    if (!embedded || !onPanelHeaderChange) return;
    if (!taskTitle || !taskStatus) {
      onPanelHeaderChange(undefined);
      return;
    }
    const titleNode = showCompactTitle ? (
      <button
        type="button"
        onClick={scrollStreamToTop}
        aria-label={t('task.p4.scrollToTop')}
        title={t('task.p4.scrollToTop')}
        className="-ml-2 inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-row px-2 text-left text-secondary font-semibold text-text-primary transition-colors hover:bg-surface-sunken"
      >
        <StatusMark status={taskStatus} />
        <span className="min-w-0 truncate">{taskTitle}</span>
      </button>
    ) : undefined;
    onPanelHeaderChange({ scrolled: barScrolled, title: titleNode });
  }, [
    embedded,
    onPanelHeaderChange,
    taskTitle,
    taskStatus,
    showCompactTitle,
    barScrolled,
    scrollStreamToTop,
  ]);

  useEffect(() => {
    if (!embedded || !onPanelHeaderChange) return;
    return () => {
      onPanelHeaderChange(undefined);
    };
  }, [embedded, onPanelHeaderChange]);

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
  // A task that waits between two agents still has work left, so it can be stopped.
  const canStopTask = !over && (!isPendingNextTask(task) || pendingHandover(task) !== undefined);
  const offline = state.connection !== 'live';
  const Heading = embedded ? 'h2' : 'h1';
  const showAsk = canAskAssistant(state.assistant);
  const hideLocalBack = embedded || wide || inShell;

  const effectiveBack = fromProp ?? backLinkTarget(effectiveRoute);
  const hasHistory = Boolean(fromProp ?? effectiveRoute.from);

  const activeSessionStream = sessionStream!;
  // The last result stays with the turn it came from until a newer one is there.
  const cardsTurn = resultCardsTurn(task, activeSessionStream.turns);
  const liveStepOutputs: Record<number, string> = {};
  for (const entry of activeSessionStream.turns) {
    for (const block of entry.blocks) {
      if (block.kind === 'tool-group' && block.liveOutputs) {
        Object.assign(liveStepOutputs, block.liveOutputs);
      }
    }
  }
  const headerTime = formatTaskHeaderTime(task, steps, now);
  const stepHeadings = agentTurnHeadings(task, turns ?? [], now);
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
    task.status !== 'done' &&
    !task.branch &&
    !task.repository &&
    task.workspaceState === 'kept-dirty';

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

  // Direct 1-click Stop (no two-step confirmation, merged into the composer action button).
  const handleStopNow = () => {
    if (stopping || offline) return;
    setStopping(true);
    setActionError(undefined);
    void stopTask(task.id).then((res) => {
      setStopping(false);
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
    if (task.canRunAgain !== false) {
      void runAction('other', () => instructTask(task.id, undefined, { runtime: otherWorker }));
      return;
    }
    // Its workspace is gone, so only a new task can go on with another agent.
    setAssistantPrefill(
      t('task.p4.tryOtherWorkerPrompt', {
        title: task.title,
        from: task.runtime,
        to: otherWorker,
        goal: task.goal,
      }),
      { kind: 'task', id: task.id, title: task.title },
    );
    navigateTo(PATHS.chat);
  };

  const handleSaveAsRoutine = () => {
    setAssistantPrefill(buildSaveTaskAsRoutinePrompt(task), {
      kind: 'task',
      id: task.id,
      title: task.title,
    });
    navigateTo(PATHS.chat);
  };

  const openWorkbench = (tab: ArtifactTab, index = 0) => {
    setWorkbench({ tab, index });
  };

  const resultCards = (
    <TaskInlineArtifactCards
      task={task}
      changesRead={diff !== undefined}
      diff={effectiveDiff}
      parsedDiff={parsedDiff}
      researchData={researchData}
      canPreviewWorkspace={task.workspaceState !== 'cleaned' && task.canRunAgain !== false}
      hasRepository={Boolean(task.repository)}
      workspaceFiles={files}
      outputFiles={outputFiles}
      activeWorkbench={workbench}
      compact={embedded || isPhone}
      quiet={cards.length > 0}
      onOpen={openWorkbench}
    />
  );

  const handleQuoteLine = (quote: QuotedDiffLine) => {
    setQuotedLine(quote);
    setComposerFocusToken((n) => n + 1);
  };

  const hasStreamProse = activeSessionStream.turns.some(
    (entry) => selectMainStreamBlocks(entry).blocks.length > 0,
  );
  const showStoppedResearchFindings = Boolean(
    researchData?.findings?.length && task.status === 'stopped' && !hasStreamProse,
  );

  const showDesktopSplit = Boolean(!embedded && canSplit && workbench);
  const showInPlaceWorkbench = Boolean((embedded || !canSplit) && workbench);

  const composerElement = (
    <div
      className={
        'relative shrink-0 ' +
        (embedded
          ? 'border-t border-line bg-surface-page'
          : 'bg-surface-grouped tablet:bg-surface-page')
      }
    >
      {!showInPlaceWorkbench && scrollAway && (
        <div className="pointer-events-none absolute inset-x-0 bottom-[calc(100%+12px)] z-20">
          <div
            className={
              embedded
                ? 'w-full px-4'
                : 'mx-auto w-full max-w-(--qk-reading-width) px-4 tablet:px-8'
            }
          >
            <div className="flex justify-center">
              <ScrollToBottomButton visible onClick={scrollToBottom} floating={false} />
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
            embedded ? 'w-full' : 'mx-auto w-full max-w-(--qk-reading-width) px-4 tablet:px-8'
          }
        >
          <TaskComposer
            task={task}
            settle={actionSettle}
            offline={offline}
            isPhone={isPhone}
            embedded={embedded}
            canStop={canStopTask}
            stopping={stopping}
            quotedLine={quotedLine}
            focusToken={composerFocusToken}
            onStop={handleStopNow}
            onClearQuote={() => setQuotedLine(null)}
            onSent={({ text: sentText, startedTurn, attachments: sentAttachments }) => {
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
                    {
                      num: lastNum + 1,
                      at: new Date().toISOString(),
                      prompt: sentText,
                      ...(sentAttachments ? { attachments: sentAttachments } : {}),
                    },
                  ];
                });
              } else {
                setOptimisticQueued((prev) => [
                  ...prev,
                  {
                    id: `opt-${Date.now()}`,
                    text: sentText,
                    ...(sentAttachments ? { attachments: sentAttachments } : {}),
                  },
                ]);
              }
              if (showInPlaceWorkbench) {
                setWorkbench(null);
              }
              setTurnsRefreshKey((k) => k + 1);
              window.setTimeout(scrollStreamToEnd, 40);
            }}
          />
        </div>
      </div>
    </div>
  );

  const activeDecisionApproval = decisionApprovalId
    ? cards.find((a) => a.id === decisionApprovalId)
    : undefined;

  return (
    <MarkdownMediaProvider value={markdownMedia}>
      <div
        ref={containerRef}
        className={
          'qk-task-container relative flex min-h-0 min-w-0 flex-1 overflow-hidden ' +
          (embedded ? 'bg-surface-page' : 'bg-surface-grouped tablet:bg-surface-page')
        }
      >
        {/* PRIMARY PANE: Stream (kept mounted while in-place workbench is open so scroll position survives) + Live Composer */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {showInPlaceWorkbench && workbench && (
            <TaskArtifactWorkbench
              task={task}
              mode={embedded ? 'panel-in-place' : 'phone-in-place'}
              workbench={workbench}
              diff={effectiveDiff}
              parsedDiff={parsedDiff}
              researchData={researchData}
              canPreviewWorkspace={task.workspaceState !== 'cleaned' && task.canRunAgain !== false}
              hasRepository={Boolean(task.repository)}
              workspaceFiles={files}
              outputFiles={outputFiles}
              toolSteps={processSteps}
              liveStepOutputs={liveStepOutputs}
              stepHeadings={stepHeadings}
              pendingApprovalsCount={cards.length}
              onOpenPendingApproval={
                cards[0] ? () => setDecisionApprovalId(cards[0]!.id) : undefined
              }
              onSelectTab={(tab) => setWorkbench({ tab, index: 0 })}
              onSelectIndex={(index) =>
                setWorkbench((prev) => (prev ? { ...prev, index } : { tab: 'diff', index }))
              }
              onClose={() => setWorkbench(null)}
              onQuoteLine={
                !offline && !(ended(task) && task.canRunAgain === false)
                  ? handleQuoteLine
                  : undefined
              }
            />
          )}
          <div
            ref={scrollRef}
            aria-hidden={showInPlaceWorkbench || undefined}
            inert={showInPlaceWorkbench || undefined}
            onScroll={(event) => {
              const next = event.currentTarget.scrollTop > 4;
              setScrolledFromTop((prev) => (prev === next ? prev : next));
            }}
            className={
              showInPlaceWorkbench
                ? 'hidden'
                : 'qk-gutter qk-task-scroll relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto'
            }
          >
            {!inShell && !embedded && headerStuck && (
              <TaskStickyBar
                task={task}
                embedded={embedded}
                hideBack={hideLocalBack}
                effectiveBack={effectiveBack}
                hasHistory={hasHistory}
                trailing={desktopArtifactToggle}
              />
            )}

            <div
              className={
                'mx-auto w-full ' +
                (embedded
                  ? 'px-4 pt-3 pb-6'
                  : 'max-w-(--qk-reading-width) px-4 pt-3 pb-6 tablet:px-8 tablet:pt-6 tablet:pb-8')
              }
            >
              <article className="flex min-w-0 flex-col gap-4 tablet:gap-6">
                {!embedded && state.connection === 'reconnecting' && (
                  <OfflineBanner message={t('tasks.offline')} />
                )}

                {/* 1. Calm Uncluttered Header (NO Stop button, NO duplicate phone Back link!) */}
                <div className="flex flex-col gap-2.5">
                  {!hideLocalBack && effectiveBack && (
                    <div className="flex items-center">
                      <BackLink from={effectiveBack} hasHistory={hasHistory} />
                    </div>
                  )}

                  <header className="flex flex-col gap-2">
                    <Heading
                      className={
                        (embedded ? 'text-title' : 'text-title tablet:text-display') +
                        ' min-w-0 font-semibold break-words text-text-primary'
                      }
                    >
                      {task.title}
                    </Heading>

                    <TaskHeaderMetaStrip
                      task={task}
                      {...(taskLineup(task) ? { lineup: <TaskLineup task={task} /> } : {})}
                      runtimeLabel={runtimeLabel}
                      headerTime={headerTime}
                      over={over}
                      hasChanges={Boolean(parsedDiff && parsedDiff.files.length > 0)}
                      hasFiles={Boolean(files && files.length > 0)}
                      startupAudit={startupAudit}
                      toolSteps={processSteps}
                      effectiveBack={effectiveBack}
                      originChatMsg={originChatMsg}
                      onOpenSteps={() => openWorkbench('steps', 0)}
                      onSaveAsRoutine={
                        task.status === 'done' && showAsk && !offline
                          ? handleSaveAsRoutine
                          : undefined
                      }
                    />
                  </header>
                  <div ref={headerSentinelRef} aria-hidden className="h-px w-full" />
                </div>

                {/* 2. Top Watchdog Alert */}
                {watchdogAlert && <TaskWatchdogBanner alert={watchdogAlert} />}

                {/* 3. Unified Single-Session Chronological Stream */}
                <div className="flex min-w-0 flex-col gap-5 tablet:gap-6">
                  {assignmentGroups(task, activeSessionStream.turns, now).map((group, groupIdx) => {
                    // Under the part rather than in it, so they stay in view when it folds.
                    const cardsFollowPart =
                      cardsTurn !== undefined && group.turns.at(-1)?.turn.num === cardsTurn;
                    return (
                      // Which parts are over is known once the turns are read, so a page opens with them folded.
                      <Fragment key={`${turns ? 'read' : 'reading'}-${group.key}`}>
                        {/* What the person asked for stays in view when the part below it folds. */}
                        {group.part && group.turns[0]?.isFirst && (
                          <TaskTurnUserBubble
                            task={task}
                            turn={group.turns[0].turn}
                            isFirst
                            embedded={embedded}
                            onPreviewImage={setPreviewSrc}
                          />
                        )}
                        <AssignmentSection
                          group={group}
                          divided={groupIdx > 0}
                          scrollRef={scrollRef}
                        >
                          {group.turns.map((entry, position) => {
                            const startsPart = group.part !== undefined && position === 0;
                            const { turn, isFirst, isInFlight } = entry;
                            const { blocks: visibleBlocks, conclusionId } =
                              selectMainStreamBlocks(entry);
                            const hasStreamingText = visibleBlocks.some(
                              (b) => b.kind === 'text' && b.streaming,
                            );
                            const livePhase = isInFlight
                              ? resolveTaskLivePhase({
                                  task,
                                  steps,
                                  drafts: taskDrafts,
                                  turn: turn.num,
                                })
                              : undefined;
                            const liveActivity = isInFlight
                              ? deriveLiveTurnActivity(entry)
                              : undefined;
                            const showLiveIndicator = Boolean(
                              isInFlight &&
                              livePhase &&
                              (!hasStreamingText || livePhase.hasRunningTool),
                            );
                            const turnStartedAt = task.startedAt ?? turn.at ?? task.createdAt;
                            const startedMs = Date.parse(turnStartedAt);
                            const liveDelayMs = Number.isFinite(startedMs)
                              ? Math.max(0, 2500 - Math.max(0, now - startedMs))
                              : 2500;

                            return (
                              <Fragment key={turn.num}>
                                <div
                                  className={
                                    'flex min-w-0 flex-col gap-3.5 ' +
                                    (!isFirst && !startsPart ? 'border-t border-line pt-5' : '')
                                  }
                                >
                                  {!(startsPart && isFirst) && !isAssignmentPrompt(task, turn) && (
                                    <TaskTurnUserBubble
                                      task={task}
                                      turn={turn}
                                      isFirst={isFirst}
                                      embedded={embedded}
                                      onPreviewImage={setPreviewSrc}
                                    />
                                  )}

                                  {turn.stopped && (
                                    <p className="text-caption text-text-muted">
                                      {task.status === 'done'
                                        ? t('task.turn.stoppedPriorKept')
                                        : t('task.turn.stoppedBadge')}
                                    </p>
                                  )}

                                  {turn.sessionFresh && !startsPart && (
                                    <p className="text-caption text-text-muted">
                                      {t('task.turnSessionFreshNotice')}
                                    </p>
                                  )}

                                  {visibleBlocks.map((block) => {
                                    const isConclusion =
                                      block.kind === 'text' &&
                                      !block.streaming &&
                                      block.id === conclusionId;
                                    return (
                                      <div
                                        key={block.id}
                                        className="min-w-0 empty:hidden"
                                        {...(isConclusion ? { 'data-turn-answer': turn.num } : {})}
                                      >
                                        <TaskSessionBlockItem
                                          block={block}
                                          isTurnConclusion={isConclusion}
                                          compact={embedded}
                                          onStreamAdvance={
                                            block.kind === 'text' && block.streaming
                                              ? handleStreamAdvance
                                              : undefined
                                          }
                                        />
                                      </div>
                                    );
                                  })}

                                  {turn.outputImages && turn.outputImages.length > 0 && (
                                    <AttachmentGallery
                                      align="start"
                                      ariaLabel={t('task.outputImages')}
                                      attachments={turn.outputImages.map((img) => ({
                                        id: img.path,
                                        kind: 'image' as const,
                                        url: taskImageUrl(task.id, img.path),
                                        filename: img.path.split('/').pop() ?? img.path,
                                        bytes: img.bytes,
                                        width: img.width,
                                        height: img.height,
                                      }))}
                                      onPreview={setPreviewSrc}
                                    />
                                  )}

                                  {showLiveIndicator && livePhase && (
                                    <ConversationLiveIndicator
                                      phase={livePhase}
                                      step={taskLine(task)}
                                      since={turnStartedAt}
                                      delayMs={liveDelayMs}
                                    />
                                  )}

                                  {liveActivity && (
                                    <TaskLiveActivityStrip
                                      activity={liveActivity}
                                      onOpenAllSteps={
                                        hasSteps ? () => openWorkbench('steps', 0) : undefined
                                      }
                                    />
                                  )}

                                  {!isInFlight && turn.usage?.reported && turn.usage.total > 0 && (
                                    <p className="text-caption text-text-muted tabular-nums">
                                      {t('task.usage.turnTokens', {
                                        tokens: formatTokens(turn.usage.total),
                                      })}
                                    </p>
                                  )}
                                </div>
                                {!cardsFollowPart && turn.num === cardsTurn && resultCards}
                              </Fragment>
                            );
                          })}
                        </AssignmentSection>
                        {cardsFollowPart && resultCards}
                      </Fragment>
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

                {showStoppedResearchFindings && researchData && (
                  <ResearchFindingsCard data={researchData} />
                )}

                {/* 4. Scheme A Inline Artifact Cards (Workspace Diff & Read Sources) */}
                {cardsTurn === undefined && resultCards}

                {/* Queued follow-up bubbles */}
                {((task.queued && task.queued.length > 0) || optimisticQueued.length > 0) && (
                  <section aria-label={t('task.queuedLabel')} className="flex flex-col gap-3">
                    {(task.queued ?? []).map((item) => (
                      <div key={item.id} className="flex min-w-0 flex-col items-end gap-1">
                        {item.attachments && item.attachments.length > 0 && (
                          <AttachmentGallery
                            align="end"
                            attachments={item.attachments.map((att) => ({
                              id: att.id,
                              kind: isImageChatAttachment(att) ? 'image' : 'file',
                              url: attachmentUrl(att.id),
                              ...(att.filename ? { filename: att.filename } : {}),
                              bytes: att.bytes,
                              width: att.width,
                              height: att.height,
                            }))}
                            onPreview={setPreviewSrc}
                          />
                        )}
                        {item.text.trim() && (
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
                        )}
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5 pr-1 text-caption text-text-muted">
                          <span>{t('task.queuedLabel')}</span>
                          {!worksTogether(task) && (
                            <>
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
                            </>
                          )}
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
                        {item.attachments && item.attachments.length > 0 && (
                          <AttachmentGallery
                            align="end"
                            attachments={item.attachments.map((att) => ({
                              id: att.id,
                              kind: isImageChatAttachment(att) ? 'image' : 'file',
                              url: attachmentUrl(att.id),
                              ...(att.filename ? { filename: att.filename } : {}),
                              bytes: att.bytes,
                              width: att.width,
                              height: att.height,
                            }))}
                            onPreview={setPreviewSrc}
                          />
                        )}
                        {item.text.trim() && (
                          <div
                            className={
                              'min-w-0 rounded-sheet bg-accent-soft px-4 py-2 opacity-80 ' +
                              (embedded ? 'max-w-[92%]' : 'max-w-[85%]')
                            }
                          >
                            <p className="whitespace-pre-wrap text-text-primary">{item.text}</p>
                          </div>
                        )}
                        <span className="pr-1 text-caption text-text-muted">
                          {t('task.queuedLabel')}
                        </span>
                      </div>
                    ))}
                  </section>
                )}

                {/* 5. Bottom-Anchored Action & Closure Zone (directly above composer, DESIGN 4) */}
                <TaskPendingCards
                  cards={cards}
                  taskTitle={task.title}
                  conversation={state.assistant}
                  onReviewPhone={setDecisionApprovalId}
                />

                <TaskSettledCards state={state} taskId={task.id} />

                <TaskNextCard
                  task={task}
                  offline={offline}
                  settle={actionSettle}
                  crossReviewRuntime={crossReviewRuntime}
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

                {task.status === 'done' &&
                  !offline &&
                  cards.length === 0 &&
                  !isPendingNextTask(task) &&
                  (showAsk || Boolean(crossReviewRuntime)) && (
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {crossReviewRuntime && (
                        <Button
                          variant="ghost"
                          loading={actionBusy === 'cross-review'}
                          loadingLabel={t('task.crossReview.starting')}
                          disabled={actionBusy !== undefined}
                          onClick={actionSettle.guard(
                            () =>
                              void runAction('cross-review', () =>
                                advanceTaskNext(task.id, {
                                  kind: 'cross-review',
                                  runtime: crossReviewRuntime,
                                }),
                              ),
                            { moves: true },
                          )}
                          className="gap-1.5 px-3 text-text-secondary"
                        >
                          <ShieldCheck aria-hidden size={16} />
                          <span>
                            {t('task.crossReview.button', { runtime: crossReviewRuntime })}
                          </span>
                        </Button>
                      )}
                      {showAsk && (
                        <Button
                          variant="ghost"
                          onClick={handleSaveAsRoutine}
                          className="gap-1.5 px-3 text-text-secondary"
                        >
                          <Repeat aria-hidden size={16} />
                          <span>{t('task.saveAsRoutine')}</span>
                        </Button>
                      )}
                    </div>
                  )}

                <Alert message={actionError} />
              </article>
            </div>
          </div>

          {/* Fixed Bottom Composer Dock */}
          {composerElement}
        </div>

        {/* DESKTOP SPLIT RIGHT WORKBENCH (On-demand, zero modals, zero permanent sidebar!) */}
        {showDesktopSplit && workbench && (
          <TaskArtifactWorkbench
            task={task}
            mode="desktop-split"
            workbench={workbench}
            diff={effectiveDiff}
            parsedDiff={parsedDiff}
            researchData={researchData}
            canPreviewWorkspace={task.workspaceState !== 'cleaned' && task.canRunAgain !== false}
            hasRepository={Boolean(task.repository)}
            workspaceFiles={files}
            outputFiles={outputFiles}
            toolSteps={processSteps}
            liveStepOutputs={liveStepOutputs}
            stepHeadings={stepHeadings}
            onSelectTab={(tab) => setWorkbench({ tab, index: 0 })}
            onSelectIndex={(index) =>
              setWorkbench((prev) => (prev ? { ...prev, index } : { tab: 'diff', index }))
            }
            onClose={() => setWorkbench(null)}
            onQuoteLine={
              !offline && !(ended(task) && task.canRunAgain === false) ? handleQuoteLine : undefined
            }
          />
        )}

        {/* In-place decision sheet for phone-width task detail (keeps Diff/scroll position intact). */}
        <Dialog.Root
          open={Boolean(activeDecisionApproval)}
          onOpenChange={(open) => {
            if (!open) setDecisionApprovalId(undefined);
          }}
        >
          <Dialog.Portal>
            <Dialog.Backdrop className={backdropClass} />
            <Dialog.Popup
              data-phone-decision-sheet=""
              className={`fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col overflow-hidden rounded-t-sheet border-t border-line bg-surface-page text-text-primary shadow-overlay tablet:inset-auto tablet:top-1/2 tablet:left-1/2 tablet:w-[min(calc(100vw-32px),520px)] tablet:-translate-x-1/2 tablet:-translate-y-1/2 tablet:rounded-sheet tablet:border ${dialogPopupMotionClass}`}
            >
              <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-2">
                <Dialog.Title className="truncate text-heading font-semibold text-text-primary">
                  {t('task.decisionSheetTitle')}
                </Dialog.Title>
                <Dialog.Close
                  aria-label={t('task.decisionSheetClose')}
                  title={t('task.decisionSheetClose')}
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <X aria-hidden size={20} />
                </Dialog.Close>
              </div>
              <div className="min-w-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-[calc(env(safe-area-inset-bottom)+16px)]">
                {activeDecisionApproval && (
                  <ul className="flex flex-col gap-3">
                    <ApprovalCard
                      approval={activeDecisionApproval}
                      taskTitle={task.title}
                      onTaskPage
                      conversation={state.assistant}
                    />
                  </ul>
                )}
              </div>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>

        <ImagePreviewDialog
          src={previewSrc}
          alt={t('assistant.imageAlt')}
          onClose={() => setPreviewSrc(undefined)}
        />
      </div>
    </MarkdownMediaProvider>
  );
}
