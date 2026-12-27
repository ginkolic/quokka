// Focus-Protected Proactive Outbox Dispatcher & Trust Calibration Feedback Loop (ARCHITECTURE 10).
// Decouples proactive decisions from user surfacing:
// - Holds non-critical `inquire`/`prepare_ready` items in `deferred_focus` while the user is
//   actively chatting (3m focus window) or while the assistant is mid-reply.
// - Surfaces ready items through Quokka's existing calm Needs you surface (`source = 'proactivity'`,
//   id `proactive:<id>`), preserving the single Living Quokka count badge (DESIGN 2).
// - Drains queued `digest` items deterministically into `composeBrief()`.
// - Closes the dismissal feedback loop: dismissing a proactive item applies exponential decaying
//   entity suppression (24h * 2^n, capped at 7d) and triggers the One-Way Trust Safety Valve
//   (auto-downshifting `open_loop.autonomy_ceiling` after 2 consecutive dismissals).
import type { ProactiveOutboxKind } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { redact } from '../shared/redact.ts';
import { FOCUS_WINDOW_MS, type OutboxEnqueuePort } from './decision.ts';
import type { AutonomyDepth, ProactiveOutboxRecord } from './store.ts';

export const PROACTIVE_NEEDS_YOU_SOURCE = 'proactivity';
export const PROACTIVE_NEEDS_YOU_PREFIX = 'proactive:';
export const BASE_SUPPRESS_MS = 24 * 60 * 60_000;
export const MAX_SUPPRESS_MS = 7 * 24 * 60 * 60_000;
export const TRUST_VALVE_DISMISSAL_THRESHOLD = 2;
const DEFAULT_OUTBOX_TTL_MS = 48 * 60 * 60_000;
const FLUSH_INTERVAL_MS = 30_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;

export function proactiveNeedsYouId(outboxId: string): string {
  return `${PROACTIVE_NEEDS_YOU_PREFIX}${outboxId}`;
}

export function parseProactiveOutboxId(needsYouId: string): string | undefined {
  if (!needsYouId.startsWith(PROACTIVE_NEEDS_YOU_PREFIX)) return undefined;
  const id = needsYouId.slice(PROACTIVE_NEEDS_YOU_PREFIX.length);
  return id || undefined;
}

export interface OutboxDispatcherOptions {
  ledger: Ledger;
  isAssistantBusy?: () => boolean;
  focusWindowMs?: number;
  intervalMs?: number;
  now?: () => number;
}

export interface DismissalFeedbackResult {
  outboxId?: string;
  suppressedUntil?: number;
  downshifted?: { loopId: string; previous: AutonomyDepth; next: AutonomyDepth };
}

export class OutboxDispatcher implements OutboxEnqueuePort {
  private readonly options: OutboxDispatcherOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;

  constructor(options: OutboxDispatcherOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(this.options.intervalMs ?? FLUSH_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try {
        this.flushDue();
      } catch (err) {
        console.error(redact(err instanceof Error ? err.message : String(err)));
      } finally {
        if (!this.stopped) this.schedule(this.options.intervalMs ?? FLUSH_INTERVAL_MS);
      }
    }, ms);
    this.timer.unref?.();
  }

  /** Determine if the user is currently in an active focus window (chatting or awaiting reply). */
  focusEndAt(now = this.now()): number | undefined {
    const windowMs =
      this.options.focusWindowMs ??
      this.options.ledger.proactivity.specs.getActive(now).spec.focusWindowMs ??
      FOCUS_WINDOW_MS;
    if (this.options.isAssistantBusy?.()) {
      return now + windowMs;
    }
    const latest = this.options.ledger.db
      .prepare(
        `SELECT at FROM chat_message
         WHERE context_scope = 'main' AND role = 'user'
         ORDER BY id DESC LIMIT 1`,
      )
      .get() as { at: number } | undefined;
    if (latest && now - latest.at < windowMs) {
      return latest.at + windowMs;
    }
    return undefined;
  }

  /**
   * Queue an item into `proactive_outbox` and either deliver immediately (if ready & outside focus
   * protection or critical), hold in `deferred_focus` until the user pauses, or leave queued for
   * the next Daily Brief (`kind === 'digest'`).
   */
  enqueueAndMaybeDeliver(input: {
    dedupeKey?: string;
    loopId?: string;
    entityUri?: string;
    changeHash?: string;
    kind: ProactiveOutboxKind;
    priority?: number;
    title: string;
    summary: string;
    payload?: Record<string, unknown>;
    critical?: boolean;
    ttlMs?: number;
    now?: number;
  }): { outboxId: string; status: string } {
    const now = input.now ?? this.now();
    const { ledger } = this.options;
    const isCritical =
      input.critical === true || (input.priority !== undefined && input.priority <= 5);
    const focusUntil = input.kind === 'digest' || isCritical ? undefined : this.focusEndAt(now);

    const { record, deduplicated } = ledger.proactivity.outbox.enqueue({
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.loopId ? { loopId: input.loopId } : {}),
      ...(input.entityUri ? { entityUri: input.entityUri } : {}),
      ...(input.changeHash ? { changeHash: input.changeHash } : {}),
      kind: input.kind,
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      title: input.title,
      summary: input.summary,
      ...(input.payload ? { payload: input.payload } : {}),
      status: focusUntil ? 'deferred_focus' : 'queued',
      deliverAfter: focusUntil ?? now,
      expiresAt: now + (input.ttlMs ?? DEFAULT_OUTBOX_TTL_MS),
      now,
    });

    if (deduplicated || input.kind === 'digest') {
      return { outboxId: record.id, status: record.status };
    }
    if (focusUntil) {
      return { outboxId: record.id, status: 'deferred_focus' };
    }
    this.deliverOne(record, now);
    return { outboxId: record.id, status: 'delivered' };
  }

  /** Expire stale outbox rows (settling unacted telemetry) and surface due non-digest items once outside focus protection. */
  flushDue(now = this.now()): ProactiveOutboxRecord[] {
    const { ledger } = this.options;
    const expired = ledger.proactivity.outbox.expireOverdueRecords(now);
    if (expired.length > 0) {
      ledger.atomic(() => {
        for (const item of expired) {
          if (item.needsYouId) {
            ledger.needsYou.remove(item.needsYouId, now);
          }
          ledger.proactivity.telemetry.setOutcomeByArtifactRef(`outbox:${item.id}`, 'expired', now);
        }
      });
    }
    const due = ledger.proactivity.outbox.listDueForSurfacing(now, 20);
    if (due.length === 0) return [];

    const focusUntil = this.focusEndAt(now);
    const delivered: ProactiveOutboxRecord[] = [];
    for (const item of due) {
      const isCritical = item.priority <= 5;
      if (focusUntil && !isCritical) {
        ledger.proactivity.outbox.markDeferredFocus(item.id, focusUntil, now);
        continue;
      }
      if (
        item.entityUri &&
        ledger.proactivity.telemetry.isSuppressed(item.entityUri, now) &&
        !isCritical
      ) {
        ledger.proactivity.outbox.markSuppressed(item.id, now);
        continue;
      }
      this.deliverOne(item, now);
      delivered.push(ledger.proactivity.outbox.get(item.id) ?? item);
    }
    return delivered;
  }

  private deliverOne(record: ProactiveOutboxRecord, now: number): void {
    const { ledger } = this.options;
    const nyId = proactiveNeedsYouId(record.id);
    const kind = record.kind === 'inquire' ? 'question' : 'event';
    const rank = record.kind === 'interrupt' ? 5 : 12;
    const suggestion =
      record.kind === 'prepare_ready'
        ? t('proactivity.outbox.prepareSuggestion')
        : record.kind === 'inquire'
          ? t('proactivity.outbox.inquireSuggestion')
          : undefined;

    ledger.atomic(() => {
      ledger.needsYou.put(
        {
          id: nyId,
          kind,
          rank,
          title: record.title,
          why: record.summary,
          createdAt: new Date(now).toISOString(),
          source: PROACTIVE_NEEDS_YOU_SOURCE,
          ...(suggestion ? { suggestion } : {}),
          ...(record.kind === 'interrupt' ? { notify: true } : {}),
        },
        now,
      );
      ledger.proactivity.outbox.markDelivered(record.id, nyId, now);
    });
  }

  /**
   * Drain queued `digest` items for deterministic inclusion in `composeBrief()`, marking them
   * `digested` so the same low-priority finding never repeats across consecutive briefs.
   */
  drainDigestsForBrief(now = this.now(), limit = 8): ProactiveOutboxRecord[] {
    const { ledger } = this.options;
    ledger.proactivity.outbox.expireOverdue(now);
    const items = ledger.proactivity.outbox.listQueuedDigests(now, limit);
    if (items.length > 0) {
      ledger.proactivity.outbox.markDigested(
        items.map((item) => item.id),
        now,
      );
    }
    return items;
  }

  /**
   * Close the positive feedback loop when the user engages with a proactive Needs you item
   * (e.g., clicks "问助手" on `proactive:<id>` or triggers its action): records `outcome = 'acted'`
   * in `proactive_ledger` so empirical `P(Act)` and counterfactual spec evolution observe real wins.
   */
  recordEngagement(
    target: { outboxId?: string; needsYouId?: string },
    outcome: 'acted' | 'approved' = 'acted',
    now = this.now(),
  ): { outboxId?: string } {
    const { ledger } = this.options;
    const resolvedOutboxId =
      target.outboxId ??
      (target.needsYouId ? parseProactiveOutboxId(target.needsYouId) : undefined);
    const record = resolvedOutboxId
      ? ledger.proactivity.outbox.get(resolvedOutboxId)
      : target.needsYouId
        ? ledger.proactivity.outbox.getByNeedsYouId(target.needsYouId)
        : undefined;
    if (!record) return {};

    const artifactRef = `outbox:${record.id}`;
    ledger.atomic(() => {
      const updated = ledger.proactivity.telemetry.setOutcomeByArtifactRef(
        artifactRef,
        outcome,
        now,
      );
      if (updated === 0 && !ledger.proactivity.telemetry.getOutcomeByArtifactRef(artifactRef)) {
        ledger.proactivity.telemetry.record({
          ...(record.loopId ? { loopId: record.loopId } : {}),
          ...(record.entityUri ? { entityUri: record.entityUri } : {}),
          ...(record.changeHash ? { changeHash: record.changeHash } : {}),
          action: record.kind === 'prepare_ready' ? 'prepare' : record.kind,
          depth: record.kind === 'prepare_ready' ? 'D2' : 'D1',
          artifactRef,
          outcome,
          now,
        });
      }
    });
    return { outboxId: record.id };
  }

  /**
   * Close the feedback loop when the user dismisses a proactive item (either from Needs you or
   * directly via `/api/proactivity/outbox/{id}/dismiss`):
   * 1. Marks the outbox row `suppressed` and removes any linked Needs you row.
   * 2. If the user had ALREADY positively engaged (`acted` / `approved` / `edited`), tidies up
   *    without recording a negative dismissal penalty or firing the trust valve.
   * 3. Otherwise computes exponential decaying suppression on `entityUri` (24h * 2^n, capped at 7d),
   *    records `outcome = 'dismissed'` in `proactive_ledger`, and fires the One-Way Trust Safety
   *    Valve when consecutive dismissals reach threshold (>= 2).
   */
  recordDismissal(
    target: { outboxId?: string; needsYouId?: string },
    now = this.now(),
  ): DismissalFeedbackResult {
    const { ledger } = this.options;
    const resolvedOutboxId =
      target.outboxId ??
      (target.needsYouId ? parseProactiveOutboxId(target.needsYouId) : undefined);
    const record = resolvedOutboxId
      ? ledger.proactivity.outbox.get(resolvedOutboxId)
      : target.needsYouId
        ? ledger.proactivity.outbox.getByNeedsYouId(target.needsYouId)
        : undefined;
    if (!record) return {};

    const artifactRef = `outbox:${record.id}`;
    const existingOutcome = ledger.proactivity.telemetry.getOutcomeByArtifactRef(artifactRef);
    if (
      existingOutcome === 'acted' ||
      existingOutcome === 'approved' ||
      existingOutcome === 'edited'
    ) {
      ledger.atomic(() => {
        ledger.proactivity.outbox.markSuppressed(record.id, now);
        if (record.needsYouId) {
          ledger.needsYou.remove(record.needsYouId, now);
        }
      });
      return { outboxId: record.id };
    }

    const priorDismissals = record.entityUri
      ? ledger.proactivity.telemetry.countDismissalsForEntity(record.entityUri, now - SEVEN_DAYS_MS)
      : 0;
    const baseSuppressMs =
      ledger.proactivity.specs.getActive(now).spec.suppressBaseHours * 60 * 60_000 ||
      BASE_SUPPRESS_MS;
    const suppressMs = Math.min(MAX_SUPPRESS_MS, baseSuppressMs * 2 ** priorDismissals);
    const suppressUntil = now + suppressMs;

    let downshifted: { loopId: string; previous: AutonomyDepth; next: AutonomyDepth } | undefined;

    ledger.atomic(() => {
      ledger.proactivity.outbox.markSuppressed(record.id, now);
      if (record.needsYouId) {
        ledger.needsYou.remove(record.needsYouId, now);
      }

      const updated = ledger.proactivity.telemetry.setOutcomeByArtifactRef(
        artifactRef,
        'dismissed',
        now,
        suppressUntil,
      );
      if (updated === 0) {
        ledger.proactivity.telemetry.record({
          ...(record.loopId ? { loopId: record.loopId } : {}),
          ...(record.entityUri ? { entityUri: record.entityUri } : {}),
          ...(record.changeHash ? { changeHash: record.changeHash } : {}),
          action: record.kind === 'prepare_ready' ? 'prepare' : record.kind,
          depth: record.kind === 'prepare_ready' ? 'D2' : 'D1',
          artifactRef,
          outcome: 'dismissed',
          suppressUntil,
          now,
        });
      }

      if (record.loopId) {
        const streak = ledger.proactivity.telemetry.countConsecutiveDismissals(record.loopId);
        if (streak >= TRUST_VALVE_DISMISSAL_THRESHOLD) {
          const loop = ledger.proactivity.loops.get(record.loopId);
          if (loop && loop.autonomyCeiling !== 'D0') {
            const order: readonly AutonomyDepth[] = ['D0', 'D1', 'D2', 'D3'];
            const idx = order.indexOf(loop.autonomyCeiling);
            const next = idx > 0 ? order[idx - 1]! : 'D0';
            const res = ledger.proactivity.loops.downshiftCeiling(
              record.loopId,
              t('proactivity.trustValve.downshifted', { ceiling: next }),
              now,
            );
            if (res && res.previous !== res.next) {
              downshifted = {
                loopId: record.loopId,
                previous: res.previous,
                next: res.next,
              };
            }
          }
        }
      }
    });

    return {
      outboxId: record.id,
      suppressedUntil: suppressUntil,
      ...(downshifted ? { downshifted } : {}),
    };
  }
}
