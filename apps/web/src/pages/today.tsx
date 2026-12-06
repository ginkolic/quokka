// Today: the default place on desktop, tablet, and phone-width web (DESIGN 2, 3, 4, 13;
// Today redesign §4.4, §5.1–5.3).
// - Desktop (>=1024): two columns (main: Needs you + Since you left + sticky composer;
//   right: In progress with 3-step timeline and Earlier today).
// - Tablet (640..1023): right column's In progress stacks right below Needs you in phone order.
// - Phone (<640): short hero card whose only action is "查看并决定", opening a dedicated
//   full-screen Decision view with 17px fixed bottom answers; "查看全部 N 件" opens the full list.
// - Safety (§4.4.1–2): nothing auto-opens after a decision, and useSettle ignores clicks for 500ms
//   after layout shifts across approve/deny, row clicks, and composer send.
import { Menu } from '@base-ui/react/menu';
import {
  approvalReplyToView,
  batchNeedsYou,
  BRIEF_CONFIRM_ID,
  buildTaskCardSummary,
  canAskAssistant,
  canMarkItemDone,
  clockTime,
  compactStepTitle,
  concisePreview,
  dayKey,
  decideApproval,
  duration,
  effectiveSinceLeftCutoff,
  filterToolSteps,
  groupTasks,
  isAfterSinceLeftCutoff,
  isRoutineAlreadyRead,
  isWatchingTask,
  mergeTaskSteps,
  needsGithubHint,
  restoreNeedsYouItems,
  routinePreview,
  runRoutine,
  selectPhoneNeedsPreview,
  selectRunningTaskTimeline,
  sendMessage,
  setPlugin,
  SINCE_LEFT_LIMIT,
  suggestedAction,
  taskElapsedMs,
  taskLine,
  taskSteps,
  updateRoutine,
  uploadAttachment,
  type NeedsYouState,
  type RunningTimelineItem,
  type SinceLeftSeenState,
} from '@quokka/client-core';
import type {
  Approval,
  ApprovalAnswer,
  ChatAttachment,
  NeedsYouItem,
  Routine,
  Task,
  TaskStep,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowSquareOut,
  ArrowUp,
  ArrowUUpLeft,
  CaretLeft,
  CaretRight,
  Check,
  EyeSlash,
  LockSimple,
  Paperclip,
  Warning,
  X,
  XCircle,
} from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {
  ApprovalCard,
  ApprovalPreviewContent,
  SettledCard,
  approvalAgeLabel,
  approvalRuntimeLabel,
  floorKind,
  parsePreviewGitStat,
} from '../components/approval-card.tsx';
import { BrandMark } from '../components/brand-mark.tsx';
import { CardQuestion } from '../components/card-question.tsx';
import {
  CollapsedApprovalRow,
  isReplyPromptItem,
  NeedsYouRow,
} from '../components/needs-you-row.tsx';
import { SignedOut, SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  Chip,
  CollapsibleText,
  buttonClass,
  cardClass,
  LiveElapsed,
  menuItemClass,
  menuPopupClass,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from '../components/ui.tsx';
import { ACCEPTED_IMAGE_MIMES, MAX_ATTACHMENTS, prepareImageForUpload } from '../lib/image.ts';
import { formatPoliteAnnouncement, nextNeedsYouAnnouncement } from '../lib/live-announce.ts';
import { PATHS, navigateTo, onLinkClick, settingsPath, taskPath } from '../lib/router.ts';
import { useSettledCards } from '../lib/settled-cards.ts';
import { useShell } from '../lib/shell-context.ts';
import {
  markChatSeen,
  markRoutinesSeen,
  markTodaySeen,
  readSinceLeftSeen,
  TODAY_LAST_SEEN_KEY,
} from '../lib/since-left-seen.ts';
import { useNow } from '../lib/use-now.ts';
import { setAssistantPrefill } from './chat.tsx';
import { useRoutineReadMap } from './report.tsx';

export { TODAY_LAST_SEEN_KEY };
export const TODAY_SETUP_DONE_KEY = 'quokka:today-setup-done';
export const COLLAPSED_ROWS_LIMIT = 3;

export type TodayMode = 'loading' | 'signed-out' | 'setup' | 'first-day' | 'quiet' | 'active';

export interface SinceLeftEntry {
  id: string;
  kind: 'routine-done' | 'routine-failed' | 'chat';
  at: string;
  timeText: string;
  source: string;
  headline: string;
  detail?: string;
  routine?: Routine;
  href?: string;
}

export interface EarlierEntry {
  id: string;
  at: string;
  timeText: string;
  label: string;
  href: string;
  taskId?: string;
}

export interface TodayResultEntry {
  id: string;
  kind: 'task' | 'routine';
  at: string;
  timeText: string;
  source: string;
  /** Structured one-sentence conclusion (omitted when absent or too short — never an empty shell). */
  conclusion?: string;
  /** Structured metadata items: status, outputs (files count / branch), and duration. */
  metaItems: string[];
  /** Optional PR URL surfaced directly for completed coding tasks. */
  prUrl?: string;
  prLabel?: string;
  href: string;
  taskId?: string;
}

const WEEKDAY_KEYS = [
  'today.weekday.sun',
  'today.weekday.mon',
  'today.weekday.tue',
  'today.weekday.wed',
  'today.weekday.thu',
  'today.weekday.fri',
  'today.weekday.sat',
] as const;

/** Format local date as "12月1日 周二" using catalog weekday keys (DESIGN 12). */
export function formatTodayDate(now: number): string {
  const d = new Date(now);
  const weekdayKey = WEEKDAY_KEYS[d.getDay()] ?? 'today.weekday.sun';
  return t('today.dateFormat', {
    month: d.getMonth() + 1,
    day: d.getDate(),
    weekday: t(weekdayKey),
  });
}

export function readLocalFlag(key: string): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeLocalFlag(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable in private browsing or restricted contexts.
  }
}

/** Determine which high-level Today state applies from live daemon state. */
export function resolveTodayMode(state: NeedsYouState, setupDismissed: boolean): TodayMode {
  if (state.connection === 'signedOut') return 'signed-out';
  if (state.items === undefined) return 'loading';

  const hasItems = state.items.length > 0;
  const hasTasks = state.tasks.length > 0;
  const userMessages = (state.assistant?.messages ?? []).filter(
    (m) => !m.routineId && (m.role === 'user' || m.role === 'assistant'),
  );
  const hasChat = userMessages.length > 0;
  const hasRoutineRuns = (state.routines ?? []).some((r) => Boolean(r.lastRunAt));
  const unconfirmedBrief = (state.routines ?? []).some((r) => r.kind === 'brief' && !r.confirmed);
  const onlyBriefConfirm =
    hasItems && state.items.length === 1 && state.items[0]?.id === BRIEF_CONFIRM_ID;

  if (
    !setupDismissed &&
    state.settings !== undefined &&
    unconfirmedBrief &&
    !hasTasks &&
    !hasChat &&
    !hasRoutineRuns &&
    (!hasItems || onlyBriefConfirm)
  ) {
    return 'setup';
  }

  if (!hasItems && !hasTasks && !hasChat && !hasRoutineRuns) {
    return 'first-day';
  }

  if (!hasItems) return 'quiet';
  return 'active';
}

export interface ExpandedApprovalTransition {
  /** Next value for `focusedApprovalId` (`string` = locked to that card, `null` = none expanded, `undefined` = awaiting first waiting approval). */
  nextFocusedId: string | null | undefined;
  /** Which approval id should render expanded right now (`undefined` if none). */
  expandedId: string | undefined;
  /** True when the previously expanded approval disappeared externally, so the caller must call `settle.moved()`. */
  disappeared: boolean;
}

/**
 * Reconcile which desktop approval card is expanded so external removal never auto-opens the next
 * approval under the pointer (§4.4.1–2).
 *
 * - On initial arrival of waiting approvals while `focusedId === undefined`, locks onto the first
 *   approval's id so any later removal of that card is detected immediately.
 * - Whenever the expanded card disappears from `waitingIds` (decided on another device, audit,
 *   expired, or voided), transitions to `null` and sets `disappeared: true` so clicks are guarded.
 */
export function reconcileExpandedApproval(
  focusedId: string | null | undefined,
  prevExpandedId: string | undefined,
  waitingIds: readonly string[],
  loaded: boolean,
): ExpandedApprovalTransition {
  if (focusedId === null) {
    return { nextFocusedId: null, expandedId: undefined, disappeared: false };
  }

  if (focusedId !== undefined) {
    if (waitingIds.includes(focusedId)) {
      return { nextFocusedId: focusedId, expandedId: focusedId, disappeared: false };
    }
    if (!loaded) {
      return { nextFocusedId: focusedId, expandedId: undefined, disappeared: false };
    }
    return {
      nextFocusedId: null,
      expandedId: undefined,
      disappeared: prevExpandedId === focusedId,
    };
  }

  if (prevExpandedId !== undefined) {
    if (waitingIds.includes(prevExpandedId)) {
      return { nextFocusedId: prevExpandedId, expandedId: prevExpandedId, disappeared: false };
    }
    return { nextFocusedId: null, expandedId: undefined, disappeared: true };
  }

  const firstId = waitingIds[0];
  if (firstId !== undefined) {
    return { nextFocusedId: firstId, expandedId: firstId, disappeared: false };
  }
  return { nextFocusedId: undefined, expandedId: undefined, disappeared: false };
}

/** Split Needs you items into waiting approval cards (ordered) and non-approval event items. */
export function partitionNeedsYou(
  items: readonly NeedsYouItem[],
  approvals: Record<string, Approval>,
): { waitingApprovals: Approval[]; eventItems: NeedsYouItem[] } {
  const waitingApprovals: Approval[] = [];
  const eventItems: NeedsYouItem[] = [];
  for (const item of items) {
    const approval = item.approvalId ? approvals[item.approvalId] : undefined;
    if (approval) waitingApprovals.push(approval);
    else eventItems.push(item);
  }
  return { waitingApprovals, eventItems };
}

/**
 * Derive "你上次离开之后" entries from today's unseen routine runs and unread answered conversations.
 * Once a per-device cutoff exists (from leaving Today, viewing Chat, or viewing Routines), only
 * strictly newer entries appear — never falling back to already-seen items.
 */
export function buildSinceLeftEntries(
  state: NeedsYouState,
  now: number,
  seen?: number | (SinceLeftSeenState & { routineReadMap?: Readonly<Record<string, string>> }),
): SinceLeftEntry[] {
  const today = dayKey(new Date(now).toISOString());
  const seenState = typeof seen === 'number' ? { today: seen } : seen;
  const routineReadMap = typeof seen === 'object' ? seen?.routineReadMap : undefined;
  const routineCutoff = effectiveSinceLeftCutoff('routine', seenState);
  const chatCutoff = effectiveSinceLeftCutoff('chat', seenState);
  const entries: SinceLeftEntry[] = [];

  for (const routine of state.routines ?? []) {
    if (!routine.lastRunAt) continue;
    if (dayKey(routine.lastRunAt) !== today) continue;
    if (!isAfterSinceLeftCutoff(routine.lastRunAt, routineCutoff)) continue;
    if (isRoutineAlreadyRead(routine, routineReadMap)) continue;
    const summary = routinePreview(routine.lastResult);
    if (routine.lastStatus === 'failed') {
      const preview = concisePreview(routine.lastResult);
      entries.push({
        id: `routine:${routine.id}`,
        kind: 'routine-failed',
        at: routine.lastRunAt,
        timeText: clockTime(routine.lastRunAt),
        source: `${routine.title} · ${clockTime(routine.lastRunAt)}`,
        headline: t('today.routineFailed', {
          reason: preview?.headline ?? summary ?? t('routines.failed'),
        }),
        routine,
        href: PATHS.routines,
      });
    } else if (routine.lastStatus === 'done' && summary && summary.length > 8) {
      // Short "no change" routine results sit quietly in "今天稍早" instead.
      const preview = concisePreview(routine.lastResult);
      entries.push({
        id: `routine:${routine.id}`,
        kind: 'routine-done',
        at: routine.lastRunAt,
        timeText: clockTime(routine.lastRunAt),
        source: routine.title,
        headline: preview?.headline ?? summary,
        ...(preview?.detail ? { detail: preview.detail } : {}),
        routine,
        href: PATHS.routines,
      });
    }
  }

  // Latest unread answered conversation turn from today (excluding routine notices).
  const messages = state.assistant?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const reply = messages[i]!;
    if (reply.role !== 'assistant' || reply.routineId || !reply.text.trim()) continue;
    if (dayKey(reply.at) !== today) break;
    if (!isAfterSinceLeftCutoff(reply.at, chatCutoff)) break;
    let questionText: string | undefined;
    for (let j = i - 1; j >= 0; j--) {
      const prev = messages[j]!;
      if (prev.role === 'user' && !prev.routineId && prev.text.trim()) {
        questionText = routinePreview(prev.text);
        break;
      }
    }
    const preview = concisePreview(reply.text);
    if (preview) {
      const topic = questionText
        ? questionText.length > 18
          ? `${questionText.slice(0, 18)}…`
          : questionText
        : t('nav.chat');
      entries.push({
        id: `chat:${reply.id}`,
        kind: 'chat',
        at: reply.at,
        timeText: clockTime(reply.at),
        source: t('today.chatAnsweredLabel', { topic }),
        headline: preview.headline,
        ...(preview.detail ? { detail: preview.detail } : {}),
        href: PATHS.chat,
      });
    }
    break;
  }

  entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return entries.slice(0, SINCE_LEFT_LIMIT);
}

/** Derive structured "今天的结果" entries for the Quiet state (today's done routines + done tasks). */
export function buildTodayResults(state: NeedsYouState, now: number): TodayResultEntry[] {
  const today = dayKey(new Date(now).toISOString());
  const results: TodayResultEntry[] = [];

  for (const routine of state.routines ?? []) {
    if (!routine.lastRunAt || routine.lastStatus !== 'done') continue;
    if (dayKey(routine.lastRunAt) !== today) continue;
    const summary = routinePreview(routine.lastResult);
    if (!summary || summary.length <= 8) continue;
    const preview = concisePreview(routine.lastResult);
    const conclusion = preview?.headline ?? summary;
    results.push({
      id: `res-routine:${routine.id}`,
      kind: 'routine',
      at: routine.lastRunAt,
      timeText: clockTime(routine.lastRunAt),
      source: routine.title,
      ...(conclusion ? { conclusion } : {}),
      metaItems: [t('task.status.done')],
      href: PATHS.routines,
    });
  }

  for (const task of state.tasks) {
    if (task.status !== 'done' || dayKey(task.updatedAt) !== today) continue;
    const card = buildTaskCardSummary(task);
    const metaItems: string[] = [card.statusLabel];
    if (card.outputText) metaItems.push(card.outputText);
    else if (card.branch && !card.prUrl) {
      metaItems.push(t('task.result.branch', { branch: card.branch }));
    }
    if (card.durationText) metaItems.push(card.durationText);

    results.push({
      id: `res-task:${task.id}`,
      kind: 'task',
      at: task.updatedAt,
      timeText: clockTime(task.updatedAt),
      source: task.title,
      ...(card.conclusion ? { conclusion: card.conclusion } : {}),
      metaItems,
      ...(card.prUrl ? { prUrl: card.prUrl, prLabel: card.prLabel } : {}),
      href: taskPath(task.id),
      taskId: task.id,
    });
  }

  return results.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, SINCE_LEFT_LIMIT);
}

/** Derive "今天稍早" compact lines for the right column. */
export function buildEarlierTodayEntries(
  state: NeedsYouState,
  now: number,
  quiet: boolean,
): EarlierEntry[] {
  const today = dayKey(new Date(now).toISOString());
  const entries: EarlierEntry[] = [];

  if (quiet) {
    for (const routine of state.routines ?? []) {
      if (!routine.lastRunAt || routine.lastStatus !== 'failed') continue;
      if (dayKey(routine.lastRunAt) !== today) continue;
      entries.push({
        id: `earlier-fail:${routine.id}`,
        at: routine.lastRunAt,
        timeText: clockTime(routine.lastRunAt),
        label: t('today.routineFailedShort', { title: routine.title }),
        href: PATHS.routines,
      });
    }
  } else {
    for (const task of state.tasks) {
      if (task.status !== 'done' || isWatchingTask(task) || dayKey(task.updatedAt) !== today)
        continue;
      entries.push({
        id: `earlier-task:${task.id}`,
        at: task.updatedAt,
        timeText: clockTime(task.updatedAt),
        label: t('today.taskDoneShort', { title: task.title }),
        href: taskPath(task.id),
        taskId: task.id,
      });
    }
  }

  for (const routine of state.routines ?? []) {
    if (!routine.lastRunAt || routine.lastStatus !== 'done') continue;
    if (dayKey(routine.lastRunAt) !== today) continue;
    const summary = routinePreview(routine.lastResult);
    if (summary && summary.length <= 8) {
      entries.push({
        id: `earlier-routine:${routine.id}`,
        at: routine.lastRunAt,
        timeText: clockTime(routine.lastRunAt),
        label: `${routine.title}${summary.replace(/。$/, '')}`,
        href: PATHS.routines,
      });
    }
  }

  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 4);
}

/** Format available workers list, e.g. "codex / pi". */
function formatWorkerNames(state: NeedsYouState): string | undefined {
  const available = (state.settings?.workers.runtimes ?? [])
    .filter((w) => !w.unavailable)
    .map((w) => w.name);
  if (available.length === 0) return undefined;
  return available.join(' / ');
}

function briefTimeText(state: NeedsYouState): string | undefined {
  const brief = state.routines?.find((r) => r.kind === 'brief');
  if (!brief) return undefined;
  return brief.schedule.type === 'daily' ? brief.schedule.time : undefined;
}

/** "新增 2 项需要你处理" for screen readers, once per batch of new items (DESIGN 14, #119). */
function useAnnouncement(state: NeedsYouState): string {
  const known = useRef<ReadonlySet<string> | undefined>(undefined);
  const seqRef = useRef(0);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const { nextIds, addedCount } = nextNeedsYouAnnouncement(known.current, state.items);
    known.current = nextIds;
    if (addedCount > 0) {
      seqRef.current += 1;
      setMessage(
        formatPoliteAnnouncement(t('needsYou.added', { count: addedCount }), seqRef.current),
      );
    }
  }, [state.items]);
  return message;
}

/** Fetch recent steps for currently running tasks so Today can show a 3-step mini timeline. */
function useRunningTaskSteps(
  runningTasks: readonly Task[],
  liveSteps: Record<string, TaskStep[]> | undefined,
  connection: NeedsYouState['connection'],
): Record<string, TaskStep[]> {
  const [fetched, setFetched] = useState<Record<string, TaskStep[]>>({});
  const fetchKey = runningTasks.map((task) => `${task.id}:${task.turnCount ?? 1}`).join(',');

  useEffect(() => {
    if (connection !== 'live' || !fetchKey) return;
    let cancelled = false;
    const ids = fetchKey.split(',').map((entry) => entry.slice(0, entry.lastIndexOf(':')));
    for (const id of ids) {
      void taskSteps(id).then((res) => {
        if (cancelled || !res.ok) return;
        setFetched((prev) => ({ ...prev, [id]: res.value }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [connection, fetchKey]);

  return useMemo(() => {
    const merged: Record<string, TaskStep[]> = {};
    for (const task of runningTasks) {
      const steps = mergeTaskSteps(fetched[task.id], liveSteps?.[task.id]);
      if (steps) merged[task.id] = filterToolSteps(steps);
    }
    return merged;
  }, [fetched, liveSteps, runningTasks]);
}

function TimelineStepMark({ status }: { status: RunningTimelineItem['status'] }) {
  return (
    <span aria-hidden className="mt-1 flex size-4 shrink-0 items-center justify-center">
      {status === 'running' ? (
        <span className="qk-working-ring size-3 rounded-full border-2 border-accent" />
      ) : status === 'queued' ? (
        <span className="qk-working-ring-slow size-2.5 rounded-full border border-text-muted" />
      ) : status === 'failed' ? (
        <XCircle size={16} className="text-status-failed" />
      ) : (
        <Check size={16} className="text-status-done" />
      )}
    </span>
  );
}

function RunningTasksSection({
  tasks,
  stepsByTask,
  now,
  headingId,
}: {
  tasks: readonly Task[];
  stepsByTask: Record<string, TaskStep[]>;
  now: number;
  headingId: string;
}) {
  const { openTaskPanel } = useShell();
  if (tasks.length === 0) return null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h2 id={headingId} className="text-secondary font-semibold text-text-primary">
        {t('today.inProgress')}
      </h2>
      <div className="flex flex-col gap-2">
        {tasks.map((task, taskIndex) => {
          const compact = taskIndex > 0;
          const timeline = selectRunningTaskTimeline(task, stepsByTask[task.id], compact ? 1 : 3);
          const elapsed = duration(taskElapsedMs(task, now));
          const handleOpen = (event: MouseEvent<HTMLAnchorElement>) => {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            ) {
              return;
            }
            event.preventDefault();
            openTaskPanel(task.id, 'today');
          };

          if (compact) {
            const liveItem = timeline[0]!;
            return (
              <a
                key={task.id}
                href={taskPath(task.id)}
                onClick={handleOpen}
                className="group -mx-3 flex min-h-11 items-start gap-3 rounded-card px-3 py-2 text-text-primary transition-colors hover:bg-surface-sunken"
              >
                <TimelineStepMark status={liveItem.status} />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex items-baseline gap-2">
                    <span
                      className="min-w-0 flex-1 truncate font-semibold group-hover:underline"
                      title={task.title}
                    >
                      {task.title}
                    </span>
                    <span className="shrink-0 text-caption text-text-muted tabular-nums">
                      {elapsed}
                    </span>
                  </span>
                  <span
                    className="truncate text-secondary text-text-secondary"
                    title={liveItem.fullLabel}
                  >
                    {liveItem.label}
                  </span>
                </span>
              </a>
            );
          }

          return (
            <a
              key={task.id}
              href={taskPath(task.id)}
              onClick={handleOpen}
              className="group -mx-3 flex flex-col gap-3 rounded-card px-3 py-2 text-text-primary transition-colors hover:bg-surface-sunken"
            >
              <span className="flex items-baseline gap-2">
                <span
                  className="line-clamp-2 min-w-0 flex-1 font-semibold [overflow-wrap:anywhere] group-hover:underline"
                  title={task.title}
                >
                  {task.title}
                </span>
                <span className="shrink-0 text-caption text-text-muted tabular-nums">
                  {elapsed}
                </span>
              </span>
              {timeline.length > 1 ? (
                <ol
                  aria-label={t('today.recentStepsLabel')}
                  className="flex flex-col text-secondary text-text-secondary"
                >
                  {timeline.map((item, index) => {
                    const isLast = index === timeline.length - 1;
                    return (
                      <li
                        key={item.key}
                        className={
                          'relative flex items-start gap-3 ' +
                          (isLast ? '' : 'pb-3 ') +
                          (item.status === 'running' ? 'text-text-primary' : '')
                        }
                      >
                        {!isLast && (
                          <span
                            aria-hidden
                            className="absolute top-6 bottom-0 left-2 w-px -translate-x-1/2 bg-line"
                          />
                        )}
                        <TimelineStepMark status={item.status} />
                        <span className="min-w-0 flex-1 truncate" title={item.fullLabel}>
                          {item.label}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <span
                  className={
                    'flex items-start gap-3 text-secondary ' +
                    (timeline[0]?.status === 'running'
                      ? 'text-text-primary'
                      : 'text-text-secondary')
                  }
                >
                  <TimelineStepMark status={timeline[0]!.status} />
                  <span className="min-w-0 flex-1 truncate" title={timeline[0]!.fullLabel}>
                    {timeline[0]!.label}
                  </span>
                </span>
              )}
            </a>
          );
        })}
      </div>
    </section>
  );
}

function EarlierTodaySection({ entries }: { entries: readonly EarlierEntry[] }) {
  const { openTaskPanel } = useShell();
  if (entries.length === 0) return null;

  return (
    <section aria-labelledby="today-earlier" className="flex flex-col gap-1">
      <h2 id="today-earlier" className="text-secondary font-semibold text-text-primary">
        {t('today.earlierToday')}
      </h2>
      {entries.map((entry) => (
        <a
          key={entry.id}
          href={entry.href}
          onClick={(event) => {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            if (entry.taskId) openTaskPanel(entry.taskId, 'today');
            else navigateTo(entry.href, 'today');
          }}
          className="flex min-h-11 items-center gap-3 rounded-row text-secondary text-text-secondary transition-colors hover:text-text-primary"
        >
          <span className="w-9 shrink-0 text-caption text-text-muted tabular-nums">
            {entry.timeText}
          </span>
          <span className="min-w-0 flex-1 line-clamp-2 [overflow-wrap:anywhere]">
            {entry.label}
          </span>
        </a>
      ))}
    </section>
  );
}

function SinceLeftSection({
  entries,
  offline,
  rerunning,
  onRerun,
}: {
  entries: readonly SinceLeftEntry[];
  offline: boolean;
  rerunning: Record<string, boolean>;
  onRerun: (routine: Routine) => void;
}) {
  if (entries.length === 0) return null;

  return (
    <section aria-labelledby="today-since-left" className="flex flex-col gap-3">
      <h2 id="today-since-left" className="text-secondary font-semibold text-text-primary">
        {t('today.sinceLeft')}
      </h2>
      <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
        {entries.map((entry) => {
          if (entry.kind === 'routine-failed' && entry.routine) {
            const started = Boolean(entry.routine.running) || Boolean(rerunning[entry.routine.id]);
            return (
              <div
                key={entry.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 pr-3 pl-6"
              >
                <div role="status" className="flex min-w-0 basis-48 flex-1 flex-col">
                  <span className="truncate text-caption text-text-muted">{entry.source}</span>
                  {started ? (
                    <span className="inline-flex items-center gap-2 text-body text-accent">
                      <WorkingRing size="xs" tone="accent" />
                      <span>{t('routines.running')}</span>
                      <LiveElapsed since={entry.routine.runningSince} prefix="· " />
                    </span>
                  ) : (
                    <span className="flex min-w-0 items-start gap-2 text-body text-status-failed">
                      <XCircle aria-hidden size={16} className="mt-1 shrink-0" />
                      <span className="min-w-0 line-clamp-2 [overflow-wrap:anywhere]">
                        {entry.headline}
                      </span>
                    </span>
                  )}
                </div>
                {!started && !offline && (
                  <Button
                    variant="secondary"
                    onClick={() => onRerun(entry.routine!)}
                    className="rounded-row"
                  >
                    {t('routines.runNow')}
                  </Button>
                )}
              </div>
            );
          }

          const targetHref = entry.href ?? PATHS.routines;
          const handleEntryClick = onLinkClick(targetHref, 'today');
          return (
            <a
              key={entry.id}
              href={targetHref}
              onClick={(event) => {
                const atMs = Date.parse(entry.at);
                if (entry.kind === 'chat') markChatSeen(atMs);
                else markRoutinesSeen(atMs);
                handleEntryClick(event);
              }}
              className="flex flex-col gap-1 px-6 py-4 text-text-primary transition-colors hover:bg-surface-sunken"
            >
              <span className="flex justify-between gap-2 text-caption text-text-muted">
                <span className="min-w-0 truncate">{entry.source}</span>
                <span className="shrink-0 tabular-nums">{entry.timeText}</span>
              </span>
              <span
                className={
                  entry.detail
                    ? 'line-clamp-1 font-semibold break-words'
                    : 'line-clamp-2 font-semibold break-words'
                }
              >
                {entry.headline}
              </span>
              {entry.detail && (
                <span className="line-clamp-1 text-secondary break-words text-text-secondary">
                  {entry.detail}
                </span>
              )}
            </a>
          );
        })}
      </div>
    </section>
  );
}

function TodayResultsSection({ entries }: { entries: readonly TodayResultEntry[] }) {
  const { openTaskPanel } = useShell();
  if (entries.length === 0) return null;

  return (
    <section aria-labelledby="today-results" className="flex flex-col gap-3">
      <h2 id="today-results" className="text-secondary font-semibold text-text-primary">
        {t('today.todayResults')}
      </h2>
      <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
        {entries.map((entry) => {
          const openRow = (event: MouseEvent<HTMLAnchorElement>) => {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            if (entry.taskId) openTaskPanel(entry.taskId, 'today');
            else navigateTo(entry.href, 'today');
          };
          const metaLine = entry.metaItems.join(' · ');

          return (
            <div
              key={entry.id}
              data-today-result-id={entry.id}
              className="flex flex-col transition-colors hover:bg-surface-sunken"
            >
              <a
                href={entry.href}
                onClick={openRow}
                className="flex flex-col gap-1 px-6 pt-4 pb-3 text-text-primary"
              >
                <span className="flex justify-between gap-2 text-caption text-text-muted">
                  <span
                    className={
                      entry.conclusion
                        ? 'min-w-0 truncate'
                        : 'min-w-0 truncate text-body font-semibold text-text-primary'
                    }
                  >
                    {entry.source}
                  </span>
                  <span className="shrink-0 tabular-nums">{entry.timeText}</span>
                </span>
                {entry.conclusion && (
                  <span className="line-clamp-2 font-semibold break-words text-text-primary">
                    {entry.conclusion}
                  </span>
                )}
                {!entry.prUrl && metaLine && (
                  <span className="truncate text-caption text-text-secondary">{metaLine}</span>
                )}
              </a>
              {entry.prUrl && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-6 pt-0 pb-3 text-caption text-text-secondary">
                  {metaLine && <span>{metaLine}</span>}
                  {metaLine && <span aria-hidden>·</span>}
                  <a
                    href={entry.prUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                  >
                    <span>{entry.prLabel ?? t('task.result.prCreated')}</span>
                    <ArrowSquareOut aria-hidden size={14} />
                  </a>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** First-run setup view (Setup.jpg): detected CLIs, GitHub toggle, brief time confirm, start CTA. */
function TodaySetupView({ state, onStart }: { state: NeedsYouState; onStart: () => void }) {
  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const hasModel = Boolean(state.assistant?.runtime);
  const workers = formatWorkerNames(state);
  const githubPlugin = state.settings?.plugins.find((p) => p.id === 'github');
  const brief = state.routines?.find((r) => r.kind === 'brief');
  const mode = state.settings?.approvals.mode ?? 'auto';
  const modeDesc =
    mode === 'auto'
      ? t('today.setupApprovalAuto')
      : mode === 'full'
        ? t('today.setupApprovalFull')
        : t('today.setupApprovalAsk');

  const enableGithub = async () => {
    setBusy('github');
    setError(undefined);
    const res = await setPlugin('github', true);
    setBusy(undefined);
    if (!res.ok) setError(res.message ?? t('needsYou.itemFailed'));
  };

  const confirmBrief = async () => {
    if (!brief) return;
    setBusy('brief');
    setError(undefined);
    const res = await updateRoutine(brief.id, { confirmed: true });
    setBusy(undefined);
    if (!res.ok) setError(res.message ?? t('routines.failed'));
  };

  const checkBadge = (done: boolean) =>
    done ? (
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
        <Check aria-hidden size={16} />
      </span>
    ) : (
      <span aria-hidden className="size-7 shrink-0 rounded-full border-2 border-line" />
    );

  return (
    <div className="mx-auto flex w-full max-w-160 flex-col gap-8 py-8">
      <header className="flex items-center gap-5">
        <BrandMark size={72} />
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-display font-semibold text-text-primary">{t('today.setupTitle')}</h1>
          <p className="text-body text-text-secondary">{t('today.setupSubtitle')}</p>
        </div>
      </header>

      <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
          {checkBadge(hasModel)}
          <div className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.setupModelTitle')}</span>
            <span className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {hasModel
                ? t('today.setupModelFound', { runtime: state.assistant!.runtime! })
                : t('today.setupModelMissing')}
            </span>
          </div>
          <a
            href={settingsPath('assistant')}
            onClick={onLinkClick(settingsPath('assistant'), 'today')}
            className={buttonClass('ghost', 'px-3')}
          >
            {hasModel ? t('today.setupModelChange') : t('today.setupModelSet')}
          </a>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
          {checkBadge(Boolean(workers))}
          <div className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.setupWorkersTitle')}</span>
            <span className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {workers ? t('today.setupWorkersFound', { workers }) : t('today.setupWorkersNone')}
            </span>
          </div>
          <a
            href={settingsPath('workers')}
            onClick={onLinkClick(settingsPath('workers'), 'today')}
            className={buttonClass('ghost', 'px-3')}
          >
            {t('today.setupWorkersView')}
          </a>
        </div>

        {githubPlugin && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
            {checkBadge(githubPlugin.on)}
            <div className="flex min-w-0 basis-52 flex-1 flex-col">
              <span className="font-semibold text-text-primary">{t('today.setupGithubTitle')}</span>
              <span className="text-secondary text-text-secondary">
                {t('today.setupGithubReady')}
              </span>
            </div>
            {githubPlugin.on ? (
              <span className="px-3 text-secondary text-text-muted">
                {t('today.setupGithubOn')}
              </span>
            ) : (
              <Button
                variant="secondary"
                loading={busy === 'github'}
                loadingLabel={t('common.enabling')}
                onClick={() => void enableGithub()}
              >
                {t('today.setupGithubOpen')}
              </Button>
            )}
          </div>
        )}

        {brief && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
            {checkBadge(brief.confirmed)}
            <div className="flex min-w-0 basis-52 flex-1 flex-col">
              <span className="font-semibold text-text-primary">{t('today.setupBriefTitle')}</span>
              <span className="text-secondary text-text-secondary">
                {t('today.setupBriefBody', { when: brief.when })}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {!brief.confirmed && (
                <Button
                  variant="secondary"
                  loading={busy === 'brief'}
                  loadingLabel={t('common.saving')}
                  onClick={() => void confirmBrief()}
                >
                  {t('today.setupBriefKeep')}
                </Button>
              )}
              <a
                href={PATHS.routines}
                onClick={onLinkClick(PATHS.routines, 'today')}
                className={buttonClass('ghost', 'px-3')}
              >
                {t('today.setupBriefChange')}
              </a>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
          {checkBadge(true)}
          <div className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.setupApprovalTitle')}</span>
            <span className="text-secondary text-text-secondary">{modeDesc}</span>
          </div>
          <a
            href={settingsPath('approvals')}
            onClick={onLinkClick(settingsPath('approvals'), 'today')}
            className={buttonClass('ghost', 'px-3')}
          >
            {t('today.setupApprovalChange')}
          </a>
        </div>
      </div>

      <Alert message={error} />

      <p className="flex items-start gap-2 text-secondary text-text-secondary">
        <LockSimple aria-hidden size={16} className="mt-1 shrink-0" />
        <span>{t('today.setupFloorNote')}</span>
      </p>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={onStart} className="min-h-12 min-w-40 px-6">
          {t('today.setupStart')}
        </Button>
        <span className="text-secondary text-text-secondary">{t('today.setupFooterNote')}</span>
      </div>
    </div>
  );
}

/** First-day Today view (FirstDay.jpg / PhoneFirstDay.jpg): example chips fill composer only. */
function TodayFirstDayView({
  state,
  draft,
  onDraftChange,
  onSubmit,
  sending,
  error,
  offline,
  noModel,
  settle,
}: {
  state: NeedsYouState;
  draft: string;
  onDraftChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  sending: boolean;
  error: string | undefined;
  offline: boolean;
  noModel: boolean;
  settle: SettleGuard;
}) {
  const inputId = useId();
  const briefTime = briefTimeText(state);
  const workers = formatWorkerNames(state);
  const showGithub = needsGithubHint(state);
  const examples = [
    t('today.firstDayExample1'),
    t('today.firstDayExample2'),
    t('today.firstDayExample3'),
  ];
  const canSend = draft.trim().length > 0 && !offline && !noModel && !sending;

  return (
    <div className="mx-auto flex w-full max-w-180 flex-col gap-8 py-4">
      <header className="flex flex-col gap-2">
        <h1 className="text-display font-semibold text-text-primary">{t('today.firstDayTitle')}</h1>
        <p className="text-body text-text-secondary">
          {briefTime
            ? t('today.firstDaySubtitle', { time: briefTime })
            : t('today.firstDaySubtitleNoBrief')}
        </p>
      </header>

      <section aria-labelledby="first-day-task" className="flex flex-col gap-3">
        <h2 id="first-day-task" className="text-heading font-semibold text-text-primary">
          {t('today.firstDayTaskHeading')}
        </h2>
        <Alert message={error} />
        <form
          onSubmit={onSubmit}
          className="flex items-center gap-2 rounded-sheet border border-line bg-surface-card p-2 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent"
        >
          <label htmlFor={inputId} className="sr-only">
            {t('assistant.placeholder')}
          </label>
          <input
            id={inputId}
            value={draft}
            disabled={offline || noModel || sending}
            onChange={(event) => onDraftChange(event.target.value)}
            placeholder={
              offline
                ? t('today.composerOffline')
                : noModel
                  ? t('today.composerNoModel')
                  : t('today.firstDayPlaceholder')
            }
            className="min-h-11 min-w-0 flex-1 bg-transparent px-3 text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!canSend}
            aria-busy={sending || undefined}
            aria-label={sending ? t('assistant.sending') : t('assistant.send')}
            title={sending ? t('assistant.sending') : t('assistant.send')}
            onClick={(event) => {
              if (settle.settling()) event.preventDefault();
            }}
            className={
              'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors ' +
              (canSend
                ? 'bg-accent text-accent-on hover:opacity-90'
                : 'bg-surface-sunken text-text-muted')
            }
          >
            {sending ? <WorkingRing size="sm" tone="accent" /> : <ArrowUp aria-hidden size={20} />}
          </button>
        </form>

        {/* Example chips fill the composer and NEVER send by themselves (DESIGN 13, §5.1). */}
        <div className="flex flex-wrap gap-2">
          {examples.map((example) => (
            <Chip
              key={example}
              surface="page"
              disabled={offline || noModel}
              onClick={() => onDraftChange(example)}
              className="text-left"
            >
              {example}
            </Chip>
          ))}
        </div>
      </section>

      <section aria-labelledby="first-day-how" className="flex flex-col gap-3">
        <h2 id="first-day-how" className="text-heading font-semibold text-text-primary">
          {t('today.firstDayHowHeading')}
        </h2>
        <div className={`${cardClass} flex flex-wrap gap-x-6 gap-y-5 px-6 py-5`}>
          <div className="flex min-w-50 flex-1 flex-col gap-1">
            <span className="font-semibold text-text-primary">
              {t('today.firstDayHowChatTitle')}
            </span>
            <span className="text-secondary text-text-secondary">
              {t('today.firstDayHowChatBody')}
            </span>
          </div>
          <div className="flex min-w-50 flex-1 flex-col gap-1">
            <span className="font-semibold text-text-primary">
              {t('today.firstDayHowTasksTitle')}
            </span>
            <span className="text-secondary text-text-secondary">
              {workers
                ? t('today.firstDayHowTasksBodyWorkers', { workers })
                : t('today.firstDayHowTasksBody')}
            </span>
          </div>
          <div className="flex min-w-50 flex-1 flex-col gap-1">
            <span className="font-semibold text-text-primary">
              {t('today.firstDayHowRoutinesTitle')}
            </span>
            <span className="text-secondary text-text-secondary">
              {t('today.firstDayHowRoutinesBody')}
            </span>
          </div>
        </div>
        <p className="flex items-start gap-2 text-secondary text-text-secondary">
          <LockSimple aria-hidden size={16} className="mt-1 shrink-0" />
          <span>{t('today.firstDaySafetyNote')}</span>
        </p>
      </section>

      {showGithub && (
        <section aria-labelledby="first-day-more" className="flex flex-col gap-3">
          <h2 id="first-day-more" className="text-heading font-semibold text-text-primary">
            {t('today.firstDayMoreHeading')}
          </h2>
          <div className={`${cardClass} overflow-hidden`}>
            <a
              href={settingsPath('plugins')}
              onClick={onLinkClick(settingsPath('plugins'), 'today')}
              className="flex min-h-16 items-center gap-3 py-3 pr-5 pl-6 text-text-primary transition-colors hover:bg-surface-sunken"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-medium">{t('today.firstDayGithubTitle')}</span>
                <span className="text-secondary text-text-secondary">
                  {t('today.firstDayGithubBody')}
                </span>
              </span>
              <span className="shrink-0 text-secondary font-medium text-accent">
                {t('today.firstDayGithubOpen')}
              </span>
            </a>
          </div>
        </section>
      )}
    </div>
  );
}

/**
 * Full-screen phone Decision view on phone-width web (<640px, matching PhonePush.jpg /
 * PhoneReply.jpg): complete approval anatomy, fixed 17px answers at bottom, guarded by useSettle.
 */
function PhoneWebDecisionView({
  approval,
  taskTitle,
  workerSummary,
  conversation,
  offline,
  now,
  settle,
  onClose,
  onDecided,
}: {
  approval: Approval;
  taskTitle?: string | undefined;
  workerSummary?: string | undefined;
  conversation?: NeedsYouState['assistant'];
  offline: boolean;
  now: number;
  settle: SettleGuard;
  onClose: () => void;
  onDecided: (choice: ApprovalAnswer, approval: Approval) => void;
}) {
  const [sending, setSending] = useState<ApprovalAnswer | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState<string | undefined>();
  const [draftEmpty, setDraftEmpty] = useState(false);
  const editId = useId();

  // Arm the 500ms settle guard whenever the full-screen decision view opens (including from
  // /today?approval=<id>) so fixed bottom confirm buttons cannot be misclicked immediately (§4.4.2).
  useEffect(() => {
    settle.moved();
  }, [approval.id, settle]);

  const offers = (choice: ApprovalAnswer) => approval.answers.includes(choice);
  const busy = sending !== undefined;
  const hasMoreWays = offers('task') || offers('always');
  const canEdit = approval.editable && approval.confirmFloor;
  const runtimeLabel = approvalRuntimeLabel(approval.runtime);
  const age = approvalAgeLabel(approval.createdAt, now);
  const gitStat = !approval.editable ? parsePreviewGitStat(approval.preview) : undefined;
  const replyTo = approvalReplyToView(approval);

  const answer = async (choice: ApprovalAnswer) => {
    if (choice === 'once' && draft !== undefined && !draft.trim()) {
      setDraftEmpty(true);
      return;
    }
    setSending(choice);
    setError(undefined);
    const changed = choice === 'once' && draft !== undefined && draft.trim() !== approval.preview;
    const res = await decideApproval(approval.id, choice, changed ? { content: draft.trim() } : {});
    if (!res.ok) {
      setSending(undefined);
      setError(res.status === 0 ? t('approval.offline') : res.message);
      return;
    }
    onDecided(choice, approval);
  };

  const triggerAnswer = (choice: ApprovalAnswer) =>
    settle.guard(
      () => {
        void answer(choice);
      },
      { moves: true },
    );

  const toggleEdit = () => {
    if (draft === undefined) {
      setDraft(approval.preview);
      setDraftEmpty(false);
      return;
    }
    if (!draft.trim()) {
      setDraftEmpty(true);
      return;
    }
    setDraft(undefined);
    setDraftEmpty(false);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('approval.card', { what: approval.what })}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
      className="fixed inset-0 z-40 flex flex-col bg-surface-grouped text-text-primary tablet:hidden"
    >
      <header className="flex shrink-0 items-center px-3 pt-3 pb-1">
        <button
          type="button"
          onClick={settle.guard(onClose, { moves: true })}
          aria-label={t('today.backToToday')}
          title={t('today.backToToday')}
          className="flex size-11 items-center justify-center rounded-full text-text-primary hover:bg-surface-sunken"
        >
          <CaretLeft aria-hidden size={24} />
        </button>
        <span className="flex-1" />
        {canAskAssistant(conversation) && (
          <Button
            variant="ghost"
            onClick={() => setAsking((v) => !v)}
            className="rounded-full px-3"
          >
            {t('approval.askQuestion')}
          </Button>
        )}
        {hasMoreWays && !offline && (
          <Button
            variant="ghost"
            aria-label={t('approval.moreWays')}
            onClick={() => setMoreOpen((v) => !v)}
            className="rounded-full px-3"
          >
            {t('today.moreWaysShort')}
          </Button>
        )}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-2 pb-6">
        <div className="flex flex-col gap-2 px-1 pb-2">
          {approval.confirmFloor ? (
            <span className="inline-flex items-center gap-2 text-secondary font-medium text-status-needs-you">
              <LockSimple aria-hidden size={16} />
              {t('approval.floorMark', { kind: floorKind(approval) })}
            </span>
          ) : (
            <span className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {taskTitle ? `${taskTitle} · ${runtimeLabel}` : runtimeLabel}
            </span>
          )}
          <h1 className="text-display font-semibold [overflow-wrap:anywhere] text-text-primary">
            {approval.what}
          </h1>
          {approval.reversible ? (
            <span className="inline-flex items-center gap-2 font-medium text-text-primary">
              <ArrowUUpLeft aria-hidden size={20} />
              {t('approval.reversible')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-2 font-medium text-status-needs-you">
              <Warning aria-hidden size={20} />
              {t('approval.irreversible')}
            </span>
          )}
          <span className="text-body [overflow-wrap:anywhere] text-text-secondary">
            <span className="font-mono text-secondary [overflow-wrap:anywhere]">
              {approval.where}
            </span>
            {' · '}
            {approval.why}
          </span>
        </div>

        {workerSummary && !approval.confirmFloor && (
          <section className="flex min-w-0 flex-col gap-1 rounded-card bg-surface-card p-5">
            <h2 className="text-secondary font-medium text-text-secondary">
              {t('today.workerSaidHeading', { runtime: runtimeLabel })}
            </h2>
            <CollapsibleText
              text={workerSummary}
              maxChars={180}
              maxLines={3}
              clampClass="line-clamp-3"
              textClassName="text-heading text-text-primary"
            />
          </section>
        )}

        {approval.confirmFloor ? (
          <>
            <section
              aria-label={t('approval.editLabel')}
              className="flex flex-col gap-4 rounded-card border-2 border-status-needs-you bg-surface-card px-4 py-5"
            >
              {replyTo && (
                /* External original comment: plain text only, never Markdown or HTML (#124). */
                <div
                  role="region"
                  aria-label={t('approval.replyToLabel')}
                  className="flex max-w-[85%] flex-col items-start gap-1 self-start"
                >
                  <span className="pl-1 text-caption text-text-secondary">{replyTo.author}</span>
                  <ApprovalPreviewContent
                    text={replyTo.text}
                    tone="bubble-sunken"
                    maxLines={4}
                    maxChars={200}
                    resetKey={approval.id}
                  />
                </div>
              )}
              {draft !== undefined ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor={editId} className="pl-1 text-caption text-text-secondary">
                    {t('approval.editLabel')}
                  </label>
                  <textarea
                    id={editId}
                    rows={4}
                    value={draft}
                    disabled={busy}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setDraftEmpty(false);
                    }}
                    className="w-full resize-none rounded-sheet border border-text-muted bg-surface-card px-4 py-3 text-body text-text-primary focus:-outline-offset-2"
                  />
                </div>
              ) : (
                <div className="flex max-w-[92%] flex-col items-end gap-1 self-end">
                  <span className="pr-1 text-caption text-text-secondary">
                    {t('today.approvalPreviewTarget')}
                  </span>
                  <ApprovalPreviewContent
                    text={approval.preview}
                    tone="bubble-accent"
                    ariaLabel={t('approval.previewLabel')}
                    resetKey={approval.id}
                  />
                </div>
              )}
              {draftEmpty && <Alert message={t('approval.editEmpty')} />}
            </section>
            <span className="px-1 text-secondary text-text-secondary">
              {age
                ? t('today.approvalCardFrom', { runtime: runtimeLabel, time: age })
                : t('today.approvalCardFromBare', { runtime: runtimeLabel })}
            </span>
          </>
        ) : gitStat ? (
          <section className="flex flex-col gap-4 rounded-card bg-surface-card p-5">
            <div className="flex items-baseline gap-2">
              <h2 className="flex-1 text-secondary font-medium text-text-secondary">
                {t('today.filesChanged', { count: gitStat.files.length })}
              </h2>
              <span className="font-mono text-secondary tabular-nums">
                <span className="text-diff-added">+{gitStat.totalAdded}</span>{' '}
                <span className="text-diff-removed">−{gitStat.totalRemoved}</span>
              </span>
            </div>
            {gitStat.files.map((file) => {
              const slash = file.path.lastIndexOf('/');
              const folder = slash >= 0 ? file.path.slice(0, slash + 1) : '';
              const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
              return (
                <div key={file.path} className="flex items-center gap-3">
                  <span className="flex min-w-0 flex-1 flex-col font-mono [overflow-wrap:anywhere]">
                    <span className="text-secondary text-text-primary">{name}</span>
                    {folder && <span className="text-caption text-text-secondary">{folder}</span>}
                  </span>
                  <span
                    role="img"
                    aria-label={t('today.diffBarAria', {
                      added: file.added,
                      removed: file.removed,
                    })}
                    className="flex h-2 w-18 shrink-0 justify-end gap-1"
                  >
                    {file.addPx > 0 && (
                      <span
                        style={{ width: `${file.addPx}px` }}
                        className="rounded-full bg-diff-added"
                      />
                    )}
                    {file.removePx > 0 && (
                      <span
                        style={{ width: `${file.removePx}px` }}
                        className="rounded-full bg-diff-removed"
                      />
                    )}
                  </span>
                </div>
              );
            })}
            <code className="rounded-card bg-surface-sunken px-4 py-3 font-mono text-secondary [overflow-wrap:anywhere]">
              {gitStat.command}
            </code>
          </section>
        ) : (
          <>
            {replyTo && (
              <section
                aria-label={t('approval.replyToLabel')}
                className="flex flex-col rounded-card bg-surface-card p-5"
              >
                <div className="flex max-w-[85%] flex-col items-start gap-1 self-start">
                  <span className="pl-1 text-caption text-text-secondary">{replyTo.author}</span>
                  <ApprovalPreviewContent
                    text={replyTo.text}
                    tone="bubble-sunken"
                    maxLines={4}
                    maxChars={200}
                    resetKey={approval.id}
                  />
                </div>
              </section>
            )}
            <section className="rounded-card bg-surface-card p-5">
              <ApprovalPreviewContent
                text={approval.preview}
                tone="code"
                ariaLabel={t('approval.previewLabel')}
                resetKey={approval.id}
              />
            </section>
          </>
        )}

        {hasMoreWays && moreOpen && !offline && (
          <div className="flex flex-wrap gap-2 rounded-card bg-surface-card p-4">
            {offers('task') && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={triggerAnswer('task')}
                className="rounded-full"
              >
                {t('approval.allowTask')}
              </Button>
            )}
            {offers('always') && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={triggerAnswer('always')}
                className="rounded-full"
              >
                {t('approval.allowAlways')}
              </Button>
            )}
          </div>
        )}

        <Alert message={error} />
        <CardQuestion
          approval={approval}
          conversation={conversation}
          open={asking}
          onClose={() => setAsking(false)}
        />
      </div>

      {/* Fixed bottom answers (17px / text-heading, Today redesign §3.3 & §5.3). */}
      <div className="shrink-0 px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+24px)]">
        {offline ? (
          <div
            role="note"
            className="flex min-h-14 items-center justify-center gap-2 rounded-full bg-surface-card px-4 text-secondary text-text-secondary"
          >
            <LockSimple aria-hidden size={16} />
            <span>{t('today.offlineLockNote')}</span>
          </div>
        ) : canEdit ? (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || (draft !== undefined && !draft.trim())}
              aria-busy={sending === 'once' || undefined}
              onClick={triggerAnswer('once')}
              className="inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-full bg-accent text-heading font-semibold text-accent-on transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {sending === 'once' && <WorkingRing size="sm" tone="current" />}
              {sending === 'once' ? t('approval.submitting') : t('approval.confirm')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={toggleEdit}
              className="min-h-13 flex-1 rounded-full bg-surface-card text-body font-medium text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
            >
              {draft === undefined ? t('approval.edit') : t('today.approvalEditDone')}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-busy={sending === 'deny' || undefined}
              onClick={triggerAnswer('deny')}
              className="inline-flex min-h-13 flex-1 items-center justify-center gap-2 rounded-full bg-surface-card text-body font-medium text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
            >
              {sending === 'deny' && <WorkingRing size="sm" tone="current" />}
              {sending === 'deny' ? t('approval.submitting') : t('approval.deny')}
            </button>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              aria-busy={sending === 'deny' || undefined}
              onClick={triggerAnswer('deny')}
              className="inline-flex min-h-14 flex-1 items-center justify-center gap-2 rounded-full bg-surface-card text-heading font-medium text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
            >
              {sending === 'deny' && <WorkingRing size="sm" tone="current" />}
              {sending === 'deny' ? t('approval.submitting') : t('approval.deny')}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-busy={sending === 'once' || undefined}
              onClick={triggerAnswer('once')}
              className="inline-flex min-h-14 flex-2 items-center justify-center gap-2 rounded-full bg-accent text-heading font-semibold text-accent-on transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {sending === 'once' && <WorkingRing size="sm" tone="current" />}
              {sending === 'once'
                ? t('approval.submitting')
                : approval.confirmFloor
                  ? t('approval.confirm')
                  : t('approval.approveOnce')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Quiet group-level batch cleanup menu for event-source items (never includes approvals, PRODUCT 3.1). */
function EventCleanupMenu({
  items,
  offline,
  settle,
  onBatchDone,
  onError,
}: {
  items: readonly NeedsYouItem[];
  offline: boolean;
  settle: SettleGuard;
  onBatchDone: (info: { action: 'dismiss' | 'done'; ids: string[] }) => void;
  onError: (msg: string | undefined) => void;
}) {
  const [busy, setBusy] = useState(false);
  const dismissible = items.filter((i) => !i.approvalId && Boolean(i.source));
  const doneableItems = dismissible.filter((i) => canMarkItemDone(i));
  const ciItems = dismissible.filter((i) => i.source === 'github' && i.action === 'fix-ci');

  if (dismissible.length < 2) return null;

  const runBatch = (action: 'dismiss' | 'done', target: readonly NeedsYouItem[]) => {
    const ids = target.map((i) => i.id);
    if (ids.length === 0 || busy || offline) return;
    setBusy(true);
    onError(undefined);
    settle.moved();
    void batchNeedsYou(action, ids).then((res) => {
      setBusy(false);
      if (res.ok) {
        if (res.value.count > 0) onBatchDone({ action, ids });
      } else {
        onError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('needsYou.itemFailed')),
        );
      }
    });
  };

  return (
    <Menu.Root>
      <Menu.Trigger
        disabled={offline || busy}
        aria-busy={busy || undefined}
        className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-button px-3 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
      >
        {busy && <WorkingRing size="xs" tone="current" />}
        {t(busy ? 'needsYou.cleaning' : 'needsYou.cleanup')}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-50">
          <Menu.Popup className={menuPopupClass}>
            {ciItems.length > 0 && ciItems.length < dismissible.length && (
              <Menu.Item onClick={() => runBatch('dismiss', ciItems)} className={menuItemClass}>
                <EyeSlash aria-hidden size={20} className="text-text-secondary" />
                {t('needsYou.cleanupCiOnly', { count: ciItems.length })}
              </Menu.Item>
            )}
            {doneableItems.length > 0 && (
              <Menu.Item onClick={() => runBatch('done', doneableItems)} className={menuItemClass}>
                <Check aria-hidden size={20} className="text-text-secondary" />
                {t('needsYou.cleanupAllDone', { count: doneableItems.length })}
              </Menu.Item>
            )}
            <Menu.Item onClick={() => runBatch('dismiss', dismissible)} className={menuItemClass}>
              <EyeSlash aria-hidden size={20} className="text-text-secondary" />
              {t('needsYou.cleanupAllDismiss', { count: dismissible.length })}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Full-screen phone Needs you list on phone-width web (<640px, matching PhoneNeeds.jpg). */
function PhoneWebNeedsView({
  waitingApprovals,
  eventItems,
  state,
  now,
  offline,
  settle,
  onClose,
  onOpenApproval,
  onBatchDone,
}: {
  waitingApprovals: readonly Approval[];
  eventItems: readonly NeedsYouItem[];
  state: NeedsYouState;
  now: number;
  offline: boolean;
  settle: SettleGuard;
  onClose: () => void;
  onOpenApproval: (approvalId: string) => void;
  onBatchDone: (info: { action: 'dismiss' | 'done'; ids: string[] }) => void;
}) {
  const [cleanupError, setCleanupError] = useState<string | undefined>();
  const totalCount = waitingApprovals.length + eventItems.length;
  const unconfirmedBrief = state.routines?.find((r) => r.kind === 'brief' && !r.confirmed);
  const canAsk = state.assistant?.runtime !== undefined;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('needsYou.list')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
      className="fixed inset-0 z-40 flex flex-col bg-surface-grouped text-text-primary tablet:hidden"
    >
      <header className="flex shrink-0 flex-col px-3 pt-3">
        <button
          type="button"
          onClick={settle.guard(onClose, { moves: true })}
          aria-label={t('today.backToToday')}
          title={t('today.backToToday')}
          className="flex size-11 items-center justify-center rounded-full text-text-primary hover:bg-surface-sunken"
        >
          <CaretLeft aria-hidden size={24} />
        </button>
        <h1 className="px-2 pt-1 pb-2 text-display font-semibold text-text-primary">
          {totalCount > 0 ? t('today.headline', { count: totalCount }) : t('today.headlineQuiet')}
        </h1>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-7 overflow-y-auto px-4 pt-2 pb-8">
        {waitingApprovals.length > 0 && (
          <section aria-labelledby="phone-to-approve" className="flex flex-col gap-3">
            <h2 id="phone-to-approve" className="px-1 text-heading font-semibold text-text-primary">
              {t('today.waitingApprovalSection')}
            </h2>
            <div className="divide-y divide-line overflow-hidden rounded-card bg-status-needs-you-soft">
              {waitingApprovals.map((approval) => {
                const detail = approval.confirmFloor
                  ? `${floorKind(approval)} · ${t('approval.irreversible')}`
                  : `${approvalRuntimeLabel(approval.runtime)} · ${
                      approval.reversible ? t('approval.reversible') : t('approval.irreversible')
                    }`;
                return (
                  <button
                    key={approval.id}
                    type="button"
                    onClick={settle.guard(() => onOpenApproval(approval.id), { moves: true })}
                    className="flex min-h-19 w-full items-center gap-3 py-3 pr-4 pl-5 text-left"
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="line-clamp-2 font-semibold [overflow-wrap:anywhere] text-text-primary">
                        {approval.what}
                      </span>
                      <span
                        className={
                          'text-secondary ' +
                          (approval.reversible ? 'text-text-secondary' : 'text-status-needs-you')
                        }
                      >
                        {detail}
                      </span>
                    </span>
                    <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {eventItems.length > 0 && (
          <section aria-labelledby="phone-from-github" className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 px-1">
              <h2 id="phone-from-github" className="text-heading font-semibold text-text-primary">
                {eventItems.some((i) => i.source === 'github')
                  ? t('today.githubSection')
                  : t('today.otherEventsSection')}
              </h2>
              <EventCleanupMenu
                items={eventItems}
                offline={offline}
                settle={settle}
                onBatchDone={onBatchDone}
                onError={setCleanupError}
              />
            </div>
            <Alert message={cleanupError} />
            <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface-card">
              {eventItems.map((item) => (
                <NeedsYouRow
                  key={item.id}
                  item={item}
                  now={now}
                  task={item.taskId ? state.tasks.find((tk) => tk.id === item.taskId) : undefined}
                  brief={item.id === BRIEF_CONFIRM_ID ? unconfirmedBrief : undefined}
                  canAsk={canAsk}
                  offline={offline}
                  showMenu
                  compact
                  settle={settle}
                />
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

export function approvalParamFromSearch(search: string): string | undefined {
  const value = new URLSearchParams(search).get('approval')?.trim();
  return value ? value : undefined;
}

function clearApprovalQueryParam(): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('approval')) return;
  params.delete('approval');
  const nextSearch = params.toString();
  const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
  window.history.replaceState(window.history.state, '', nextUrl);
}

export interface TodayPageProps {
  state: NeedsYouState;
  /** Deterministic override for unit tests and visual verification of every state. */
  modeOverride?: TodayMode | undefined;
  offlineOverride?: boolean | undefined;
  noModelOverride?: boolean | undefined;
  nowOverride?: number | undefined;
  searchOverride?: string | undefined;
  settle?: SettleGuard | undefined;
}

export function TodayPage({
  state,
  modeOverride,
  offlineOverride,
  noModelOverride,
  nowOverride,
  searchOverride,
  settle: externalSettle,
}: TodayPageProps) {
  const { panelTaskId } = useShell();
  const internalNow = useNow(30_000);
  const now = nowOverride ?? internalNow;
  const internalSettle = useSettle();
  const settle = externalSettle ?? internalSettle;
  const announcement = useAnnouncement(state);
  const settled =
    typeof window === 'undefined'
      ? Object.values(state.settled)
      : // eslint-disable-next-line react-hooks/rules-of-hooks
        useSettledCards(state, () => true);

  const [setupDismissed, setSetupDismissed] = useState(
    () => readLocalFlag(TODAY_SETUP_DONE_KEY) === '1',
  );
  const routineReadMap = useRoutineReadMap();
  const [seenState, setSeenState] = useState<SinceLeftSeenState>(() => readSinceLeftSeen());
  const hasLoadedTodayRef = useRef(state.items !== undefined);
  if (state.items !== undefined) hasLoadedTodayRef.current = true;
  const latestSinceLeftAtRef = useRef<number | undefined>(undefined);

  // Record last-seen time when leaving Today (navigation, hiding window, or closing app) and
  // refresh cutoffs when returning to visibility so already-seen items disappear automatically.
  useEffect(() => {
    const saveSeen = () => {
      if (!hasLoadedTodayRef.current) return;
      markTodaySeen(latestSinceLeftAtRef.current);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') saveSeen();
      else if (document.visibilityState === 'visible') setSeenState(readSinceLeftSeen());
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', saveSeen);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', saveSeen);
      saveSeen();
    };
  }, []);

  // Track last time the client was live for the offline banner timestamp.
  const [lastLiveAt, setLastLiveAt] = useState<number>(() => now);
  useEffect(() => {
    if (state.connection === 'live') setLastLiveAt(Date.now());
  }, [state.connection, state.items, state.tasks]);

  const initialApprovalParam = approvalParamFromSearch(
    searchOverride ?? (typeof window !== 'undefined' ? window.location.search : ''),
  );

  // Focused expanded approval on desktop Today. `null` means none expanded (after a decision or
  // external disappearance, nothing auto-opens — §4.4.1). `undefined` locks onto the first waiting
  // approval once on initial arrival so its removal never pops the next card open under the pointer.
  const [focusedApprovalId, setFocusedApprovalId] = useState<string | null | undefined>(
    () => initialApprovalParam,
  );
  const [showAllRows, setShowAllRows] = useState(false);
  const [phoneDecisionId, setPhoneDecisionId] = useState<string | undefined>(
    () => initialApprovalParam,
  );
  const [phoneNeedsOpen, setPhoneNeedsOpen] = useState(false);
  const [rerunning, setRerunning] = useState<Record<string, boolean>>({});
  const [cleanupError, setCleanupError] = useState<string | undefined>();
  const [undoDismiss, setUndoDismiss] = useState<{ ids: string[]; count: number } | undefined>();
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const [sendingChat, setSendingChat] = useState(false);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [chatError, setChatError] = useState<string | undefined>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerInputId = useId();

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const handleBatchDone = useCallback((info: { action: 'dismiss' | 'done'; ids: string[] }) => {
    if (info.action !== 'dismiss' || info.ids.length === 0) return;
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setUndoDismiss({ ids: info.ids, count: info.ids.length });
    undoTimerRef.current = setTimeout(() => setUndoDismiss(undefined), 6000);
  }, []);

  const handleUndoDismiss = useCallback(() => {
    if (!undoDismiss) return;
    const { ids } = undoDismiss;
    setUndoDismiss(undefined);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    void restoreNeedsYouItems(ids).then((res) => {
      if (!res.ok) {
        setCleanupError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('needsYou.itemFailed')),
        );
      }
    });
  }, [undoDismiss]);

  const offline = offlineOverride ?? state.connection === 'reconnecting';
  const noModel =
    noModelOverride ?? (state.assistant !== undefined && state.assistant.runtime === undefined);
  const mode = modeOverride ?? resolveTodayMode(state, setupDismissed);

  const items = state.items ?? [];
  const loaded = state.items !== undefined;
  const { waitingApprovals, eventItems } = useMemo(
    () => partitionNeedsYou(items, state.approvals),
    [items, state.approvals],
  );
  const waitingApprovalIds = useMemo(() => waitingApprovals.map((a) => a.id), [waitingApprovals]);

  // Resolve the currently expanded desktop approval card. Once locked to an id or `null`, external
  // disappearance collapses immediately without flashing the next card open (§4.4.1–2).
  const renderTransition = useMemo(
    () => reconcileExpandedApproval(focusedApprovalId, undefined, waitingApprovalIds, loaded),
    [focusedApprovalId, loaded, waitingApprovalIds],
  );
  const expandedApproval = useMemo(
    () =>
      renderTransition.expandedId
        ? waitingApprovals.find((a) => a.id === renderTransition.expandedId)
        : undefined,
    [renderTransition.expandedId, waitingApprovals],
  );

  const prevExpandedIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const transition = reconcileExpandedApproval(
      focusedApprovalId,
      prevExpandedIdRef.current,
      waitingApprovalIds,
      loaded,
    );
    if (transition.disappeared) settle.moved();
    if (transition.nextFocusedId !== focusedApprovalId) {
      setFocusedApprovalId(transition.nextFocusedId);
    }
    prevExpandedIdRef.current = transition.expandedId;
  }, [focusedApprovalId, loaded, settle, waitingApprovalIds]);

  // Sync ?approval=<id> deep links (from phone Task page or notifications) and arm the 500ms settle
  // guard so newly revealed decision actions cannot be misclicked under the pointer (§4.4.2).
  useEffect(() => {
    if (initialApprovalParam) settle.moved();
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const targetId = approvalParamFromSearch(window.location.search);
      if (!targetId) return;
      settle.moved();
      setFocusedApprovalId(targetId);
      setPhoneDecisionId(targetId);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [initialApprovalParam, settle]);

  useEffect(() => {
    if (loaded && phoneDecisionId && !waitingApprovalIds.includes(phoneDecisionId)) {
      settle.moved();
      setPhoneDecisionId(undefined);
      clearApprovalQueryParam();
    }
  }, [loaded, phoneDecisionId, settle, waitingApprovalIds]);

  // Collapse list holds all remaining waiting approvals + all event items.
  const collapsedApprovals = useMemo(
    () => waitingApprovals.filter((a) => a.id !== expandedApproval?.id),
    [expandedApproval?.id, waitingApprovals],
  );
  const totalCollapsedCount = collapsedApprovals.length + eventItems.length;

  const { active: activeTasks } = useMemo(() => groupTasks(state.tasks), [state.tasks]);
  const runningTasks = useMemo(
    () => activeTasks.filter((task) => task.status === 'running' || task.status === 'queued'),
    [activeTasks],
  );
  const watchingTasks = useMemo(
    () => state.tasks.filter((task) => isWatchingTask(task)),
    [state.tasks],
  );
  const stepsByTask = useRunningTaskSteps(runningTasks, state.liveSteps, state.connection);
  const sinceLeft = useMemo(
    () => buildSinceLeftEntries(state, now, { ...seenState, routineReadMap }),
    [now, routineReadMap, seenState, state],
  );
  latestSinceLeftAtRef.current = sinceLeft.reduce<number | undefined>((max, entry) => {
    const ms = Date.parse(entry.at);
    if (!Number.isFinite(ms)) return max;
    return max === undefined || ms > max ? ms : max;
  }, undefined);
  const todayResults = useMemo(() => buildTodayResults(state, now), [now, state]);
  const earlierToday = useMemo(
    () => buildEarlierTodayEntries(state, now, mode === 'quiet'),
    [mode, now, state],
  );
  const unconfirmedBrief = state.routines?.find((r) => r.kind === 'brief' && !r.confirmed);
  const canAsk = !noModel && state.assistant?.runtime !== undefined;
  const visionSupported = Boolean(state.assistant?.vision);
  const workersLabel = formatWorkerNames(state);

  const handleDecided = useCallback(() => {
    // §4.4.1: Nothing opens by itself after a decision.
    settle.moved();
    setFocusedApprovalId(null);
    setPhoneDecisionId(undefined);
    clearApprovalQueryParam();
  }, [settle]);

  const handleClosePhoneDecision = useCallback(() => {
    settle.moved();
    setPhoneDecisionId(undefined);
    clearApprovalQueryParam();
  }, [settle]);

  const handleRerun = useCallback((routine: Routine) => {
    setRerunning((prev) => ({ ...prev, [routine.id]: true }));
    void runRoutine(routine.id).then((res) => {
      if (!res.ok) {
        setRerunning((prev) => ({ ...prev, [routine.id]: false }));
      }
    });
  }, []);

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setChatError(undefined);
    const remaining = MAX_ATTACHMENTS - attachments.length;
    const picked = [...files].slice(0, Math.max(0, remaining));
    if (picked.length === 0) return;
    setUploadingCount((c) => c + picked.length);
    for (const file of picked) {
      try {
        const prepared = await prepareImageForUpload(file);
        const res = await uploadAttachment(prepared.blob, prepared.mimeType);
        if (res.ok) setAttachments((prev) => [...prev, res.value]);
        else setChatError(res.message ?? t('assistant.imageUploadFailed'));
      } catch (err) {
        setChatError(err instanceof Error ? err.message : t('assistant.imageUploadFailed'));
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleComposerSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (settle.settling()) return;
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;
    if (offline || noModel || sendingChat) return;
    setSendingChat(true);
    setChatError(undefined);
    const attachmentIds = attachments.map((a) => a.id);
    const res = await sendMessage(trimmed, {
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    });
    setSendingChat(false);
    if (!res.ok) {
      if (res.status === 409) {
        // Assistant is currently replying: hand the draft cleanly to Conversation.
        setAssistantPrefill(trimmed);
        setDraft('');
        setAttachments([]);
        navigateTo(PATHS.chat, 'today');
        return;
      }
      setChatError(
        res.status === 0 ? t('assistant.sendFailed') : (res.message ?? t('assistant.sendFailed')),
      );
      return;
    }
    setDraft('');
    setAttachments([]);
    navigateTo(PATHS.chat, 'today');
  };

  if (mode === 'signed-out') return <SignedOut />;

  // Break cleanly out of App's 720px reading-width wrapper so Today desktop uses its full 1136px
  // two-column grid. On phone (<640px), keep width auto (self-stretch, no w-full/self-center) so
  // negative -mx-4 bleeds surface.grouped cleanly to both screen edges without side strips (#119).
  const hasRightColumn =
    runningTasks.length > 0 || watchingTasks.length > 0 || earlierToday.length > 0;
  const wideShellClass = panelTaskId
    ? 'self-stretch tablet:w-full'
    : hasRightColumn
      ? 'self-stretch tablet:self-center tablet:w-[min(1136px,calc(100vw-104px))] tablet:px-6 desktop:px-10'
      : 'self-stretch tablet:self-center tablet:w-[min(760px,calc(100vw-104px))] tablet:px-6';
  const phoneGroupedClass =
    'bg-surface-grouped -mx-4 -mt-4 -mb-[calc(env(safe-area-inset-bottom)+72px)] px-4 pt-4 pb-24 tablet:mx-0 tablet:mt-0 tablet:mb-0 tablet:bg-transparent tablet:pt-0 tablet:pb-0';

  if (mode === 'loading') {
    return (
      <div className={`${wideShellClass} ${phoneGroupedClass} flex flex-1 flex-col gap-6`}>
        <p className="sr-only">{t('needsYou.loading')}</p>
        <div className={`${cardClass} overflow-hidden`}>
          <SkeletonRows count={3} />
        </div>
      </div>
    );
  }

  if (mode === 'setup') {
    return (
      <div className={wideShellClass}>
        <TodaySetupView
          state={state}
          onStart={() => {
            writeLocalFlag(TODAY_SETUP_DONE_KEY, '1');
            setSetupDismissed(true);
          }}
        />
      </div>
    );
  }

  if (mode === 'first-day') {
    return (
      <div className={`${wideShellClass} ${phoneGroupedClass} flex flex-1 flex-col`}>
        <TodayFirstDayView
          state={state}
          draft={draft}
          onDraftChange={setDraft}
          onSubmit={(ev) => void handleComposerSubmit(ev)}
          sending={sendingChat}
          error={chatError}
          offline={offline}
          noModel={noModel}
          settle={settle}
        />
      </div>
    );
  }

  const count = items.length;
  const headline = count > 0 ? t('today.headline', { count }) : t('today.headlineQuiet');
  const dateLabel = formatTodayDate(now);
  const quiet = mode === 'quiet';
  const composerPlaceholder = offline
    ? t('today.composerOffline')
    : noModel
      ? t('today.composerNoModel')
      : t('today.composerDesktop');
  const canSendNow =
    (draft.trim().length > 0 || attachments.length > 0) &&
    !offline &&
    !noModel &&
    !sendingChat &&
    uploadingCount === 0;

  const taskOfApproval = (approval: Approval) =>
    approval.taskId === 'assistant'
      ? undefined
      : state.tasks.find((task) => task.id === approval.taskId);

  const visibleCollapsed = showAllRows
    ? {
        approvals: collapsedApprovals,
        events: eventItems,
      }
    : {
        approvals: collapsedApprovals.slice(0, COLLAPSED_ROWS_LIMIT),
        events: eventItems.slice(0, Math.max(0, COLLAPSED_ROWS_LIMIT - collapsedApprovals.length)),
      };
  const hiddenCount =
    totalCollapsedCount - (visibleCollapsed.approvals.length + visibleCollapsed.events.length);

  const activePhoneDecision = phoneDecisionId
    ? waitingApprovals.find((a) => a.id === phoneDecisionId)
    : undefined;
  const {
    heroApproval: phoneHeroApproval,
    secondaryApprovals: phoneSecondaryApprovals,
    previewEvents: phonePreviewEvents,
    showViewAll: phoneShowViewAll,
  } = selectPhoneNeedsPreview(waitingApprovals, eventItems);
  const phoneHasSecondaryCard =
    phoneSecondaryApprovals.length > 0 || phonePreviewEvents.length > 0 || phoneShowViewAll;

  return (
    <div className={`${wideShellClass} ${phoneGroupedClass} flex flex-1 flex-col gap-6`}>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>

      {/* Desktop / Tablet header (640px+) */}
      <header className="hidden flex-wrap items-baseline justify-between gap-x-4 gap-y-1 tablet:flex">
        <h1 className="text-display font-semibold text-text-primary">{headline}</h1>
        <span className="text-secondary text-text-muted">{dateLabel}</span>
      </header>

      {/* Phone-width web header (<640px): Today | Tasks matching Phone.jpg */}
      <header className="flex items-center gap-4 px-1 tablet:hidden">
        <h1 className="text-display font-semibold text-text-primary">{t('nav.today')}</h1>
        <a
          href={PATHS.tasks}
          onClick={onLinkClick('tasks')}
          className="flex min-h-11 items-center text-display font-semibold text-text-muted"
        >
          {t('nav.tasks')}
        </a>
      </header>

      {/* Offline banner (Offline.jpg) */}
      {offline && (
        <div
          role="status"
          className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 rounded-card bg-surface-sunken py-2 pr-3 pl-6"
        >
          <span className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.offlineTitle')}</span>
            <span className="text-secondary text-text-secondary">
              {t('today.offlineBody', { time: clockTime(new Date(lastLiveAt).toISOString()) })}
            </span>
          </span>
          <Button
            variant="ghost"
            onClick={settle.guard(() => {
              if (typeof window !== 'undefined') window.location.reload();
            })}
            className="px-3"
          >
            {t('today.reconnectNow')}
          </Button>
        </div>
      )}

      {/* Desktop / Tablet no-model card (NoModel.jpg); phone shows a compact row below Needs you. */}
      {noModel && (
        <section
          aria-labelledby="today-no-model"
          className={`${cardClass} hidden flex-col gap-4 p-6 tablet:flex`}
        >
          <div className="flex flex-col gap-1">
            <h2 id="today-no-model" className="text-title font-semibold text-text-primary">
              {t('today.noModelTitle')}
            </h2>
            <p className="text-body text-text-secondary">
              {workersLabel
                ? t('today.noModelBodyWorkers', { workers: workersLabel })
                : t('today.noModelBody')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={`${settingsPath('assistant')}?auth=key`}
              onClick={onLinkClick(`${settingsPath('assistant')}?auth=key`, 'today')}
              className={buttonClass('primary', 'px-5')}
            >
              {t('today.noModelApiKey')}
            </a>
            <a
              href={`${settingsPath('assistant')}?auth=gateway`}
              onClick={onLinkClick(`${settingsPath('assistant')}?auth=gateway`, 'today')}
              className={buttonClass('secondary')}
            >
              {t('today.noModelLocal')}
            </a>
            <a
              href={`${settingsPath('assistant')}?auth=subscription`}
              onClick={onLinkClick(`${settingsPath('assistant')}?auth=subscription`, 'today')}
              className={buttonClass('link', 'px-3')}
            >
              {t('today.noModelSub')}
            </a>
          </div>
          <span className="text-secondary text-text-secondary">{t('today.noModelSubNote')}</span>
        </section>
      )}

      {/* ==================== PHONE-WIDTH WEB BODY (<640px) ==================== */}
      <div className="flex flex-col gap-7 tablet:hidden">
        {quiet ? (
          <section
            aria-label={t('today.headlineQuiet')}
            className="flex flex-col items-center overflow-hidden rounded-card bg-surface-card text-center"
          >
            <div className="flex flex-col items-center gap-1 px-6 pt-8 pb-4">
              <h2 className="text-display font-semibold text-text-primary">
                {t('today.quietTitle')}
              </h2>
              <p className="text-body text-text-secondary">
                {runningTasks.length > 0
                  ? t('today.quietPhoneRunning', { count: runningTasks.length })
                  : t('today.quietPhoneIdle')}
              </p>
            </div>
            <div className="pb-4">
              <BrandMark size={128} />
            </div>
          </section>
        ) : (
          <section aria-labelledby="phone-needs-heading" className="flex flex-col gap-3">
            <h2
              id="phone-needs-heading"
              className="px-1 text-heading font-semibold text-text-primary"
            >
              {headline}
            </h2>

            {settled.length > 0 && (
              <ul className="flex flex-col gap-2">
                {settled.map((approval) => (
                  <SettledCard key={approval.id} approval={approval} />
                ))}
              </ul>
            )}

            {/* Short phone hero card: ONLY action opens Decision, NEVER approve on Today (§5.2). */}
            {phoneHeroApproval &&
              (() => {
                const heroTask = taskOfApproval(phoneHeroApproval);
                const runtimeLabel = approvalRuntimeLabel(phoneHeroApproval.runtime);
                const age = approvalAgeLabel(phoneHeroApproval.createdAt, now);
                const summary = heroTask?.summary ? taskLine(heroTask) : undefined;
                return (
                  <article
                    aria-label={phoneHeroApproval.what}
                    className="flex flex-col gap-4 rounded-card bg-status-needs-you-soft p-5"
                  >
                    <div className="flex items-center gap-2 text-secondary">
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-full bg-status-needs-you"
                      />
                      <span className="min-w-0 flex-1 truncate font-medium text-status-needs-you">
                        {heroTask?.title ??
                          (phoneHeroApproval.confirmFloor
                            ? t('approval.floorMark', { kind: floorKind(phoneHeroApproval) })
                            : t('assistant.cardFrom'))}
                      </span>
                      {age && <span className="shrink-0 text-text-secondary">{age}</span>}
                    </div>
                    <div className="flex min-w-0 flex-col gap-2">
                      <h3 className="line-clamp-2 text-title font-semibold [overflow-wrap:anywhere] text-text-primary">
                        {phoneHeroApproval.what}
                      </h3>
                      <p className="line-clamp-3 text-body [overflow-wrap:anywhere] text-text-secondary">
                        {summary
                          ? t('today.workerSays', { runtime: runtimeLabel, summary })
                          : `${phoneHeroApproval.where} · ${phoneHeroApproval.why}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={settle.guard(() => setPhoneDecisionId(phoneHeroApproval.id), {
                        moves: true,
                      })}
                      className="min-h-13 w-full rounded-full bg-accent text-heading font-semibold text-accent-on transition-opacity hover:opacity-90"
                    >
                      {t('today.viewAndDecide')}
                    </button>
                  </article>
                );
              })()}

            {/* Remaining items summary card + view-all link */}
            {phoneHasSecondaryCard && (
              <div className="divide-y divide-line overflow-hidden rounded-card bg-surface-card">
                {phoneSecondaryApprovals.map((approval) => (
                  <button
                    key={approval.id}
                    type="button"
                    onClick={settle.guard(() => setPhoneDecisionId(approval.id), { moves: true })}
                    className="flex min-h-18 w-full items-center gap-3 py-3 pr-4 pl-5 text-left"
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-semibold text-text-primary">
                        {approval.what}
                      </span>
                      <span
                        className={
                          'text-secondary ' +
                          (approval.reversible ? 'text-text-secondary' : 'text-status-needs-you')
                        }
                      >
                        {approval.confirmFloor
                          ? `${floorKind(approval)} · ${t('approval.irreversible')}`
                          : `${approvalRuntimeLabel(approval.runtime)} · ${
                              approval.reversible
                                ? t('approval.reversible')
                                : t('approval.irreversible')
                            }`}
                      </span>
                    </span>
                    <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
                  </button>
                ))}
                {phonePreviewEvents.length > 0 && (
                  <ul className="divide-y divide-line">
                    {phonePreviewEvents.map((item) => (
                      <NeedsYouRow
                        key={item.id}
                        item={item}
                        now={now}
                        task={
                          item.taskId ? state.tasks.find((tk) => tk.id === item.taskId) : undefined
                        }
                        brief={item.id === BRIEF_CONFIRM_ID ? unconfirmedBrief : undefined}
                        canAsk={canAsk}
                        offline={offline}
                        compact
                        showMenu
                        settle={settle}
                        onDismissed={(it) => handleBatchDone({ action: 'dismiss', ids: [it.id] })}
                      />
                    ))}
                  </ul>
                )}
                {phoneShowViewAll && (
                  <button
                    type="button"
                    onClick={settle.guard(() => setPhoneNeedsOpen(true), { moves: true })}
                    className="flex min-h-13 w-full items-center px-5 text-left text-body font-medium text-accent"
                  >
                    {t('today.viewAllCount', { count })}
                  </button>
                )}
              </div>
            )}
          </section>
        )}

        {/* Phone compact no-model link: stays below Needs you so urgent cards stay above the fold. */}
        {noModel && (
          <a
            href={settingsPath('assistant')}
            onClick={onLinkClick(settingsPath('assistant'), 'today')}
            className="flex min-h-12 items-center gap-2 rounded-card bg-surface-card px-5 py-3 text-secondary text-text-secondary transition-colors hover:text-text-primary"
          >
            <span className="min-w-0 flex-1 truncate">{t('today.noModelCompact')}</span>
            <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
          </a>
        )}

        {/* Phone In progress */}
        {runningTasks.length > 0 && (
          <section aria-labelledby="phone-active-heading" className="flex flex-col gap-3">
            <h2
              id="phone-active-heading"
              className="px-1 text-heading font-semibold text-text-primary"
            >
              {t('today.inProgress')}
            </h2>
            <div className="divide-y divide-line overflow-hidden rounded-card bg-surface-card">
              {runningTasks.map((task) => (
                <a
                  key={task.id}
                  href={taskPath(task.id)}
                  onClick={onLinkClick(taskPath(task.id), 'today')}
                  className="flex min-h-18 items-center gap-4 px-5 py-3 text-text-primary"
                >
                  <span
                    aria-hidden
                    className={
                      task.status === 'queued'
                        ? 'qk-working-ring-slow size-4 shrink-0 rounded-full border-2 border-text-muted'
                        : 'qk-working-ring size-5 shrink-0 rounded-full border-2 border-accent'
                    }
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-semibold">{task.title}</span>
                    <span className="truncate text-secondary text-text-secondary">
                      {task.currentStep
                        ? compactStepTitle(task.currentStep)
                        : t(`task.status.${task.status}`)}
                    </span>
                  </span>
                </a>
              ))}
            </div>
          </section>
        )}

        {/* Phone Since you left / Today's results + Earlier today */}
        {quiet ? (
          <TodayResultsSection entries={todayResults} />
        ) : (
          <SinceLeftSection
            entries={sinceLeft}
            offline={offline}
            rerunning={rerunning}
            onRerun={handleRerun}
          />
        )}
        <EarlierTodaySection entries={earlierToday} />
      </div>

      {/* ==================== DESKTOP / TABLET BODY (640px+) ==================== */}
      <div className="hidden flex-1 flex-wrap items-start gap-x-14 gap-y-10 tablet:flex">
        {/* Main column */}
        <div className="flex min-w-0 flex-[999_1_480px] flex-col gap-8">
          {!quiet && (
            <section aria-label={t('needsYou.list')} className="flex flex-col gap-3">
              {settled.length > 0 && (
                <ul className="flex flex-col gap-3">
                  {settled.map((approval) => (
                    <SettledCard key={approval.id} approval={approval} />
                  ))}
                </ul>
              )}

              {expandedApproval && (
                <ul data-approval-id={expandedApproval.id} className="flex flex-col">
                  <ApprovalCard
                    approval={expandedApproval}
                    taskTitle={
                      expandedApproval.taskId === 'assistant'
                        ? t('assistant.cardFrom')
                        : taskOfApproval(expandedApproval)?.title
                    }
                    workerSummary={
                      expandedApproval.confirmFloor
                        ? undefined
                        : taskOfApproval(expandedApproval)?.summary
                          ? taskLine(taskOfApproval(expandedApproval)!)
                          : undefined
                    }
                    conversation={state.assistant}
                    offline={offline}
                    settle={settle}
                    now={now}
                    onDecided={handleDecided}
                  />
                </ul>
              )}

              {totalCollapsedCount > 0 && (
                <div className={`${cardClass} overflow-hidden`}>
                  {showAllRows && totalCollapsedCount > COLLAPSED_ROWS_LIMIT && (
                    <div className="flex min-h-11 items-center justify-between gap-2 border-b border-line pr-3 pl-6">
                      <button
                        type="button"
                        aria-expanded={showAllRows}
                        onClick={() => setShowAllRows(false)}
                        className="inline-flex min-h-11 cursor-pointer items-center text-secondary text-text-secondary transition-colors hover:text-text-primary"
                      >
                        {t('today.collapseItems')}
                      </button>
                      <EventCleanupMenu
                        items={eventItems}
                        offline={offline}
                        settle={settle}
                        onBatchDone={handleBatchDone}
                        onError={setCleanupError}
                      />
                    </div>
                  )}
                  <ul className="divide-y divide-line">
                    {visibleCollapsed.approvals.map((approval) => (
                      <CollapsedApprovalRow
                        key={approval.id}
                        approval={approval}
                        now={now}
                        settle={settle}
                        onOpen={() => setFocusedApprovalId(approval.id)}
                      />
                    ))}
                    {visibleCollapsed.events.map((item) => (
                      <NeedsYouRow
                        key={item.id}
                        item={item}
                        now={now}
                        task={
                          item.taskId ? state.tasks.find((tk) => tk.id === item.taskId) : undefined
                        }
                        brief={item.id === BRIEF_CONFIRM_ID ? unconfirmedBrief : undefined}
                        canAsk={canAsk}
                        offline={offline}
                        settle={settle}
                      />
                    ))}
                  </ul>
                  {(totalCollapsedCount > COLLAPSED_ROWS_LIMIT ||
                    eventItems.filter((i) => !i.approvalId && Boolean(i.source)).length >= 2) && (
                    <div className="flex min-h-12 items-center justify-between gap-2 border-t border-line pr-3 pl-11">
                      {totalCollapsedCount > COLLAPSED_ROWS_LIMIT ? (
                        <button
                          type="button"
                          aria-expanded={showAllRows}
                          onClick={() => setShowAllRows((prev) => !prev)}
                          className="flex min-h-12 flex-1 cursor-pointer items-center text-left text-secondary text-text-secondary transition-colors hover:text-text-primary"
                        >
                          {showAllRows
                            ? t('today.collapseItems')
                            : t('today.moreItems', { count: hiddenCount })}
                        </button>
                      ) : (
                        <span className="flex-1" />
                      )}
                      {!showAllRows && (
                        <EventCleanupMenu
                          items={eventItems}
                          offline={offline}
                          settle={settle}
                          onBatchDone={handleBatchDone}
                          onError={setCleanupError}
                        />
                      )}
                    </div>
                  )}
                </div>
              )}
              <Alert message={cleanupError} />
              {undoDismiss && (
                <div
                  role="status"
                  className="flex min-h-12 items-center justify-between gap-3 rounded-card border border-line bg-surface-card px-4 py-2 text-secondary shadow-overlay"
                >
                  <span className="text-text-primary">
                    {t('needsYou.dismissedMany', { count: undoDismiss.count })}
                  </span>
                  <Button variant="ghost" onClick={handleUndoDismiss} className="px-3">
                    {t('audit.action.undo')}
                  </Button>
                </div>
              )}
            </section>
          )}

          {quiet && (
            <div className="flex min-h-54 flex-wrap items-center gap-x-8 gap-y-4 overflow-hidden rounded-card bg-surface-sunken px-8 py-6">
              <BrandMark size={120} />
              <div className="flex min-w-50 flex-1 flex-col gap-1">
                <p className="text-title font-semibold text-text-primary">
                  {t('today.quietTitle')}
                </p>
                <p className="text-body text-text-secondary">
                  {runningTasks.length > 0
                    ? t('today.quietRunning', { count: runningTasks.length })
                    : t('today.quietIdle')}
                </p>
              </div>
            </div>
          )}

          {/* Below 1024px (tablet 768px): In progress stacks right under Needs you (Main768.jpg). */}
          <div className="desktop:hidden">
            <RunningTasksSection
              tasks={runningTasks}
              stepsByTask={stepsByTask}
              now={now}
              headingId="today-active-stacked"
            />
          </div>

          {quiet ? (
            <TodayResultsSection entries={todayResults} />
          ) : (
            <SinceLeftSection
              entries={sinceLeft}
              offline={offline}
              rerunning={rerunning}
              onRerun={handleRerun}
            />
          )}
        </div>

        {/* Right column (side-by-side at >=1024px when non-empty, stacked below on tablet) */}
        {hasRightColumn && (
          <aside
            aria-label={t('today.rightAsideLabel')}
            className="flex min-w-0 flex-[1_1_264px] flex-col gap-8"
          >
            <div className="hidden desktop:block">
              <RunningTasksSection
                tasks={runningTasks}
                stepsByTask={stepsByTask}
                now={now}
                headingId="today-active-side"
              />
            </div>

            {watchingTasks.length > 0 && (
              <section aria-labelledby="today-watching-side" className="flex flex-col gap-3">
                <h2
                  id="today-watching-side"
                  className="text-secondary font-semibold text-text-secondary"
                >
                  {t('today.watchingSectionTitle')}
                </h2>
                <ul className="flex flex-col gap-3">
                  {watchingTasks.map((task) => {
                    const watch = task.closure?.watch;
                    return (
                      <li key={task.id} className="min-w-0">
                        <a
                          href={taskPath(task.id)}
                          onClick={onLinkClick(taskPath(task.id), 'today')}
                          className="group flex flex-col gap-0.5 rounded-row py-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                        >
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="truncate text-body font-semibold text-text-primary group-hover:underline">
                              {task.title}
                            </span>
                            <span className="shrink-0 text-caption text-accent">
                              {t(
                                watch?.kind === 'event-source'
                                  ? 'task.closure.watchingEventSource'
                                  : 'task.closure.watchingRoutine',
                              )}
                            </span>
                          </div>
                          {watch && (
                            <span className="line-clamp-2 text-caption text-text-muted">
                              {watch.summary}
                              {watch.detail ? ` · ${watch.detail}` : ''}
                            </span>
                          )}
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <EarlierTodaySection entries={earlierToday} />
          </aside>
        )}
      </div>

      {/* Sticky composer at bottom of Today (desktop & tablet; aligned with main column). */}
      <div className="sticky bottom-0 z-10 mt-8 hidden bg-surface-page pt-2 pb-4 tablet:block">
        <div className="flex flex-wrap gap-x-14">
          <form
            onSubmit={(ev) => void handleComposerSubmit(ev)}
            className="flex min-w-0 flex-[999_1_480px] flex-col gap-2"
          >
            <Alert message={chatError} />
            {(attachments.length > 0 || uploadingCount > 0) && (
              <ul className="flex flex-wrap items-center gap-2">
                {attachments.map((att) => (
                  <li
                    key={att.id}
                    className="flex items-center gap-2 rounded-row border border-line bg-surface-card py-1 pr-1 pl-2 text-caption text-text-secondary"
                  >
                    <span className="max-w-36 truncate font-mono">
                      {att.filename ?? t('assistant.imageAlt')}
                    </span>
                    <button
                      type="button"
                      aria-label={t('assistant.removeImage')}
                      title={t('assistant.removeImage')}
                      onClick={() =>
                        setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                      }
                      className="flex size-8 items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                    >
                      <X aria-hidden size={14} />
                    </button>
                  </li>
                ))}
                {uploadingCount > 0 && (
                  <li
                    role="status"
                    className="inline-flex items-center gap-2 rounded-row border border-line bg-surface-card px-3 py-1.5 text-caption text-text-muted"
                  >
                    <WorkingRing size="xs" tone="accent" />
                    {t('assistant.imageUploading')}
                  </li>
                )}
              </ul>
            )}
            <div className="flex items-center gap-2 rounded-sheet border border-line bg-surface-card p-2 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent">
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED_IMAGE_MIMES.join(',')}
                multiple
                className="hidden"
                onChange={(event) => void handleUploadFiles(event.target.files)}
              />
              <button
                type="button"
                disabled={
                  offline ||
                  noModel ||
                  !visionSupported ||
                  uploadingCount > 0 ||
                  attachments.length >= MAX_ATTACHMENTS
                }
                aria-busy={uploadingCount > 0 || undefined}
                onClick={() => fileInputRef.current?.click()}
                aria-label={
                  uploadingCount > 0 ? t('assistant.imageUploading') : t('assistant.addImage')
                }
                title={
                  uploadingCount > 0
                    ? t('assistant.imageUploading')
                    : visionSupported
                      ? t('assistant.addImage')
                      : t('assistant.visionHint')
                }
                className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
              >
                {uploadingCount > 0 ? (
                  <WorkingRing size="sm" tone="accent" />
                ) : (
                  <Paperclip aria-hidden size={20} />
                )}
              </button>
              <label htmlFor={composerInputId} className="sr-only">
                {t('assistant.placeholder')}
              </label>
              <input
                id={composerInputId}
                value={draft}
                disabled={offline || noModel || sendingChat}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={composerPlaceholder}
                className="min-h-11 min-w-0 flex-1 bg-transparent text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={!canSendNow}
                aria-busy={sendingChat || undefined}
                aria-label={sendingChat ? t('assistant.sending') : t('assistant.send')}
                title={sendingChat ? t('assistant.sending') : t('assistant.send')}
                onClick={(event) => {
                  if (settle.settling()) event.preventDefault();
                }}
                className={
                  'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors ' +
                  (canSendNow
                    ? 'bg-accent text-accent-on hover:opacity-90'
                    : 'bg-surface-sunken text-text-muted')
                }
              >
                {sendingChat ? (
                  <WorkingRing size="sm" tone="accent" />
                ) : (
                  <ArrowUp aria-hidden size={20} />
                )}
              </button>
            </div>
          </form>
          {hasRightColumn && (
            <span aria-hidden className="hidden min-w-0 flex-[1_1_264px] desktop:block" />
          )}
        </div>
      </div>

      {/* Phone-width web composer bar (sits cleanly beside Phase 1's floating [≡] orb at z-30). */}
      <div className="fixed inset-x-0 bottom-0 z-20 bg-surface-grouped pt-2 pr-3 pb-[calc(env(safe-area-inset-bottom)+10px)] pl-17 tablet:hidden">
        <form
          onSubmit={(ev) => void handleComposerSubmit(ev)}
          className="flex min-h-13 items-center rounded-full border border-line bg-surface-card p-1 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent"
        >
          <label htmlFor={`${composerInputId}-phone`} className="sr-only">
            {t('assistant.placeholder')}
          </label>
          <input
            id={`${composerInputId}-phone`}
            value={draft}
            disabled={offline || noModel || sendingChat}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={
              offline
                ? t('today.composerOffline')
                : noModel
                  ? t('today.composerNoModel')
                  : t('today.composerPlaceholder')
            }
            className="min-h-11 min-w-0 flex-1 bg-transparent px-4 text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!canSendNow}
            aria-busy={sendingChat || undefined}
            aria-label={sendingChat ? t('assistant.sending') : t('assistant.send')}
            title={sendingChat ? t('assistant.sending') : t('assistant.send')}
            onClick={(event) => {
              if (settle.settling()) event.preventDefault();
            }}
            className={
              'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors ' +
              (canSendNow
                ? 'bg-accent text-accent-on hover:opacity-90'
                : 'bg-surface-sunken text-text-muted')
            }
          >
            {sendingChat ? (
              <WorkingRing size="sm" tone="accent" />
            ) : (
              <ArrowUp aria-hidden size={20} />
            )}
          </button>
        </form>
      </div>

      {/* Phone-width web full Needs you screen (PhoneNeeds.jpg) */}
      {phoneNeedsOpen && (
        <PhoneWebNeedsView
          waitingApprovals={waitingApprovals}
          eventItems={eventItems}
          state={state}
          now={now}
          offline={offline}
          settle={settle}
          onClose={() => setPhoneNeedsOpen(false)}
          onOpenApproval={(id) => {
            setPhoneNeedsOpen(false);
            setPhoneDecisionId(id);
          }}
          onBatchDone={handleBatchDone}
        />
      )}

      {/* Phone-width web dedicated Decision page (PhonePush.jpg / PhoneReply.jpg) */}
      {activePhoneDecision && (
        <PhoneWebDecisionView
          approval={activePhoneDecision}
          taskTitle={
            activePhoneDecision.taskId === 'assistant'
              ? t('assistant.cardFrom')
              : taskOfApproval(activePhoneDecision)?.title
          }
          workerSummary={
            activePhoneDecision.confirmFloor
              ? undefined
              : taskOfApproval(activePhoneDecision)?.summary
                ? taskLine(taskOfApproval(activePhoneDecision)!)
                : undefined
          }
          conversation={state.assistant}
          offline={offline}
          now={now}
          settle={settle}
          onClose={handleClosePhoneDecision}
          onDecided={handleDecided}
        />
      )}
    </div>
  );
}

// Re-export helpers for direct unit testing alongside TodayPage.
export { isReplyPromptItem, suggestedAction };
