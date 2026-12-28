// Runs routines when their time comes (PRODUCT 3.3). After start the scheduler waits briefly so
// plugins and connections can settle. Missed routines follow a fail-closed grace window by
// side-effect risk: checks only catch up within 10 minutes (otherwise marked missed; a one-off
// check asks in Needs you instead of running late), the brief catches up within 6 hours
// on the same local day, one-off reminders always deliver once (noting their original time when
// delayed more than 10 minutes), and repeating reminders catch up within 1 hour. Results live in the
// run records, never in the conversation: reminders also go to Needs you, reports to the Quokka panel.
import type { Routine } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { redact } from '../shared/redact.ts';
import { composeBrief } from './brief.ts';
import type { RoutineCheckPreGate, RoutineObservedDelta } from './check-probe.ts';
import { describeSchedule } from './schedule.ts';
import { BRIEF_CONFIRM_ID, BRIEF_SEEDED_KEY, urgentRoutineItemId } from './store.ts';

export { BRIEF_CONFIRM_ID };

export type RoutineOutcome =
  | {
      status: 'done' | 'failed';
      result: string;
      /** Full Markdown report body; defaults to `result` when omitted. */
      content?: string;
      /** Failure reason when `status === 'failed'`; defaults to `result` when omitted. */
      error?: string;
      /** True when a quiet-when-OK check found nothing notable to alert the user about. */
      quiet?: boolean;
      /** True when a quiet-when-OK check explicitly flagged an urgent finding that cannot wait. */
      urgent?: boolean;
      /** Compact state summary carried into the next run on `routine.last_state_summary`. */
      stateSummary?: string;
      /** Non-empty when the check's `stopCondition` was satisfied and it should settle & stop. */
      settledReason?: string;
    }
  | 'busy';

export interface CheckRunContext {
  /** Originally scheduled timestamp in ms; undefined when triggered manually via runNow(). */
  scheduledAt?: number;
  /** Wall-clock timestamp in ms when this run begins. */
  now: number;
  /** Optional zero-token read-only probe snapshot or field-level diff from `RoutineCheckPreGate`. */
  observed?: RoutineObservedDelta;
}

export interface SchedulerOptions {
  ledger: Ledger;
  /** Carries out a check; 'busy' when it cannot start now and should be tried again soon. */
  runCheck: (routine: Routine, context?: CheckRunContext) => Promise<RoutineOutcome>;
  /** Optional zero-token read-only probe pre-gate for checks with `watchProbe`. */
  preGate?: RoutineCheckPreGate;
  /** Optional hook invoked after a routine run finishes with `done` or `failed`. */
  onRoutineRan?: (routine: Routine, outcome: Exclude<RoutineOutcome, 'busy'>, now: number) => void;
  intervalMs?: number;
  /** Settle delay after start before the first due check; 20 seconds by default. */
  firstMs?: number;
}

/** A busy assistant is asked again this much later. */
const RETRY_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const INTERVAL_MS = 30_000;

/** Wait briefly after daemon startup so plugins and connections settle before running routines. */
export const STARTUP_DELAY_MS = 20_000;
/** Executable checks only catch up for brief restarts/jitter; beyond this, fail closed as missed. */
export const CHECK_GRACE_MS = 10 * 60_000;
/** Daily brief catches up within 6 hours on the same local calendar day. */
export const BRIEF_GRACE_MS = 6 * 60 * 60_000;
/** Repeating reminders catch up within 1 hour; one-off reminders never expire. */
export const REPEATING_REMINDER_GRACE_MS = 60 * 60_000;
/** Reminders delayed longer than this note their original scheduled time. */
export const LATE_NOTE_MS = 10 * 60_000;

const pad = (n: number) => String(n).padStart(2, '0');

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function formatScheduledWhen(scheduledAt: number, now: number): string {
  const at = new Date(scheduledAt);
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  if (sameLocalDay(scheduledAt, now)) return time;
  return t('routine.when.once', { month: at.getMonth() + 1, day: at.getDate(), time });
}

/** Whether a routine whose scheduled slot passed while offline may still catch up at `now`. */
export function isWithinGraceWindow(routine: Routine, scheduledAt: number, now: number): boolean {
  const lateMs = Math.max(0, now - scheduledAt);
  if (routine.kind === 'check') return lateMs <= CHECK_GRACE_MS;
  if (routine.kind === 'brief') return lateMs <= BRIEF_GRACE_MS && sameLocalDay(scheduledAt, now);
  if (routine.schedule.type === 'once') return true;
  return lateMs <= REPEATING_REMINDER_GRACE_MS;
}

/** The daily brief, created once on first start for weekdays at 9:00; deleting it keeps it gone. */
export function ensureBrief(ledger: Ledger, now = Date.now()): void {
  if (ledger.setting(BRIEF_SEEDED_KEY) === '1') return;
  ledger.atomic(() => {
    ledger.setSetting(BRIEF_SEEDED_KEY, '1');
    if (ledger.routines.list().some((r) => r.kind === 'brief')) return;
    const schedule = { type: 'daily' as const, time: '09:00', weekdays: true };
    ledger.routines.create(
      { title: t('routine.brief.title'), kind: 'brief', schedule, text: '', confirmed: false },
      now,
    );
    ledger.needsYou.put(
      {
        id: BRIEF_CONFIRM_ID,
        kind: 'question',
        rank: 15,
        title: t('routine.brief.confirmTitle', { when: describeSchedule(schedule) }),
        why: t('routine.brief.confirmWhy'),
        createdAt: new Date(now).toISOString(),
        source: 'routine',
        url: '/routines',
      },
      now,
    );
  });
}

export class Scheduler {
  private readonly options: SchedulerOptions;
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> | undefined;
  private readonly running = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.options = options;
  }

  start(): void {
    const schedule = (ms: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        void this.tick().finally(() => schedule(this.options.intervalMs ?? INTERVAL_MS));
      }, ms);
    };
    schedule(this.options.firstMs ?? STARTUP_DELAY_MS);
  }

  /**
   * Original scheduled slot preserved across busy-retry postponements so grace windows cannot
   * drift, bound to the exact postponed `retryAt` and `mutationVersion` so pausing, resuming, or
   * rescheduling invalidates any stale slot instead of dropping the new slot as missed.
   */
  private readonly postponedSlots = new Map<
    string,
    { scheduledAt: number; retryAt: number; version: number }
  >();

  private resolveScheduledAt(routineId: string, nextMs: number): number {
    const tracked = this.postponedSlots.get(routineId);
    if (
      tracked &&
      tracked.retryAt === nextMs &&
      tracked.version === this.options.ledger.routines.mutationVersion(routineId)
    ) {
      return tracked.scheduledAt;
    }
    if (tracked) this.postponedSlots.delete(routineId);
    return nextMs;
  }

  /** Run what is due now (or record missed if past its grace window). Never throws. */
  tick(now = Date.now()): Promise<void> {
    return (this.ticking ??= (async () => {
      for (const candidate of this.options.ledger.routines.due(now)) {
        if (this.stopped) return;
        if (this.running.has(candidate.id)) continue;
        // Re-read fresh state before acting: the user may have paused, rescheduled, or deleted
        // this routine while an earlier due routine in the same tick was running.
        const routine = this.options.ledger.routines.get(candidate.id);
        if (!routine || !routine.enabled || !routine.nextRunAt) {
          this.postponedSlots.delete(candidate.id);
          continue;
        }
        const nextMs = Date.parse(routine.nextRunAt);
        if (Number.isNaN(nextMs) || nextMs > now) {
          this.postponedSlots.delete(candidate.id);
          continue;
        }
        if (routine.expiresAt) {
          const expMs = Date.parse(routine.expiresAt);
          if (Number.isFinite(expMs) && expMs <= now) {
            this.postponedSlots.delete(candidate.id);
            this.options.ledger.routines.update(routine.id, { enabled: false }, now);
            continue;
          }
        }
        const scheduledAt = this.resolveScheduledAt(routine.id, nextMs);
        if (!isWithinGraceWindow(routine, scheduledAt, now)) {
          this.postponedSlots.delete(routine.id);
          this.recordMissed(routine, scheduledAt, now);
          continue;
        }
        await this.run(routine, scheduledAt, now);
      }
    })().finally(() => (this.ticking = undefined)));
  }

  /** Run a routine now, whatever its schedule. Resolves once it has run. */
  runNow(id: string): Promise<void> | undefined {
    const routine = this.options.ledger.routines.get(id);
    if (!routine) return undefined;
    return this.running.get(id) ?? this.run(routine, undefined, Date.now());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.ticking;
    await Promise.all(this.running.values());
  }

  private run(routine: Routine, scheduledAt: number | undefined, now: number): Promise<void> {
    const work = this.carryOut(routine, scheduledAt, now).finally(() =>
      this.running.delete(routine.id),
    );
    this.running.set(routine.id, work);
    return work;
  }

  private async carryOut(
    routine: Routine,
    scheduledAt: number | undefined,
    now: number,
  ): Promise<void> {
    const { ledger } = this.options;
    const startedAt = now;
    const wallStart = Date.now();
    const expectedNextRunAt = routine.nextRunAt ? Date.parse(routine.nextRunAt) : undefined;
    const startVersion = ledger.routines.mutationVersion(routine.id);
    ledger.routines.markRunning(routine.id, startedAt);
    let outcome: RoutineOutcome;
    let commitSnapshot: ((commitNow?: number) => void) | undefined;
    try {
      if (routine.kind === 'check') {
        const pre = this.options.preGate
          ? await this.options.preGate.evaluate(routine, {
              manual: scheduledAt === undefined,
              now,
            })
          : { kind: 'run' as const };
        if (pre.kind === 'unchanged') {
          outcome = {
            status: 'done',
            result: pre.summary,
            content: pre.summary,
            quiet: true,
          };
        } else {
          commitSnapshot = pre.commitSnapshot;
          outcome = await this.options.runCheck(routine, {
            ...(scheduledAt === undefined ? {} : { scheduledAt }),
            now,
            ...(pre.observed ? { observed: pre.observed } : {}),
          });
        }
      } else {
        outcome =
          routine.kind === 'brief'
            ? this.brief(routine, now)
            : this.remind(routine, scheduledAt, now);
      }
    } catch (err) {
      console.error(err);
      const message = redact((err as Error).message);
      outcome = { status: 'failed', result: message, error: message };
    }
    if (this.stopped && outcome === 'busy') {
      ledger.routines.clearRunning(routine.id, true, Date.now());
      return;
    }
    if (outcome === 'busy') {
      let postponed = false;
      if (
        scheduledAt !== undefined &&
        startVersion === ledger.routines.mutationVersion(routine.id)
      ) {
        const retryAt = now + RETRY_MS;
        postponed = ledger.routines.postpone(routine.id, retryAt, now, expectedNextRunAt);
        if (postponed) {
          this.postponedSlots.set(routine.id, {
            scheduledAt,
            retryAt,
            version: startVersion,
          });
        }
      }
      if (!postponed) {
        if (scheduledAt !== undefined) this.postponedSlots.delete(routine.id);
        ledger.routines.clearRunning(routine.id, true, Date.now());
      }
    } else {
      this.postponedSlots.delete(routine.id);
      const elapsed = Math.max(0, Date.now() - wallStart);
      const finishedAt = startedAt + elapsed;
      if (outcome.status === 'done') {
        try {
          commitSnapshot?.(finishedAt);
        } catch (err) {
          console.error(redact(err instanceof Error ? err.message : String(err)));
        }
      }
      const updated = ledger.routines.ran(
        routine.id,
        {
          ...outcome,
          startedAt,
        },
        finishedAt,
        { manual: scheduledAt === undefined },
      );
      ledger.routines.clearRunning(routine.id, false);
      if (
        updated &&
        routine.kind === 'check' &&
        outcome.status === 'done' &&
        !outcome.quiet &&
        outcome.urgent === true
      ) {
        const summary = (updated.report?.summary ?? outcome.result).trim().slice(0, 160);
        const url = updated.lastRunId
          ? `/routines/${routine.id}/runs/${updated.lastRunId}`
          : '/routines';
        ledger.needsYou.put(
          {
            id: urgentRoutineItemId(routine.id),
            kind: 'event',
            rank: 15,
            title: routine.title,
            why: summary,
            createdAt: new Date(finishedAt).toISOString(),
            source: 'routine',
            url,
            notify: true,
          },
          finishedAt,
        );
      }
      if (updated) {
        try {
          this.options.onRoutineRan?.(updated, outcome, finishedAt);
        } catch (err) {
          console.error(redact(err instanceof Error ? err.message : String(err)));
        }
      }
    }
  }

  private recordMissed(routine: Routine, scheduledAt: number, now: number): void {
    const { ledger } = this.options;
    const isOnceCheck = routine.kind === 'check' && routine.schedule.type === 'once';
    const result = t(isOnceCheck ? 'routine.missed.onceCheckResult' : 'routine.missed.result');
    ledger.atomic(() => {
      let content = result;
      if (isOnceCheck) {
        const when = formatScheduledWhen(scheduledAt, now);
        content = t('routine.missed.notice', { when, title: routine.title });
        ledger.needsYou.put(
          {
            id: `routine:${routine.id}`,
            kind: 'event',
            rank: 15,
            title: t('routine.missed.needsYouTitle', { title: routine.title }),
            why: t('routine.missed.needsYouWhy', { when }),
            createdAt: new Date(now).toISOString(),
            source: 'routine',
            url: '/routines',
          },
          now,
        );
      }
      ledger.routines.missed(routine.id, scheduledAt, result, now, content);
    });
  }

  private remind(routine: Routine, scheduledAt: number | undefined, now: number): RoutineOutcome {
    const { ledger } = this.options;
    const delayed = scheduledAt !== undefined && now - scheduledAt > LATE_NOTE_MS;
    const when = delayed ? formatScheduledWhen(scheduledAt, now) : undefined;
    const content = delayed
      ? t('routine.reminder.delayedText', { when: when!, text: routine.text })
      : routine.text;
    const why = delayed
      ? t('routine.reminder.whyDelayed', { title: routine.title, when: when! })
      : t('routine.reminder.why', { title: routine.title });
    const result = delayed
      ? t('routine.reminder.resultDelayed', { when: when! })
      : t('routine.reminder.result');
    ledger.needsYou.put(
      {
        id: `routine:${routine.id}`,
        kind: 'event',
        rank: 15,
        title: routine.text,
        why,
        createdAt: new Date(now).toISOString(),
        source: 'routine',
        url: '/assistant',
      },
      now,
    );
    return { status: 'done', result, content };
  }

  private brief(routine: Routine, now: number): RoutineOutcome {
    const { ledger } = this.options;
    const since = routine.lastRunAt ? Date.parse(routine.lastRunAt) : now - DAY_MS;
    const brief = composeBrief(ledger, since, now);
    return { status: 'done', result: brief.summary, content: brief.text };
  }
}
