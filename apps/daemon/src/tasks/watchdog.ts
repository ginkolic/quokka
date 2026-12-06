// Task Watchdog: periodically inspects active tasks for prolonged stalls or repeated tool-failure
// loops (PRODUCT 3.2). Runs deterministically against the ledger with zero extra model calls, never
// silently kills a user's task, ignores tasks already waiting on an approval card, surfaces alerts
// in Needs you (with automatic cleanup once progress resumes or the task ends), and posts a single
// quiet notice per anomaly episode into the main conversation.
import { t } from '@quokka/strings';
import type { NeedsYouEntry } from '../needs-you/store.ts';
import type { Ledger } from '../platform/ledger.ts';
import { ENDED, type TaskRecord } from './store.ts';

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

function lastProgressMs(ledger: Ledger, task: TaskRecord): number {
  let latest = Date.parse(task.startedAt ?? task.createdAt);
  const updated = Date.parse(task.updatedAt);
  if (Number.isFinite(updated) && updated > latest) latest = updated;
  const steps = ledger.tasks.steps(task.id);
  const lastStep = steps.at(-1);
  if (lastStep) {
    const stepAt = Date.parse(lastStep.at);
    if (Number.isFinite(stepAt) && stepAt > latest) latest = stepAt;
  }
  const turns = ledger.tasks.turns(task.id);
  const lastTurn = turns.at(-1);
  if (lastTurn) {
    const turnAt = Date.parse(lastTurn.at);
    if (Number.isFinite(turnAt) && turnAt > latest) latest = turnAt;
  }
  return latest;
}

function trailingToolFailures(
  ledger: Ledger,
  taskId: string,
): { count: number; firstStepId: number; lastTitle?: string } {
  const steps = ledger.tasks.steps(taskId);
  if (steps.length === 0) return { count: 0, firstStepId: 0 };
  const turns = ledger.tasks.turns(taskId);
  const currentTurn = turns.at(-1)?.num;
  const relevant =
    currentTurn === undefined
      ? steps.filter((s) => s.kind === 'tool')
      : steps.filter((s) => s.kind === 'tool' && (s.turn === undefined || s.turn === currentTurn));
  let count = 0;
  let firstStepId = 0;
  let lastTitle: string | undefined;
  for (let i = relevant.length - 1; i >= 0; i--) {
    const step = relevant[i]!;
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

    const tasks = ledger.tasks.list();
    const activeIds = new Set<string>();
    const entries: NeedsYouEntry[] = [];
    const newlyTriggered: WatchdogAlert[] = [];

    for (const task of tasks) {
      // Never flag ended tasks or tasks already waiting on a human approval card.
      if (ENDED.includes(task.status) || task.status === 'waiting') continue;

      const lastAt = lastProgressMs(ledger, task);
      const idleMs = Math.max(0, now - lastAt);
      const failures = trailingToolFailures(ledger, task.id);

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
