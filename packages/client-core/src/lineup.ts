// Several agents on one task (DESIGN 4): who works on it in which order, whose output is whose, and
// whether the task waits for the person to hand it over. Shared by web and mobile.
import type {
  Task,
  TaskAssignment,
  TaskAssignmentState,
  TaskProposal,
  TaskTurn,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { clockTime, dayAndTime, dayKey, duration } from './time.ts';

export interface LineupItem {
  key: string;
  runtime: string;
  state: TaskAssignmentState['state'];
  /** What stands before it: `›` after the agent it follows, `、` after one it works with. */
  separator: string;
  /** For screen readers, because weight and color are not the only signal. */
  label: string;
}

type WithAssignments = Pick<Task, 'assignments'>;
type Parts = readonly Pick<TaskAssignment, 'together'>[];

/** The first of the agents that work at the same time as the one at `idx`. */
function stageStart(parts: Parts, idx: number): number {
  while (idx > 0 && parts[idx]?.together) idx--;
  return idx;
}

/** The last of them. */
function stageEnd(parts: Parts, idx: number): number {
  while (parts[idx + 1]?.together) idx++;
  return idx;
}

/** The rounds a task has had, where agents that started at the same time share one. */
export function taskRounds(task: Pick<Task, 'turnCount' | 'roundCount'>): number {
  return task.roundCount ?? task.turnCount ?? 1;
}

/** True while several agents work at the same time, so nothing can cut in on just one of them. */
export function worksTogether(task: Pick<Task, 'status' | 'closure' | 'assignments'>): boolean {
  if (!['queued', 'running', 'waiting'].includes(task.status) || task.closure) return false;
  const parts = task.assignments ?? [];
  const at = parts.findLastIndex((part) => part.state !== 'pending');
  if (at < 0) return false;
  const stage = parts.slice(stageStart(parts, at), at + 1);
  // The daemon leaves only the last of them current once all are done.
  return (
    stage.length > 1 &&
    (stage.slice(0, -1).some((part) => part.state === 'current') || parts[at]!.state === 'current')
  );
}

/**
 * The agent that hears what the person types: the one that works or was last to work. What is said
 * to several at the same time goes to the agent after them, which builds on all of their work.
 */
export function listeningRuntime(
  task: Pick<Task, 'status' | 'closure' | 'assignments'>,
): string | undefined {
  const parts = task.assignments;
  if (!parts || parts.length < 2) return undefined;
  const at = parts.findLastIndex((part) => part.state !== 'pending');
  const next = parts[at + 1];
  const paused = parts.slice(stageStart(parts, at), at + 1).some((part) => part.pauseAfter);
  return worksTogether(task) && next && !paused ? next.runtime : parts[at]?.runtime;
}

/** The turns that are being worked on, or wait for an approval: several when agents work together. */
export function openTurnNums(
  task: Pick<Task, 'status' | 'closure' | 'assignments'>,
  turns: readonly TaskTurn[],
): Set<number> {
  const last = turns.at(-1);
  if (!last) return new Set();
  if (!worksTogether(task)) return new Set([last.num]);
  const open = task.assignments!.flatMap((part, idx) => {
    const turn = turns.findLast((one) => one.assignment === idx);
    return part.state === 'current' && turn && !turn.finishedAt ? [turn.num] : [];
  });
  return new Set(open.length > 0 ? open : [last.num]);
}

/** The agents of a task, or of a task that has not started yet, in order; undefined for one agent. */
export function taskLineup(task: WithAssignments): LineupItem[] | undefined {
  const parts = task.assignments;
  if (!parts || parts.length < 2) return undefined;
  return parts.map((part, idx) => ({
    key: `${idx}-${part.runtime}`,
    runtime: part.runtime,
    state: part.state,
    separator: idx === 0 ? '' : t(part.together ? 'task.lineup.together' : 'task.lineup.next'),
    label: t(`task.lineup.${part.state}`, { runtime: part.runtime, title: part.title }),
  }));
}

/** The whole lineup in one sentence, for screen readers. */
export function lineupLabel(lineup: readonly LineupItem[]): string {
  return t('task.lineup.label', {
    agents: lineup.map((item) => item.label).join(t('task.lineup.separator')),
  });
}

/** The lineup of a proposal that was just started, until its task arrives. */
export function startedLineup(
  proposal: Pick<TaskProposal, 'runtime' | 'assignments'>,
): Pick<Task, 'runtime' | 'assignments'> {
  const parts = proposal.assignments;
  return {
    runtime: proposal.runtime,
    ...(parts
      ? {
          assignments: parts.map((part, idx) => ({
            ...part,
            state: idx <= stageEnd(parts, 0) ? ('current' as const) : ('pending' as const),
          })),
        }
      : {}),
  };
}

/** Who a waiting handover is between; undefined when the task does not wait for one. */
export function pendingHandover(
  task: Pick<Task, 'status' | 'closure' | 'assignments'>,
): { from: TaskAssignmentState; to: TaskAssignmentState; toRuntimes: string } | undefined {
  if (task.status !== 'waiting' || task.closure?.stage !== 'pending-next') return undefined;
  const next = task.assignments?.findIndex((part) => part.state === 'pending') ?? -1;
  if (next < 1) return undefined;
  const parts = task.assignments!;
  return {
    from: parts[next - 1]!,
    to: parts[next]!,
    toRuntimes: parts
      .slice(next, stageEnd(parts, next) + 1)
      .map((part) => part.runtime)
      .join(t('task.lineup.together')),
  };
}

/** The agent to offer when the current one failed: one the task already has, then any other. */
export function otherRuntime(
  task: Pick<Task, 'runtime' | 'assignments'>,
  available: readonly string[],
): string | undefined {
  const others = available.filter((name) => name !== task.runtime);
  return (
    task.assignments?.map((part) => part.runtime).find((name) => others.includes(name)) ?? others[0]
  );
}

/** True when a turn starts with what Quokka told the agent rather than with words of the person. */
export function isAssignmentPrompt(task: WithAssignments, turn: TaskTurn): boolean {
  if (turn.num <= 1 || turn.assignment === undefined) return false;
  return task.assignments?.[turn.assignment]?.instruction === turn.prompt;
}

export interface AssignmentGroup<T> {
  key: string;
  idx: number;
  turns: T[];
  /** Absent for a task with one agent, which has one group without a caption. */
  part?: TaskAssignmentState;
  /** "codex 实现 · 14:06" */
  caption?: string;
  /** "claude 起草方案 · 用时 4 分钟", once a later agent has started. */
  finished?: string;
  /** False when another agent had to take over this part, so it gets no done mark. */
  completed?: boolean;
}

/**
 * A task's turns by the agent they belong to, so each agent's output is captioned once. A part the
 * person gave to another agent halfway is two groups, because two agents worked on it.
 */
export function assignmentGroups<T extends { turn: TaskTurn }>(
  task: WithAssignments,
  turns: readonly T[],
  now: number,
): AssignmentGroup<T>[] {
  const parts = task.assignments;
  // Keyed like a first part, so nothing on the page starts over when an agent is added to the task.
  if (!parts || parts.length === 0)
    return [{ key: `0-${turns[0]?.turn.num ?? 1}`, idx: 0, turns: [...turns] }];
  const groups: (AssignmentGroup<T> & { runtime?: string | undefined })[] = [];
  for (const entry of turns) {
    const last = groups.at(-1);
    // A turn shown before the daemon answered has no part yet: it belongs to the one before it.
    const idx = entry.turn.assignment ?? last?.idx ?? 0;
    const runtime = entry.turn.runtime ?? (last?.idx === idx ? last.runtime : undefined);
    if (last && last.idx === idx && last.runtime === runtime) last.turns.push(entry);
    else groups.push({ key: `${idx}-${entry.turn.num}`, idx, runtime, turns: [entry] });
  }
  return groups.map(({ runtime: ran, ...group }, position) => {
    const part = parts[group.idx];
    if (!part) return group;
    // The runtime that did the work, which is not the planned one after the person changed it.
    const name = `${ran ?? part.runtime} ${part.title}`;
    const at = group.turns[0]!.turn.at;
    const when =
      dayKey(at) === dayKey(new Date(now).toISOString()) ? clockTime(at) : dayAndTime(at, now);
    const spent = group.turns.reduce((sum, { turn }) => {
      const ms = turn.finishedAt ? Date.parse(turn.finishedAt) - Date.parse(turn.at) : 0;
      return sum + (Number.isFinite(ms) ? Math.max(0, ms) : 0);
    }, 0);
    return {
      ...group,
      part,
      caption: `${name} · ${when}`,
      // Agents that work at the same time stay open until one after them has started.
      ...(group.idx < stageStart(parts, groups.at(-1)!.idx)
        ? {
            completed: !groups.slice(position + 1).some((later) => later.idx === group.idx),
            finished:
              spent >= 1000
                ? `${name} · ${t('task.assignment.took', { time: duration(spent) })}`
                : name,
          }
        : {}),
    };
  });
}

/** Whose steps each turn's are, for a task with several agents: "pi 写测试 · 14:06" by turn. */
export function agentTurnHeadings(
  task: WithAssignments,
  turns: readonly TaskTurn[],
  now: number,
): ReadonlyMap<number, string> | undefined {
  if (!task.assignments || task.assignments.length < 2) return undefined;
  return new Map(
    turns.flatMap((turn) => {
      const caption = assignmentGroups(task, [{ turn }], now)[0]?.caption;
      return caption ? [[turn.num, caption] as const] : [];
    }),
  );
}
