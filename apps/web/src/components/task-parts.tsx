// Task status everywhere uses one vocabulary and one set of marks (DESIGN 4): a working task is a
// ring, a task that needs you a filled needs-you dot, done a check, failed an X, stopped a muted
// dot. Rows follow DESIGN 4 ("a task row says each fact once") and Today redesign §5.5.
import {
  cleanStepTitle,
  clockTime,
  dayHeading,
  dayKey,
  ended,
  selectVisibleTaskSteps,
  TASK_RECENT_STEPS_LIMIT,
  taskElapsedMs,
  taskLine,
  taskLineSaysStatus,
  taskRowTime,
  type ConversationState,
  type TaskStepsSummaryView,
} from '@quokka/client-core';
import type {
  ChatMessage,
  Task,
  TaskResearch,
  TaskResearchSource,
  TaskResearchSourceKind,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretRight, Check, X, XCircle } from '@phosphor-icons/react';
import { onLinkClick, taskPath, type Place } from '../lib/router.ts';
import { duration, relativeTime } from '../lib/time.ts';
import { BackLink } from './ui.tsx';

export {
  BackLink,
  ended,
  selectVisibleTaskSteps,
  TASK_RECENT_STEPS_LIMIT,
  taskLine,
  type TaskStepsSummaryView,
};

const RESEARCH_SOURCE_KIND_KEYS = {
  doc: 'task.p4.sourceKind.doc',
  readme: 'task.p4.sourceKind.readme',
  web: 'task.p4.sourceKind.web',
  file: 'task.p4.sourceKind.file',
} as const satisfies Record<TaskResearchSourceKind, string>;

/** Format one #111 research source's kind, optional note, and partial-read status ("文档 · 快速上手"). */
export function formatResearchSourceMeta(source: TaskResearchSource): string {
  const parts: string[] = [t(RESEARCH_SOURCE_KIND_KEYS[source.kind])];
  const note = source.note?.trim();
  if (note) parts.push(note);
  const partialLabel = t('task.p4.sourceStatusPartial');
  if (source.status === 'partial' && (!note || !note.includes(partialLabel))) {
    parts.push(partialLabel);
  }
  return parts.join(' · ');
}

/**
 * Extract structured research data populated by daemon #111 on `task.research`.
 * Returns undefined when none of plan/findings/sources has entries so empty sections stay hidden.
 */
export function extractTaskResearchData(task: Task): TaskResearch | undefined {
  const research = task.research;
  if (!research) return undefined;
  const hasPlan = Array.isArray(research.plan) && research.plan.length > 0;
  const hasFindings = Array.isArray(research.findings) && research.findings.length > 0;
  const hasSources = Array.isArray(research.sources) && research.sources.length > 0;
  if (!hasPlan && !hasFindings && !hasSources) return undefined;
  return research;
}

/** One in-place Q&A turn asked about a specific task (stored in the main conversation). */
export interface TaskQuestionPair {
  question: ChatMessage;
  answer: string | undefined;
  latest: boolean;
}

/** Extract all user questions marked `about: { kind: 'task', id: taskId }` and their replies. */
export function extractTaskQuestionThreads(
  conversation: ConversationState | undefined,
  taskId: string,
): TaskQuestionPair[] {
  if (!conversation) return [];
  const { messages } = conversation;
  const pairs: TaskQuestionPair[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== 'user' || msg.about?.kind !== 'task' || msg.about.id !== taskId) continue;
    const after = messages.slice(i + 1);
    const nextUserIdx = after.findIndex((m) => m.role === 'user');
    const slice = nextUserIdx < 0 ? after : after.slice(0, nextUserIdx);
    const replies = slice.filter((m) => m.role === 'assistant' && m.text.trim().length > 0);
    pairs.push({
      question: msg,
      answer: replies.at(-1)?.text,
      latest: nextUserIdx < 0,
    });
  }
  return pairs;
}

/** Concise right-column time for desktop task rows (Today redesign §5.5, Tasks.dc.html). */
export function formatTaskRowWhen(task: Task, now: number): { short: string; full: string } {
  const base = taskRowTime(task, now);
  if (!ended(task)) return base;
  const sameDay = dayKey(task.updatedAt) === dayKey(new Date(now).toISOString());
  if (sameDay) {
    return { short: clockTime(task.updatedAt), full: base.full };
  }
  return { short: dayHeading(task.updatedAt, now), full: base.full };
}

/**
 * Concise right-column origin (`codex · acme/web`, `pi`, or `支付 · 6 个仓库 · codex` for a task on
 * several repositories, which names the project rather than any one repository).
 */
export function formatTaskWhere(task: Task): string {
  const repos = task.repositories?.length;
  if (repos)
    return `${
      task.project
        ? t('task.repos.whereProject', { project: task.project, count: repos })
        : t('task.repos.where', { count: repos })
    } · ${task.runtime}`;
  return task.repository ? `${task.runtime} · ${task.repository}` : task.runtime;
}

/** Single-line detail under a task row's title (says each fact once, DESIGN 4). */
export function formatTaskRowDetail(task: Task): string | undefined {
  const raw = taskLine(task);
  const statusLabel = t(`task.status.${task.status}`);
  const line = raw && raw.trim() !== statusLabel ? raw.trim() : undefined;

  if (task.status === 'stopped') {
    if (!line || line === t('task.stopped')) return t('tasks.p4.stoppedBare');
    if (line.includes(t('tasks.p4.stoppedBare')) || line.includes(t('task.status.stopped'))) {
      return line;
    }
    return t('tasks.p4.stoppedSummary', { summary: line });
  }
  if (task.status === 'done' && task.pushState === 'unpushed' && line) {
    if (!line.includes(t('tasks.unpushed'))) {
      return t('tasks.p4.doneUnpushed', { summary: line });
    }
  }
  return line ?? statusLabel;
}

export function StatusMark({
  status,
  phoneScale = false,
}: {
  status: Task['status'];
  /** Larger 20px phone list marks matching PhoneTasks.dc.html on <640px viewports. */
  phoneScale?: boolean;
}) {
  switch (status) {
    case 'running':
      return (
        <span
          aria-hidden
          className={
            'qk-working-ring shrink-0 rounded-full border-accent ' +
            (phoneScale ? 'size-5 border-2 tablet:size-3.5' : 'size-3.5 border-2')
          }
        />
      );
    case 'waiting':
      return (
        <span
          aria-hidden
          className={
            'shrink-0 rounded-full bg-status-needs-you ' +
            (phoneScale ? 'size-3 tablet:size-2.5' : 'size-2.5')
          }
        />
      );
    case 'done':
      return phoneScale ? (
        <>
          <Check aria-hidden size={20} className="shrink-0 text-status-done tablet:hidden" />
          <Check aria-hidden size={16} className="hidden shrink-0 text-status-done tablet:block" />
        </>
      ) : (
        <Check aria-hidden size={16} className="shrink-0 text-status-done" />
      );
    case 'failed':
      return phoneScale ? (
        <>
          <XCircle aria-hidden size={20} className="shrink-0 text-status-failed tablet:hidden" />
          <X aria-hidden size={16} className="hidden shrink-0 text-status-failed tablet:block" />
        </>
      ) : (
        <X aria-hidden size={16} className="shrink-0 text-status-failed" />
      );
    case 'stopped':
      return <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-text-muted" />;
    default:
      return (
        <span
          aria-hidden
          className="qk-working-ring-slow size-2.5 shrink-0 rounded-full border border-text-muted"
        />
      );
  }
}

export function StatusWord({
  status,
  verbose = false,
}: {
  status: Task['status'];
  /** Board-style header wording ("完成了", "没完成", "你停掉了") on Task detail. */
  verbose?: boolean;
}) {
  const label = verbose
    ? status === 'done'
      ? t('task.p4.statusDone')
      : status === 'failed'
        ? t('task.p4.statusFailed')
        : status === 'stopped'
          ? t('task.p4.statusStopped')
          : t(`task.status.${status}`)
    : t(`task.status.${status}`);

  const tone =
    status === 'waiting'
      ? 'font-medium text-status-needs-you'
      : status === 'running'
        ? 'font-medium text-accent'
        : status === 'done'
          ? 'font-medium text-status-done'
          : status === 'failed'
            ? 'font-medium text-status-failed'
            : 'font-medium text-text-secondary';

  return (
    <span className={`inline-flex items-center gap-2 ${tone}`}>
      <StatusMark status={status} />
      {label}
    </span>
  );
}

/**
 * Active turn elapsed time while running; relative ended time + total duration once ended
 * (DESIGN 4: live means visible).
 */
export function TaskTime({
  task,
  now,
  withDuration = false,
}: {
  task: Task;
  now: number;
  withDuration?: boolean;
}) {
  const over = ended(task);
  const stamp = over ? task.updatedAt : (task.startedAt ?? task.createdAt);
  const abs = new Date(stamp).toLocaleString('zh-CN');
  if (over) {
    const endLabel = t('task.endedAt', { when: relativeTime(task.updatedAt, now) });
    const dur =
      withDuration && task.durationMs !== undefined && task.durationMs >= 1000
        ? ` · ${t('task.duration', { time: duration(task.durationMs) })}`
        : '';
    return (
      <time dateTime={task.updatedAt} title={abs}>
        {endLabel}
        {dur}
      </time>
    );
  }
  const elapsed = duration(taskElapsedMs(task, now));
  const multi = (task.turnCount ?? 1) > 1;
  return (
    <time dateTime={stamp} title={abs}>
      {t(multi ? 'task.elapsedTurn' : 'task.elapsed', { time: elapsed })}
    </time>
  );
}

export function TaskRow({
  task,
  now,
  from,
  selected = false,
  hideChevron = false,
  compact = false,
  onSelect,
}: {
  task: Task;
  now: number;
  from?: Place;
  selected?: boolean;
  hideChevron?: boolean;
  /** Compact layout for narrow desktop split sidebars (keeps title wide and stacks metadata). */
  compact?: boolean;
  onSelect?: ((task: Task) => void) | undefined;
}) {
  const statusLabel = t(`task.status.${task.status}`);
  const detail = formatTaskRowDetail(task);
  const detailClass =
    task.status === 'waiting'
      ? `truncate ${compact ? 'text-caption' : 'text-secondary'} text-status-needs-you`
      : task.status === 'failed'
        ? `truncate ${compact ? 'text-caption' : 'text-secondary'} text-status-failed`
        : `truncate ${compact ? 'text-caption' : 'text-secondary'} text-text-secondary`;
  const time = formatTaskRowWhen(task, now);
  const where = formatTaskWhere(task);
  const showSrStatus = !taskLineSaysStatus(task) && detail !== statusLabel;

  return (
    <li>
      <a
        href={taskPath(task.id)}
        aria-current={selected ? 'true' : undefined}
        onClick={(event) => {
          if (
            onSelect &&
            event.button === 0 &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey
          ) {
            event.preventDefault();
            onSelect(task);
            return;
          }
          onLinkClick(taskPath(task.id), from)(event);
        }}
        className={
          (compact
            ? 'group flex min-h-14 items-start gap-3 px-3.5 py-2.5 transition-colors hover:bg-surface-sunken focus-visible:-outline-offset-2 '
            : 'group flex min-h-19 items-center gap-4 px-5 py-3 transition-colors hover:bg-surface-sunken focus-visible:-outline-offset-2 tablet:min-h-16 tablet:pr-4 tablet:pl-5 ') +
          (selected ? 'bg-surface-sunken' : '')
        }
      >
        <span
          className={
            'flex size-5 shrink-0 items-center justify-center ' + (compact ? 'mt-0.5' : '')
          }
        >
          <StatusMark status={task.status} phoneScale={!compact} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span
              className={
                'min-w-0 flex-1 line-clamp-2 font-semibold [overflow-wrap:anywhere] text-text-primary ' +
                (compact ? 'text-secondary' : '')
              }
            >
              {task.title}
            </span>
            <time
              dateTime={ended(task) ? task.updatedAt : (task.startedAt ?? task.createdAt)}
              title={time.full}
              className={
                'shrink-0 text-caption text-text-muted tabular-nums ' +
                (compact ? '' : 'tablet:hidden')
              }
            >
              <span aria-hidden>{time.short}</span>
              <span className="sr-only">{time.full}</span>
            </time>
          </span>
          {showSrStatus && <span className="sr-only">{statusLabel}</span>}
          {detail && (
            <span className={detailClass} title={detail}>
              {detail}
            </span>
          )}
          {compact && (
            <span className="truncate font-mono text-caption text-text-muted" title={where}>
              {where}
            </span>
          )}
        </span>
        {!compact && (
          <span className="hidden shrink-0 flex-col items-end text-caption text-text-muted tabular-nums tablet:flex">
            <time
              dateTime={ended(task) ? task.updatedAt : (task.startedAt ?? task.createdAt)}
              title={time.full}
            >
              <span aria-hidden>{time.short}</span>
              <span className="sr-only">{time.full}</span>
            </time>
            <span className="max-w-52 truncate font-mono" title={where}>
              {where}
            </span>
          </span>
        )}
        {!hideChevron && !compact && (
          <CaretRight
            aria-hidden
            size={16}
            className="hidden shrink-0 text-text-muted tablet:block"
          />
        )}
      </a>
    </li>
  );
}
