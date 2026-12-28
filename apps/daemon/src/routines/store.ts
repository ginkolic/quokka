// Routines in the ledger. Every change is a `routine.updated` or `routine.removed` event in the same
// transaction, so clients following the event log see each routine as it is.
import { randomUUID } from 'node:crypto';
import type {
  Routine,
  RoutineKind,
  RoutineReport,
  RoutineRun,
  RoutineRunPage,
  RoutineRunStatus,
  RoutineRunSummary,
  RoutineSchedule,
} from '@quokka/protocol';
import type { Ledger } from '../platform/ledger.ts';
import {
  parseRoutineWatchProbe,
  routineSnapshotUri,
  type RoutineWatchProbe,
} from './check-probe.ts';
import { describeSchedule, nextRun } from './schedule.ts';

/** Needs you id for an urgent finding raised by a quiet-when-OK check routine. */
export const urgentRoutineItemId = (routineId: string): string => `routine:urgent:${routineId}`;

/** Maximum persisted runs kept per routine before oldest runs are trimmed. */
export const ROUTINE_RUN_MAX_PER_ROUTINE = 90;
const SUMMARY_MAX = 160;

/** Extract a concise one-line conclusion ("先看结论") from a Markdown report body. */
export function extractRunSummary(text: string): string {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    if (!cleaned) continue;
    return cleaned.length > SUMMARY_MAX ? `${cleaned.slice(0, SUMMARY_MAX)}…` : cleaned;
  }
  const fallback = text.trim();
  return fallback.length > SUMMARY_MAX ? `${fallback.slice(0, SUMMARY_MAX)}…` : fallback;
}

interface Row {
  id: string;
  title: string;
  kind: RoutineKind;
  schedule: string;
  text: string;
  enabled: number;
  quiet_when_ok?: number;
  confirmed: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: 'done' | 'failed' | 'missed' | null;
  last_result: string | null;
  last_run_id?: string | null;
  stop_condition?: string | null;
  expires_at?: number | null;
  last_state_summary?: string | null;
  is_followup?: number;
  watch_probe?: string | null;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  seq: number;
  id: string;
  routine_id: string;
  started_at: number;
  finished_at: number;
  status: RoutineRunStatus;
  summary: string;
  content: string;
  error: string | null;
  quiet?: number | null;
  read_at: number | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

function toRunSummary(row: RunRow): RoutineRunSummary {
  const quiet = row.quiet === 1;
  return {
    id: row.id,
    routineId: row.routine_id,
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    status: row.status,
    summary: row.summary,
    ...(row.error === null ? {} : { error: row.error }),
    unread: row.status !== 'missed' && !quiet && row.read_at === null,
    ...(quiet ? { quiet: true } : {}),
    ...(row.read_at === null ? {} : { readAt: iso(row.read_at) }),
  };
}

function toRun(row: RunRow): RoutineRun {
  return {
    ...toRunSummary(row),
    content: row.content,
  };
}

function toReport(row: RunRow): RoutineReport {
  const run = toRunSummary(row);
  return {
    runId: run.id,
    at: run.finishedAt,
    status: run.status,
    summary: run.summary,
    unread: run.unread,
    ...(run.quiet ? { quiet: true } : {}),
  };
}

function toRoutine(row: Row, shown: RunRow | undefined, runningSince?: number): Routine {
  const schedule = JSON.parse(row.schedule) as RoutineSchedule;
  const hasLatest = row.last_run_id !== undefined && row.last_run_id !== null;
  const report = shown && toReport(shown);
  const stopCondition =
    row.kind === 'check' && row.stop_condition?.trim() ? row.stop_condition.trim() : undefined;
  const expiresAt =
    row.kind === 'check' && row.expires_at !== undefined && row.expires_at !== null
      ? iso(row.expires_at)
      : undefined;
  const lastStateSummary =
    row.kind === 'check' && row.last_state_summary?.trim()
      ? row.last_state_summary.trim()
      : undefined;
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    schedule,
    when: describeSchedule(schedule),
    text: row.text,
    enabled: row.enabled === 1,
    ...(row.kind === 'check' && row.quiet_when_ok === 1 ? { quietWhenOk: true } : {}),
    confirmed: row.confirmed === 1,
    ...(row.next_run_at === null ? {} : { nextRunAt: iso(row.next_run_at) }),
    ...(row.last_run_at === null ? {} : { lastRunAt: iso(row.last_run_at) }),
    ...(row.last_status === null ? {} : { lastStatus: row.last_status }),
    ...(row.last_result === null ? {} : { lastResult: row.last_result }),
    ...(hasLatest ? { lastRunId: row.last_run_id! } : {}),
    ...(report?.unread ? { hasUnreadRun: true } : {}),
    // A reminder is done once it is said: it goes to Needs you and has no report to read.
    ...(report && row.kind !== 'reminder' ? { report } : {}),
    ...(runningSince === undefined ? {} : { running: true, runningSince: iso(runningSince) }),
    ...(stopCondition ? { stopCondition } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(lastStateSummary ? { lastStateSummary } : {}),
    createdAt: iso(row.created_at),
  };
}

const ROUTINE_SELECT = `
  SELECT r.*,
    (SELECT rr.id FROM routine_run rr WHERE rr.routine_id = r.id ORDER BY rr.started_at DESC, rr.seq DESC LIMIT 1) AS last_run_id
  FROM routine r
`;

export const BRIEF_CONFIRM_ID = 'routine:confirm-brief';
export const BRIEF_SEEDED_KEY = 'routine.brief.seeded';

export interface NewRoutine {
  title: string;
  kind: RoutineKind;
  schedule: RoutineSchedule;
  text: string;
  quietWhenOk?: boolean;
  confirmed?: boolean;
  stopCondition?: string;
  expiresAt?: number;
  isFollowup?: boolean;
  watchProbe?: RoutineWatchProbe;
}

/** Hears each recorded run, after it is committed. */
export type RunListener = (routine: Routine, run: RoutineRun) => void;

export class RoutineStore {
  private readonly ledger: Ledger;
  private readonly runListeners = new Set<RunListener>();
  /** In-memory active runs so restarts never leave stale running markers in SQLite. */
  private readonly runningStartedAt = new Map<string, number>();
  /** Monotonic per-routine edit counter so scheduler busy-retries detect pause/reschedule/delete. */
  private readonly editVersion = new Map<string, number>();

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Current edit version for one routine; increments on user/assistant updates and removals. */
  mutationVersion(id: string): number {
    return this.editVersion.get(id) ?? 0;
  }

  private bumpVersion(id: string): void {
    this.editVersion.set(id, (this.editVersion.get(id) ?? 0) + 1);
  }

  /** Hear every recorded run from now on, such as a chat channel that sends reports out. */
  subscribeRuns(listener: RunListener): () => void {
    this.runListeners.add(listener);
    return () => this.runListeners.delete(listener);
  }

  private announceRun(routine: Routine | undefined, runId: string): void {
    const run = routine && this.getRun(routine.id, runId);
    if (!run) return;
    this.ledger.afterCommit(() => {
      for (const listener of this.runListeners) {
        try {
          listener(routine, run);
        } catch (err) {
          console.error(err);
        }
      }
    });
  }

  /**
   * The run a routine shows: the newest one the user has not read, so a later run that found
   * nothing never buries it; otherwise the newest.
   */
  private shownRun(id: string): RunRow | undefined {
    return this.ledger
      .stmt(
        `SELECT * FROM routine_run WHERE routine_id = ?
         ORDER BY (read_at IS NULL AND quiet = 0 AND status <> 'missed') DESC,
           started_at DESC, seq DESC
         LIMIT 1`,
      )
      .get(id) as RunRow | undefined;
  }

  private routineOf(row: Row): Routine {
    return toRoutine(row, this.shownRun(row.id), this.runningStartedAt.get(row.id));
  }

  /** Mark a routine as currently executing and broadcast `routine.updated`. */
  markRunning(id: string, startedAt = Date.now()): Routine | undefined {
    this.runningStartedAt.set(id, startedAt);
    const updated = this.changed(id, startedAt);
    if (!updated) this.runningStartedAt.delete(id);
    return updated;
  }

  /** Clear a routine's running marker (emitting `routine.updated` when requested). */
  clearRunning(id: string, emit = true, now = Date.now()): void {
    if (!this.runningStartedAt.delete(id)) return;
    if (emit) this.changed(id, now);
  }

  create(input: NewRoutine, now = Date.now()): Routine {
    const id = randomUUID();
    return this.ledger.atomic(() => {
      const next = nextRun(input.schedule, now) ?? null;
      const watchProbeJson =
        input.kind === 'check' && input.watchProbe ? JSON.stringify(input.watchProbe) : null;
      this.ledger.db
        .prepare(
          `INSERT INTO routine (id, title, kind, schedule, text, enabled, quiet_when_ok, confirmed,
             next_run_at, stop_condition, expires_at, is_followup, watch_probe, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.title,
          input.kind,
          JSON.stringify(input.schedule),
          input.text,
          input.kind === 'check' && input.quietWhenOk === true ? 1 : 0,
          input.confirmed === false ? 0 : 1,
          next,
          input.kind === 'check' && input.stopCondition?.trim() ? input.stopCondition.trim() : null,
          input.kind === 'check' && input.expiresAt !== undefined ? input.expiresAt : null,
          input.kind === 'check' && input.isFollowup === true ? 1 : 0,
          watchProbeJson,
          now,
          now,
        );
      return this.changed(id, now)!;
    });
  }

  /** Optional structured read-only probe stored on a check routine. */
  getWatchProbe(id: string): RoutineWatchProbe | undefined {
    const row = this.ledger.db
      .prepare('SELECT kind, watch_probe FROM routine WHERE id = ?')
      .get(id) as { kind: RoutineKind; watch_probe: string | null } | undefined;
    if (!row || row.kind !== 'check') return undefined;
    return parseRoutineWatchProbe(row.watch_probe);
  }

  /** Disable active check routines whose `expires_at` has passed. */
  expireOverdue(now = Date.now()): number {
    return this.ledger.atomic(() => {
      const rows = this.ledger.db
        .prepare(
          `SELECT id FROM routine
           WHERE kind = 'check' AND enabled = 1 AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .all(now) as Array<{ id: string }>;
      for (const row of rows) {
        this.ledger.db
          .prepare(
            'UPDATE routine SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?',
          )
          .run(now, row.id);
        this.bumpVersion(row.id);
        this.changed(row.id, now);
      }
      return rows.length;
    });
  }

  /** Count active one-off follow-up checks created via `schedule_followup`. */
  countActiveFollowups(): number {
    const row = this.ledger.db
      .prepare(
        `SELECT COUNT(*) AS n FROM routine WHERE kind = 'check' AND enabled = 1 AND is_followup = 1`,
      )
      .get() as { n: number };
    return Number(row?.n ?? 0);
  }

  get(id: string): Routine | undefined {
    const row = this.ledger.db.prepare(`${ROUTINE_SELECT} WHERE r.id = ?`).get(id) as
      Row | undefined;
    return row && this.routineOf(row);
  }

  /** Enabled ones in the order they run, then paused ones. */
  list(): Routine[] {
    const rows = this.ledger.db
      .prepare(
        `${ROUTINE_SELECT}
         ORDER BY r.enabled DESC, r.next_run_at IS NULL, r.next_run_at, r.created_at`,
      )
      .all() as unknown as Row[];
    return rows.map((row) => this.routineOf(row));
  }

  /** Enabled routines whose time has come, oldest first. */
  due(now = Date.now()): Routine[] {
    const rows = this.ledger.db
      .prepare(
        `${ROUTINE_SELECT} WHERE r.enabled = 1 AND r.next_run_at IS NOT NULL AND r.next_run_at <= ?
         ORDER BY r.next_run_at`,
      )
      .all(now) as unknown as Row[];
    return rows.map((row) => this.routineOf(row));
  }

  /** Change what the user changes. A new schedule or resuming works out the next run again. */
  update(
    id: string,
    change: {
      enabled?: boolean;
      schedule?: RoutineSchedule;
      quietWhenOk?: boolean;
      confirmed?: boolean;
      title?: string;
      text?: string;
      stopCondition?: string | null;
      expiresAt?: number | null;
    },
    now = Date.now(),
  ): Routine | undefined {
    return this.ledger.atomic(() => {
      const routine = this.get(id);
      if (!routine) return undefined;
      const schedule = change.schedule ?? routine.schedule;
      // A finished one-off that gets a new time is wanted again.
      const revived =
        change.schedule !== undefined &&
        routine.schedule.type === 'once' &&
        nextRun(routine.schedule, now) === undefined;
      const enabled = change.enabled ?? (revived || routine.enabled);
      const quietWhenOk =
        routine.kind === 'check' ? (change.quietWhenOk ?? routine.quietWhenOk === true) : false;
      const title = change.title ?? routine.title;
      const text = change.text ?? routine.text;
      const rescheduled =
        change.schedule !== undefined || (change.enabled === true && !routine.enabled);
      const next = rescheduled
        ? (nextRun(schedule, now) ?? null)
        : routine.nextRunAt === undefined
          ? null
          : Date.parse(routine.nextRunAt);
      const stopCondition =
        routine.kind !== 'check'
          ? null
          : change.stopCondition === undefined
            ? (routine.stopCondition ?? null)
            : change.stopCondition === null || !change.stopCondition.trim()
              ? null
              : change.stopCondition.trim();
      const expiresAt =
        routine.kind !== 'check'
          ? null
          : change.expiresAt === undefined
            ? routine.expiresAt === undefined
              ? null
              : Date.parse(routine.expiresAt)
            : change.expiresAt;
      this.ledger.db
        .prepare(
          `UPDATE routine SET title = ?, text = ?, schedule = ?, enabled = ?, quiet_when_ok = ?,
             confirmed = ?, next_run_at = ?, stop_condition = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          title,
          text,
          JSON.stringify(schedule),
          enabled ? 1 : 0,
          quietWhenOk ? 1 : 0,
          (change.confirmed ?? routine.confirmed) || change.schedule !== undefined ? 1 : 0,
          next,
          stopCondition,
          expiresAt,
          now,
          id,
        );
      this.bumpVersion(id);
      return this.changed(id, now);
    });
  }

  /** Record a run, persist it to `routine_run`, and compute when the next one is; a one-off stops. */
  ran(
    id: string,
    outcome: {
      status: 'done' | 'failed';
      result: string;
      content?: string;
      error?: string;
      quiet?: boolean;
      startedAt?: number;
      stateSummary?: string;
      settledReason?: string;
    },
    now = Date.now(),
    options: { manual?: boolean } = {},
  ): Routine | undefined {
    return this.ledger.atomic(() => {
      const routine = this.get(id);
      if (!routine) return undefined;
      const startedAt = outcome.startedAt ?? now;
      const finishedAt = Math.max(startedAt, now);
      const summary =
        outcome.content !== undefined ? outcome.result : extractRunSummary(outcome.result);
      const content = outcome.content ?? outcome.result;
      const error = outcome.status === 'failed' ? (outcome.error ?? outcome.result) : null;
      const quiet = outcome.status === 'done' && outcome.quiet === true;
      // A reminder is seen in Needs you, not as a report to read.
      const readAt = quiet || routine.kind === 'reminder' ? finishedAt : null;
      const runId = randomUUID();
      this.ledger.db
        .prepare(
          `INSERT INTO routine_run
             (id, routine_id, started_at, finished_at, status, summary, content, error, quiet, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          id,
          startedAt,
          finishedAt,
          outcome.status,
          summary,
          content,
          error,
          quiet ? 1 : 0,
          readAt,
        );
      this.pruneRoutine(id, undefined, 1, ROUTINE_RUN_MAX_PER_ROUTINE);
      // A due one-off has run and finishes; preserve any still-future one-off slot (from manual
      // runNow or a reschedule that happened while this run was in flight).
      const settled = routine.kind === 'check' && Boolean(outcome.settledReason?.trim());
      const existingNext = routine.nextRunAt ? Date.parse(routine.nextRunAt) : null;
      const keepFutureOnce =
        !settled &&
        routine.schedule.type === 'once' &&
        routine.enabled &&
        existingNext !== null &&
        existingNext > now;
      const next = settled
        ? null
        : keepFutureOnce
          ? existingNext
          : routine.schedule.type === 'once'
            ? null
            : (nextRun(routine.schedule, now) ?? null);
      const nextStateSummary =
        routine.kind === 'check' && outcome.stateSummary?.trim()
          ? outcome.stateSummary.trim()
          : (routine.lastStateSummary ?? null);
      this.ledger.db
        .prepare(
          `UPDATE routine SET last_run_at = ?, last_status = ?, last_result = ?, next_run_at = ?,
             enabled = ?, last_state_summary = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          now,
          outcome.status,
          outcome.result,
          next,
          settled || next === null ? 0 : routine.enabled ? 1 : 0,
          nextStateSummary,
          now,
          id,
        );
      this.runningStartedAt.delete(id);
      const updated = this.changed(id, now);
      this.announceRun(updated, runId);
      return updated;
    });
  }

  /**
   * Add what happened after a run was recorded, such as a card it raised that nobody answered, so
   * the report says so (PRODUCT 3.3). The run becomes a new report again.
   */
  addRunNote(id: string, startedAt: number, note: string, now = Date.now()): void {
    this.ledger.atomic(() => {
      const changed = this.ledger.db
        .prepare(
          `UPDATE routine_run
           SET content = trim(content || char(10) || char(10) || ?), quiet = 0, read_at = NULL
           WHERE routine_id = ? AND started_at = ? AND status <> 'missed'`,
        )
        .run(note, id, startedAt);
      if (Number(changed.changes) > 0) this.changed(id, now);
    });
  }

  /**
   * Record a scheduled slot that passed outside its catch-up grace window while Quokka was off.
   * Keeps `last_run_at` at `scheduledAt` so the UI shows when it was missed and the daily brief
   * does not skip events that happened between the missed slot and startup.
   */
  missed(
    id: string,
    scheduledAt: number,
    result: string,
    now = Date.now(),
    content = result,
  ): Routine | undefined {
    return this.ledger.atomic(() => {
      const routine = this.get(id);
      if (!routine) return undefined;
      const runId = randomUUID();
      this.ledger.db
        .prepare(
          `INSERT INTO routine_run
             (id, routine_id, started_at, finished_at, status, summary, content, error, read_at)
           VALUES (?, ?, ?, ?, 'missed', ?, ?, NULL, ?)`,
        )
        .run(runId, id, scheduledAt, scheduledAt, result, content, now);
      this.pruneRoutine(id, undefined, 1, ROUTINE_RUN_MAX_PER_ROUTINE);
      const next =
        routine.schedule.type === 'once' ? null : (nextRun(routine.schedule, now) ?? null);
      this.ledger.db
        .prepare(
          `UPDATE routine SET last_run_at = ?, last_status = 'missed', last_result = ?,
             next_run_at = ?, enabled = ?, updated_at = ? WHERE id = ?`,
        )
        .run(scheduledAt, result, next, next === null ? 0 : routine.enabled ? 1 : 0, now, id);
      this.runningStartedAt.delete(id);
      const updated = this.changed(id, now);
      this.announceRun(updated, runId);
      return updated;
    });
  }

  /** Paginated runs for one routine, newest first. */
  listRuns(
    routineId: string,
    options: { before?: string; limit?: number } = {},
  ): RoutineRunPage | undefined {
    const limit = options.limit ?? 20;
    let rows: RunRow[];
    if (options.before !== undefined) {
      const cursor = this.ledger.db
        .prepare('SELECT started_at, seq FROM routine_run WHERE routine_id = ? AND id = ?')
        .get(routineId, options.before) as { started_at: number; seq: number } | undefined;
      if (!cursor) return undefined;
      rows = this.ledger.db
        .prepare(
          `SELECT * FROM routine_run
           WHERE routine_id = ?
             AND (started_at < ? OR (started_at = ? AND seq < ?))
           ORDER BY started_at DESC, seq DESC
           LIMIT ?`,
        )
        .all(
          routineId,
          cursor.started_at,
          cursor.started_at,
          cursor.seq,
          limit + 1,
        ) as unknown as RunRow[];
    } else {
      rows = this.ledger.db
        .prepare(
          `SELECT * FROM routine_run
           WHERE routine_id = ?
           ORDER BY started_at DESC, seq DESC
           LIMIT ?`,
        )
        .all(routineId, limit + 1) as unknown as RunRow[];
    }
    const page = rows.slice(0, limit);
    return {
      runs: page.map(toRunSummary),
      ...(rows.length > limit ? { nextBefore: page[page.length - 1]!.id } : {}),
    };
  }

  /** Full details for one recorded run. */
  getRun(routineId: string, runId: string): RoutineRun | undefined {
    const row = this.ledger.db
      .prepare('SELECT * FROM routine_run WHERE routine_id = ? AND id = ?')
      .get(routineId, runId) as RunRow | undefined;
    return row && toRun(row);
  }

  /** Runs of every routine that finished after `sinceMs` and have something to say, newest first. */
  reportsSince(sinceMs: number, limit: number): RoutineRunSummary[] {
    const rows = this.ledger.db
      .prepare(
        `SELECT rr.* FROM routine_run rr JOIN routine r ON r.id = rr.routine_id
         WHERE r.kind <> 'reminder' AND rr.status <> 'missed' AND rr.quiet = 0
           AND rr.finished_at > ?
         ORDER BY rr.finished_at DESC, rr.seq DESC LIMIT ?`,
      )
      .all(sinceMs, limit) as unknown as RunRow[];
    return rows.map(toRunSummary);
  }

  /**
   * Mark a recorded run and the routine's earlier ones as read, so a check that ran all night is
   * caught up by reading its newest report, and announce `routine.updated` if that changed anything.
   */
  markRunRead(routineId: string, runId: string, now = Date.now()): RoutineRun | undefined {
    return this.ledger.atomic(() => {
      const row = this.ledger.db
        .prepare('SELECT * FROM routine_run WHERE routine_id = ? AND id = ?')
        .get(routineId, runId) as RunRow | undefined;
      if (!row) return undefined;
      if (row.read_at === null) {
        this.ledger.db
          .prepare(
            `UPDATE routine_run SET read_at = ?
             WHERE routine_id = ? AND read_at IS NULL
               AND (started_at < ? OR (started_at = ? AND seq <= ?))`,
          )
          .run(now, routineId, row.started_at, row.started_at, row.seq);
        this.ledger.needsYou.remove(urgentRoutineItemId(routineId), now);
        this.changed(routineId, now);
      } else {
        this.ledger.needsYou.remove(urgentRoutineItemId(routineId), now);
      }
      return this.getRun(routineId, runId);
    });
  }

  /**
   * Prune runs older than `beforeMs` (preserving at least `minKeep` newest runs per routine)
   * and cap each routine to `maxPerRoutine` newest runs.
   */
  pruneRuns(beforeMs: number, options: { minKeep?: number; maxPerRoutine?: number } = {}): number {
    const minKeep = Math.max(0, options.minKeep ?? 1);
    const maxPerRoutine = Math.max(minKeep, options.maxPerRoutine ?? ROUTINE_RUN_MAX_PER_ROUTINE);
    return this.ledger.atomic(() => {
      const routineIds = (
        this.ledger.db.prepare('SELECT DISTINCT routine_id FROM routine_run').all() as unknown as {
          routine_id: string;
        }[]
      ).map((r) => r.routine_id);
      let deleted = 0;
      for (const routineId of routineIds) {
        deleted += this.pruneRoutine(routineId, beforeMs, minKeep, maxPerRoutine);
      }
      return deleted;
    });
  }

  private pruneRoutine(
    routineId: string,
    beforeMs: number | undefined,
    minKeep: number,
    maxPerRoutine: number,
  ): number {
    let deleted = 0;
    const capRes = this.ledger.db
      .prepare(
        `DELETE FROM routine_run
         WHERE routine_id = ?
           AND seq NOT IN (
             SELECT seq FROM routine_run
             WHERE routine_id = ?
             ORDER BY started_at DESC, seq DESC
             LIMIT ?
           )`,
      )
      .run(routineId, routineId, maxPerRoutine);
    deleted += Number(capRes.changes);

    if (beforeMs !== undefined) {
      const ageRes = this.ledger.db
        .prepare(
          `DELETE FROM routine_run
           WHERE routine_id = ?
             AND finished_at < ?
             AND seq NOT IN (
               SELECT seq FROM routine_run
               WHERE routine_id = ?
               ORDER BY started_at DESC, seq DESC
               LIMIT ?
             )`,
        )
        .run(routineId, beforeMs, routineId, minKeep);
      deleted += Number(ageRes.changes);
    }
    return deleted;
  }

  /**
   * Try again a little later without counting it as a run, such as when the assistant is busy.
   * Refuses if the routine was paused, deleted, or rescheduled in the meantime.
   */
  postpone(id: string, until: number, now = Date.now(), expectedNextRunAt?: number): boolean {
    return this.ledger.atomic(() => {
      const current = this.get(id);
      if (!current || !current.enabled) return false;
      if (
        expectedNextRunAt !== undefined &&
        (current.nextRunAt === undefined || Date.parse(current.nextRunAt) !== expectedNextRunAt)
      ) {
        return false;
      }
      this.ledger.db
        .prepare('UPDATE routine SET next_run_at = ?, updated_at = ? WHERE id = ?')
        .run(until, now, id);
      this.runningStartedAt.delete(id);
      this.changed(id, now);
      return true;
    });
  }

  remove(id: string, now = Date.now()): boolean {
    return this.ledger.atomic(() => {
      const existing = this.get(id);
      if (!existing) return false;
      this.ledger.db.prepare('DELETE FROM routine_run WHERE routine_id = ?').run(id);
      this.ledger.db
        .prepare('DELETE FROM observation_snapshot WHERE entity_uri = ?')
        .run(routineSnapshotUri(id));
      const result = this.ledger.db.prepare('DELETE FROM routine WHERE id = ?').run(id);
      if (Number(result.changes) === 0) return false;
      this.ledger.needsYou.remove(urgentRoutineItemId(id), now);
      if (existing.kind === 'brief') {
        this.ledger.setSetting(BRIEF_SEEDED_KEY, '1');
        this.ledger.needsYou.remove(BRIEF_CONFIRM_ID);
      }
      this.runningStartedAt.delete(id);
      this.editVersion.delete(id);
      this.ledger.events.append({ type: 'routine.removed', id }, now);
      return true;
    });
  }

  private changed(id: string, now: number): Routine | undefined {
    const routine = this.get(id);
    if (routine) this.ledger.events.append({ type: 'routine.updated', routine }, now);
    return routine;
  }
}
