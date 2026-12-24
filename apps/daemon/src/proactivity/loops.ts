// Open Loop Engine & stateful check bridge (ARCHITECTURE 5 & 10, PRODUCT 3.3).
// Bridges existing check routines and task watches onto the unified `open_loop` state machine,
// parses optional `[STATE: ...]` / `[SETTLED: ...]` sentinels from check runs, enforces
// `schedule_followup` bounds (<= 7d horizon, D1 ceiling, max 10 active), and expires overdue loops.
import type { Routine, RoutineSchedule } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { extractRunSummary } from '../routines/store.ts';
import type { RoutineOutcome } from '../routines/scheduler.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import type { InboxEvent } from './inbox.ts';
import type { ToolDiffObserver } from './observer.ts';
import type { OpenLoopRecord } from './store.ts';

export const MAX_ACTIVE_FOLLOWUPS = 10;
export const MAX_FOLLOWUP_HORIZON_DAYS = 7;
export const MAX_FOLLOWUP_HORIZON_MS = MAX_FOLLOWUP_HORIZON_DAYS * 24 * 60 * 60_000;
export const STATE_SUMMARY_MAX = 400;
const SETTLED_REASON_MAX = 240;

export interface ParsedCheckReply {
  /** Clean report body with `[STATE: ...]` and `[SETTLED: ...]` sentinel lines stripped. */
  text: string;
  /** Compact summary of the observed world state to carry into the next run. */
  stateSummary?: string;
  /** Non-empty when the model declared the check's `stopCondition` is satisfied. */
  settledReason?: string;
}

const STATE_LINE_RE = /^\s*\[STATE:\s*(.+?)\]\s*$/i;
const SETTLED_LINE_RE = /^\s*\[SETTLED:\s*(.+?)\]\s*$/i;

/**
 * Extract optional `[STATE: ...]` and `[SETTLED: ...]` sentinel lines from a check routine's
 * reply, keeping the visible report clean for the user.
 */
export function parseCheckStateReply(raw: string): ParsedCheckReply {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let stateSummary: string | undefined;
  let settledReason: string | undefined;

  for (const line of lines) {
    const stateMatch = line.match(STATE_LINE_RE);
    if (stateMatch && stateMatch[1]) {
      stateSummary = stateMatch[1].trim().slice(0, STATE_SUMMARY_MAX);
      continue;
    }
    const settledMatch = line.match(SETTLED_LINE_RE);
    if (settledMatch && settledMatch[1]) {
      settledReason = settledMatch[1].trim().slice(0, SETTLED_REASON_MAX);
      continue;
    }
    kept.push(line);
  }

  const text = kept.join('\n').trim();
  const fallbackState =
    stateSummary ?? (text ? extractRunSummary(text).slice(0, STATE_SUMMARY_MAX) : undefined);
  return {
    text,
    ...(fallbackState ? { stateSummary: fallbackState } : {}),
    ...(settledReason ? { settledReason } : {}),
  };
}

export interface ScheduleFollowupInput {
  title: string;
  checkText: string;
  /** ISO timestamp when this one-off read-only follow-up should run. */
  at: string;
  /** Optional plain-language condition under which the follow-up is considered settled. */
  stopCondition?: string;
  /** Optional ISO expiration timestamp (must be <= 7 days from now). */
  expiresAt?: string;
  now?: number;
}

export interface OpenLoopEngineOptions {
  ledger: Ledger;
  observer?: ToolDiffObserver;
  /** Periodic tick interval for reaping expired loops and probing tool-diff cues. Defaults to 60s. */
  intervalMs?: number;
  now?: () => number;
}

export class OpenLoopEngine {
  private readonly options: OpenLoopEngineOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private inflight: Promise<void> | undefined;

  constructor(options: OpenLoopEngineOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.syncExistingCheckRoutines();
    this.schedule(this.options.intervalMs ?? 60_000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick().finally(() => {
        if (!this.stopped) this.schedule(this.options.intervalMs ?? 60_000);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** One periodic maintenance pass: expire overdue loops and probe due tool-diff cues. */
  tick(now = this.now()): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = (async () => {
      try {
        this.reapExpiredLoops(now);
        if (this.options.observer) {
          await this.options.observer.probeDueLoops(now);
        }
      } catch (err) {
        console.error(redact(err instanceof Error ? err.message : String(err)));
      }
    })().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  /** Backfill `open_loop` mirrors for any existing check routines on startup. */
  syncExistingCheckRoutines(now = this.now()): void {
    const routines = this.options.ledger.routines.list();
    for (const routine of routines) {
      if (routine.kind !== 'check') continue;
      this.ensureForRoutine(routine, now);
    }
  }

  /** Ensure a check routine has a bridged `open_loop` row and keep core fields in sync. */
  ensureForRoutine(
    routine: Routine,
    now = this.now(),
    extra?: { stopCondition?: string; expiresAt?: number; followup?: boolean },
  ): OpenLoopRecord {
    const { ledger } = this.options;
    const existing = ledger.proactivity.loops.getByRoutineId(routine.id);
    const nextEvalAt = routine.nextRunAt ? Date.parse(routine.nextRunAt) : undefined;
    if (existing) {
      const nextStatus =
        existing.status === 'settled' || existing.status === 'archived'
          ? routine.enabled
            ? 'active'
            : existing.status
          : routine.enabled
            ? existing.status === 'waiting_deferred'
              ? 'waiting_deferred'
              : 'active'
            : 'dormant';
      return ledger.proactivity.loops.update(
        existing.id,
        {
          status: nextStatus,
          title: routine.title,
          intent: routine.text,
          ...(extra?.stopCondition !== undefined
            ? {
                stopCondition: extra.stopCondition.trim()
                  ? { kind: 'natural_language', summary: extra.stopCondition.trim() }
                  : null,
              }
            : {}),
          ...(extra?.expiresAt !== undefined ? { expiresAt: extra.expiresAt } : {}),
          ...(extra?.followup ? { stateMemory: { ...existing.stateMemory, followup: true } } : {}),
          nextEvalAt: Number.isFinite(nextEvalAt) ? nextEvalAt! : null,
        },
        now,
      )!;
    }

    return ledger.proactivity.loops.create({
      provenance: 'explicit',
      status: routine.enabled ? 'active' : 'dormant',
      title: routine.title,
      intent: routine.text,
      autonomyCeiling: 'D1',
      legacyRoutineId: routine.id,
      ...(extra?.stopCondition?.trim()
        ? { stopCondition: { kind: 'natural_language', summary: extra.stopCondition.trim() } }
        : {}),
      ...(extra?.expiresAt !== undefined ? { expiresAt: extra.expiresAt } : {}),
      ...(extra?.followup ? { stateMemory: { followup: true } } : {}),
      ...(Number.isFinite(nextEvalAt) ? { nextEvalAt: nextEvalAt! } : {}),
      now,
    });
  }

  /**
   * Update the bridged `open_loop` after a check routine finishes running:
   * - Always stores `lastStateSummary` (even on quiet runs).
   * - Automatically settles and disables the routine when `settledReason` is present or `expiresAt` passed.
   */
  onRoutineRan(
    routine: Routine,
    outcome: Exclude<RoutineOutcome, 'busy'>,
    now = this.now(),
  ): OpenLoopRecord | undefined {
    if (routine.kind !== 'check') return undefined;
    const { ledger } = this.options;
    const loop = this.ensureForRoutine(routine, now);
    const stateSummary =
      outcome.stateSummary?.trim() ||
      (outcome.status === 'done' ? extractRunSummary(outcome.result) : undefined);

    if (stateSummary) {
      ledger.proactivity.loops.mergeStateMemory(loop.id, { lastStateSummary: stateSummary }, now);
    }

    if (outcome.status === 'done' && outcome.settledReason) {
      const reason = outcome.settledReason.trim().slice(0, SETTLED_REASON_MAX);
      return ledger.atomic(() => {
        const settled = ledger.proactivity.loops.settle(loop.id, reason, now);
        if (routine.enabled) {
          ledger.routines.update(routine.id, { enabled: false }, now);
        }
        return settled;
      });
    }

    if (loop.expiresAt !== undefined && loop.expiresAt <= now) {
      return ledger.atomic(() => {
        const archived = ledger.proactivity.loops.archive(loop.id, 'expired', now);
        if (routine.enabled) {
          ledger.routines.update(routine.id, { enabled: false }, now);
        }
        return archived;
      });
    }

    return ledger.proactivity.loops.get(loop.id);
  }

  /** Archive overdue loops and disable their linked check routines so expired follow-ups never run late. */
  reapExpiredLoops(now = this.now()): OpenLoopRecord[] {
    const { ledger } = this.options;
    const expired = ledger.proactivity.loops.expireOverdue(now);
    for (const loop of expired) {
      if (loop.legacyRoutineId) {
        const routine = ledger.routines.get(loop.legacyRoutineId);
        if (routine?.enabled) {
          ledger.routines.update(routine.id, { enabled: false }, now);
        }
      }
    }
    return expired;
  }

  /**
   * Create a bounded one-off read-only follow-up check (`schedule_followup` tool):
   * enforces <= 7d horizon, D1 ceiling, and max 10 active follow-ups.
   */
  createFollowup(input: ScheduleFollowupInput): { routine: Routine; loop: OpenLoopRecord } {
    const now = input.now ?? this.now();
    const title = input.title.trim().slice(0, 120);
    const checkText = input.checkText.trim().slice(0, 2000);
    const atMs = Date.parse(input.at);
    if (!title || !checkText || !Number.isFinite(atMs)) {
      throw new UserError(t('proactivity.followup.badInput'));
    }
    if (atMs <= now) {
      throw new UserError(t('routine.inThePast'));
    }
    const maxHorizon = now + MAX_FOLLOWUP_HORIZON_MS;
    if (atMs > maxHorizon) {
      throw new UserError(
        t('proactivity.followup.expiresTooFar', { days: MAX_FOLLOWUP_HORIZON_DAYS }),
      );
    }
    let expiresAtMs = Math.min(maxHorizon, atMs + 24 * 60 * 60_000);
    if (input.expiresAt !== undefined) {
      const parsedExp = Date.parse(input.expiresAt);
      if (!Number.isFinite(parsedExp) || parsedExp < atMs) {
        throw new UserError(t('proactivity.followup.badInput'));
      }
      if (parsedExp > maxHorizon) {
        throw new UserError(
          t('proactivity.followup.expiresTooFar', { days: MAX_FOLLOWUP_HORIZON_DAYS }),
        );
      }
      expiresAtMs = parsedExp;
    }

    const { ledger } = this.options;
    // Reap expired follow-ups first so expired ones never block new ones.
    this.reapExpiredLoops(now);
    if (ledger.proactivity.loops.countActiveFollowups() >= MAX_ACTIVE_FOLLOWUPS) {
      throw new UserError(t('proactivity.followup.limitReached', { max: MAX_ACTIVE_FOLLOWUPS }));
    }

    const schedule: RoutineSchedule = { type: 'once', at: new Date(atMs).toISOString() };
    return ledger.atomic(() => {
      const routine = ledger.routines.create(
        {
          title,
          kind: 'check',
          schedule,
          text: checkText,
          quietWhenOk: true,
        },
        now,
      );
      const loop = this.ensureForRoutine(routine, now, {
        ...(input.stopCondition?.trim() ? { stopCondition: input.stopCondition.trim() } : {}),
        expiresAt: expiresAtMs,
        followup: true,
      });
      return { routine: ledger.routines.get(routine.id)!, loop };
    });
  }

  /** Inbox handler for `observer_delta` events: records telemetry and refreshes linked open loop state. */
  handleObserverDelta(event: InboxEvent): void {
    const payload = event.payload;
    const entityUri = typeof payload['entityUri'] === 'string' ? payload['entityUri'] : undefined;
    const loopId = typeof payload['loopId'] === 'string' ? payload['loopId'] : undefined;
    const nextFingerprint =
      typeof payload['nextFingerprint'] === 'string' ? payload['nextFingerprint'] : undefined;
    const now = this.now();
    const { ledger } = this.options;

    if (entityUri && ledger.proactivity.telemetry.isSuppressed(entityUri, now)) {
      ledger.proactivity.telemetry.record({
        ...(loopId ? { loopId } : {}),
        entityUri,
        ...(nextFingerprint ? { changeHash: nextFingerprint } : {}),
        action: 'silent',
        depth: 'D0',
        now,
      });
      return;
    }

    if (loopId) {
      const loop = ledger.proactivity.loops.get(loopId);
      if (loop && (loop.status === 'active' || loop.status === 'dormant')) {
        ledger.proactivity.loops.mergeStateMemory(
          loop.id,
          {
            ...(nextFingerprint ? { lastSurfacedHash: nextFingerprint } : {}),
          },
          now,
        );
      }
    }

    ledger.proactivity.telemetry.record({
      ...(loopId ? { loopId } : {}),
      ...(entityUri ? { entityUri } : {}),
      ...(nextFingerprint ? { changeHash: nextFingerprint } : {}),
      action: 'wait',
      depth: 'D1',
      now,
    });
  }
}
