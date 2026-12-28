// Task Watchdog: periodically inspects active tasks for prolonged stalls, repeated tool-failure
// loops, or unexpected bursts of worker approval cards in autonomous modes (PRODUCT 3.2). Runs
// deterministically against the ledger with zero extra model calls, never silently kills a user's
// task, skips waiting tasks for stall checks, surfaces alerts in Needs you (with automatic cleanup
// once progress resumes or the task ends), and posts a single quiet notice per anomaly episode into
// the main conversation.
import { t } from '@quokka/strings';
import type { NeedsYouEntry } from '../needs-you/store.ts';
import type { Ledger } from '../platform/ledger.ts';
import { readWorkerConfig } from './worker.ts';

export const WATCHDOG_SOURCE = 'watchdog';
export const WATCHDOG_INTERVAL_MS = 30_000;
export const WATCHDOG_FIRST_MS = 15_000;
export const WATCHDOG_STALL_MS = 10 * 60_000;
export const WATCHDOG_QUEUED_STALL_MS = 5 * 60_000;
export const WATCHDOG_FAILURE_LOOP = 5;
export const WATCHDOG_APPROVAL_BURST = 5;
export const WATCHDOG_APPROVAL_BURST_WINDOW_MS = 10 * 60_000;

export type WatchdogKind = 'stalled' | 'failure-loop' | 'approval-burst';

export interface WatchdogAlert {
  taskId: string;
  taskTitle: string;
  kind: WatchdogKind;
  detectedAt: string;
  reason: string;
  idleMs: number;
  consecutiveFailures: number;
  approvalBurstCount?: number;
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
  /** Worker approvals within `approvalBurstWindowMs` in an autonomous mode before flagging a burst; 5 by default. */
  approvalBurstThreshold?: number;
  /** Time window for counting approval bursts in the current turn; 10 minutes by default. */
  approvalBurstWindowMs?: number;
  /** Optional predicate returning whether `runtime` is configured for an autonomous approval mode. */
  isAutonomousMode?: (runtime: string) => boolean;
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
  runtime: string;
  status: 'queued' | 'running' | 'waiting';
  created_at: number;
  started_at: number | null;
  updated_at: number;
  currentStep: string | null;
  repository: string;
  closure: string | null;
}

const NON_AUTONOMOUS_MODES = new Set(['ask', 'default', 'untrusted', 'on-request', 'acceptEdits']);

function defaultIsAutonomousMode(ledger: Ledger, runtime: string): boolean {
  if (runtime === 'builtin') {
    const mode = ledger.setting('approval.mode') ?? 'ask';
    return mode === 'auto' || mode === 'full';
  }
  const configured = readWorkerConfig(ledger, runtime).approvalMode;
  if (configured) return !NON_AUTONOMOUS_MODES.has(configured);
  if (runtime === 'agy') return true; // agy defaults to `auto`
  if (runtime === 'codex') return false; // codex defaults to `on-request`
  if (runtime === 'claude') return false; // claude defaults to `acceptEdits`
  const globalMode = ledger.setting('approval.mode') ?? 'ask';
  return globalMode === 'auto' || globalMode === 'full';
}

function isClosurePaused(closureRaw: string | null): boolean {
  if (!closureRaw) return false;
  try {
    const parsed = JSON.parse(closureRaw) as { stage?: unknown };
    return parsed.stage === 'pending-next' || parsed.stage === 'watching';
  } catch {
    return false;
  }
}

function recentWorkerApprovalBurst(
  ledger: Ledger,
  taskId: string,
  windowStartMs: number,
): { count: number; firstApprovalId: string } {
  const latestTurnRow = ledger
    .stmt('SELECT at FROM task_turn WHERE task_id = ? ORDER BY num DESC LIMIT 1')
    .get(taskId) as { at: number } | undefined;
  const since = Math.max(windowStartMs, latestTurnRow?.at ?? 0);
  const rows = ledger
    .stmt(
      `SELECT id FROM approval
       WHERE task_id = ? AND confirm_floor = 0 AND actor LIKE 'worker:%' AND created_at >= ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(taskId, since) as { id: string }[];
  return { count: rows.length, firstApprovalId: rows[0]?.id ?? '' };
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
    const burstThreshold = this.options.approvalBurstThreshold ?? WATCHDOG_APPROVAL_BURST;
    const burstWindowMs = this.options.approvalBurstWindowMs ?? WATCHDOG_APPROVAL_BURST_WINDOW_MS;
    const isAutonomous =
      this.options.isAutonomousMode ??
      ((runtime: string) => defaultIsAutonomousMode(ledger, runtime));

    // Query only active (`queued` / `running` / `waiting`) tasks using the `task_status_updated`
    // index, avoiding hydrating all historical tasks on every 30-second tick.
    const tasks = ledger
      .stmt(
        `SELECT id, title, runtime, status, created_at, started_at, updated_at,
                current_step AS currentStep, COALESCE(repo_name, repository) AS repository,
                closure
         FROM task WHERE status IN ('queued', 'running', 'waiting')`,
      )
      .all() as unknown as WatchdogTaskRow[];
    const activeIds = new Set<string>();
    const entries: NeedsYouEntry[] = [];
    const newlyTriggered: WatchdogAlert[] = [];

    for (const task of tasks) {
      if (task.status === 'waiting' && isClosurePaused(task.closure)) continue;
      const lastAt = lastProgressMs(ledger, task);
      const idleMs = Math.max(0, now - lastAt);
      const failures =
        task.status === 'waiting'
          ? { count: 0, firstStepId: 0 }
          : trailingToolFailures(ledger, task.id, failureThreshold);
      const burst =
        task.status !== 'queued' && burstThreshold > 0 && isAutonomous(task.runtime)
          ? recentWorkerApprovalBurst(ledger, task.id, now - burstWindowMs)
          : { count: 0, firstApprovalId: '' };

      let kind: WatchdogKind | undefined;
      let episodeKey: string | undefined;
      let title = '';
      let why = '';

      if (burst.count >= burstThreshold && burst.firstApprovalId) {
        kind = 'approval-burst';
        episodeKey = `approval-burst:${task.id}:${burst.firstApprovalId}`;
        title = t('watchdog.approvalBurstTitle', { title: task.title });
        why = t('watchdog.approvalBurstWhy', { count: burst.count, runtime: task.runtime });
      } else if (task.status !== 'waiting' && failures.count >= failureThreshold) {
        kind = 'failure-loop';
        episodeKey = `failure-loop:${task.id}:${failures.firstStepId}`;
        title = t('watchdog.loopTitle', { title: task.title });
        why = failures.lastTitle
          ? t('watchdog.loopWhyStep', { count: failures.count, step: failures.lastTitle })
          : t('watchdog.loopWhy', { count: failures.count });
      } else if (task.status !== 'waiting') {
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
          ...(kind === 'approval-burst' ? { approvalBurstCount: burst.count } : {}),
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
          notify: true,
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
        ...(kind === 'approval-burst' ? { approvalBurstCount: burst.count } : {}),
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
        notify: true,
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
              : alert.kind === 'approval-burst'
                ? t('watchdog.approvalBurstTitle', { title: alert.taskTitle })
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
