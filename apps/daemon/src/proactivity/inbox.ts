// Durable Event Inbox and single-active consumer (ARCHITECTURE 10).
// Every background trigger (observer deltas, timers, approval decisions, task endings, idle gaps)
// lands in SQLite first with optional idempotent `dedupe_key` and short-window burst merging via
// `coalesce_key`. A single-active worker drains events in order and recovers any in-flight rows
// (`processing -> pending`) automatically after a daemon crash or restart.
import type { Ledger } from '../platform/ledger.ts';
import { redact } from '../shared/redact.ts';

export type InboxEventKind =
  | 'observer_delta'
  | 'timer_due'
  | 'approval_resolved'
  | 'task_ended'
  | 'idle_entered'
  | 'manual_trigger';

export type InboxTrustLevel = 'first_party' | 'untrusted_external';

export type InboxStatus = 'pending' | 'processing' | 'done' | 'dead';

export interface InboxEventRow {
  seq: number;
  dedupe_key: string | null;
  coalesce_key: string | null;
  kind: InboxEventKind;
  trust_level: InboxTrustLevel;
  payload_json: string;
  status: InboxStatus;
  attempts: number;
  available_at: number;
  created_at: number;
  updated_at: number;
  last_error: string | null;
}

export interface InboxEvent<T = Record<string, unknown>> {
  seq: number;
  dedupeKey?: string;
  coalesceKey?: string;
  kind: InboxEventKind;
  trustLevel: InboxTrustLevel;
  payload: T;
  status: InboxStatus;
  attempts: number;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

export interface EnqueueInboxInput {
  kind: InboxEventKind;
  trustLevel: InboxTrustLevel;
  payload: Record<string, unknown>;
  /** Exact idempotency key: if a row with the same key already exists, nothing is inserted. */
  dedupeKey?: string;
  /** Short-window burst merge key: pending events within `coalesceWindowMs` merge into one row. */
  coalesceKey?: string;
  /** Coalescing window in ms when `coalesceKey` is set. Defaults to 15 seconds. */
  coalesceWindowMs?: number;
  /** Optional delivery delay in ms from `now` (e.g. short debounce window). Defaults to 0. */
  delayMs?: number;
  /** What the merged row carries when this event joins a pending one. By default this payload. */
  mergePayload?: (
    pending: Record<string, unknown>,
    latest: Record<string, unknown>,
  ) => Record<string, unknown>;
  now?: number;
}

export interface EnqueueInboxResult {
  seq: number;
  deduplicated: boolean;
  coalesced: boolean;
}

export const DEFAULT_COALESCE_WINDOW_MS = 15_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 60_000;
export const INBOX_KEEP_MS = 14 * 24 * 60 * 60_000;

function toEvent(row: InboxEventRow): InboxEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    seq: row.seq,
    ...(row.dedupe_key === null ? {} : { dedupeKey: row.dedupe_key }),
    ...(row.coalesce_key === null ? {} : { coalesceKey: row.coalesce_key }),
    kind: row.kind,
    trustLevel: row.trust_level,
    payload,
    status: row.status,
    attempts: row.attempts,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
  };
}

export class EventInboxStore {
  private readonly ledger: Ledger;
  private readonly listeners = new Set<() => void>();

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Subscribe to newly committed pending events so the single-active worker wakes immediately. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    this.ledger.afterCommit(() => {
      for (const listener of this.listeners) {
        try {
          listener();
        } catch (err) {
          console.error(redact(err instanceof Error ? err.message : String(err)));
        }
      }
    });
  }

  /**
   * Append an event durably into `event_inbox`, honoring `dedupeKey` idempotency and
   * `coalesceKey` short-window burst merging. Safe to call inside an existing `ledger.atomic()`.
   */
  enqueue(input: EnqueueInboxInput): EnqueueInboxResult {
    const now = input.now ?? Date.now();
    const availableAt = now + Math.max(0, input.delayMs ?? 0);
    const dedupeKey = input.dedupeKey?.trim() || undefined;
    const coalesceKey = input.coalesceKey?.trim() || undefined;
    const coalesceWindowMs = Math.max(0, input.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS);

    return this.ledger.atomic(() => {
      if (dedupeKey) {
        const existing = this.ledger
          .stmt('SELECT seq FROM event_inbox WHERE dedupe_key = ?')
          .get(dedupeKey) as { seq: number } | undefined;
        if (existing) {
          return { seq: existing.seq, deduplicated: true, coalesced: false };
        }
      }

      if (coalesceKey && coalesceWindowMs > 0) {
        const pending = this.ledger
          .stmt(
            `SELECT seq, payload_json, available_at, trust_level
             FROM event_inbox
             WHERE coalesce_key = ? AND status = 'pending' AND created_at >= ?
             ORDER BY seq DESC
             LIMIT 1`,
          )
          .get(coalesceKey, now - coalesceWindowMs) as
          | {
              seq: number;
              payload_json: string;
              available_at: number;
              trust_level: InboxTrustLevel;
            }
          | undefined;
        if (pending) {
          let prevCount = 1;
          try {
            const parsed = JSON.parse(pending.payload_json) as Record<string, unknown>;
            if (typeof parsed['coalescedCount'] === 'number' && parsed['coalescedCount'] >= 1) {
              prevCount = parsed['coalescedCount'];
            }
          } catch {
            prevCount = 1;
          }
          let latest = input.payload;
          if (input.mergePayload) {
            try {
              latest = input.mergePayload(
                JSON.parse(pending.payload_json) as Record<string, unknown>,
                input.payload,
              );
            } catch {
              latest = input.payload;
            }
          }
          const mergedPayload = {
            ...latest,
            coalescedCount: prevCount + 1,
          };
          // Never upgrade an untrusted event to first_party during coalescing.
          const mergedTrust: InboxTrustLevel =
            pending.trust_level === 'untrusted_external' ||
            input.trustLevel === 'untrusted_external'
              ? 'untrusted_external'
              : 'first_party';
          const nextAvailableAt = Math.max(pending.available_at, availableAt);
          this.ledger
            .stmt(
              `UPDATE event_inbox
               SET payload_json = ?, trust_level = ?, available_at = ?, updated_at = ?
               WHERE seq = ?`,
            )
            .run(JSON.stringify(mergedPayload), mergedTrust, nextAvailableAt, now, pending.seq);
          this.notify();
          return { seq: pending.seq, deduplicated: false, coalesced: true };
        }
      }

      const info = this.ledger
        .stmt(
          `INSERT INTO event_inbox
             (dedupe_key, coalesce_key, kind, trust_level, payload_json, status, attempts,
              available_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          dedupeKey ?? null,
          coalesceKey ?? null,
          input.kind,
          input.trustLevel,
          JSON.stringify(input.payload),
          availableAt,
          now,
          now,
        );
      this.notify();
      return { seq: Number(info.lastInsertRowid), deduplicated: false, coalesced: false };
    });
  }

  /** Reset any rows left in `processing` by a previous daemon crash back to `pending`. */
  recoverInFlight(now = Date.now()): number {
    const info = this.ledger
      .stmt(
        `UPDATE event_inbox
         SET status = 'pending', updated_at = ?
         WHERE status = 'processing'`,
      )
      .run(now);
    return Number(info.changes);
  }

  /** Atomically claim the oldest ready pending event, transitioning it to `processing`. */
  claimNext(now = Date.now()): InboxEvent | undefined {
    return this.ledger.atomic(() => {
      const row = this.ledger
        .stmt(
          `SELECT * FROM event_inbox
           WHERE status = 'pending' AND available_at <= ?
           ORDER BY available_at ASC, seq ASC
           LIMIT 1`,
        )
        .get(now) as InboxEventRow | undefined;
      if (!row) return undefined;
      const updated = this.ledger
        .stmt(
          `UPDATE event_inbox
           SET status = 'processing', attempts = attempts + 1, updated_at = ?
           WHERE seq = ? AND status = 'pending'`,
        )
        .run(now, row.seq);
      if (Number(updated.changes) === 0) return undefined;
      return toEvent({
        ...row,
        status: 'processing',
        attempts: row.attempts + 1,
        updated_at: now,
      });
    });
  }

  /** Next scheduled `available_at` timestamp among pending events, for precise timer wakeup. */
  nextAvailableAt(): number | undefined {
    const row = this.ledger
      .stmt(
        `SELECT MIN(available_at) AS next_at
         FROM event_inbox
         WHERE status = 'pending'`,
      )
      .get() as { next_at: number | null } | undefined;
    return row?.next_at ?? undefined;
  }

  complete(seq: number, now = Date.now()): void {
    this.ledger
      .stmt(
        `UPDATE event_inbox
         SET status = 'done', updated_at = ?, last_error = NULL
         WHERE seq = ?`,
      )
      .run(now, seq);
  }

  /** Record a handler failure: schedules exponential retry or moves to `dead` after max attempts. */
  fail(
    seq: number,
    error: string,
    options: { now?: number; maxAttempts?: number; retryDelayMs?: number } = {},
  ): InboxStatus {
    const now = options.now ?? Date.now();
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const cleanedError = redact(error).slice(0, 500);
    return this.ledger.atomic(() => {
      const row = this.ledger.stmt('SELECT attempts FROM event_inbox WHERE seq = ?').get(seq) as
        { attempts: number } | undefined;
      const attempts = row?.attempts ?? maxAttempts;
      if (attempts >= maxAttempts) {
        this.ledger
          .stmt(
            `UPDATE event_inbox
             SET status = 'dead', updated_at = ?, last_error = ?
             WHERE seq = ?`,
          )
          .run(now, cleanedError, seq);
        return 'dead';
      }
      const backoff =
        options.retryDelayMs ??
        Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempts - 1));
      this.ledger
        .stmt(
          `UPDATE event_inbox
           SET status = 'pending', available_at = ?, updated_at = ?, last_error = ?
           WHERE seq = ?`,
        )
        .run(now + backoff, now, cleanedError, seq);
      return 'pending';
    });
  }

  get(seq: number): InboxEvent | undefined {
    const row = this.ledger.stmt('SELECT * FROM event_inbox WHERE seq = ?').get(seq) as
      InboxEventRow | undefined;
    return row ? toEvent(row) : undefined;
  }

  list(
    options: { status?: InboxStatus; kind?: InboxEventKind; limit?: number } = {},
  ): InboxEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.status) {
      where.push('status = ?');
      params.push(options.status);
    }
    if (options.kind) {
      where.push('kind = ?');
      params.push(options.kind);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const rows = this.ledger.db
      .prepare(`SELECT * FROM event_inbox ${clause} ORDER BY seq ASC LIMIT ?`)
      .all(...params, limit) as unknown as InboxEventRow[];
    return rows.map(toEvent);
  }

  /** Remove completed and dead-lettered rows older than `beforeMs`. */
  prune(beforeMs: number): number {
    const info = this.ledger
      .stmt(
        `DELETE FROM event_inbox
         WHERE status IN ('done', 'dead') AND updated_at < ?`,
      )
      .run(beforeMs);
    return Number(info.changes);
  }
}

export type InboxHandler = (event: InboxEvent) => void | Promise<void>;

export interface InboxWorkerOptions {
  inbox: EventInboxStore;
  handlers: Partial<Record<InboxEventKind, InboxHandler>>;
  maxAttempts?: number;
  /** Fallback poll interval in ms for safety alongside event-driven wakeups. Defaults to 5s. */
  pollIntervalMs?: number;
  now?: () => number;
}

/**
 * Single-active consumer over `EventInboxStore`. Processes one event at a time so concurrent
 * background reactions never thrash the ledger or main assistant lanes, and recovers in-flight
 * rows on start.
 */
export class InboxWorker {
  private readonly options: InboxWorkerOptions;
  private unsubscribe: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private stopped = true;
  private pendingWake = false;

  constructor(options: InboxWorkerOptions) {
    this.options = options;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.options.inbox.recoverInFlight(this.now());
    this.unsubscribe = this.options.inbox.subscribe(() => {
      this.wake();
    });
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.active;
  }

  /** Trigger an immediate drain cycle (resolves once all currently ready events are processed). */
  drain(): Promise<void> {
    if (this.active) {
      this.pendingWake = true;
      return this.active;
    }
    const run = this.loop().finally(() => {
      this.active = undefined;
      if (!this.stopped && this.pendingWake) {
        this.pendingWake = false;
        this.wake();
      } else if (!this.stopped) {
        this.armNextTimer();
      }
    });
    this.active = run;
    return run;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private wake(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    void this.drain();
  }

  private armNextTimer(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const nextAt = this.options.inbox.nextAvailableAt();
    const fallbackMs = this.options.pollIntervalMs ?? 5_000;
    const delayMs =
      nextAt === undefined ? fallbackMs : Math.max(25, Math.min(fallbackMs, nextAt - this.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.stopped) void this.drain();
    }, delayMs);
    this.timer.unref?.();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const event = this.options.inbox.claimNext(this.now());
      if (!event) return;
      const handler = this.options.handlers[event.kind];
      if (!handler) {
        // No handler registered for this kind in this configuration: mark done so it never spins.
        this.options.inbox.complete(event.seq, this.now());
        continue;
      }
      try {
        await handler(event);
        this.options.inbox.complete(event.seq, this.now());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.options.inbox.fail(event.seq, message, {
          now: this.now(),
          ...(this.options.maxAttempts === undefined
            ? {}
            : { maxAttempts: this.options.maxAttempts }),
        });
      }
    }
  }
}
