// SQLite persistence stores for the Proactivity Kernel (Migrations 53–55, ARCHITECTURE 10):
// - ObservationSnapshotStore: L0 deterministic fingerprint baselines (`observation_snapshot`)
// - OpenLoopStore: unified prospective memory & stateful check/watch machine (`open_loop`)
// - DeferredCallStore: durable suspend-and-resume checkpoints (`deferred_call`)
// - WarmContextStore: TTL-bounded idle read-only evidence capsules (`warm_context`)
// - ProactiveLedgerStore: surfaced dedupe, decaying suppression, and telemetry (`proactive_ledger`)
import { randomUUID } from 'node:crypto';
import type {
  OpenLoopStatus,
  OpenLoopView,
  ProactiveEvolutionRunView,
  ProactiveOutboxItem,
  ProactiveOutboxKind,
  ProactiveOutboxStatus,
  ProactiveReplayScorecard,
  ProactiveSpecVersionView,
  WarmContextItem,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { DEFAULT_PROACTIVE_SPEC, validateProactiveSpec, type TypedProactiveSpec } from './spec.ts';

export type ObserverKind = 'tool_diff' | 'plugin_source' | 'ledger';
export type OpenLoopProvenance = 'explicit' | 'inferred';
export type AutonomyDepth = 'D0' | 'D1' | 'D2' | 'D3';
export type DeferredCallState = 'waiting' | 'resuming' | 'resumed' | 'denied' | 'expired' | 'void';
export type ProactiveAction =
  'silent' | 'wait' | 'precompute' | 'inquire' | 'prepare' | 'interrupt' | 'digest';
export type ProactiveOutcome =
  | 'acted'
  | 'approved'
  | 'edited'
  | 'snoozed'
  | 'dismissed'
  | 'resolved_elsewhere'
  | 'ignored'
  | 'hit'
  | 'expired';

export interface ObservationSnapshot {
  entityUri: string;
  observerKind: ObserverKind;
  fingerprint: string;
  stateJson: string;
  observedAt: number;
  changedAt: number;
}

export interface ActivationCue {
  entityUri: string;
  kind: 'tool_diff' | 'timer' | 'event';
  toolName?: string;
  args?: Record<string, unknown>;
  cadenceMs?: number;
}

export interface StopCondition {
  kind: 'natural_language' | 'expression';
  summary: string;
  expression?: string;
  resolutionEvidence?: string;
}

export interface OpenLoopStateMemory {
  lastStateSummary?: string;
  lastSurfacedHash?: string;
  deferredApprovalId?: string;
  followup?: boolean;
  notes?: string[];
  downshiftReason?: string;
}

export interface OpenLoopRecord {
  id: string;
  provenance: OpenLoopProvenance;
  status: OpenLoopStatus;
  title: string;
  intent: string;
  autonomyCeiling: AutonomyDepth;
  activationCues: ActivationCue[];
  stopCondition?: StopCondition;
  stateMemory: OpenLoopStateMemory;
  legacyRoutineId?: string;
  taskId?: string;
  nextEvalAt?: number;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
  settledReason?: string;
}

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

export interface WarmContextRecord {
  id: string;
  topicKey: string;
  predictedNeed: string;
  evidenceMd: string;
  sources: string[];
  sourceChatId?: number;
  loopId?: string;
  hitCount: number;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
}

export interface ProactiveOutboxRecord {
  id: string;
  dedupeKey?: string;
  loopId?: string;
  entityUri?: string;
  changeHash?: string;
  kind: ProactiveOutboxKind;
  priority: number;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  status: ProactiveOutboxStatus;
  deliverAfter: number;
  expiresAt?: number;
  deliveredAt?: number;
  needsYouId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveLedgerRecord {
  id: string;
  loopId?: string;
  entityUri?: string;
  changeHash?: string;
  action: ProactiveAction;
  depth: AutonomyDepth;
  channel?: string;
  artifactRef?: string;
  outcome?: ProactiveOutcome;
  suppressUntil?: number;
  tokensUsed: number;
  context?: Record<string, unknown>;
  createdAt: number;
  outcomeAt?: number;
}

export const WARM_CONTEXT_TTL_MS = 12 * 60 * 60_000;
export const WARM_CONTEXT_EVIDENCE_MAX = 1200;
export const PROACTIVE_LEDGER_KEEP_MS = 30 * 24 * 60 * 60_000;
export const PROACTIVE_OUTBOX_KEEP_MS = 30 * 24 * 60 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString();

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface SnapshotRow {
  entity_uri: string;
  observer_kind: ObserverKind;
  fingerprint: string;
  state_json: string;
  observed_at: number;
  changed_at: number;
}

interface OpenLoopRow {
  id: string;
  provenance: OpenLoopProvenance;
  status: OpenLoopStatus;
  title: string;
  intent: string;
  autonomy_ceiling: AutonomyDepth;
  activation_cues_json: string;
  stop_condition_json: string | null;
  state_memory_json: string;
  legacy_routine_id: string | null;
  task_id: string | null;
  next_eval_at: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  settled_at: number | null;
  settled_reason: string | null;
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

interface WarmContextRow {
  id: string;
  topic_key: string;
  predicted_need: string;
  evidence_md: string;
  sources_json: string;
  source_chat_id: number | null;
  loop_id: string | null;
  hit_count: number;
  created_at: number;
  expires_at: number;
  consumed_at: number | null;
}

interface ProactiveLedgerRow {
  id: string;
  loop_id: string | null;
  entity_uri: string | null;
  change_hash: string | null;
  action: ProactiveAction;
  depth: AutonomyDepth;
  channel: string | null;
  artifact_ref: string | null;
  outcome: ProactiveOutcome | null;
  suppress_until: number | null;
  tokens_used: number;
  context_json?: string | null;
  created_at: number;
  outcome_at: number | null;
}

function toSnapshot(row: SnapshotRow): ObservationSnapshot {
  return {
    entityUri: row.entity_uri,
    observerKind: row.observer_kind,
    fingerprint: row.fingerprint,
    stateJson: row.state_json,
    observedAt: row.observed_at,
    changedAt: row.changed_at,
  };
}

function toOpenLoop(row: OpenLoopRow): OpenLoopRecord {
  const stopCondition = row.stop_condition_json
    ? safeJsonParse<StopCondition | undefined>(row.stop_condition_json, undefined)
    : undefined;
  return {
    id: row.id,
    provenance: row.provenance,
    status: row.status,
    title: row.title,
    intent: row.intent,
    autonomyCeiling: row.autonomy_ceiling,
    activationCues: safeJsonParse<ActivationCue[]>(row.activation_cues_json, []),
    ...(stopCondition ? { stopCondition } : {}),
    stateMemory: safeJsonParse<OpenLoopStateMemory>(row.state_memory_json, {}),
    ...(row.legacy_routine_id === null ? {} : { legacyRoutineId: row.legacy_routine_id }),
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    ...(row.next_eval_at === null ? {} : { nextEvalAt: row.next_eval_at }),
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.settled_at === null ? {} : { settledAt: row.settled_at }),
    ...(row.settled_reason === null ? {} : { settledReason: row.settled_reason }),
  };
}

export function toOpenLoopView(loop: OpenLoopRecord): OpenLoopView {
  return {
    id: loop.id,
    provenance: loop.provenance,
    status: loop.status,
    title: loop.title,
    intent: loop.intent,
    autonomyCeiling: loop.autonomyCeiling,
    ...(loop.stopCondition?.summary ? { stopCondition: loop.stopCondition.summary } : {}),
    ...(loop.stateMemory.lastStateSummary
      ? { lastStateSummary: loop.stateMemory.lastStateSummary }
      : {}),
    ...(loop.legacyRoutineId ? { routineId: loop.legacyRoutineId } : {}),
    ...(loop.taskId ? { taskId: loop.taskId } : {}),
    ...(loop.nextEvalAt === undefined ? {} : { nextEvalAt: iso(loop.nextEvalAt) }),
    ...(loop.expiresAt === undefined ? {} : { expiresAt: iso(loop.expiresAt) }),
    updatedAt: iso(loop.updatedAt),
  };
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

function toWarmContext(row: WarmContextRow): WarmContextRecord {
  const parsedSources = safeJsonParse<unknown>(row.sources_json, []);
  const sources = Array.isArray(parsedSources)
    ? parsedSources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  return {
    id: row.id,
    topicKey: row.topic_key,
    predictedNeed: row.predicted_need,
    evidenceMd: row.evidence_md,
    sources,
    ...(row.source_chat_id === null ? {} : { sourceChatId: row.source_chat_id }),
    ...(row.loop_id === null ? {} : { loopId: row.loop_id }),
    hitCount: row.hit_count,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.consumed_at === null ? {} : { consumedAt: row.consumed_at }),
  };
}

export function toWarmContextItem(record: WarmContextRecord): WarmContextItem {
  return {
    id: record.id,
    topicKey: record.topicKey,
    predictedNeed: record.predictedNeed,
    evidenceSummary: record.evidenceMd,
    sources: record.sources,
    hitCount: record.hitCount,
    createdAt: iso(record.createdAt),
    expiresAt: iso(record.expiresAt),
  };
}

function toProactiveLedger(row: ProactiveLedgerRow): ProactiveLedgerRecord {
  const context = row.context_json
    ? safeJsonParse<Record<string, unknown> | undefined>(row.context_json, undefined)
    : undefined;
  return {
    id: row.id,
    ...(row.loop_id === null ? {} : { loopId: row.loop_id }),
    ...(row.entity_uri === null ? {} : { entityUri: row.entity_uri }),
    ...(row.change_hash === null ? {} : { changeHash: row.change_hash }),
    action: row.action,
    depth: row.depth,
    ...(row.channel === null ? {} : { channel: row.channel }),
    ...(row.artifact_ref === null ? {} : { artifactRef: row.artifact_ref }),
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ...(row.suppress_until === null ? {} : { suppressUntil: row.suppress_until }),
    tokensUsed: row.tokens_used,
    ...(context ? { context } : {}),
    createdAt: row.created_at,
    ...(row.outcome_at === null ? {} : { outcomeAt: row.outcome_at }),
  };
}

const MATCH_STOPWORDS = new Set([
  // Common Chinese conversational / filler bigrams that otherwise cause false warm-context hits.
  '用户',
  '下次',
  '可能',
  '大概',
  '概率',
  '追问',
  '询问',
  '查看',
  '看看',
  '看下',
  '一下',
  '状态',
  '情况',
  '进展',
  '结果',
  '内容',
  '信息',
  '问题',
  '任务',
  '最近',
  '现在',
  '目前',
  '今天',
  '这个',
  '那个',
  '什么',
  '怎么',
  '怎样',
  '如何',
  '可以',
  '帮我',
  '顺便',
  '确认',
  '了解',
  '继续',
  '如果',
  '需要',
  '是否',
  '已经',
  '还是',
  '以及',
  '关于',
  '一个',
  '相关',
  '或者',
  '之后',
  '之前',
  '时候',
  '进行',
  '完成',
  '处理',
  '准备',
  '安排',
  '计划',
  '关注',
  '检查',
  '更新',
  '最新',
  '没有',
  '不是',
  '就是',
  '因为',
  '所以',
  '但是',
  '然后',
  '还有',
  '这里',
  '那里',
  '一些',
  '所有',
  // Common English stopwords and generic tool verbs.
  'the',
  'for',
  'and',
  'with',
  'this',
  'that',
  'from',
  'have',
  'will',
  'what',
  'when',
  'where',
  'which',
  'how',
  'can',
  'are',
  'was',
  'were',
  'been',
  'has',
  'had',
  'not',
  'but',
  'all',
  'any',
  'user',
  'next',
  'check',
  'status',
  'task',
  'tasks',
  'list',
  'read',
  'get',
  'run',
  'info',
  'update',
  'latest',
  'recent',
  'about',
  'need',
  'needs',
  'help',
  'show',
  'view',
  'look',
]);

function isHighSpecificityToken(tok: string): boolean {
  return /[\d/#.-]/.test(tok) || /^[a-z]{4,}$/.test(tok);
}

/** Extract normalized search tokens (Latin words/identifiers + CJK bigrams) for zero-model overlap scoring. */
export function extractMatchTokens(text: string): Set<string> {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  const latin = lower.match(/[a-z0-9][a-z0-9._/#-]{1,}/g);
  if (latin) {
    for (const tok of latin) {
      if (tok.length >= 2 && !MATCH_STOPWORDS.has(tok)) tokens.add(tok);
      // Also index split segments of owner/repo or dotted paths so partial mentions match.
      if (tok.includes('/') || tok.includes('-') || tok.includes('_')) {
        for (const part of tok.split(/[/_.-]+/)) {
          if (part.length >= 2 && !MATCH_STOPWORDS.has(part)) tokens.add(part);
        }
      }
    }
  }
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i <= run.length - 2; i++) {
        const gram = run.slice(i, i + 2);
        if (!MATCH_STOPWORDS.has(gram)) tokens.add(gram);
      }
    }
  }
  return tokens;
}

export class ObservationSnapshotStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  get(entityUri: string): ObservationSnapshot | undefined {
    const row = this.ledger
      .stmt('SELECT * FROM observation_snapshot WHERE entity_uri = ?')
      .get(entityUri) as SnapshotRow | undefined;
    return row ? toSnapshot(row) : undefined;
  }

  upsert(input: ObservationSnapshot): ObservationSnapshot {
    this.ledger
      .stmt(
        `INSERT INTO observation_snapshot
           (entity_uri, observer_kind, fingerprint, state_json, observed_at, changed_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (entity_uri) DO UPDATE SET
           observer_kind = excluded.observer_kind,
           fingerprint = excluded.fingerprint,
           state_json = excluded.state_json,
           observed_at = excluded.observed_at,
           changed_at = excluded.changed_at`,
      )
      .run(
        input.entityUri,
        input.observerKind,
        input.fingerprint,
        input.stateJson,
        input.observedAt,
        input.changedAt,
      );
    return input;
  }

  touchObserved(entityUri: string, observedAt = Date.now()): void {
    this.ledger
      .stmt('UPDATE observation_snapshot SET observed_at = ? WHERE entity_uri = ?')
      .run(observedAt, entityUri);
  }

  list(limit = 100): ObservationSnapshot[] {
    const rows = this.ledger
      .stmt('SELECT * FROM observation_snapshot ORDER BY observed_at DESC LIMIT ?')
      .all(limit) as unknown as SnapshotRow[];
    return rows.map(toSnapshot);
  }

  delete(entityUri: string): boolean {
    const info = this.ledger
      .stmt('DELETE FROM observation_snapshot WHERE entity_uri = ?')
      .run(entityUri);
    return Number(info.changes) > 0;
  }
}

export interface CreateOpenLoopInput {
  id?: string;
  provenance: OpenLoopProvenance;
  status: OpenLoopStatus;
  title: string;
  intent: string;
  autonomyCeiling?: AutonomyDepth;
  activationCues?: ActivationCue[];
  stopCondition?: StopCondition;
  stateMemory?: OpenLoopStateMemory;
  legacyRoutineId?: string;
  taskId?: string;
  nextEvalAt?: number;
  expiresAt?: number;
  now?: number;
}

export class OpenLoopStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  create(input: CreateOpenLoopInput): OpenLoopRecord {
    const now = input.now ?? Date.now();
    const id = input.id ?? randomUUID();
    // Inferred loops are strictly capped at D0-D1 (ARCHITECTURE 10).
    const requestedCeiling = input.autonomyCeiling ?? 'D1';
    const ceiling: AutonomyDepth =
      input.provenance === 'inferred' && (requestedCeiling === 'D2' || requestedCeiling === 'D3')
        ? 'D1'
        : requestedCeiling;
    this.ledger
      .stmt(
        `INSERT INTO open_loop
           (id, provenance, status, title, intent, autonomy_ceiling, activation_cues_json,
            stop_condition_json, state_memory_json, legacy_routine_id, task_id,
            next_eval_at, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.provenance,
        input.status,
        input.title.trim(),
        input.intent.trim(),
        ceiling,
        JSON.stringify(input.activationCues ?? []),
        input.stopCondition ? JSON.stringify(input.stopCondition) : null,
        JSON.stringify(input.stateMemory ?? {}),
        input.legacyRoutineId ?? null,
        input.taskId ?? null,
        input.nextEvalAt ?? null,
        input.expiresAt ?? null,
        now,
        now,
      );
    return this.get(id)!;
  }

  get(id: string): OpenLoopRecord | undefined {
    const row = this.ledger.stmt('SELECT * FROM open_loop WHERE id = ?').get(id) as
      OpenLoopRow | undefined;
    return row ? toOpenLoop(row) : undefined;
  }

  getByRoutineId(routineId: string): OpenLoopRecord | undefined {
    const row = this.ledger
      .stmt('SELECT * FROM open_loop WHERE legacy_routine_id = ?')
      .get(routineId) as OpenLoopRow | undefined;
    return row ? toOpenLoop(row) : undefined;
  }

  getByTaskId(taskId: string): OpenLoopRecord | undefined {
    const row = this.ledger
      .stmt('SELECT * FROM open_loop WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(taskId) as OpenLoopRow | undefined;
    return row ? toOpenLoop(row) : undefined;
  }

  /** Find an active or candidate inferred loop with the same normalized title to avoid duplicates. */
  findInferredByTitle(title: string): OpenLoopRecord | undefined {
    const normalized = title.trim().toLowerCase();
    const rows = this.ledger
      .stmt(
        `SELECT * FROM open_loop
         WHERE provenance = 'inferred' AND status IN ('candidate', 'active')`,
      )
      .all() as unknown as OpenLoopRow[];
    const match = rows.find((r) => r.title.trim().toLowerCase() === normalized);
    return match ? toOpenLoop(match) : undefined;
  }

  list(options: { statuses?: readonly OpenLoopStatus[]; limit?: number } = {}): OpenLoopRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    if (options.statuses && options.statuses.length > 0) {
      const placeholders = options.statuses.map(() => '?').join(', ');
      const rows = this.ledger.db
        .prepare(
          `SELECT * FROM open_loop
           WHERE status IN (${placeholders})
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(...options.statuses, limit) as unknown as OpenLoopRow[];
      return rows.map(toOpenLoop);
    }
    const rows = this.ledger.db
      .prepare('SELECT * FROM open_loop ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as OpenLoopRow[];
    return rows.map(toOpenLoop);
  }

  /** Active loops whose `next_eval_at <= now` and have not expired. */
  due(now = Date.now(), limit = 50): OpenLoopRecord[] {
    const rows = this.ledger
      .stmt(
        `SELECT * FROM open_loop
         WHERE status = 'active' AND next_eval_at IS NOT NULL AND next_eval_at <= ?
         ORDER BY next_eval_at ASC
         LIMIT ?`,
      )
      .all(now, limit) as unknown as OpenLoopRow[];
    return rows.map(toOpenLoop);
  }

  /** Count active/waiting explicit assistant-scheduled follow-ups (`stateMemory.followup === true`). */
  countActiveFollowups(): number {
    const rows = this.ledger
      .stmt(
        `SELECT state_memory_json FROM open_loop
         WHERE status IN ('active', 'waiting_deferred')`,
      )
      .all() as unknown as { state_memory_json: string }[];
    let count = 0;
    for (const row of rows) {
      const mem = safeJsonParse<OpenLoopStateMemory>(row.state_memory_json, {});
      if (mem.followup === true) count++;
    }
    return count;
  }

  update(
    id: string,
    patch: {
      status?: OpenLoopStatus;
      title?: string;
      intent?: string;
      autonomyCeiling?: AutonomyDepth;
      activationCues?: ActivationCue[];
      stopCondition?: StopCondition | null;
      stateMemory?: OpenLoopStateMemory;
      nextEvalAt?: number | null;
      expiresAt?: number | null;
      settledAt?: number | null;
      settledReason?: string | null;
    },
    now = Date.now(),
  ): OpenLoopRecord | undefined {
    return this.ledger.atomic(() => {
      const current = this.get(id);
      if (!current) return undefined;
      const requestedCeiling = patch.autonomyCeiling ?? current.autonomyCeiling;
      const ceiling: AutonomyDepth =
        current.provenance === 'inferred' &&
        (requestedCeiling === 'D2' || requestedCeiling === 'D3')
          ? 'D1'
          : requestedCeiling;
      const stopCondition =
        patch.stopCondition === undefined
          ? current.stopCondition
          : patch.stopCondition === null
            ? undefined
            : patch.stopCondition;
      const stateMemory = patch.stateMemory ?? current.stateMemory;
      const nextEvalAt =
        patch.nextEvalAt === undefined
          ? current.nextEvalAt
          : patch.nextEvalAt === null
            ? undefined
            : patch.nextEvalAt;
      const expiresAt =
        patch.expiresAt === undefined
          ? current.expiresAt
          : patch.expiresAt === null
            ? undefined
            : patch.expiresAt;
      const settledAt =
        patch.settledAt === undefined
          ? current.settledAt
          : patch.settledAt === null
            ? undefined
            : patch.settledAt;
      const settledReason =
        patch.settledReason === undefined
          ? current.settledReason
          : patch.settledReason === null
            ? undefined
            : patch.settledReason;

      this.ledger
        .stmt(
          `UPDATE open_loop
           SET status = ?, title = ?, intent = ?, autonomy_ceiling = ?,
               activation_cues_json = ?, stop_condition_json = ?, state_memory_json = ?,
               next_eval_at = ?, expires_at = ?, settled_at = ?, settled_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.status ?? current.status,
          (patch.title ?? current.title).trim(),
          (patch.intent ?? current.intent).trim(),
          ceiling,
          JSON.stringify(patch.activationCues ?? current.activationCues),
          stopCondition ? JSON.stringify(stopCondition) : null,
          JSON.stringify(stateMemory),
          nextEvalAt ?? null,
          expiresAt ?? null,
          settledAt ?? null,
          settledReason ?? null,
          now,
          id,
        );
      return this.get(id);
    });
  }

  mergeStateMemory(
    id: string,
    delta: Partial<OpenLoopStateMemory>,
    now = Date.now(),
  ): OpenLoopRecord | undefined {
    return this.ledger.atomic(() => {
      const current = this.get(id);
      if (!current) return undefined;
      const merged: OpenLoopStateMemory = {
        ...current.stateMemory,
        ...delta,
      };
      return this.update(id, { stateMemory: merged }, now);
    });
  }

  confirmCandidate(id: string, now = Date.now()): OpenLoopRecord | undefined {
    return this.ledger.atomic(() => {
      const current = this.get(id);
      if (!current || current.status !== 'candidate') return undefined;
      // Once explicitly confirmed by the user, promote provenance to explicit and activate.
      this.ledger
        .stmt(
          `UPDATE open_loop
           SET provenance = 'explicit', status = 'active', updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id);
      return this.get(id);
    });
  }

  settle(id: string, reason: string, now = Date.now()): OpenLoopRecord | undefined {
    return this.update(
      id,
      {
        status: 'settled',
        nextEvalAt: null,
        settledAt: now,
        settledReason: reason.trim().slice(0, 300),
      },
      now,
    );
  }

  archive(id: string, reason?: string, now = Date.now()): OpenLoopRecord | undefined {
    return this.update(
      id,
      {
        status: 'archived',
        nextEvalAt: null,
        settledAt: now,
        ...(reason ? { settledReason: reason.trim().slice(0, 300) } : {}),
      },
      now,
    );
  }

  /** Expire any active/candidate loops whose `expires_at <= now`. Returns expired records. */
  expireOverdue(now = Date.now()): OpenLoopRecord[] {
    return this.ledger.atomic(() => {
      const rows = this.ledger
        .stmt(
          `SELECT * FROM open_loop
           WHERE status IN ('candidate', 'active', 'dormant')
             AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .all(now) as unknown as OpenLoopRow[];
      const expired: OpenLoopRecord[] = [];
      for (const row of rows) {
        this.ledger
          .stmt(
            `UPDATE open_loop
             SET status = 'archived', next_eval_at = NULL, settled_at = ?,
                 settled_reason = 'expired', updated_at = ?
             WHERE id = ?`,
          )
          .run(now, now, row.id);
        const updated = this.get(row.id);
        if (updated) expired.push(updated);
      }
      return expired;
    });
  }

  /**
   * One-Way Trust Safety Valve: downshift a loop's `autonomy_ceiling` by one tier
   * (`D3 -> D2 -> D1 -> D0`) after repeated user dismissals. Never upshifts.
   */
  downshiftCeiling(
    id: string,
    reason: string,
    now = Date.now(),
  ): { loop: OpenLoopRecord; previous: AutonomyDepth; next: AutonomyDepth } | undefined {
    const order: readonly AutonomyDepth[] = ['D0', 'D1', 'D2', 'D3'];
    return this.ledger.atomic(() => {
      const current = this.get(id);
      if (!current) return undefined;
      const idx = order.indexOf(current.autonomyCeiling);
      const next = idx > 0 ? order[idx - 1]! : 'D0';
      if (next === current.autonomyCeiling) {
        return { loop: current, previous: current.autonomyCeiling, next };
      }
      const notes = [...(current.stateMemory.notes ?? []), reason].slice(-8);
      const updated = this.update(
        id,
        {
          autonomyCeiling: next,
          stateMemory: { ...current.stateMemory, downshiftReason: reason, notes },
        },
        now,
      )!;
      return { loop: updated, previous: current.autonomyCeiling, next };
    });
  }

  countByStatus(): Record<OpenLoopStatus, number> {
    const counts: Record<OpenLoopStatus, number> = {
      candidate: 0,
      active: 0,
      waiting_deferred: 0,
      dormant: 0,
      settled: 0,
      archived: 0,
    };
    const rows = this.ledger
      .stmt('SELECT status, COUNT(*) AS count FROM open_loop GROUP BY status')
      .all() as unknown as { status: OpenLoopStatus; count: number }[];
    for (const row of rows) {
      if (row.status in counts) counts[row.status] = Number(row.count);
    }
    return counts;
  }
}

export interface CreateDeferredCallInput {
  approvalId: string;
  loopId?: string;
  routineId?: string;
  runStartedAt?: number;
  actor: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  sessionCheckpoint: Record<string, unknown>;
  stillCurrent?: StillCurrentSpec;
  now?: number;
}

export class DeferredCallStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  insert(input: CreateDeferredCallInput): DeferredCallRecord {
    const now = input.now ?? Date.now();
    this.ledger
      .stmt(
        `INSERT INTO deferred_call
           (approval_id, loop_id, routine_id, run_started_at, actor, tool_name,
            tool_args_json, session_checkpoint_json, still_current_json, state,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
      )
      .run(
        input.approvalId,
        input.loopId ?? null,
        input.routineId ?? null,
        input.runStartedAt ?? null,
        input.actor,
        input.toolName,
        JSON.stringify(input.toolArgs),
        JSON.stringify(input.sessionCheckpoint),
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
      .stmt('SELECT 1 AS ok FROM deferred_call WHERE approval_id = ?')
      .get(approvalId) as { ok: number } | undefined;
    return row !== undefined;
  }

  hasWaiting(approvalId: string): boolean {
    const row = this.ledger
      .stmt("SELECT 1 AS ok FROM deferred_call WHERE approval_id = ? AND state = 'waiting'")
      .get(approvalId) as { ok: number } | undefined;
    return row !== undefined;
  }

  listByState(state: DeferredCallState): DeferredCallRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM deferred_call WHERE state = ? ORDER BY created_at ASC')
      .all(state) as unknown as DeferredCallRow[];
    return rows.map(toDeferredCall);
  }

  /** Atomically claim a waiting deferred call for resumption (`waiting -> resuming`). */
  markResuming(approvalId: string, now = Date.now()): boolean {
    const info = this.ledger
      .stmt(
        `UPDATE deferred_call
         SET state = 'resuming', updated_at = ?
         WHERE approval_id = ? AND state = 'waiting'`,
      )
      .run(now, approvalId);
    return Number(info.changes) > 0;
  }

  setState(approvalId: string, state: DeferredCallState, now = Date.now()): void {
    this.ledger
      .stmt('UPDATE deferred_call SET state = ?, updated_at = ? WHERE approval_id = ?')
      .run(state, now, approvalId);
  }
}

export interface CreateWarmContextInput {
  id?: string;
  topicKey: string;
  predictedNeed: string;
  evidenceMd: string;
  sources?: string[];
  sourceChatId?: number;
  loopId?: string;
  ttlMs?: number;
  now?: number;
}

export class WarmContextStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  upsert(input: CreateWarmContextInput): WarmContextRecord {
    const now = input.now ?? Date.now();
    const ttlMs = Math.max(60_000, input.ttlMs ?? WARM_CONTEXT_TTL_MS);
    const topicKey = input.topicKey.trim().slice(0, 120);
    const predictedNeed = input.predictedNeed.trim().slice(0, 240);
    const evidenceMd = input.evidenceMd.trim().slice(0, WARM_CONTEXT_EVIDENCE_MAX);
    const sources = (input.sources ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 8);

    return this.ledger.atomic(() => {
      // Replace any existing unexpired capsule with the exact same topicKey so capsules stay concise.
      const existing = this.ledger
        .stmt(
          `SELECT id FROM warm_context
           WHERE topic_key = ? AND expires_at > ?
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(topicKey, now) as { id: string } | undefined;
      if (existing) {
        this.ledger
          .stmt(
            `UPDATE warm_context
             SET predicted_need = ?, evidence_md = ?, sources_json = ?,
                 source_chat_id = ?, loop_id = ?, created_at = ?, expires_at = ?,
                 consumed_at = NULL
             WHERE id = ?`,
          )
          .run(
            predictedNeed,
            evidenceMd,
            JSON.stringify(sources),
            input.sourceChatId ?? null,
            input.loopId ?? null,
            now,
            now + ttlMs,
            existing.id,
          );
        return this.get(existing.id)!;
      }

      const id = input.id ?? randomUUID();
      this.ledger
        .stmt(
          `INSERT INTO warm_context
             (id, topic_key, predicted_need, evidence_md, sources_json,
              source_chat_id, loop_id, hit_count, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          topicKey,
          predictedNeed,
          evidenceMd,
          JSON.stringify(sources),
          input.sourceChatId ?? null,
          input.loopId ?? null,
          now,
          now + ttlMs,
        );
      return this.get(id)!;
    });
  }

  get(id: string): WarmContextRecord | undefined {
    const row = this.ledger.stmt('SELECT * FROM warm_context WHERE id = ?').get(id) as
      WarmContextRow | undefined;
    return row ? toWarmContext(row) : undefined;
  }

  listActive(now = Date.now(), limit = 50): WarmContextRecord[] {
    const rows = this.ledger
      .stmt(
        `SELECT * FROM warm_context
         WHERE expires_at > ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(now, limit) as unknown as WarmContextRow[];
    return rows.map(toWarmContext);
  }

  /**
   * Retrieve at most `limit` unexpired, unconsumed capsules relevant to `queryText` via
   * deterministic token overlap (zero extra model calls).
   */
  matchForText(queryText: string, now = Date.now(), limit = 2): WarmContextRecord[] {
    const active = this.listActive(now, 40).filter((record) => record.consumedAt === undefined);
    if (active.length === 0) return [];
    const queryTokens = extractMatchTokens(queryText);
    if (queryTokens.size === 0) return [];

    const scored: { record: WarmContextRecord; score: number }[] = [];
    for (const record of active) {
      const topicTokens = extractMatchTokens(record.topicKey);
      let topicOverlap = 0;
      for (const tok of queryTokens) {
        if (topicTokens.has(tok)) topicOverlap++;
      }

      const needTokens = extractMatchTokens(record.predictedNeed);
      let needOverlap = 0;
      let hasHighSpecificityNeedHit = false;
      for (const tok of queryTokens) {
        if (needTokens.has(tok)) {
          needOverlap++;
          if (isHighSpecificityToken(tok)) hasHighSpecificityNeedHit = true;
        }
      }

      if (topicOverlap >= 1) {
        scored.push({ record, score: topicOverlap * 2 + needOverlap });
      } else if (needOverlap >= 2 || (needOverlap === 1 && hasHighSpecificityNeedHit)) {
        scored.push({ record, score: needOverlap });
      } else {
        // Also check evidence_md at a lower weight for direct entity mentions (e.g. PR numbers / repos).
        const bodyTokens = extractMatchTokens(record.evidenceMd.slice(0, 400));
        let bodyOverlap = 0;
        for (const tok of queryTokens) {
          if (bodyTokens.has(tok)) bodyOverlap++;
        }
        if (bodyOverlap >= 2) {
          scored.push({ record, score: bodyOverlap * 0.5 });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score || b.record.createdAt - a.record.createdAt);
    return scored.slice(0, limit).map((s) => s.record);
  }

  recordHit(id: string, now = Date.now()): void {
    this.ledger
      .stmt('UPDATE warm_context SET hit_count = hit_count + 1, consumed_at = ? WHERE id = ?')
      .run(now, id);
  }

  remove(id: string): boolean {
    const info = this.ledger.stmt('DELETE FROM warm_context WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  pruneExpired(now = Date.now()): number {
    const info = this.ledger.stmt('DELETE FROM warm_context WHERE expires_at <= ?').run(now);
    return Number(info.changes);
  }
}

export interface RecordProactiveInput {
  id?: string;
  loopId?: string;
  entityUri?: string;
  changeHash?: string;
  action: ProactiveAction;
  depth: AutonomyDepth;
  channel?: string;
  artifactRef?: string;
  outcome?: ProactiveOutcome;
  suppressUntil?: number;
  tokensUsed?: number;
  /** Compact sanitized POMDP decision snapshot for counterfactual offline replay. */
  context?: Record<string, unknown>;
  now?: number;
}

export class ProactiveLedgerStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  record(input: RecordProactiveInput): ProactiveLedgerRecord {
    const now = input.now ?? Date.now();
    const id = input.id ?? randomUUID();
    this.ledger
      .stmt(
        `INSERT INTO proactive_ledger
           (id, loop_id, entity_uri, change_hash, action, depth, channel, artifact_ref,
            outcome, suppress_until, tokens_used, context_json, created_at, outcome_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.loopId ?? null,
        input.entityUri ?? null,
        input.changeHash ?? null,
        input.action,
        input.depth,
        input.channel ?? null,
        input.artifactRef ?? null,
        input.outcome ?? null,
        input.suppressUntil ?? null,
        input.tokensUsed ?? 0,
        input.context ? JSON.stringify(input.context) : null,
        now,
        input.outcome ? now : null,
      );
    return this.get(id)!;
  }

  /** Return settled ledger rows carrying replay `context_json` since `sinceMs` for offline replay. */
  listSettledWithContext(sinceMs: number, limit = 200): ProactiveLedgerRecord[] {
    const rows = this.ledger
      .stmt(
        `SELECT * FROM proactive_ledger
         WHERE outcome IS NOT NULL
           AND context_json IS NOT NULL
           AND created_at >= ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(sinceMs, limit) as unknown as ProactiveLedgerRow[];
    return rows.map(toProactiveLedger);
  }

  get(id: string): ProactiveLedgerRecord | undefined {
    const row = this.ledger.stmt('SELECT * FROM proactive_ledger WHERE id = ?').get(id) as
      ProactiveLedgerRow | undefined;
    return row ? toProactiveLedger(row) : undefined;
  }

  setOutcome(
    id: string,
    outcome: ProactiveOutcome,
    now = Date.now(),
    suppressUntil?: number,
  ): void {
    this.ledger
      .stmt(
        `UPDATE proactive_ledger
         SET outcome = ?, outcome_at = ?, suppress_until = COALESCE(?, suppress_until)
         WHERE id = ?`,
      )
      .run(outcome, now, suppressUntil ?? null, id);
  }

  setOutcomeByArtifactRef(
    artifactRef: string,
    outcome: ProactiveOutcome,
    now = Date.now(),
    suppressUntil?: number,
  ): number {
    const info = this.ledger
      .stmt(
        `UPDATE proactive_ledger
         SET outcome = ?, outcome_at = ?, suppress_until = COALESCE(?, suppress_until)
         WHERE artifact_ref = ? AND outcome IS NULL`,
      )
      .run(outcome, now, suppressUntil ?? null, artifactRef);
    return Number(info.changes);
  }

  getOutcomeByArtifactRef(artifactRef: string): ProactiveOutcome | undefined {
    const row = this.ledger
      .stmt(
        `SELECT outcome FROM proactive_ledger
         WHERE artifact_ref = ? AND outcome IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(artifactRef) as { outcome: string } | undefined;
    return row ? (row.outcome as ProactiveOutcome) : undefined;
  }

  isSuppressed(entityUri: string, now = Date.now()): boolean {
    const row = this.ledger
      .stmt(
        `SELECT 1 AS ok FROM proactive_ledger
         WHERE entity_uri = ? AND suppress_until IS NOT NULL AND suppress_until > ?
         LIMIT 1`,
      )
      .get(entityUri, now) as { ok: number } | undefined;
    return row !== undefined;
  }

  /**
   * Whether this exact change was already decided on. A `wait` only put the decision off, so it does
   * not count: otherwise the re-evaluation it scheduled would always be dropped as a repeat.
   */
  hasSurfaced(entityUri: string, changeHash: string, sinceMs: number): boolean {
    const row = this.ledger
      .stmt(
        `SELECT 1 AS ok FROM proactive_ledger
         WHERE entity_uri = ? AND change_hash = ? AND created_at >= ? AND action != 'wait'
         LIMIT 1`,
      )
      .get(entityUri, changeHash, sinceMs) as { ok: number } | undefined;
    return row !== undefined;
  }

  countPrecomputesSince(sinceMs: number): number {
    return this.countActionsSince('precompute', sinceMs);
  }

  countActionsSince(action: ProactiveAction, sinceMs: number): number {
    const row = this.ledger
      .stmt(
        `SELECT COUNT(*) AS count FROM proactive_ledger
         WHERE action = ? AND created_at >= ?`,
      )
      .get(action, sinceMs) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /**
   * Count proactive decisions recorded for `entityUri` since `sinceMs` (burst/settling detector).
   * Earlier waits on `changeHash` are the same change put off, not more churn.
   */
  countRecentForEntity(entityUri: string, sinceMs: number, changeHash?: string): number {
    const row = this.ledger
      .stmt(
        `SELECT COUNT(*) AS count FROM proactive_ledger
         WHERE entity_uri = ? AND created_at >= ?
           AND NOT (action = 'wait' AND change_hash IS ?)`,
      )
      .get(entityUri, sinceMs, changeHash ?? '') as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /**
   * Empirical Beta-smoothed prior inputs for Constrained POMDP `P(Act)`:
   * counts positive outcomes (`acted`, `approved`, `edited`, `hit`) vs negative outcomes
   * (`dismissed`, `ignored`, `expired`) for a loop or entity over the trailing window.
   */
  empiricalOutcomes(
    filter: { loopId?: string; entityUri?: string },
    sinceMs = Date.now() - PROACTIVE_LEDGER_KEEP_MS,
  ): { positive: number; negative: number; total: number } {
    const clauses = ['outcome IS NOT NULL', 'created_at >= ?'];
    const params: (string | number)[] = [sinceMs];
    if (filter.loopId && filter.entityUri) {
      clauses.push('(loop_id = ? OR entity_uri = ?)');
      params.push(filter.loopId, filter.entityUri);
    } else if (filter.loopId) {
      clauses.push('loop_id = ?');
      params.push(filter.loopId);
    } else if (filter.entityUri) {
      clauses.push('entity_uri = ?');
      params.push(filter.entityUri);
    }
    const rows = this.ledger.db
      .prepare(`SELECT outcome FROM proactive_ledger WHERE ${clauses.join(' AND ')}`)
      .all(...params) as unknown as { outcome: ProactiveOutcome }[];
    let positive = 0;
    let negative = 0;
    for (const row of rows) {
      if (
        row.outcome === 'acted' ||
        row.outcome === 'approved' ||
        row.outcome === 'edited' ||
        row.outcome === 'hit'
      ) {
        positive++;
      } else if (
        row.outcome === 'dismissed' ||
        row.outcome === 'ignored' ||
        row.outcome === 'expired'
      ) {
        negative++;
      }
    }
    return { positive, negative, total: positive + negative };
  }

  /**
   * Count consecutive trailing dismissals on a loop (most recent outcomes first) for the
   * One-Way Trust Safety Valve. Breaks on any positive outcome (`acted`, `approved`, `edited`).
   */
  countConsecutiveDismissals(loopId: string): number {
    const rows = this.ledger
      .stmt(
        `SELECT outcome FROM proactive_ledger
         WHERE loop_id = ? AND outcome IS NOT NULL
         ORDER BY COALESCE(outcome_at, created_at) DESC, created_at DESC
         LIMIT 10`,
      )
      .all(loopId) as unknown as { outcome: ProactiveOutcome }[];
    let streak = 0;
    for (const row of rows) {
      if (row.outcome === 'dismissed') {
        streak++;
      } else if (
        row.outcome === 'acted' ||
        row.outcome === 'approved' ||
        row.outcome === 'edited'
      ) {
        break;
      }
    }
    return streak;
  }

  /** Count dismissals for an entity within a trailing window (used for exponential suppression backoff). */
  countDismissalsForEntity(entityUri: string, sinceMs: number): number {
    const row = this.ledger
      .stmt(
        `SELECT COUNT(*) AS count FROM proactive_ledger
         WHERE entity_uri = ? AND outcome = 'dismissed' AND created_at >= ?`,
      )
      .get(entityUri, sinceMs) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Count currently suppressed distinct entities. */
  countSuppressedEntities(now = Date.now()): number {
    const row = this.ledger
      .stmt(
        `SELECT COUNT(DISTINCT entity_uri) AS count FROM proactive_ledger
         WHERE entity_uri IS NOT NULL AND suppress_until IS NOT NULL AND suppress_until > ?`,
      )
      .get(now) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Compact 7-day telemetry counts for `GET /api/proactivity/stats`. */
  statsSince(sinceMs: number): { warmHits: number; approvals: number; dismissals: number } {
    const rows = this.ledger
      .stmt(
        `SELECT action, outcome, COUNT(*) AS count FROM proactive_ledger
         WHERE created_at >= ? AND outcome IS NOT NULL
         GROUP BY action, outcome`,
      )
      .all(sinceMs) as unknown as {
      action: ProactiveAction;
      outcome: ProactiveOutcome;
      count: number;
    }[];
    let warmHits = 0;
    let approvals = 0;
    let dismissals = 0;
    for (const row of rows) {
      const n = Number(row.count);
      if (row.action === 'precompute' && row.outcome === 'hit') warmHits += n;
      if (row.outcome === 'approved' || row.outcome === 'edited' || row.outcome === 'acted') {
        approvals += n;
      }
      if (row.outcome === 'dismissed') dismissals += n;
    }
    return { warmHits, approvals, dismissals };
  }

  list(limit = 50): ProactiveLedgerRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM proactive_ledger ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as ProactiveLedgerRow[];
    return rows.map(toProactiveLedger);
  }

  prune(beforeMs: number): number {
    const info = this.ledger
      .stmt('DELETE FROM proactive_ledger WHERE created_at < ?')
      .run(beforeMs);
    return Number(info.changes);
  }
}

interface ProactiveOutboxRow {
  id: string;
  dedupe_key: string | null;
  loop_id: string | null;
  entity_uri: string | null;
  change_hash: string | null;
  kind: ProactiveOutboxKind;
  priority: number;
  title: string;
  summary: string;
  payload_json: string;
  status: ProactiveOutboxStatus;
  deliver_after: number;
  expires_at: number | null;
  delivered_at: number | null;
  needs_you_id: string | null;
  created_at: number;
  updated_at: number;
}

function toProactiveOutbox(row: ProactiveOutboxRow): ProactiveOutboxRecord {
  return {
    id: row.id,
    ...(row.dedupe_key === null ? {} : { dedupeKey: row.dedupe_key }),
    ...(row.loop_id === null ? {} : { loopId: row.loop_id }),
    ...(row.entity_uri === null ? {} : { entityUri: row.entity_uri }),
    ...(row.change_hash === null ? {} : { changeHash: row.change_hash }),
    kind: row.kind,
    priority: row.priority,
    title: row.title,
    summary: row.summary,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    status: row.status,
    deliverAfter: row.deliver_after,
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
    ...(row.needs_you_id === null ? {} : { needsYouId: row.needs_you_id }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toProactiveOutboxItem(record: ProactiveOutboxRecord): ProactiveOutboxItem {
  return {
    id: record.id,
    ...(record.loopId ? { loopId: record.loopId } : {}),
    ...(record.entityUri ? { entityUri: record.entityUri } : {}),
    kind: record.kind,
    priority: record.priority,
    title: record.title,
    summary: record.summary,
    status: record.status,
    deliverAfter: iso(record.deliverAfter),
    ...(record.deliveredAt !== undefined ? { deliveredAt: iso(record.deliveredAt) } : {}),
    ...(record.expiresAt !== undefined ? { expiresAt: iso(record.expiresAt) } : {}),
    ...(record.needsYouId ? { needsYouId: record.needsYouId } : {}),
    createdAt: iso(record.createdAt),
  };
}

export interface CreateOutboxInput {
  id?: string;
  dedupeKey?: string;
  loopId?: string;
  entityUri?: string;
  changeHash?: string;
  kind: ProactiveOutboxKind;
  priority?: number;
  title: string;
  summary: string;
  payload?: Record<string, unknown>;
  status?: ProactiveOutboxStatus;
  deliverAfter?: number;
  expiresAt?: number;
  now?: number;
}

export class ProactiveOutboxStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Idempotent insert by `dedupeKey`; returns existing record if already queued/delivered. */
  enqueue(input: CreateOutboxInput): { record: ProactiveOutboxRecord; deduplicated: boolean } {
    const now = input.now ?? Date.now();
    return this.ledger.atomic(() => {
      if (input.dedupeKey) {
        const existing = this.ledger
          .stmt('SELECT * FROM proactive_outbox WHERE dedupe_key = ?')
          .get(input.dedupeKey) as ProactiveOutboxRow | undefined;
        if (existing) {
          return { record: toProactiveOutbox(existing), deduplicated: true };
        }
      }
      const id = input.id ?? randomUUID();
      const priority =
        input.priority ??
        (input.kind === 'interrupt'
          ? 10
          : input.kind === 'prepare_ready'
            ? 20
            : input.kind === 'inquire'
              ? 25
              : 60);
      this.ledger
        .stmt(
          `INSERT INTO proactive_outbox
             (id, dedupe_key, loop_id, entity_uri, change_hash, kind, priority, title, summary,
              payload_json, status, deliver_after, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.dedupeKey ?? null,
          input.loopId ?? null,
          input.entityUri ?? null,
          input.changeHash ?? null,
          input.kind,
          priority,
          input.title.trim().slice(0, 160),
          input.summary.trim().slice(0, 600),
          JSON.stringify(input.payload ?? {}),
          input.status ?? 'queued',
          input.deliverAfter ?? now,
          input.expiresAt ?? null,
          now,
          now,
        );
      return { record: this.get(id)!, deduplicated: false };
    });
  }

  get(id: string): ProactiveOutboxRecord | undefined {
    const row = this.ledger.stmt('SELECT * FROM proactive_outbox WHERE id = ?').get(id) as
      ProactiveOutboxRow | undefined;
    return row ? toProactiveOutbox(row) : undefined;
  }

  getByNeedsYouId(needsYouId: string): ProactiveOutboxRecord | undefined {
    const row = this.ledger
      .stmt('SELECT * FROM proactive_outbox WHERE needs_you_id = ? LIMIT 1')
      .get(needsYouId) as ProactiveOutboxRow | undefined;
    return row ? toProactiveOutbox(row) : undefined;
  }

  list(limit = 50): ProactiveOutboxRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM proactive_outbox ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as ProactiveOutboxRow[];
    return rows.map(toProactiveOutbox);
  }

  /** Due non-digest items ready to surface to Needs you (`status IN ('queued', 'deferred_focus')`). */
  listDueForSurfacing(now = Date.now(), limit = 20): ProactiveOutboxRecord[] {
    const rows = this.ledger
      .stmt(
        `SELECT * FROM proactive_outbox
         WHERE kind != 'digest'
           AND status IN ('queued', 'deferred_focus')
           AND deliver_after <= ?
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY priority ASC, created_at ASC
         LIMIT ?`,
      )
      .all(now, now, limit) as unknown as ProactiveOutboxRow[];
    return rows.map(toProactiveOutbox);
  }

  /** Queued low-priority digest items ready to fold into the deterministic Daily Brief. */
  listQueuedDigests(now = Date.now(), limit = 12): ProactiveOutboxRecord[] {
    const rows = this.ledger
      .stmt(
        `SELECT * FROM proactive_outbox
         WHERE kind = 'digest'
           AND status IN ('queued', 'deferred_focus')
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY priority ASC, created_at DESC
         LIMIT ?`,
      )
      .all(now, limit) as unknown as ProactiveOutboxRow[];
    return rows.map(toProactiveOutbox);
  }

  markDeferredFocus(id: string, deliverAfter: number, now = Date.now()): void {
    this.ledger
      .stmt(
        `UPDATE proactive_outbox
         SET status = 'deferred_focus', deliver_after = ?, updated_at = ?
         WHERE id = ? AND status IN ('queued', 'deferred_focus')`,
      )
      .run(deliverAfter, now, id);
  }

  markDelivered(id: string, needsYouId: string, now = Date.now()): void {
    this.ledger
      .stmt(
        `UPDATE proactive_outbox
         SET status = 'delivered', needs_you_id = ?, delivered_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(needsYouId, now, now, id);
  }

  markDigested(ids: readonly string[], now = Date.now()): number {
    if (ids.length === 0) return 0;
    return this.ledger.atomic(() => {
      let updated = 0;
      const stmt = this.ledger.stmt(
        `UPDATE proactive_outbox
         SET status = 'digested', delivered_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('queued', 'deferred_focus')`,
      );
      for (const id of ids) {
        const info = stmt.run(now, now, id);
        updated += Number(info.changes);
      }
      return updated;
    });
  }

  markSuppressed(id: string, now = Date.now()): void {
    this.ledger
      .stmt(
        `UPDATE proactive_outbox
         SET status = 'suppressed', updated_at = ?
         WHERE id = ?`,
      )
      .run(now, id);
  }

  expireOverdue(now = Date.now()): number {
    return this.expireOverdueRecords(now).length;
  }

  /** Expire overdue queued, deferred, or unacted delivered outbox rows and return them. */
  expireOverdueRecords(now = Date.now()): Array<{ id: string; needsYouId?: string }> {
    return this.ledger.atomic(() => {
      const rows = this.ledger
        .stmt(
          `SELECT id, needs_you_id FROM proactive_outbox
           WHERE status IN ('queued', 'deferred_focus', 'delivered')
             AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .all(now) as unknown as { id: string; needs_you_id: string | null }[];
      if (rows.length === 0) return [];
      this.ledger
        .stmt(
          `UPDATE proactive_outbox
           SET status = 'expired', updated_at = ?
           WHERE status IN ('queued', 'deferred_focus', 'delivered')
             AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .run(now, now);
      return rows.map((row) => ({
        id: row.id,
        ...(row.needs_you_id === null ? {} : { needsYouId: row.needs_you_id }),
      }));
    });
  }

  countQueued(): number {
    const row = this.ledger
      .stmt(
        `SELECT COUNT(*) AS count FROM proactive_outbox
         WHERE status IN ('queued', 'deferred_focus')`,
      )
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  prune(beforeMs: number): number {
    const info = this.ledger
      .stmt(
        `DELETE FROM proactive_outbox
         WHERE status IN ('delivered', 'digested', 'suppressed', 'expired')
           AND updated_at < ?`,
      )
      .run(beforeMs);
    return Number(info.changes);
  }
}

export type ProactiveSpecStatus = 'active' | 'candidate' | 'archived' | 'rejected' | 'rolled_back';
export type ProactiveSpecProposer = 'default' | 'evolution' | 'user';
export type ProactiveEvolutionOutcome =
  | 'adopted'
  | 'awaiting_approval'
  | 'rejected_regression'
  | 'rejected_safety'
  | 'skipped_insufficient_data'
  | 'skipped_no_improvement'
  | 'error';

export interface ProactiveSpecRecord {
  version: number;
  status: ProactiveSpecStatus;
  spec: TypedProactiveSpec;
  parentVersion?: number;
  rationale: string;
  replayScorecard?: ProactiveReplayScorecard;
  proposedBy: ProactiveSpecProposer;
  approvalId?: string;
  createdAt: number;
  activatedAt?: number;
}

export interface ProactiveEvolutionRunRecord {
  id: string;
  baselineVersion: number;
  candidateVersion?: number;
  episodesEvaluated: number;
  outcome: ProactiveEvolutionOutcome;
  summary: string;
  report: {
    baselineScore?: ProactiveReplayScorecard;
    candidateScore?: ProactiveReplayScorecard;
    [key: string]: unknown;
  };
  tokensUsed: number;
  createdAt: number;
}

interface ProactiveSpecRow {
  version: number;
  status: ProactiveSpecStatus;
  spec_json: string;
  parent_version: number | null;
  rationale: string;
  replay_report_json: string | null;
  proposed_by: ProactiveSpecProposer;
  approval_id: string | null;
  created_at: number;
  activated_at: number | null;
}

interface ProactiveEvolutionRow {
  id: string;
  baseline_version: number;
  candidate_version: number | null;
  episodes_evaluated: number;
  outcome: ProactiveEvolutionOutcome;
  summary: string;
  report_json: string;
  tokens_used: number;
  created_at: number;
}

function toProactiveSpec(row: ProactiveSpecRow): ProactiveSpecRecord {
  const parsed = safeJsonParse<unknown>(row.spec_json, DEFAULT_PROACTIVE_SPEC);
  const validated = validateProactiveSpec(parsed);
  const spec: TypedProactiveSpec = validated.ok ? validated.spec : { ...DEFAULT_PROACTIVE_SPEC };
  const replayScorecard = row.replay_report_json
    ? safeJsonParse<ProactiveReplayScorecard | undefined>(row.replay_report_json, undefined)
    : undefined;
  return {
    version: row.version,
    status: row.status,
    spec,
    ...(row.parent_version === null ? {} : { parentVersion: row.parent_version }),
    rationale: row.rationale,
    ...(replayScorecard ? { replayScorecard } : {}),
    proposedBy: row.proposed_by,
    ...(row.approval_id === null ? {} : { approvalId: row.approval_id }),
    createdAt: row.created_at,
    ...(row.activated_at === null ? {} : { activatedAt: row.activated_at }),
  };
}

export function toProactiveSpecVersionView(record: ProactiveSpecRecord): ProactiveSpecVersionView {
  return {
    version: record.version,
    status: record.status,
    spec: record.spec,
    ...(record.parentVersion !== undefined ? { parentVersion: record.parentVersion } : {}),
    rationale: record.rationale,
    proposedBy: record.proposedBy,
    ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    ...(record.replayScorecard ? { replayScorecard: record.replayScorecard } : {}),
    createdAt: iso(record.createdAt),
    ...(record.activatedAt !== undefined ? { activatedAt: iso(record.activatedAt) } : {}),
  };
}

function toProactiveEvolutionRun(row: ProactiveEvolutionRow): ProactiveEvolutionRunRecord {
  return {
    id: row.id,
    baselineVersion: row.baseline_version,
    ...(row.candidate_version === null ? {} : { candidateVersion: row.candidate_version }),
    episodesEvaluated: row.episodes_evaluated,
    outcome: row.outcome,
    summary: row.summary,
    report: safeJsonParse<ProactiveEvolutionRunRecord['report']>(row.report_json, {}),
    tokensUsed: row.tokens_used,
    createdAt: row.created_at,
  };
}

export function toProactiveEvolutionRunView(
  record: ProactiveEvolutionRunRecord,
): ProactiveEvolutionRunView {
  return {
    id: record.id,
    baselineVersion: record.baselineVersion,
    ...(record.candidateVersion !== undefined ? { candidateVersion: record.candidateVersion } : {}),
    episodesEvaluated: record.episodesEvaluated,
    outcome: record.outcome,
    summary: record.summary,
    ...(record.report.baselineScore ? { baselineScore: record.report.baselineScore } : {}),
    ...(record.report.candidateScore ? { candidateScore: record.report.candidateScore } : {}),
    tokensUsed: record.tokensUsed,
    createdAt: iso(record.createdAt),
  };
}

export class ProactiveSpecStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Return the current active spec, seeding immutable default v1 on first access. */
  getActive(now = Date.now()): ProactiveSpecRecord {
    const row = this.ledger
      .stmt("SELECT * FROM proactive_spec WHERE status = 'active' ORDER BY version DESC LIMIT 1")
      .get() as ProactiveSpecRow | undefined;
    if (row) return toProactiveSpec(row);
    return this.ledger.atomic(() => {
      const again = this.ledger
        .stmt("SELECT * FROM proactive_spec WHERE status = 'active' ORDER BY version DESC LIMIT 1")
        .get() as ProactiveSpecRow | undefined;
      if (again) return toProactiveSpec(again);
      const info = this.ledger
        .stmt(
          `INSERT INTO proactive_spec
             (status, spec_json, parent_version, rationale, replay_report_json, proposed_by,
              approval_id, created_at, activated_at)
           VALUES ('active', ?, NULL, ?, NULL, 'default', NULL, ?, ?)`,
        )
        .run(
          JSON.stringify(DEFAULT_PROACTIVE_SPEC),
          t('proactivity.spec.defaultRationale'),
          now,
          now,
        );
      return this.get(Number(info.lastInsertRowid))!;
    });
  }

  get(version: number): ProactiveSpecRecord | undefined {
    const row = this.ledger.stmt('SELECT * FROM proactive_spec WHERE version = ?').get(version) as
      ProactiveSpecRow | undefined;
    return row ? toProactiveSpec(row) : undefined;
  }

  list(limit = 30): ProactiveSpecRecord[] {
    this.getActive();
    const rows = this.ledger
      .stmt('SELECT * FROM proactive_spec ORDER BY version DESC LIMIT ?')
      .all(limit) as unknown as ProactiveSpecRow[];
    return rows.map(toProactiveSpec);
  }

  create(input: {
    status: ProactiveSpecStatus;
    spec: TypedProactiveSpec;
    parentVersion?: number;
    rationale: string;
    replayScorecard?: ProactiveReplayScorecard;
    proposedBy: ProactiveSpecProposer;
    approvalId?: string;
    now?: number;
  }): ProactiveSpecRecord {
    const now = input.now ?? Date.now();
    return this.ledger.atomic(() => {
      if (input.status === 'active') {
        this.ledger
          .stmt("UPDATE proactive_spec SET status = 'archived' WHERE status = 'active'")
          .run();
      }
      const info = this.ledger
        .stmt(
          `INSERT INTO proactive_spec
             (status, spec_json, parent_version, rationale, replay_report_json, proposed_by,
              approval_id, created_at, activated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.status,
          JSON.stringify(input.spec),
          input.parentVersion ?? null,
          input.rationale.trim().slice(0, 400),
          input.replayScorecard ? JSON.stringify(input.replayScorecard) : null,
          input.proposedBy,
          input.approvalId ?? null,
          now,
          input.status === 'active' ? now : null,
        );
      return this.get(Number(info.lastInsertRowid))!;
    });
  }

  setApprovalId(version: number, approvalId: string): void {
    this.ledger
      .stmt('UPDATE proactive_spec SET approval_id = ? WHERE version = ?')
      .run(approvalId, version);
  }

  /** Atomically promote a candidate (or archived) version to `active`, archiving the current active one. */
  activate(version: number, now = Date.now()): ProactiveSpecRecord | undefined {
    return this.ledger.atomic(() => {
      const target = this.get(version);
      if (!target) return undefined;
      this.ledger
        .stmt(
          "UPDATE proactive_spec SET status = 'archived' WHERE status = 'active' AND version != ?",
        )
        .run(version);
      this.ledger
        .stmt("UPDATE proactive_spec SET status = 'active', activated_at = ? WHERE version = ?")
        .run(now, version);
      return this.get(version);
    });
  }

  reject(version: number): void {
    this.ledger
      .stmt(
        "UPDATE proactive_spec SET status = 'rejected' WHERE version = ? AND status = 'candidate'",
      )
      .run(version);
  }

  /**
   * Roll back to `targetVersion` (or the active spec's parent/most recent archived version),
   * marking the displaced active version as `rolled_back`.
   */
  rollback(targetVersion?: number, now = Date.now()): ProactiveSpecRecord | undefined {
    return this.ledger.atomic(() => {
      const active = this.getActive(now);
      let target: ProactiveSpecRecord | undefined;
      if (targetVersion !== undefined) {
        target = this.get(targetVersion);
        if (!target || target.version === active.version) return undefined;
      } else if (active.parentVersion !== undefined) {
        target = this.get(active.parentVersion);
      }
      if (!target) {
        const prev = this.ledger
          .stmt(
            `SELECT * FROM proactive_spec
             WHERE version < ? AND status IN ('archived', 'rolled_back')
             ORDER BY version DESC LIMIT 1`,
          )
          .get(active.version) as ProactiveSpecRow | undefined;
        target = prev ? toProactiveSpec(prev) : undefined;
      }
      if (!target) return undefined;

      this.ledger
        .stmt("UPDATE proactive_spec SET status = 'rolled_back' WHERE version = ?")
        .run(active.version);
      this.ledger
        .stmt("UPDATE proactive_spec SET status = 'active', activated_at = ? WHERE version = ?")
        .run(now, target.version);
      return this.get(target.version);
    });
  }
}

export class ProactiveEvolutionStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  record(input: {
    id?: string;
    baselineVersion: number;
    candidateVersion?: number;
    episodesEvaluated: number;
    outcome: ProactiveEvolutionOutcome;
    summary: string;
    report?: ProactiveEvolutionRunRecord['report'];
    tokensUsed?: number;
    now?: number;
  }): ProactiveEvolutionRunRecord {
    const id = input.id ?? randomUUID();
    const now = input.now ?? Date.now();
    this.ledger
      .stmt(
        `INSERT INTO proactive_evolution_run
           (id, baseline_version, candidate_version, episodes_evaluated, outcome,
            summary, report_json, tokens_used, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.baselineVersion,
        input.candidateVersion ?? null,
        input.episodesEvaluated,
        input.outcome,
        input.summary.trim().slice(0, 400),
        JSON.stringify(input.report ?? {}),
        input.tokensUsed ?? 0,
        now,
      );
    return this.get(id)!;
  }

  get(id: string): ProactiveEvolutionRunRecord | undefined {
    const row = this.ledger.stmt('SELECT * FROM proactive_evolution_run WHERE id = ?').get(id) as
      ProactiveEvolutionRow | undefined;
    return row ? toProactiveEvolutionRun(row) : undefined;
  }

  list(limit = 30): ProactiveEvolutionRunRecord[] {
    const rows = this.ledger
      .stmt('SELECT * FROM proactive_evolution_run ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as ProactiveEvolutionRow[];
    return rows.map(toProactiveEvolutionRun);
  }

  latestAt(): number | undefined {
    const row = this.ledger
      .stmt('SELECT created_at FROM proactive_evolution_run ORDER BY created_at DESC LIMIT 1')
      .get() as { created_at: number } | undefined;
    return row?.created_at;
  }
}

export class ProactivityStore {
  readonly snapshots: ObservationSnapshotStore;
  readonly loops: OpenLoopStore;
  readonly deferred: DeferredCallStore;
  readonly warmContext: WarmContextStore;
  readonly outbox: ProactiveOutboxStore;
  readonly telemetry: ProactiveLedgerStore;
  readonly specs: ProactiveSpecStore;
  readonly evolution: ProactiveEvolutionStore;

  constructor(ledger: Ledger) {
    this.snapshots = new ObservationSnapshotStore(ledger);
    this.loops = new OpenLoopStore(ledger);
    this.deferred = new DeferredCallStore(ledger);
    this.warmContext = new WarmContextStore(ledger);
    this.outbox = new ProactiveOutboxStore(ledger);
    this.telemetry = new ProactiveLedgerStore(ledger);
    this.specs = new ProactiveSpecStore(ledger);
    this.evolution = new ProactiveEvolutionStore(ledger);
  }
}
