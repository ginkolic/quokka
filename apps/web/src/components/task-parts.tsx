// Task status everywhere uses one vocabulary and one set of marks (DESIGN 4): a working task is a
// ring, a task that needs you a filled needs-you dot, done a check, failed an X, stopped a muted
// dot. Rows follow DESIGN 4 ("a task row says each fact once") and Today redesign §5.5.
import {
  ended,
  selectVisibleTaskSteps,
  TASK_RECENT_STEPS_LIMIT,
  taskElapsedMs,
  taskLine,
  taskRounds,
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
import { Check, X, XCircle } from '@phosphor-icons/react';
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
  const multi = taskRounds(task) > 1;
  return (
    <time dateTime={stamp} title={abs}>
      {t(multi ? 'task.elapsedTurn' : 'task.elapsed', { time: elapsed })}
    </time>
  );
}
