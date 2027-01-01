// Tasks and their records in the ledger. Every change to a task is a `task.updated` event in the
// same transaction, so clients following the event log see each task as it is.
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  validateTaskResultSummary,
  type ChatAttachment,
  type QueuedInstruction,
  type Task,
  type TaskAssignment,
  type TaskAssignmentState,
  type TaskClosure,
  type TaskOrigin,
  type TaskOutputImage,
  type TaskRepository,
  type TaskResearch,
  type TaskResultSummary,
  type TaskStatus,
  type TaskStep,
  type TaskStepCategory,
  type TaskTurn,
  type TaskUsageSummary,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { redact } from '../shared/redact.ts';
import { validateTaskClosure } from './closure.ts';
import {
  parseStoredTaskResearch,
  serializeStoredTaskResearch,
  type ObservedSource,
  type StoredTaskResearch,
} from './research.ts';

/** Long tool output in the record is cut to this many characters. */
const DETAIL_MAX = 4000;
/** Interleaved prose/thought segments keep full text up to a generous safety bound. */
const PROSE_DETAIL_MAX = 120_000;

export const ENDED: readonly TaskStatus[] = ['done', 'failed', 'stopped'];

/** True when a task was cut short by an abrupt daemon restart/crash rather than a worker error. */
export function isCrashInterruptedTask(task: {
  status: TaskStatus;
  error?: string | null;
}): boolean {
  return task.status === 'failed' && task.error === t('task.interrupted');
}

interface Row {
  id: string;
  title: string;
  goal: string;
  status: TaskStatus;
  runtime: string;
  model: string | null;
  thinking: string | null;
  repository: string;
  repo_name: string | null;
  base: string | null;
  workspace: string | null;
  branch: string | null;
  base_commit: string | null;
  current_step: string | null;
  summary: string | null;
  result_summary: string | null;
  error: string | null;
  intent: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  duration_ms: number;
  session_id: string | null;
  session_kept: number;
  session_resume_failed: number;
  push_state: NonNullable<Task['pushState']> | null;
  unpushed_commits: number | null;
  pr_url: string | null;
  workspace_state: NonNullable<Task['workspaceState']> | null;
  origin: string | null;
  closure: string | null;
  project: string | null;
  /** The part a task with several agents is on; null for any other task. */
  assignment: number | null;
  report_back: NonNullable<Task['reportBack']> | null;
  output_images: string | null;
}

/** How many agents one task can be handed between. */
export const ASSIGNMENTS_MAX = 5;
/** A part is named in a few words, so a lineup stays readable. */
export const ASSIGNMENT_TITLE_MAX = 24;
export const ASSIGNMENT_INSTRUCTION_MAX = 600;
export const ASSIGNMENT_FOCUS_PATHS_MAX = 8;
export const ASSIGNMENT_FOCUS_PATH_MAX = 200;
export const ASSIGNMENT_CONSTRAINTS_MAX = 4;
export const ASSIGNMENT_CONSTRAINT_MAX = 120;

export interface CommitFactRecord {
  assignmentIdx: number;
  slug: string;
  runtime: string;
  model?: string;
  isolation: 'shared' | 'copy';
  factsJson: string;
  patchPath?: string;
  outputDir?: string;
  touchedFiles: string[];
  createdAt: number;
}

export interface InstructionRecord {
  text: string;
  turn?: number;
  handover: boolean;
}

interface AssignmentRow {
  task_id: string;
  idx: number;
  title: string;
  instruction: string;
  runtime: string;
  model: string | null;
  thinking: string | null;
  pause_after: number;
  together: number;
  /** Only kept for parts that run at the same time as others. */
  finished: number;
  isolation?: string | null;
  meta_json?: string | null;
}

function parseAssignmentMeta(raw: string | null | undefined): {
  focusPaths?: string[];
  constraints?: string[];
} {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const strList = (value: unknown) =>
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
    const focusPaths = strList(parsed['focusPaths']);
    const constraints = strList(parsed['constraints']);
    return {
      ...(focusPaths.length > 0 ? { focusPaths } : {}),
      ...(constraints.length > 0 ? { constraints } : {}),
    };
  } catch {
    return {};
  }
}

function encodeAssignmentMeta(
  part: Pick<TaskAssignment, 'focusPaths' | 'constraints'>,
): string | null {
  const focusPaths = (part.focusPaths ?? []).map((p) => p.trim()).filter(Boolean);
  const constraints = (part.constraints ?? []).map((c) => c.trim()).filter(Boolean);
  if (focusPaths.length === 0 && constraints.length === 0) return null;
  return JSON.stringify({
    ...(focusPaths.length > 0 ? { focusPaths } : {}),
    ...(constraints.length > 0 ? { constraints } : {}),
  });
}

const toAssignment = (row: AssignmentRow): TaskAssignment => {
  const meta = parseAssignmentMeta(row.meta_json);
  const isolation =
    row.isolation === 'copy' || row.isolation === 'shared' ? row.isolation : undefined;
  return {
    title: row.title,
    instruction: row.instruction,
    runtime: row.runtime,
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.thinking === null ? {} : { thinking: row.thinking }),
    ...(row.pause_after ? { pauseAfter: true } : {}),
    ...(row.together ? { together: true } : {}),
    ...(isolation ? { isolation } : {}),
    ...(meta.focusPaths ? { focusPaths: meta.focusPaths } : {}),
    ...(meta.constraints ? { constraints: meta.constraints } : {}),
  };
};

const toStored = (row: AssignmentRow): StoredAssignment => ({
  ...toAssignment(row),
  ...(row.finished ? { finished: true } : {}),
});

/**
 * SQL for whether turn `t` started together with the one before it, as a part that runs at the same
 * time. Those turns are one round to the user.
 */
export const sameRoundSql = (t: string): string => `EXISTS (
  SELECT 1 FROM task_turn prev
  WHERE prev.task_id = ${t}.task_id AND prev.num = ${t}.num - 1 AND prev.assignment < ${t}.assignment
    AND NOT EXISTS (
      SELECT 1 FROM task_assignment part
      WHERE part.task_id = ${t}.task_id AND part.together = 0
        AND part.idx > prev.assignment AND part.idx <= ${t}.assignment
    )
)`;

/** The first and last part of the stage `idx` is in: parts that run at the same time. */
export function stageAround(
  parts: readonly Pick<TaskAssignment, 'together'>[],
  idx: number,
): { start: number; end: number } {
  let start = idx;
  while (start > 0 && parts[start]!.together) start--;
  let end = idx;
  while (parts[end + 1]?.together) end++;
  return { start, end };
}

/**
 * Where each part is, from the part the task is on. While several agents work at the same time, the
 * task is on the last of them: it hears what the user says once they are all done.
 */
function assignmentStates(
  assignments: readonly StoredAssignment[],
  current: number,
  status: TaskStatus,
): TaskAssignmentState[] {
  const { start, end } = stageAround(assignments, current);
  const allDone = assignments.slice(start, end + 1).every((part) => part.finished);
  return assignments.map(({ finished, ...assignment }, idx) => ({
    ...assignment,
    state:
      idx > current
        ? 'pending'
        : idx < start || status === 'done' || (finished && !(allDone && idx === current))
          ? 'done'
          : 'current',
  }));
}

type StoredAssignment = TaskAssignment & { finished?: boolean };

/** The part a task is on, the ones running with it, and what comes after, for several agents. */
export function assignmentAt(task: TaskRecord):
  | {
      idx: number;
      current: TaskAssignmentState;
      /** The part the task is on and those that run at the same time, in order. */
      stage: TaskAssignmentState[];
      /** The parts that start next, at the same time. */
      next?: [TaskAssignmentState, ...TaskAssignmentState[]];
    }
  | undefined {
  const parts = task.assignments;
  if (!parts || parts.length === 0) return undefined;
  const pending = parts.findIndex((part) => part.state === 'pending');
  const idx = (pending < 0 ? parts.length : pending) - 1;
  const { start } = stageAround(parts, idx);
  const next = pending < 0 ? [] : parts.slice(pending, stageAround(parts, pending).end + 1);
  return {
    idx,
    current: parts[idx]!,
    stage: parts.slice(start, idx + 1),
    ...(next.length > 0 ? { next: next as [TaskAssignmentState, ...TaskAssignmentState[]] } : {}),
  };
}

/** True while a task waits for the user to hand one agent's result to the next. */
export const awaitsHandover = (task: TaskRecord): boolean =>
  task.status === 'waiting' &&
  task.closure?.stage === 'pending-next' &&
  assignmentAt(task)?.next !== undefined;

interface RepoRow {
  task_id: string;
  idx: number;
  name: string;
  source: TaskRepository['source'];
  repository: string;
  dir: string;
  access: TaskRepository['access'];
  base: string | null;
  branch: string | null;
  base_commit: string | null;
  push_state: NonNullable<TaskRepository['pushState']> | null;
  unpushed_commits: number | null;
  pushed_commit: string | null;
}

/** One repository of a task on several repositories, with what only the daemon needs. */
export interface TaskRepoRecord extends TaskRepository {
  idx: number;
  /** Daemon path of the checkout the worktree comes from (empty until it is cloned). */
  repositoryPath: string;
  /** The repository's folder under the task's folder. */
  dir: string;
  base?: string;
  baseCommit?: string;
  /** The commit last pushed from this repository, so a retry skips it. */
  pushedCommit?: string;
}

function toRepo(row: RepoRow): TaskRepoRecord {
  return {
    idx: row.idx,
    name: row.name,
    source: row.source,
    access: row.access,
    repositoryPath: row.repository,
    dir: row.dir,
    ...(row.base === null ? {} : { base: row.base }),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.base_commit === null ? {} : { baseCommit: row.base_commit }),
    ...(row.push_state === null ? {} : { pushState: row.push_state }),
    ...(row.unpushed_commits === null ? {} : { unpushedCommits: row.unpushed_commits }),
    ...(row.pushed_commit === null ? {} : { pushedCommit: row.pushed_commit }),
  };
}

const publicRepo = ({
  idx: _i,
  repositoryPath: _rp,
  dir,
  base: _b,
  baseCommit: _c,
  pushedCommit: _p,
  ...repo
}: TaskRepoRecord): TaskRepository => ({ ...repo, folder: dir });

/** A task with what only the daemon needs: where its workspace is and where it started. */
export interface TaskRecord extends Task {
  /** Daemon-internal git repository path (empty for standalone tasks). */
  repositoryPath: string;
  /** Human-readable repository name such as `owner/name`. */
  repoName?: string;
  base?: string;
  workspace?: string;
  baseCommit?: string;
  /** What the user asked for, separate from external context such as CI logs. */
  intent?: string;
  /** Saved ACP session id from the latest turn, for session/load resume. */
  sessionId?: string;
  /** For a task on several repositories, each one; absent otherwise. */
  repos?: TaskRepoRecord[];
}

/** True for a task on several repositories. */
export const isMultiRepo = (task: TaskRecord): task is TaskRecord & { repos: TaskRepoRecord[] } =>
  (task.repos?.length ?? 0) > 0;

const iso = (ms: number) => new Date(ms).toISOString();
const cut = (text: string, max = DETAIL_MAX) =>
  text.length > max ? `${text.slice(0, max)}\n…` : text;

function displayRepo(repoName: string | null, repositoryPath: string): string | undefined {
  if (repoName) return repoName;
  if (!repositoryPath) return undefined;
  // Never leak full internal filesystem paths to clients (DESIGN 1.6).
  if (/^[\w.-]+\/[\w.-]+$/.test(repositoryPath)) return repositoryPath;
  return basename(repositoryPath.replace(/[\\/]+$/, '')) || undefined;
}

function parseStoredResultSummary(raw: string | null): TaskResultSummary | undefined {
  if (!raw) return undefined;
  try {
    return validateTaskResultSummary(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function parseStoredClosure(raw: string | null | undefined): TaskClosure | undefined {
  if (!raw) return undefined;
  try {
    return validateTaskClosure(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function parseJsonArray<T>(raw: string | null | undefined): T[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as T[]) : undefined;
  } catch {
    return undefined;
  }
}

function toRecord(
  row: Row,
  extra: {
    turnCount: number;
    roundCount: number;
    queued: QueuedInstruction[];
    research?: TaskResearch;
    usage?: TaskUsageSummary;
    repos?: TaskRepoRecord[];
    assignments?: StoredAssignment[];
  },
): TaskRecord {
  const origin = row.origin ? (JSON.parse(row.origin) as TaskOrigin) : undefined;
  const resultSummary = parseStoredResultSummary(row.result_summary);
  const closure = parseStoredClosure(row.closure);
  const outputImages =
    row.workspace_state === 'cleaned'
      ? undefined
      : parseJsonArray<TaskOutputImage>(row.output_images);
  const repoDisplay = displayRepo(row.repo_name, row.repository);
  const canRunAgain = Boolean(row.workspace || (row.repository && row.base_commit));
  const canResume =
    (row.status === 'stopped' || isCrashInterruptedTask(row)) &&
    Boolean(row.workspace) &&
    row.workspace_state !== 'cleaned';
  return {
    id: row.id,
    title: row.title,
    goal: row.goal,
    status: row.status,
    runtime: row.runtime,
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.thinking === null ? {} : { thinking: row.thinking }),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.started_at === null ? {} : { startedAt: iso(row.started_at) }),
    ...(row.duration_ms > 0 ? { durationMs: row.duration_ms } : {}),
    repositoryPath: row.repository,
    ...(repoDisplay === undefined ? {} : { repository: repoDisplay }),
    ...(row.repo_name === null ? {} : { repoName: row.repo_name }),
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(resultSummary ? { resultSummary } : {}),
    ...(row.current_step === null ? {} : { currentStep: row.current_step }),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.base === null ? {} : { base: row.base }),
    ...(row.workspace === null ? {} : { workspace: row.workspace }),
    ...(row.base_commit === null ? {} : { baseCommit: row.base_commit }),
    ...(row.intent === null ? {} : { intent: row.intent }),
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(extra.turnCount > 0 ? { turnCount: extra.turnCount } : {}),
    ...(extra.roundCount !== extra.turnCount ? { roundCount: extra.roundCount } : {}),
    ...(row.session_kept ? { sessionKept: true } : {}),
    ...(row.session_resume_failed ? { sessionResumeFailed: true } : {}),
    ...(row.push_state === null ? {} : { pushState: row.push_state }),
    ...(row.unpushed_commits === null ? {} : { unpushedCommits: row.unpushed_commits }),
    ...(row.pr_url === null ? {} : { prUrl: row.pr_url }),
    ...(row.workspace_state === null ? {} : { workspaceState: row.workspace_state }),
    canRunAgain,
    canResume,
    ...(origin ? { origin } : {}),
    ...(extra.assignments && extra.assignments.length > 0
      ? { assignments: assignmentStates(extra.assignments, row.assignment ?? 0, row.status) }
      : {}),
    ...(extra.queued.length > 0 ? { queued: extra.queued } : {}),
    ...(extra.research ? { research: extra.research } : {}),
    ...(extra.usage ? { usage: extra.usage } : {}),
    ...(closure ? { closure } : {}),
    ...(row.project ? { project: row.project } : {}),
    ...(extra.repos && extra.repos.length > 0 ? { repos: extra.repos } : {}),
    ...(row.report_back === 'synthesize' ? { reportBack: 'synthesize' } : {}),
    ...(outputImages ? { outputImages } : {}),
  };
}

/** What clients see: without the daemon's own paths or session tokens. */
export function publicTask({
  repositoryPath: _rp,
  repoName: _rn,
  base: _b,
  workspace: _w,
  baseCommit: _c,
  intent: _i,
  sessionId: _s,
  repos,
  ...task
}: TaskRecord): Task {
  return repos && repos.length > 0 ? { ...task, repositories: repos.map(publicRepo) } : task;
}

export interface TaskChange {
  title?: string;
  goal?: string;
  runtime?: string;
  model?: string | null;
  thinking?: string | null;
  repository?: string;
  repoName?: string;
  base?: string;
  status?: TaskStatus;
  currentStep?: string | null;
  /** null clears it, as when a task runs again. */
  summary?: string | null;
  /** Structured concise outcome summary for compact cards; null clears it. */
  resultSummary?: TaskResultSummary | null;
  error?: string | null;
  intent?: string;
  workspace?: string;
  branch?: string;
  baseCommit?: string;
  startedAt?: number | null;
  durationMs?: number;
  sessionId?: string | null;
  sessionKept?: boolean;
  sessionResumeFailed?: boolean;
  pushState?: NonNullable<Task['pushState']> | null;
  unpushedCommits?: number | null;
  prUrl?: string | null;
  workspaceState?: NonNullable<Task['workspaceState']> | null;
  origin?: TaskOrigin | null;
  /** Universal post-turn closure and dynamic next actions; null clears it. */
  closure?: TaskClosure | null;
  /** Verified raster output images surfaced on the task card; null clears it. */
  outputImages?: TaskOutputImage[] | null;
}

export class TaskStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  create(
    input: {
      title: string;
      goal: string;
      runtime: string;
      model?: string;
      thinking?: string;
      repository: string;
      repoName?: string;
      base?: string;
      branch?: string;
      intent?: string;
      origin?: TaskOrigin;
      project?: string;
      repos?: {
        name: string;
        source: TaskRepository['source'];
        access: TaskRepository['access'];
        repository?: string;
        base?: string;
      }[];
      assignments?: StoredAssignment[];
      reportBack?: Task['reportBack'];
    },
    now = Date.now(),
  ): TaskRecord {
    const id = randomUUID();
    return this.ledger.atomic(() => {
      this.ledger.db
        .prepare(
          `INSERT INTO task
             (id, title, goal, status, runtime, model, thinking, repository, repo_name, base, branch, intent, origin,
              project, assignment, report_back, created_at, updated_at, started_at, duration_ms)
           VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          id,
          input.title,
          input.goal,
          input.runtime,
          input.model ?? null,
          input.thinking ?? null,
          input.repository,
          input.repoName ?? null,
          input.base ?? null,
          input.branch ?? null,
          input.intent ?? null,
          input.origin ? JSON.stringify(input.origin) : null,
          input.project ?? null,
          input.assignments && input.assignments.length > 0
            ? stageAround(input.assignments, 0).end
            : null,
          input.reportBack === 'synthesize' ? 'synthesize' : null,
          now,
          now,
          now,
        );
      this.insertAssignments(id, input.assignments ?? [], 0);
      const dirs = repoDirs((input.repos ?? []).map((r) => r.name));
      (input.repos ?? []).forEach((repo, idx) => {
        this.ledger.db
          .prepare(
            `INSERT INTO task_repo (task_id, idx, name, source, repository, dir, access, base)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            idx,
            repo.name,
            repo.source,
            repo.repository ?? '',
            dirs[idx]!,
            repo.access,
            repo.base ?? null,
          );
      });
      const record = this.announce(id, now);
      this.indexTask(record, now);
      return record;
    });
  }

  get(id: string): TaskRecord | undefined {
    const row = this.ledger.db.prepare('SELECT * FROM task WHERE id = ?').get(id) as
      Row | undefined;
    if (!row) return undefined;
    const research = this.storedResearch(id)?.research;
    const usage = this.ledger.usage.forTask(id);
    return toRecord(row, {
      turnCount: this.turnCount(id),
      roundCount: this.roundCount(id),
      repos: this.repos(id),
      assignments: this.assignments(id),
      queued: this.queued(id),
      ...(research ? { research } : {}),
      ...(usage ? { usage } : {}),
    });
  }

  /** Hydrate a batch of task rows in O(1) SQL queries instead of 3N+2 N+1 queries. */
  private hydrateRows(rows: Row[], includeUsage: boolean): TaskRecord[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');

    const turnCounts = new Map<string, { turns: number; rounds: number }>();
    for (const r of this.ledger.db
      .prepare(
        `SELECT task_id, COUNT(*) AS n, SUM(NOT ${sameRoundSql('tt')}) AS rounds
         FROM task_turn tt WHERE task_id IN (${placeholders}) GROUP BY task_id`,
      )
      .all(...ids) as unknown as { task_id: string; n: number; rounds: number }[]) {
      turnCounts.set(r.task_id, { turns: Number(r.n), rounds: Number(r.rounds) });
    }

    const reposByTask = new Map<string, TaskRepoRecord[]>();
    for (const r of this.ledger.db
      .prepare(`SELECT * FROM task_repo WHERE task_id IN (${placeholders}) ORDER BY task_id, idx`)
      .all(...ids) as unknown as (RepoRow & { task_id: string })[]) {
      const list = reposByTask.get(r.task_id) ?? [];
      list.push(toRepo(r));
      reposByTask.set(r.task_id, list);
    }

    const assignmentsByTask = new Map<string, StoredAssignment[]>();
    for (const r of this.ledger.db
      .prepare(
        `SELECT * FROM task_assignment WHERE task_id IN (${placeholders}) ORDER BY task_id, idx`,
      )
      .all(...ids) as unknown as AssignmentRow[]) {
      const list = assignmentsByTask.get(r.task_id) ?? [];
      list.push(toStored(r));
      assignmentsByTask.set(r.task_id, list);
    }

    const queuedByTask = new Map<string, QueuedInstruction[]>();
    for (const r of this.ledger.db
      .prepare(
        `SELECT id, task_id, at, text, attachments FROM task_queue WHERE task_id IN (${placeholders}) ORDER BY task_id, at, id`,
      )
      .all(...ids) as unknown as {
      id: string;
      task_id: string;
      at: number;
      text: string;
      attachments: string | null;
    }[]) {
      const list = queuedByTask.get(r.task_id) ?? [];
      const attachments = parseJsonArray<ChatAttachment>(r.attachments);
      list.push({
        id: r.id,
        text: r.text,
        at: iso(r.at),
        ...(attachments ? { attachments } : {}),
      });
      queuedByTask.set(r.task_id, list);
    }

    const researchByTask = new Map<string, TaskResearch>();
    for (const r of this.ledger.db
      .prepare(`SELECT task_id, data FROM task_research WHERE task_id IN (${placeholders})`)
      .all(...ids) as unknown as { task_id: string; data: string }[]) {
      const parsed = parseStoredTaskResearch(r.data);
      if (parsed) researchByTask.set(r.task_id, parsed.research);
    }

    const usageByTask = includeUsage ? this.ledger.usage.forAllTasks(ids) : undefined;

    return rows.map((row) => {
      const research = researchByTask.get(row.id);
      const usage = usageByTask?.get(row.id);
      return toRecord(row, {
        turnCount: turnCounts.get(row.id)?.turns ?? 0,
        roundCount: turnCounts.get(row.id)?.rounds ?? 0,
        repos: reposByTask.get(row.id) ?? [],
        assignments: assignmentsByTask.get(row.id) ?? [],
        queued: queuedByTask.get(row.id) ?? [],
        ...(research ? { research } : {}),
        ...(usage ? { usage } : {}),
      });
    });
  }

  /** Newest first. */
  list(limit = 200): TaskRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM task ORDER BY created_at DESC, id LIMIT ?')
      .all(limit) as unknown as Row[];
    return this.hydrateRows(rows, true);
  }

  /** Each agent's part of a task, in order; empty for a task with one agent. */
  private assignments(taskId: string): StoredAssignment[] {
    return (
      this.ledger.db
        .prepare('SELECT * FROM task_assignment WHERE task_id = ? ORDER BY idx')
        .all(taskId) as unknown as AssignmentRow[]
    ).map(toStored);
  }

  private insertAssignments(id: string, parts: readonly TaskAssignment[], from: number): void {
    parts.forEach((part, offset) => {
      this.ledger.db
        .prepare(
          `INSERT INTO task_assignment
             (task_id, idx, title, instruction, runtime, model, thinking, pause_after, together, isolation, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          from + offset,
          part.title,
          part.instruction,
          part.runtime,
          part.model ?? null,
          part.thinking ?? null,
          part.pauseAfter ? 1 : 0,
          part.together ? 1 : 0,
          part.isolation ?? null,
          encodeAssignmentMeta(part),
        );
    });
  }

  /**
   * Add parts after the last one a task has. A task with one agent becomes a task with several:
   * everything done so far is its first part. `pauseBefore` makes the task wait for the user before
   * the first added part. With `next` they go before the parts still waiting instead, after `next`
   * parts that were put there the same way.
   */
  addAssignments(
    id: string,
    parts: readonly TaskAssignment[],
    options: { pauseBefore?: boolean; next?: number } = {},
    now = Date.now(),
  ): TaskRecord {
    return this.ledger.atomic(() => {
      const task = this.get(id)!;
      const { db } = this.ledger;
      if (!task.assignments) {
        this.insertAssignments(
          id,
          [
            {
              title:
                task.title.length > ASSIGNMENT_TITLE_MAX
                  ? `${task.title.slice(0, ASSIGNMENT_TITLE_MAX)}…`
                  : task.title,
              instruction: task.goal,
              runtime: task.runtime,
              ...(task.model ? { model: task.model } : {}),
              ...(task.thinking ? { thinking: task.thinking } : {}),
            },
          ],
          0,
        );
        db.prepare('UPDATE task SET assignment = 0 WHERE id = ?').run(id);
        db.prepare('UPDATE task_turn SET assignment = 0 WHERE task_id = ?').run(id);
      }
      const count = task.assignments?.length ?? 1;
      if (options.pauseBefore)
        db.prepare('UPDATE task_assignment SET pause_after = 1 WHERE task_id = ? AND idx = ?').run(
          id,
          count - 1,
        );
      const at =
        options.next === undefined
          ? count
          : Math.min(count, (assignmentAt(task)?.idx ?? 0) + 1 + options.next);
      // None of these has started, so no turn points at them. Last first, so no two share a place.
      const move = db.prepare('UPDATE task_assignment SET idx = ? WHERE task_id = ? AND idx = ?');
      for (let idx = count - 1; idx >= at; idx--) move.run(idx + parts.length, id, idx);
      this.insertAssignments(id, parts, at);
      db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now, id);
      return this.announce(id, now);
    });
  }

  /**
   * Move a task on to its next part, or to the parts that run at the same time: those agents, each
   * with its own new session. Undefined when there is no next part.
   */
  startNextAssignment(id: string, now = Date.now()): TaskRecord | undefined {
    return this.ledger.atomic(() => {
      const at = assignmentAt(this.get(id)!);
      if (!at?.next) return undefined;
      const last = at.next.at(-1)!;
      this.ledger.db
        .prepare('UPDATE task SET assignment = ? WHERE id = ?')
        .run(at.idx + at.next.length, id);
      return this.update(
        id,
        {
          runtime: last.runtime,
          model: last.model ?? null,
          thinking: last.thinking ?? null,
          sessionId: null,
          sessionKept: false,
          sessionResumeFailed: false,
        },
        now,
      );
    });
  }

  /** Let another runtime carry on with the part a task is on, in a new session. */
  changeRuntime(
    id: string,
    to: { runtime: string; model?: string; thinking?: string },
    now = Date.now(),
  ): TaskRecord {
    return this.ledger.atomic(() => {
      const at = assignmentAt(this.get(id)!);
      // Of several that worked at the same time, the one that did not get its part done.
      const idx = this.unfinishedTogether(id)[0]?.idx ?? at?.idx;
      if (idx !== undefined)
        this.ledger.db
          .prepare(
            `UPDATE task_assignment SET runtime = ?, model = ?, thinking = ?
             WHERE task_id = ? AND idx = ?`,
          )
          .run(to.runtime, to.model ?? null, to.thinking ?? null, id, idx);
      return this.update(
        id,
        {
          runtime: to.runtime,
          model: to.model ?? null,
          thinking: to.thinking ?? null,
          sessionId: null,
          sessionKept: false,
          sessionResumeFailed: false,
        },
        now,
      );
    });
  }

  /**
   * Of the parts that run at the same time now, those that still have to be done, with their place.
   * Empty when one agent works alone.
   */
  unfinishedTogether(id: string): (TaskAssignment & { idx: number })[] {
    const parts = this.assignments(id);
    const { assignment: at } = this.ledger.db
      .prepare('SELECT assignment FROM task WHERE id = ?')
      .get(id) as { assignment: number | null };
    if (at === null || parts.length === 0) return [];
    const { start } = stageAround(parts, at);
    if (start === at) return [];
    return parts.flatMap(({ finished, ...part }, idx) =>
      idx >= start && idx <= at && !finished ? [{ ...part, idx }] : [],
    );
  }

  /** One of the agents that work at the same time has done its part. */
  finishTogether(id: string, idx: number, now = Date.now()): void {
    this.ledger.atomic(() => {
      this.ledger.db
        .prepare('UPDATE task_assignment SET finished = 1 WHERE task_id = ? AND idx = ?')
        .run(id, idx);
      // Clients read a task's turns again when it changed, and this one now has its reply.
      this.ledger.db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now, id);
      this.announce(id, now);
    });
  }

  /** The user ended the task here, so the parts that never started are not part of it any more. */
  dropPendingAssignments(id: string): void {
    this.ledger.db
      .prepare(
        `DELETE FROM task_assignment
         WHERE task_id = ? AND idx > (SELECT assignment FROM task WHERE id = ?)`,
      )
      .run(id, id);
  }

  /** The repositories of a task on several repositories, in order; empty for any other task. */
  repos(taskId: string): TaskRepoRecord[] {
    return (
      this.ledger.db
        .prepare('SELECT * FROM task_repo WHERE task_id = ? ORDER BY idx')
        .all(taskId) as unknown as RepoRow[]
    ).map(toRepo);
  }

  /** Change one repository of a task on several repositories, and tell clients. */
  updateRepo(
    taskId: string,
    idx: number,
    change: {
      repositoryPath?: string;
      base?: string;
      branch?: string;
      baseCommit?: string;
      pushState?: NonNullable<TaskRepository['pushState']> | null;
      unpushedCommits?: number | null;
      pushedCommit?: string;
    },
    now = Date.now(),
  ): TaskRecord {
    const columns: [string, string | number | null][] = [];
    if (change.repositoryPath !== undefined) columns.push(['repository', change.repositoryPath]);
    if (change.base !== undefined) columns.push(['base', change.base]);
    if (change.branch !== undefined) columns.push(['branch', change.branch]);
    if (change.baseCommit !== undefined) columns.push(['base_commit', change.baseCommit]);
    if (change.pushState !== undefined) columns.push(['push_state', change.pushState]);
    if (change.unpushedCommits !== undefined)
      columns.push(['unpushed_commits', change.unpushedCommits]);
    if (change.pushedCommit !== undefined) columns.push(['pushed_commit', change.pushedCommit]);
    return this.ledger.atomic(() => {
      if (columns.length > 0)
        this.ledger.db
          .prepare(
            `UPDATE task_repo SET ${columns.map(([c]) => `${c} = ?`).join(', ')} WHERE task_id = ? AND idx = ?`,
          )
          .run(...columns.map(([, v]) => v), taskId, idx);
      this.ledger.db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now, taskId);
      return this.announce(taskId, now);
    });
  }

  /** The push fingerprint recorded when the task's workspace was made, if any. */
  pushPin(taskId: string, repo = ''): string | undefined {
    const row = this.ledger.db
      .prepare('SELECT fingerprint FROM task_push_pin WHERE task_id = ? AND repo = ?')
      .get(taskId, repo) as { fingerprint: string } | undefined;
    return row?.fingerprint;
  }

  /** Record the push fingerprint once; a later call keeps the first one. */
  pinPush(taskId: string, fingerprint: string, repo = '', now = Date.now()): void {
    this.ledger.db
      .prepare(
        `INSERT INTO task_push_pin (task_id, repo, fingerprint, recorded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (task_id, repo) DO NOTHING`,
      )
      .run(taskId, repo, fingerprint, now);
  }

  /** Read persisted research snapshot + observed source metadata for a task. */
  storedResearch(taskId: string): StoredTaskResearch | undefined {
    const row = this.ledger.db
      .prepare('SELECT data FROM task_research WHERE task_id = ?')
      .get(taskId) as { data: string } | undefined;
    return parseStoredTaskResearch(row?.data);
  }

  /** Persist updated research state for a task and push `task.updated`. */
  setResearch(
    taskId: string,
    research: TaskResearch | undefined,
    observed: readonly ObservedSource[],
    hasNativePlan: boolean,
    now = Date.now(),
  ): TaskRecord {
    return this.ledger.atomic(() => {
      if (research) {
        const data = serializeStoredTaskResearch(research, observed, hasNativePlan);
        const updatedAt = research.updatedAt || iso(now);
        this.ledger.db
          .prepare(
            `INSERT INTO task_research (task_id, data, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT (task_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
          )
          .run(taskId, data, updatedAt);
      } else {
        this.ledger.db.prepare('DELETE FROM task_research WHERE task_id = ?').run(taskId);
      }
      this.ledger.db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now, taskId);
      return this.announce(taskId, now);
    });
  }

  private allResearch(): Map<string, TaskResearch> {
    const rows = this.ledger.db
      .prepare('SELECT task_id, data FROM task_research')
      .all() as unknown as { task_id: string; data: string }[];
    const out = new Map<string, TaskResearch>();
    for (const row of rows) {
      const parsed = parseStoredTaskResearch(row.data);
      if (parsed) {
        out.set(row.task_id, parsed.research);
      }
    }
    return out;
  }

  update(id: string, change: TaskChange, now = Date.now()): TaskRecord {
    const columns: [string, string | number | null][] = [];
    if (change.goal !== undefined) columns.push(['goal', change.goal]);
    if (change.runtime !== undefined) columns.push(['runtime', change.runtime]);
    if (change.model !== undefined) columns.push(['model', change.model]);
    if (change.thinking !== undefined) columns.push(['thinking', change.thinking]);
    if (change.repository !== undefined) columns.push(['repository', change.repository]);
    if (change.repoName !== undefined) columns.push(['repo_name', change.repoName]);
    if (change.base !== undefined) columns.push(['base', change.base]);
    if (change.status !== undefined) columns.push(['status', change.status]);
    if (change.currentStep !== undefined) columns.push(['current_step', change.currentStep]);
    if (change.summary !== undefined) columns.push(['summary', change.summary]);
    if (change.resultSummary !== undefined) {
      const validated = change.resultSummary
        ? validateTaskResultSummary(change.resultSummary)
        : undefined;
      columns.push(['result_summary', validated ? JSON.stringify(validated) : null]);
    }
    if (change.error !== undefined) columns.push(['error', change.error]);
    if (change.workspace !== undefined) columns.push(['workspace', change.workspace]);
    if (change.branch !== undefined) columns.push(['branch', change.branch]);
    if (change.baseCommit !== undefined) columns.push(['base_commit', change.baseCommit]);
    if (change.title !== undefined) columns.push(['title', change.title]);
    if (change.intent !== undefined) columns.push(['intent', change.intent]);
    if (change.startedAt !== undefined) columns.push(['started_at', change.startedAt]);
    if (change.durationMs !== undefined) columns.push(['duration_ms', change.durationMs]);
    if (change.sessionId !== undefined) columns.push(['session_id', change.sessionId]);
    if (change.sessionKept !== undefined)
      columns.push(['session_kept', change.sessionKept ? 1 : 0]);
    if (change.sessionResumeFailed !== undefined)
      columns.push(['session_resume_failed', change.sessionResumeFailed ? 1 : 0]);
    if (change.pushState !== undefined) columns.push(['push_state', change.pushState]);
    if (change.unpushedCommits !== undefined)
      columns.push(['unpushed_commits', change.unpushedCommits]);
    if (change.prUrl !== undefined) columns.push(['pr_url', change.prUrl]);
    if (change.workspaceState !== undefined)
      columns.push(['workspace_state', change.workspaceState]);
    if (change.origin !== undefined)
      columns.push(['origin', change.origin ? JSON.stringify(change.origin) : null]);
    if (change.closure !== undefined) {
      const validated = change.closure ? validateTaskClosure(change.closure) : undefined;
      columns.push(['closure', validated ? JSON.stringify(validated) : null]);
    }
    if (change.outputImages !== undefined) {
      const images =
        change.outputImages && change.outputImages.length > 0
          ? change.outputImages.slice(0, 8)
          : null;
      columns.push(['output_images', images ? JSON.stringify(images) : null]);
    } else if (change.summary === null) {
      columns.push(['output_images', null]);
    }
    return this.ledger.atomic(() => {
      this.ledger.db
        .prepare(
          `UPDATE task SET ${columns.map(([c]) => `${c} = ?`).join(', ')}${columns.length ? ', ' : ''}updated_at = ? WHERE id = ?`,
        )
        .run(...columns.map(([, v]) => v), now, id);
      const record = this.announce(id, now);
      if (
        change.title !== undefined ||
        change.goal !== undefined ||
        change.repoName !== undefined ||
        change.summary !== undefined ||
        change.error !== undefined ||
        change.prUrl !== undefined
      ) {
        this.indexTask(record, now);
      }
      return record;
    });
  }

  /** Add a step, or update the one with the same external id. Returns the step's id. */
  step(
    taskId: string,
    step: {
      externalId?: string;
      kind: TaskStep['kind'];
      category?: TaskStepCategory;
      title: string;
      status: TaskStep['status'];
      detail?: string;
      turn?: number;
      /** The step named a path outside the workspace (#205); once set it stays set. */
      outsideWorkspace?: boolean;
    },
    now = Date.now(),
  ): number {
    const outside = step.outsideWorkspace ? 1 : 0;
    const maxLen = step.kind === 'text' || step.kind === 'thought' ? PROSE_DETAIL_MAX : DETAIL_MAX;
    const detail = step.detail === undefined ? null : cut(redact(step.detail), maxLen);
    const title = redact(step.title);
    const category = step.category ?? null;
    return this.ledger.atomic(() => {
      let id: number;
      if (step.externalId !== undefined) {
        const existing = this.ledger
          .stmt('SELECT id FROM task_step WHERE task_id = ? AND external_id = ?')
          .get(taskId, step.externalId) as { id: number } | undefined;
        if (existing) {
          this.ledger
            .stmt(
              "UPDATE task_step SET title = COALESCE(NULLIF(?, ''), title), status = ?, detail = COALESCE(?, detail), category = COALESCE(?, category), outside_workspace = MAX(outside_workspace, ?) WHERE id = ?",
            )
            .run(title, step.status, detail, category, outside, existing.id);
          id = existing.id;
          const stored = this.stepById(id);
          if (stored) this.ledger.events.append({ type: 'task.step', step: stored }, now);
          return id;
        }
      }
      const result = this.ledger
        .stmt(
          `INSERT INTO task_step (task_id, external_id, at, kind, category, title, status, detail, turn, outside_workspace)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          step.externalId ?? null,
          now,
          step.kind,
          category,
          title,
          step.status,
          detail,
          step.turn ?? null,
          outside,
        );
      id = Number(result.lastInsertRowid);
      const stored: TaskStep = {
        id,
        taskId,
        at: iso(now),
        kind: step.kind,
        ...(category === null ? {} : { category }),
        title,
        status: step.status,
        ...(detail === null ? {} : { detail }),
        ...(step.turn === undefined ? {} : { turn: step.turn }),
        ...(outside === 1 ? { outsideWorkspace: true } : {}),
      };
      this.ledger.events.append({ type: 'task.step', step: stored }, now);
      return id;
    });
  }

  /** Change what an agent wrote along the way in one turn, where `change` makes a difference. */
  rewriteTexts(
    taskId: string,
    turn: number,
    change: (text: string) => string,
    now = Date.now(),
  ): void {
    this.ledger.atomic(() => {
      const rows = this.ledger
        .stmt(
          "SELECT id, detail FROM task_step WHERE task_id = ? AND turn = ? AND kind = 'text' AND detail IS NOT NULL",
        )
        .all(taskId, turn) as unknown as { id: number; detail: string }[];
      for (const row of rows) {
        const detail = change(row.detail);
        if (detail === row.detail) continue;
        this.ledger.stmt('UPDATE task_step SET detail = ? WHERE id = ?').run(detail, row.id);
        this.ledger.events.append({ type: 'task.step', step: this.stepById(row.id)! }, now);
      }
    });
  }

  private stepById(id: number): TaskStep | undefined {
    const row = this.ledger.stmt('SELECT * FROM task_step WHERE id = ?').get(id) as
      | {
          id: number;
          task_id: string;
          at: number;
          kind: TaskStep['kind'];
          category: TaskStepCategory | null;
          title: string;
          status: TaskStep['status'];
          detail: string | null;
          turn: number | null;
          outside_workspace: number | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      taskId: row.task_id,
      at: iso(row.at),
      kind: row.kind,
      ...(row.category === null ? {} : { category: row.category }),
      title: row.title,
      status: row.status,
      ...(row.detail === null ? {} : { detail: row.detail }),
      ...(row.turn === null ? {} : { turn: row.turn }),
      ...(row.outside_workspace === 1 ? { outsideWorkspace: true } : {}),
    };
  }

  steps(taskId: string, options: { limit?: number; prose?: boolean } = {}): TaskStep[] {
    const { limit = -1, prose = true } = options;
    const rows = this.ledger
      .stmt(
        `SELECT * FROM (
           SELECT * FROM task_step WHERE task_id = ?
             ${prose ? '' : "AND kind NOT IN ('text', 'thought')"}
           ORDER BY id DESC LIMIT ?
         ) ORDER BY id`,
      )
      .all(taskId, limit) as unknown as {
      id: number;
      task_id: string;
      at: number;
      kind: TaskStep['kind'];
      category: TaskStepCategory | null;
      title: string;
      status: TaskStep['status'];
      detail: string | null;
      turn: number | null;
      outside_workspace: number | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      at: iso(row.at),
      kind: row.kind,
      ...(row.category === null ? {} : { category: row.category }),
      title: row.title,
      status: row.status,
      ...(row.detail === null ? {} : { detail: row.detail }),
      ...(row.turn === null ? {} : { turn: row.turn }),
      ...(row.outside_workspace === 1 ? { outsideWorkspace: true } : {}),
    }));
  }

  /** All turns for a task, oldest first. */
  turns(taskId: string): TaskTurn[] {
    const rows = this.ledger.db
      .prepare('SELECT * FROM task_turn WHERE task_id = ? ORDER BY num')
      .all(taskId) as unknown as {
      task_id: string;
      num: number;
      at: number;
      finished_at: number | null;
      prompt: string;
      reply: string | null;
      attachments: string | null;
      output_images: string | null;
      interrupted_prev: number;
      session_fresh: number;
      stopped: number;
      resumed: number;
      runtime: string | null;
      assignment: number | null;
    }[];
    const usageByTurn = this.ledger.usage.forTaskTurns(taskId);
    return rows.map((row) => {
      const usage = usageByTurn.get(row.num);
      const attachments = parseJsonArray<ChatAttachment>(row.attachments);
      const outputImages = parseJsonArray<TaskOutputImage>(row.output_images);
      return {
        num: row.num,
        at: iso(row.at),
        ...(row.finished_at === null ? {} : { finishedAt: iso(row.finished_at) }),
        prompt: row.prompt,
        ...(row.reply === null ? {} : { reply: row.reply }),
        ...(attachments ? { attachments } : {}),
        ...(outputImages ? { outputImages } : {}),
        ...(row.interrupted_prev ? { interruptedPrev: true } : {}),
        ...(row.session_fresh ? { sessionFresh: true } : {}),
        ...(row.stopped ? { stopped: true } : {}),
        ...(row.resumed ? { resumed: true } : {}),
        ...(row.runtime === null ? {} : { runtime: row.runtime }),
        ...(row.assignment === null ? {} : { assignment: row.assignment }),
        ...(usage ? { usage } : {}),
      };
    });
  }

  turnCount(taskId: string): number {
    const row = this.ledger.db
      .prepare('SELECT COUNT(*) AS n FROM task_turn WHERE task_id = ?')
      .get(taskId) as { n: number };
    return row.n;
  }

  /** Turns as the user counts them: agents that started at the same time share one. */
  roundCount(taskId: string): number {
    const row = this.ledger.db
      .prepare(
        `SELECT COUNT(*) AS n FROM task_turn tt WHERE task_id = ? AND NOT ${sameRoundSql('tt')}`,
      )
      .get(taskId) as { n: number };
    return row.n;
  }

  /**
   * Record the start of a new turn (1-based) and return it. It belongs to the runtime and the part
   * the task is on now, so change those first.
   */
  startTurn(
    taskId: string,
    prompt: string,
    options: {
      interruptedPrev?: boolean;
      sessionFresh?: boolean;
      resumed?: boolean;
      attachments?: ChatAttachment[];
      /** One of the parts that run at the same time, by its place; otherwise the one the task is on. */
      part?: number;
    } = {},
    now = Date.now(),
  ): TaskTurn {
    return this.ledger.atomic(() => {
      const row = this.ledger.db
        .prepare('SELECT COALESCE(MAX(num), 0) AS m FROM task_turn WHERE task_id = ?')
        .get(taskId) as { m: number };
      const num = row.m + 1;
      const sessionFresh = num > 1 && options.sessionFresh === true;
      const resumed = options.resumed === true;
      const attachments =
        options.attachments && options.attachments.length > 0 ? options.attachments : undefined;
      this.ledger.db
        .prepare(
          `INSERT INTO task_turn (task_id, num, at, prompt, interrupted_prev, session_fresh, resumed, attachments,
                                  runtime, assignment)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(a.runtime, task.runtime), COALESCE(a.idx, assignment)
           FROM task LEFT JOIN task_assignment a ON a.task_id = task.id AND a.idx = ?
           WHERE id = ?`,
        )
        .run(
          taskId,
          num,
          now,
          prompt,
          options.interruptedPrev ? 1 : 0,
          sessionFresh ? 1 : 0,
          resumed ? 1 : 0,
          attachments ? JSON.stringify(attachments) : null,
          options.part ?? null,
          taskId,
        );
      if (attachments) {
        this.ledger.chat.bindAttachmentsToTask(attachments.map((a) => a.id));
      }
      const record = this.announce(taskId, now);
      this.indexTurn(taskId, num, record.title, prompt, undefined, now);
      return {
        num,
        at: iso(now),
        prompt,
        ...(attachments ? { attachments } : {}),
        ...(options.interruptedPrev ? { interruptedPrev: true } : {}),
        ...(sessionFresh ? { sessionFresh: true } : {}),
        ...(resumed ? { resumed: true } : {}),
      };
    });
  }

  /** Record whether a follow-up turn (`num > 1`) started a fresh worker session. */
  setTurnSessionFresh(taskId: string, num: number, fresh: boolean, now = Date.now()): void {
    if (num <= 1) return;
    this.ledger.atomic(() => {
      const res = this.ledger.db
        .prepare('UPDATE task_turn SET session_fresh = ? WHERE task_id = ? AND num = ?')
        .run(fresh ? 1 : 0, taskId, num);
      if (Number(res.changes) > 0) {
        this.ledger.db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now, taskId);
        this.announce(taskId, now);
      }
    });
  }

  /** Update turn 1's prompt when `prepare` resolves a richer goal (e.g. CI log). */
  updateTurnPrompt(taskId: string, num: number, prompt: string): void {
    this.ledger.atomic(() => {
      this.ledger.db
        .prepare('UPDATE task_turn SET prompt = ? WHERE task_id = ? AND num = ?')
        .run(prompt, taskId, num);
      const task = this.get(taskId);
      const turn = this.ledger.db
        .prepare('SELECT at, finished_at, reply FROM task_turn WHERE task_id = ? AND num = ?')
        .get(taskId, num) as
        { at: number; finished_at: number | null; reply: string | null } | undefined;
      if (task && turn) {
        this.indexTurn(
          taskId,
          num,
          task.title,
          prompt,
          turn.reply ?? undefined,
          turn.finished_at ?? turn.at,
        );
      }
    });
  }

  /** Record a turn's finished reply, optional auto-collected output images, and completion time. */
  finishTurn(
    taskId: string,
    num: number,
    reply: string | undefined,
    now = Date.now(),
    outputImages?: TaskOutputImage[],
    taskImages?: TaskOutputImage[],
  ): void {
    this.ledger.atomic(() => {
      const images = outputImages && outputImages.length > 0 ? outputImages : undefined;
      this.ledger.db
        .prepare(
          'UPDATE task_turn SET reply = ?, finished_at = ?, output_images = ? WHERE task_id = ? AND num = ?',
        )
        .run(reply ?? null, now, images ? JSON.stringify(images) : null, taskId, num);
      const cardCandidates = taskImages ?? images;
      if (cardCandidates && cardCandidates.length > 0) {
        const existingRow = this.ledger.db
          .prepare('SELECT output_images FROM task WHERE id = ?')
          .get(taskId) as { output_images: string | null } | undefined;
        const prev = parseJsonArray<TaskOutputImage>(existingRow?.output_images) ?? [];
        const merged: TaskOutputImage[] = [];
        const seen = new Set<string>();
        for (const item of [...cardCandidates, ...prev]) {
          if (merged.length >= 8) break;
          if (seen.has(item.path)) continue;
          seen.add(item.path);
          merged.push(item);
        }
        this.ledger.db
          .prepare('UPDATE task SET output_images = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(merged), now, taskId);
      }
      const task = this.get(taskId);
      const turn = this.ledger.db
        .prepare('SELECT prompt FROM task_turn WHERE task_id = ? AND num = ?')
        .get(taskId, num) as { prompt: string } | undefined;
      if (task && turn) {
        this.indexTurn(taskId, num, task.title, turn.prompt, reply, now);
      }
    });
  }

  /** Mark a specific turn as stopped before completion (#192), optionally preserving partial output. */
  stopTurn(taskId: string, num: number, now = Date.now(), partialReply?: string): void {
    this.ledger.atomic(() => {
      const preserved = partialReply?.trim() || null;
      this.ledger.db
        .prepare(
          `UPDATE task_turn
           SET stopped = 1,
               reply = COALESCE(reply, ?),
               finished_at = COALESCE(finished_at, ?)
           WHERE task_id = ? AND num = ?`,
        )
        .run(preserved, now, taskId, num);
      if (preserved) {
        const task = this.get(taskId);
        const turn = this.ledger.db
          .prepare('SELECT prompt FROM task_turn WHERE task_id = ? AND num = ?')
          .get(taskId, num) as { prompt: string } | undefined;
        if (task && turn) {
          this.indexTurn(taskId, num, task.title, turn.prompt, preserved, now);
        }
      }
    });
  }

  /** Whether any earlier turn (`num < beforeNum`) completed without being stopped (#192). */
  hasCompletedTurn(taskId: string, beforeNum: number): boolean {
    if (beforeNum <= 1) return false;
    const row = this.ledger.db
      .prepare(
        `SELECT 1 AS found FROM task_turn
         WHERE task_id = ? AND num < ? AND finished_at IS NOT NULL AND stopped = 0
         LIMIT 1`,
      )
      .get(taskId, beforeNum) as { found: number } | undefined;
    return row !== undefined;
  }

  /** Queued follow-up instructions for a task, oldest first. */
  queued(taskId: string): QueuedInstruction[] {
    const rows = this.ledger.db
      .prepare('SELECT id, at, text, attachments FROM task_queue WHERE task_id = ? ORDER BY at, id')
      .all(taskId) as unknown as {
      id: string;
      at: number;
      text: string;
      attachments: string | null;
    }[];
    return rows.map((row) => {
      const attachments = parseJsonArray<ChatAttachment>(row.attachments);
      return {
        id: row.id,
        text: row.text,
        at: iso(row.at),
        ...(attachments ? { attachments } : {}),
      };
    });
  }

  /** Queue a follow-up instruction to run after the current turn ends. */
  enqueue(
    taskId: string,
    text: string,
    now = Date.now(),
    attachments?: ChatAttachment[],
  ): QueuedInstruction {
    const id = randomUUID().slice(0, 12);
    const list = attachments && attachments.length > 0 ? attachments : undefined;
    return this.ledger.atomic(() => {
      this.ledger.db
        .prepare(
          'INSERT INTO task_queue (id, task_id, at, text, attachments) VALUES (?, ?, ?, ?, ?)',
        )
        .run(id, taskId, now, text, list ? JSON.stringify(list) : null);
      if (list) this.ledger.chat.bindAttachmentsToTask(list.map((a) => a.id));
      this.announce(taskId, now);
      return { id, text, at: iso(now), ...(list ? { attachments: list } : {}) };
    });
  }

  /** Pop the oldest queued instruction for a task, if any. */
  dequeue(taskId: string, now = Date.now()): QueuedInstruction | undefined {
    return this.ledger.atomic(() => {
      const row = this.ledger.db
        .prepare(
          'SELECT id, at, text, attachments FROM task_queue WHERE task_id = ? ORDER BY at, id LIMIT 1',
        )
        .get(taskId) as
        { id: string; at: number; text: string; attachments: string | null } | undefined;
      if (!row) return undefined;
      this.ledger.db.prepare('DELETE FROM task_queue WHERE id = ?').run(row.id);
      this.announce(taskId, now);
      const attachments = parseJsonArray<ChatAttachment>(row.attachments);
      return {
        id: row.id,
        text: row.text,
        at: iso(row.at),
        ...(attachments ? { attachments } : {}),
      };
    });
  }

  /** Remove and return one specific queued instruction by id. */
  takeQueued(taskId: string, queueId: string, now = Date.now()): QueuedInstruction | undefined {
    return this.ledger.atomic(() => {
      const row = this.ledger.db
        .prepare('SELECT id, at, text, attachments FROM task_queue WHERE task_id = ? AND id = ?')
        .get(taskId, queueId) as
        { id: string; at: number; text: string; attachments: string | null } | undefined;
      if (!row) return undefined;
      this.ledger.db.prepare('DELETE FROM task_queue WHERE id = ?').run(row.id);
      this.announce(taskId, now);
      const attachments = parseJsonArray<ChatAttachment>(row.attachments);
      return {
        id: row.id,
        text: row.text,
        at: iso(row.at),
        ...(attachments ? { attachments } : {}),
      };
    });
  }

  /** Remove one queued instruction without running it. */
  removeQueued(taskId: string, queueId: string, now = Date.now()): boolean {
    return this.ledger.atomic(() => {
      const res = this.ledger.db
        .prepare('DELETE FROM task_queue WHERE task_id = ? AND id = ?')
        .run(taskId, queueId);
      if (Number(res.changes) === 0) return false;
      this.announce(taskId, now);
      return true;
    });
  }

  /** Persist daemon-observed commit facts for one finished assignment (replaces on retry). */
  saveCommitFact(taskId: string, fact: CommitFactRecord): void {
    this.ledger.db
      .prepare(
        `INSERT INTO task_commit_fact
           (task_id, assignment_idx, slug, runtime, model, isolation, facts_json, patch_path, output_dir, touched_files_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, assignment_idx) DO UPDATE SET
           slug = excluded.slug,
           runtime = excluded.runtime,
           model = excluded.model,
           isolation = excluded.isolation,
           facts_json = excluded.facts_json,
           patch_path = excluded.patch_path,
           output_dir = excluded.output_dir,
           touched_files_json = excluded.touched_files_json,
           created_at = excluded.created_at`,
      )
      .run(
        taskId,
        fact.assignmentIdx,
        fact.slug,
        fact.runtime,
        fact.model ?? null,
        fact.isolation,
        fact.factsJson,
        fact.patchPath ?? null,
        fact.outputDir ?? null,
        fact.touchedFiles.length > 0 ? JSON.stringify(fact.touchedFiles) : null,
        fact.createdAt,
      );
  }

  /** All daemon-observed commit facts recorded for this task, ordered by assignment index. */
  commitFacts(taskId: string): CommitFactRecord[] {
    const rows = this.ledger.db
      .prepare('SELECT * FROM task_commit_fact WHERE task_id = ? ORDER BY assignment_idx')
      .all(taskId) as unknown as {
      assignment_idx: number;
      slug: string;
      runtime: string;
      model: string | null;
      isolation: string;
      facts_json: string;
      patch_path: string | null;
      output_dir: string | null;
      touched_files_json: string | null;
      created_at: number;
    }[];
    return rows.map((row) => ({
      assignmentIdx: row.assignment_idx,
      slug: row.slug,
      runtime: row.runtime,
      ...(row.model ? { model: row.model } : {}),
      isolation: row.isolation === 'copy' ? 'copy' : 'shared',
      factsJson: row.facts_json,
      ...(row.patch_path ? { patchPath: row.patch_path } : {}),
      ...(row.output_dir ? { outputDir: row.output_dir } : {}),
      touchedFiles: parseJsonArray<string>(row.touched_files_json) ?? [],
      createdAt: row.created_at,
    }));
  }

  /** What the user told the task after it started, oldest first, distinguishing handover notes. */
  instructionRecords(taskId: string): InstructionRecord[] {
    const rows = this.ledger.db
      .prepare(
        `SELECT external_id, detail, turn FROM task_step
         WHERE task_id = ?
           AND (external_id LIKE 'instruction:%' OR external_id LIKE 'handover:%')
         ORDER BY id`,
      )
      .all(taskId) as unknown as {
      external_id: string | null;
      detail: string | null;
      turn: number | null;
    }[];
    return rows.flatMap((row) =>
      row.detail
        ? [
            {
              text: row.detail,
              ...(row.turn !== null ? { turn: row.turn } : {}),
              handover: Boolean(row.external_id?.startsWith('handover:')),
            },
          ]
        : [],
    );
  }

  /** What the user told the task after it started, oldest first: the instructions in its record. */
  instructions(taskId: string): string[] {
    return this.instructionRecords(taskId).map((record) => record.text);
  }

  /** Tasks that still have a workspace, oldest first. */
  withWorkspace(): TaskRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM task WHERE workspace IS NOT NULL ORDER BY updated_at')
      .all() as unknown as Row[];
    return this.hydrateRows(rows, false);
  }

  /** Record why a workspace was kept without changing when the task ended (`updated_at`). */
  setWorkspaceState(id: string, state: NonNullable<Task['workspaceState']>): void {
    this.ledger.atomic(() => {
      this.ledger.db.prepare('UPDATE task SET workspace_state = ? WHERE id = ?').run(state, id);
      this.announce(id, Date.now());
    });
  }

  /**
   * The workspace was removed. Marks workspaceState = 'cleaned' without changing the task's
   * ended timestamp (`updated_at`), and notifies clients so UI stays accurate.
   */
  forgetWorkspace(id: string, announce = false): void {
    this.ledger.atomic(() => {
      this.ledger.db
        .prepare(
          `UPDATE task
           SET workspace = NULL,
               workspace_state = 'cleaned',
               session_id = NULL,
               session_kept = 0,
               session_resume_failed = 0
           WHERE id = ?`,
        )
        .run(id);
      if (announce) this.announce(id, Date.now());
    });
  }

  /** Tasks that were running when the daemon stopped: their worker is gone. */
  interrupted(): TaskRecord[] {
    const rows = this.ledger
      .stmt("SELECT * FROM task WHERE status IN ('queued', 'running', 'waiting')")
      .all() as unknown as Row[];
    return this.hydrateRows(rows, false).filter(
      (task) => !(task.status === 'waiting' && task.closure?.stage === 'pending-next'),
    );
  }

  private indexTask(record: TaskRecord, at: number): void {
    const content = [record.repoName, record.goal, record.summary, record.error, record.prUrl]
      .filter(Boolean)
      .join('\n');
    this.ledger.history.index({
      kind: 'task',
      id: record.id,
      ...(record.repoName ? { refId: record.repoName } : {}),
      title: record.title,
      content,
      at,
    });
  }

  private indexTurn(
    taskId: string,
    num: number,
    title: string,
    prompt: string,
    reply: string | undefined,
    at: number,
  ): void {
    const content = [prompt, reply].filter(Boolean).join('\n');
    this.ledger.history.index({
      kind: 'turn',
      id: `${taskId}:${num}`,
      refId: taskId,
      title,
      content,
      at,
    });
  }

  private announce(id: string, now: number): TaskRecord {
    const record = this.get(id)!;
    this.ledger.events.append({ type: 'task.updated', task: publicTask(record) }, now);
    return record;
  }
}

/**
 * Folder names for a task's repositories under its folder: the repository's last name part,
 * made safe for every file system, with `-2`, `-3`… where two would be the same.
 */
export function repoDirs(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const last = name.split('/').at(-1) ?? name;
    const base =
      last
        .replace(/[^\w.-]/g, '-')
        .replace(/^[.-]+/, '')
        .slice(0, 60) || 'repo';
    let dir = base;
    for (let n = 2; used.has(dir.toLowerCase()) || dir.toLowerCase() === '.quokka'; n++)
      dir = `${base}-${n}`;
    used.add(dir.toLowerCase());
    return dir;
  });
}
