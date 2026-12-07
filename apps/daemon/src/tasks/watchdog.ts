// Task Watchdog: periodically inspects active tasks for prolonged stalls or repeated tool-failure
// loops (PRODUCT 3.2). Runs deterministically against the ledger with zero extra model calls, never
// silently kills a user's task, ignores tasks already waiting on an approval card, surfaces alerts
// in Needs you (with automatic cleanup once progress resumes or the task ends), and posts a single
// quiet notice per anomaly episode into the main conversation.
import { t } from '@quokka/strings';
import type { NeedsYouEntry } from '../needs-you/store.ts';
import type { Ledger } from '../platform/ledger.ts';
import { type TaskRecord } from './store.ts';

export const WATCHDOG_SOURCE = 'watchdog';
export const WATCHDOG_INTERVAL_MS = 30_000;
export const WATCHDOG_FIRST_MS = 15_000;
export const WATCHDOG_STALL_MS = 10 * 60_000;
export const WATCHDOG_QUEUED_STALL_MS = 5 * 60_000;
export const WATCHDOG_FAILURE_LOOP = 5;

export type WatchdogKind = 'stalled' | 'failure-loop';

export interface WatchdogAlert {
  taskId: string;
  taskTitle: string;
  kind: WatchdogKind;
  detectedAt: string;
  reason: string;
  idleMs: number;
  consecutiveFailures: number;
  currentStep?: string;
}

export interface WatchdogOptions {
  ledger: Ledger;
  /** How often active tasks are checked; 30 seconds by default. */
  intervalMs?: number;
  /** Delay after start before the first check; 15 seconds by default. */
  firstMs?: number;
  /** Idle duration before a running task is flagged as stalled; 10 minutes by default. */
  stallMs?: number;
  /** Idle duration before a queued task is flagged as stalled; 5 minutes by default. */
  queuedStallMs?: number;
  /** Consecutive failed tool steps in the current turn before flagging a failure loop; 5 by default. */
  failureLoopThreshold?: number;
  /** Called once when a new alert episode starts (for posting a quiet notice in Assistant). */
  onAlert?: (alert: WatchdogAlert) => void;
}

interface ActiveEpisode {
  /** Key identifying this anomaly episode so progress or a new failure streak starts a fresh one. */
  episodeKey: string;
  alert: WatchdogAlert;
  title: string;
  why: string;
  createdAt: string;
}

const watchdogItemId = (taskId: string) => `${WATCHDOG_SOURCE}:${taskId}`;

interface WatchdogTaskRow {
  id: string;
  title: string;
  status: 'queued' | 'running';
  created_at: number;
  started_at: number | null;
  updated_at: number;
  currentStep: string | null;
  repository: string;
}

function lastProgressMs(ledger: Ledger, task: WatchdogTaskRow): number {
  let latest = task.started_at ?? task.created_at;
  if (task.updated_at > latest) latest = task.updated_at;
  const lastStep = ledger
    .stmt('SELECT at FROM task_step WHERE task_id = ? ORDER BY id DESC LIMIT 1')
    .get(task.id) as { at: number } | undefined;
  if (lastStep && lastStep.at > latest) latest = lastStep.at;
  const lastTurn = ledger
    .stmt('SELECT at FROM task_turn WHERE task_id = ? ORDER BY num DESC LIMIT 1')
    .get(task.id) as { at: number } | undefined;
  if (lastTurn && lastTurn.at > latest) latest = lastTurn.at;
  return latest;
}

function trailingToolFailures(
  ledger: Ledger,
  taskId: string,
  failureThreshold: number,
): { count: number; firstStepId: number; lastTitle?: string } {
  const latestTurnRow = ledger
    .stmt('SELECT num FROM task_turn WHERE task_id = ? ORDER BY num DESC LIMIT 1')
    .get(taskId) as { num: number } | undefined;
  const currentTurn = latestTurnRow?.num;
  // Fetch only lightweight columns (never 4 KB `detail` blobs) in reverse order.
  const limit = Math.max(failureThreshold * 4, 32);
  const steps = (
    currentTurn === undefined
      ? ledger
          .stmt(
            `SELECT id, title, status FROM task_step
             WHERE task_id = ? AND kind = 'tool'
             ORDER BY id DESC LIMIT ?`,
          )
          .all(taskId, limit)
      : ledger
          .stmt(
            `SELECT id, title, status FROM task_step
             WHERE task_id = ? AND kind = 'tool' AND (turn IS NULL OR turn = ?)
             ORDER BY id DESC LIMIT ?`,
          )
          .all(taskId, currentTurn, limit)
  ) as { id: number; title: string; status: string }[];
  let count = 0;
  let firstStepId = 0;
  let lastTitle: string | undefined;
  for (const step of steps) {
    if (step.status === 'failed') {
      if (count === 0) lastTitle = step.title;
      firstStepId = step.id;
      count++;
    } else if (step.status === 'done') {
      break;
    }
    // A `running` step after a burst of failures does not clear the streak until it finishes `done`.
  }
  return { count, firstStepId, ...(lastTitle ? { lastTitle } : {}) };
}

function formatMinutes(ms: number): number {
  return Math.max(1, Math.floor(ms / 60_000));
}

export class TaskWatchdog {
  private readonly options: WatchdogOptions;
  private readonly stopping = new AbortController();
  private readonly episodes = new Map<string, ActiveEpisode>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: WatchdogOptions) {
    this.options = options;
  }

  start(): void {
    this.schedule(this.options.firstMs ?? WATCHDOG_FIRST_MS);
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Active watchdog alerts, newest first. */
  alerts(): WatchdogAlert[] {
    return [...this.episodes.values()]
      .map((ep) => ep.alert)
      .sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt));
  }

  /** Active watchdog alert for one task, if any. */
  alertFor(taskId: string): WatchdogAlert | undefined {
    return this.episodes.get(taskId)?.alert;
  }

  /** Run one inspection pass deterministically at `now`. */
  check(now = Date.now()): WatchdogAlert[] {
    if (this.stopping.signal.aborted) return [];
    const { ledger } = this.options;
    const stallMs = this.options.stallMs ?? WATCHDOG_STALL_MS;
    const queuedStallMs = this.options.queuedStallMs ?? WATCHDOG_QUEUED_STALL_MS;
    const failureThreshold = this.options.failureLoopThreshold ?? WATCHDOG_FAILURE_LOOP;

    // Query only active (`queued` / `running`) tasks using the `task_status_updated` index,
    // avoiding hydrating all historical tasks on every 30-second tick.
    const tasks = ledger
      .stmt(
        `SELECT id, title, status, created_at, started_at, updated_at,
                current_step AS currentStep, COALESCE(repo_name, repository) AS repository
         FROM task WHERE status IN ('queued', 'running')`,
      )
      .all() as unknown as WatchdogTaskRow[];
    const activeIds = new Set<string>();
    const entries: NeedsYouEntry[] = [];
    const newlyTriggered: WatchdogAlert[] = [];

    for (const task of tasks) {
      const lastAt = lastProgressMs(ledger, task);
      const idleMs = Math.max(0, now - lastAt);
      const failures = trailingToolFailures(ledger, task.id, failureThreshold);

      let kind: WatchdogKind | undefined;
      let episodeKey: string | undefined;
      let title = '';
      let why = '';

      if (failures.count >= failureThreshold) {
        kind = 'failure-loop';
        episodeKey = `failure-loop:${task.id}:${failures.firstStepId}`;
        title = t('watchdog.loopTitle', { title: task.title });
        why = failures.lastTitle
          ? t('watchdog.loopWhyStep', { count: failures.count, step: failures.lastTitle })
          : t('watchdog.loopWhy', { count: failures.count });
      } else {
        const limit = task.status === 'queued' ? queuedStallMs : stallMs;
        if (idleMs >= limit) {
          kind = 'stalled';
          episodeKey = `stalled:${task.id}:${lastAt}`;
          title = t('watchdog.stalledTitle', { title: task.title });
          const minutes = formatMinutes(limit);
          why = task.currentStep
            ? t('watchdog.stalledWhyStep', { minutes, step: task.currentStep })
            : t('watchdog.stalledWhy', { minutes });
        }
      }

      if (!kind || !episodeKey) continue;
      activeIds.add(task.id);

      const existing = this.episodes.get(task.id);
      if (existing && existing.episodeKey === episodeKey) {
        // Keep alert metadata calm and stable across ticks; only refresh live counters on the snapshot.
        existing.alert = {
          ...existing.alert,
          idleMs,
          consecutiveFailures: failures.count,
          ...(task.currentStep ? { currentStep: task.currentStep } : {}),
        };
        entries.push({
          id: watchdogItemId(task.id),
          kind: 'event',
          rank: 10,
          title: existing.title,
          why: existing.why,
          createdAt: existing.createdAt,
          taskId: task.id,
          source: WATCHDOG_SOURCE,
          url: `/tasks/${task.id}`,
          ...(task.repository ? { repository: task.repository } : {}),
        });
        continue;
      }

      const detectedAt = new Date(now).toISOString();
      const alert: WatchdogAlert = {
        taskId: task.id,
        taskTitle: task.title,
        kind,
        detectedAt,
        reason: why,
        idleMs,
        consecutiveFailures: failures.count,
        ...(task.currentStep ? { currentStep: task.currentStep } : {}),
      };
      this.episodes.set(task.id, {
        episodeKey,
        alert,
        title,
        why,
        createdAt: detectedAt,
      });
      entries.push({
        id: watchdogItemId(task.id),
        kind: 'event',
        rank: 10,
        title,
        why,
        createdAt: detectedAt,
        taskId: task.id,
        source: WATCHDOG_SOURCE,
        url: `/tasks/${task.id}`,
        ...(task.repository ? { repository: task.repository } : {}),
      });
      newlyTriggered.push(alert);
    }

    for (const id of [...this.episodes.keys()]) {
      if (!activeIds.has(id)) this.episodes.delete(id);
    }

    ledger.needsYou.reconcile(WATCHDOG_SOURCE, entries, now);

    for (const alert of newlyTriggered) {
      ledger.audit.record(
        {
          taskId: alert.taskId,
          actor: 'watchdog',
          tool: `watchdog.${alert.kind}`,
          effect: 'read-only',
          what:
            alert.kind === 'stalled'
              ? t('watchdog.stalledTitle', { title: alert.taskTitle })
              : t('watchdog.loopTitle', { title: alert.taskTitle }),
          target: alert.taskTitle,
          decision: 'allowed',
          decidedBy: 'mode',
        },
        now,
      );
      try {
        this.options.onAlert?.(alert);
      } catch (err) {
        console.error(err);
      }
    }

    return newlyTriggered;
  }

  private schedule(ms: number): void {
    if (this.stopping.signal.aborted) return;
    this.timer = setTimeout(() => {
      try {
        this.check();
      } catch (err) {
        console.error(err);
      }
      this.schedule(this.options.intervalMs ?? WATCHDOG_INTERVAL_MS);
    }, ms);
    this.timer.unref?.();
  }
}
