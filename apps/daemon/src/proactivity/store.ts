// Durable suspend-and-resume approval checkpoint store (`deferred_call`, ARCHITECTURE 10).
// Keeps unattended approval cards restart-safe so approved actions re-verify `stillCurrent` and
// execute via `EventInbox` / `DeferredCallManager` even across daemon restarts.
import type { Ledger } from '../platform/ledger.ts';

export type DeferredCallState = 'waiting' | 'resuming' | 'resumed' | 'denied' | 'expired' | 'void';

export type StillCurrentSpec =
  | { kind: 'entity_fingerprint'; entityUri: string; expected: string }
  | { kind: 'push_fingerprint'; taskId: string }
  | { kind: 'none' };

export interface DeferredCallRecord {
  approvalId: string;
  loopId?: string;
  routineId?: string;
  runStartedAt?: number;
  actor: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  sessionCheckpoint: Record<string, unknown>;
  stillCurrent?: StillCurrentSpec;
  state: DeferredCallState;
  createdAt: number;
  updatedAt: number;
}

interface DeferredCallRow {
  approval_id: string;
  loop_id: string | null;
  routine_id: string | null;
  run_started_at: number | null;
  actor: string;
  tool_name: string;
  tool_args_json: string;
  session_checkpoint_json: string;
  still_current_json: string | null;
  state: DeferredCallState;
  created_at: number;
  updated_at: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toDeferredCall(row: DeferredCallRow): DeferredCallRecord {
  const stillCurrent = row.still_current_json
    ? safeJsonParse<StillCurrentSpec | undefined>(row.still_current_json, undefined)
    : undefined;
  return {
    approvalId: row.approval_id,
    ...(row.loop_id === null ? {} : { loopId: row.loop_id }),
    ...(row.routine_id === null ? {} : { routineId: row.routine_id }),
    ...(row.run_started_at === null ? {} : { runStartedAt: row.run_started_at }),
    actor: row.actor,
    toolName: row.tool_name,
    toolArgs: safeJsonParse<Record<string, unknown>>(row.tool_args_json, {}),
    sessionCheckpoint: safeJsonParse<Record<string, unknown>>(row.session_checkpoint_json, {}),
    ...(stillCurrent ? { stillCurrent } : {}),
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DeferredCallStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  insert(input: {
    approvalId: string;
    loopId?: string;
    routineId?: string;
    runStartedAt?: number;
    actor: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    sessionCheckpoint?: Record<string, unknown>;
    stillCurrent?: StillCurrentSpec;
    now?: number;
  }): DeferredCallRecord {
    const now = input.now ?? Date.now();
    this.ledger
      .stmt(
        `INSERT INTO deferred_call (
           approval_id, loop_id, routine_id, run_started_at, actor, tool_name,
           tool_args_json, session_checkpoint_json, still_current_json, state,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
      )
      .run(
        input.approvalId,
        input.loopId ?? null,
        input.routineId ?? null,
        input.runStartedAt ?? null,
        input.actor,
        input.toolName,
        JSON.stringify(input.toolArgs),
        JSON.stringify(input.sessionCheckpoint ?? {}),
        input.stillCurrent ? JSON.stringify(input.stillCurrent) : null,
        now,
        now,
      );
    return this.get(input.approvalId)!;
  }

  get(approvalId: string): DeferredCallRecord | undefined {
    const row = this.ledger
      .stmt('SELECT * FROM deferred_call WHERE approval_id = ?')
      .get(approvalId) as DeferredCallRow | undefined;
    return row ? toDeferredCall(row) : undefined;
  }

  has(approvalId: string): boolean {
    const row = this.ledger
      .stmt('SELECT 1 FROM deferred_call WHERE approval_id = ? LIMIT 1')
      .get(approvalId);
    return row !== undefined;
  }

  hasWaiting(approvalId: string): boolean {
    const row = this.ledger
      .stmt(`SELECT 1 FROM deferred_call WHERE approval_id = ? AND state = 'waiting' LIMIT 1`)
      .get(approvalId);
    return row !== undefined;
  }

  /** Atomically transition `waiting -> resuming`; returns false if already claimed or terminal. */
  markResuming(approvalId: string, now = Date.now()): boolean {
    const result = this.ledger
      .stmt(
        `UPDATE deferred_call
         SET state = 'resuming', updated_at = ?
         WHERE approval_id = ? AND state = 'waiting'`,
      )
      .run(now, approvalId);
    return result.changes > 0;
  }

  setState(approvalId: string, state: DeferredCallState, now = Date.now()): boolean {
    const result = this.ledger
      .stmt('UPDATE deferred_call SET state = ?, updated_at = ? WHERE approval_id = ?')
      .run(state, now, approvalId);
    return result.changes > 0;
  }

  listByState(state: DeferredCallState): DeferredCallRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM deferred_call WHERE state = ? ORDER BY created_at ASC')
      .all(state) as unknown as DeferredCallRow[];
    return rows.map(toDeferredCall);
  }
}

export class ProactivityStore {
  readonly deferred: DeferredCallStore;

  constructor(ledger: Ledger) {
    this.deferred = new DeferredCallStore(ledger);
  }
}
