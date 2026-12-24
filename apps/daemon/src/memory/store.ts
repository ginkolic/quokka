// Local path-scoped long-term memory store (L0/L1/L2) and Dreaming run log, stored inside
// ledger.sqlite. Keeps a frozen L0 Memory Index so mid-conversation memory writes never bust the
// active Prompt Cache prefix, and provides bounded L1 memory slices for external CLI workers.
import { randomUUID } from 'node:crypto';
import type {
  DreamRun,
  MemoryNode,
  MemoryOrigin,
  MemoryScope,
  MemorySourceRef,
  MemoryStatus,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { escapeClosingTag, estimateTextTokens, IDLE_FOLD_MS } from '../assistant/context.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';

export const ABSTRACT_MAX = 160;
export const OVERVIEW_MAX = 2000;
/** Hard cap on the compiled L0 Memory Index injected into the frozen system prompt. */
export const MEMORY_INDEX_MAX_TOKENS = 1500;
/** Hard cap on L1 memory injected into a worker task's initial prompt. */
export const WORKER_MEMORY_MAX_TOKENS = 800;

export const SETTING_INDEX_TEXT = 'memory.index.text';
export const SETTING_INDEX_VERSION = 'memory.index.version';
export const SETTING_INDEX_FROZEN_AT = 'memory.index.frozenAt';
export const SETTING_DREAM_ENABLED = 'memory.dream.enabled';

const REPO_SEGMENT = /^[a-zA-Z0-9._-]{1,100}$/;
const TOPIC_SLUG = /^[a-zA-Z0-9._\-\u4e00-\u9fff]{1,80}$/;

const iso = (ms: number) => new Date(ms).toISOString();

interface RawMemoryRow {
  id: string;
  uri: string;
  scope: MemoryScope;
  abstract: string;
  overview: string;
  status: MemoryStatus;
  origin: MemoryOrigin;
  evidence_count: number;
  first_seen_at: number;
  last_seen_at: number;
  valid_from: number;
  superseded_at: number | null;
  superseded_by: string | null;
  source_refs: string;
  created_at: number;
  updated_at: number;
}

interface RawDreamRow {
  id: string;
  trigger: 'auto' | 'manual';
  started_at: number;
  finished_at: number | null;
  status: 'running' | 'done' | 'skipped' | 'failed';
  cursor_chat_id: number;
  cursor_task_at: number;
  cursor_approval_at: number;
  changes: string | null;
  summary: string | null;
  error: string | null;
}

export interface DreamCursor {
  chatId: number;
  taskAt: number;
  approvalAt: number;
  /** Optional tie-breaker id for tasks sharing `taskAt` millisecond. */
  taskId?: string;
  /** Optional tie-breaker id for approvals sharing `approvalAt` millisecond. */
  approvalId?: string;
}

export interface StoredDreamRun extends DreamRun {
  cursor: DreamCursor;
  changesJson?: string;
}

/** Validate and normalize a memory URI, returning its canonical URI and scope. */
export function parseMemoryUri(raw: string): { uri: string; scope: MemoryScope } | undefined {
  const cleaned = raw
    .trim()
    .replace(/^quokka:\/\/memory\//i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\\') || cleaned.includes('//'))
    return undefined;
  if (cleaned === 'user/profile') return { uri: 'user/profile', scope: 'user' };
  const parts = cleaned.split('/');
  if (parts[0] === 'repos') {
    if (parts.length === 2 && parts[1] !== '.' && REPO_SEGMENT.test(parts[1]!))
      return { uri: `repos/${parts[1]!}`, scope: 'repo' };
    if (
      parts.length === 3 &&
      parts[1] !== '.' &&
      parts[2] !== '.' &&
      REPO_SEGMENT.test(parts[1]!) &&
      REPO_SEGMENT.test(parts[2]!)
    )
      return { uri: `repos/${parts[1]!}/${parts[2]!}`, scope: 'repo' };
    return undefined;
  }
  if (
    parts[0] === 'projects' &&
    parts.length === 2 &&
    parts[1] !== '.' &&
    TOPIC_SLUG.test(parts[1]!)
  ) {
    return { uri: `projects/${parts[1]!}`, scope: 'repo' };
  }
  if (
    parts[0] === 'topics' &&
    parts.length === 2 &&
    parts[1] !== '.' &&
    TOPIC_SLUG.test(parts[1]!)
  ) {
    return { uri: `topics/${parts[1]!}`, scope: 'topic' };
  }
  return undefined;
}

function parseRefs(raw: string): MemorySourceRef[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r): r is MemorySourceRef =>
          r !== null &&
          typeof r === 'object' &&
          (r.kind === 'chat' || r.kind === 'task' || r.kind === 'approval') &&
          typeof r.id === 'string' &&
          r.id.length > 0,
      )
      .slice(0, 30);
  } catch {
    return [];
  }
}

function mergeRefs(
  a: readonly MemorySourceRef[],
  b: readonly MemorySourceRef[],
): MemorySourceRef[] {
  const seen = new Set<string>();
  const out: MemorySourceRef[] = [];
  for (const ref of [...a, ...b]) {
    if (ref.kind !== 'chat' && ref.kind !== 'task' && ref.kind !== 'approval') continue;
    const id = String(ref.id ?? '').trim();
    if (!id) continue;
    const key = `${ref.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: ref.kind, id });
  }
  // Keep newest refs within a compact bound.
  return out.slice(-24);
}

function toNode(row: RawMemoryRow): MemoryNode {
  return {
    id: row.id,
    uri: row.uri,
    scope: row.scope,
    abstract: row.abstract,
    overview: row.overview,
    status: row.status,
    origin: row.origin,
    evidenceCount: row.evidence_count,
    firstSeenAt: iso(row.first_seen_at),
    lastSeenAt: iso(row.last_seen_at),
    validFrom: iso(row.valid_from),
    ...(row.superseded_at === null ? {} : { supersededAt: iso(row.superseded_at) }),
    ...(row.superseded_by === null ? {} : { supersededBy: row.superseded_by }),
    sourceRefs: parseRefs(row.source_refs),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toDreamRun(row: RawDreamRow): StoredDreamRun {
  let changesCount: number | undefined;
  if (row.changes) {
    try {
      const parsed = JSON.parse(row.changes);
      if (Array.isArray(parsed)) changesCount = parsed.length;
    } catch {
      // Ignore malformed legacy change payloads.
    }
  }
  return {
    id: row.id,
    trigger: row.trigger,
    startedAt: iso(row.started_at),
    ...(row.finished_at === null ? {} : { finishedAt: iso(row.finished_at) }),
    status: row.status,
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(changesCount === undefined ? {} : { changesCount }),
    cursor: {
      chatId: row.cursor_chat_id,
      taskAt: row.cursor_task_at,
      approvalAt: row.cursor_approval_at,
    },
    ...(row.changes === null ? {} : { changesJson: row.changes }),
  };
}

function sanitizeText(raw: string, max: number): string {
  const trimmed = redact(raw).trim();
  if (!trimmed || trimmed.length > max) throw new UserError(t('memory.badContent'));
  return trimmed;
}

/** Token-aware text truncation using `estimateTextTokens` so English/code and CJK both stay within budget. */
function truncateToTokens(text: string, maxTokens: number): string {
  const trimmed = text.trim();
  if (maxTokens <= 0) return '';
  if (estimateTextTokens(trimmed) <= maxTokens) return trimmed;
  const suffix = '\n…';
  if (estimateTextTokens(suffix) > maxTokens) return '…';
  let lo = 0;
  let hi = trimmed.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${trimmed.slice(0, mid).trimEnd()}${suffix}`;
    if (estimateTextTokens(candidate) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0) return '…';
  return `${trimmed.slice(0, lo).trimEnd()}${suffix}`;
}

export class MemoryStore {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Automatic background Dreaming is enabled by default when a model is configured. */
  isDreamEnabled(): boolean {
    return this.ledger.setting(SETTING_DREAM_ENABLED) !== '0';
  }

  setDreamEnabled(enabled: boolean): void {
    this.ledger.setSetting(SETTING_DREAM_ENABLED, enabled ? '1' : '0');
  }

  indexVersion(): number {
    const raw = this.ledger.setting(SETTING_INDEX_VERSION);
    const n = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  get(id: string): MemoryNode | undefined {
    const row = this.ledger.db
      .prepare('SELECT * FROM memory_node WHERE id = ?')
      .get(id) as unknown as RawMemoryRow | undefined;
    return row ? toNode(row) : undefined;
  }

  activeByUri(rawUri: string): MemoryNode | undefined {
    const parsed = parseMemoryUri(rawUri);
    if (!parsed) return undefined;
    const row = this.ledger.db
      .prepare(
        "SELECT * FROM memory_node WHERE uri = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(parsed.uri) as unknown as RawMemoryRow | undefined;
    return row ? toNode(row) : undefined;
  }

  candidateByUri(rawUri: string): MemoryNode | undefined {
    const parsed = parseMemoryUri(rawUri);
    if (!parsed) return undefined;
    const row = this.ledger.db
      .prepare(
        "SELECT * FROM memory_node WHERE uri = ? AND status = 'candidate' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(parsed.uri) as unknown as RawMemoryRow | undefined;
    return row ? toNode(row) : undefined;
  }

  /** Recent superseded versions of a memory URI, newest first, for history inspection and rollback. */
  supersededByUri(rawUri: string, limit = 3): MemoryNode[] {
    const parsed = parseMemoryUri(rawUri);
    if (!parsed) return [];
    const rows = this.ledger.db
      .prepare(
        "SELECT * FROM memory_node WHERE uri = ? AND status = 'superseded' ORDER BY superseded_at DESC, updated_at DESC LIMIT ?",
      )
      .all(parsed.uri, Math.min(Math.max(limit, 1), 10)) as unknown as RawMemoryRow[];
    return rows.map(toNode);
  }

  /** List memory nodes, ordered by scope priority (user -> repo -> topic) then URI. */
  list(options: { statuses?: readonly MemoryStatus[]; scope?: MemoryScope } = {}): MemoryNode[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.statuses && options.statuses.length > 0) {
      clauses.push(`status IN (${options.statuses.map(() => '?').join(', ')})`);
      params.push(...options.statuses);
    }
    if (options.scope) {
      clauses.push('scope = ?');
      params.push(options.scope);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.ledger.db
      .prepare(
        `SELECT * FROM memory_node
         ${where}
         ORDER BY
           CASE scope WHEN 'user' THEN 0 WHEN 'repo' THEN 1 ELSE 2 END,
           CASE status WHEN 'active' THEN 0 WHEN 'candidate' THEN 1 WHEN 'archived' THEN 2 ELSE 3 END,
           uri ASC,
           updated_at DESC`,
      )
      .all(...params) as unknown as RawMemoryRow[];
    return rows.map(toNode);
  }

  /**
   * Create or update a memory node.
   * - Active writes supersede any different existing active node at the same URI (bi-temporal).
   * - Candidate writes reinforce an existing candidate at the same URI, incrementing evidenceCount.
   * Does NOT mutate the frozen L0 index unless the caller explicitly calls `refreshFrozenIndex()`.
   */
  upsert(input: {
    uri: string;
    abstract: string;
    overview: string;
    status: 'active' | 'candidate';
    origin: MemoryOrigin;
    sourceRefs?: readonly MemorySourceRef[];
    now?: number;
  }): { node: MemoryNode; changed: boolean } {
    const parsed = parseMemoryUri(input.uri);
    if (!parsed) throw new UserError(t('memory.badUri'));
    const abstract = sanitizeText(input.abstract.replace(/\s+/g, ' '), ABSTRACT_MAX);
    const overview = sanitizeText(input.overview, OVERVIEW_MAX);
    const now = input.now ?? Date.now();
    const refs = mergeRefs([], input.sourceRefs ?? []);

    return this.ledger.atomic(() => {
      if (input.status === 'candidate') {
        const existing = this.ledger.db
          .prepare(
            "SELECT * FROM memory_node WHERE uri = ? AND status = 'candidate' ORDER BY updated_at DESC LIMIT 1",
          )
          .get(parsed.uri) as unknown as RawMemoryRow | undefined;
        if (existing) {
          const merged = mergeRefs(parseRefs(existing.source_refs), refs);
          const nextEvidence = existing.evidence_count + 1;
          this.ledger.db
            .prepare(
              `UPDATE memory_node
               SET abstract = ?, overview = ?, evidence_count = ?, last_seen_at = ?, source_refs = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(abstract, overview, nextEvidence, now, JSON.stringify(merged), now, existing.id);
          return { node: this.get(existing.id)!, changed: true };
        }
        const id = randomUUID();
        this.ledger.db
          .prepare(
            `INSERT INTO memory_node (
               id, uri, scope, abstract, overview, status, origin,
               evidence_count, first_seen_at, last_seen_at, valid_from,
               superseded_at, superseded_by, source_refs, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'candidate', ?, 1, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            id,
            parsed.uri,
            parsed.scope,
            abstract,
            overview,
            input.origin,
            now,
            now,
            now,
            JSON.stringify(refs),
            now,
            now,
          );
        return { node: this.get(id)!, changed: true };
      }

      // Active node write: check existing active at the same URI.
      const current = this.ledger.db
        .prepare(
          "SELECT * FROM memory_node WHERE uri = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
        )
        .get(parsed.uri) as unknown as RawMemoryRow | undefined;

      if (current && current.abstract === abstract && current.overview === overview) {
        const merged = mergeRefs(parseRefs(current.source_refs), refs);
        this.ledger.db
          .prepare(
            `UPDATE memory_node
             SET evidence_count = evidence_count + 1, last_seen_at = ?, source_refs = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, JSON.stringify(merged), now, current.id);
        const refreshed = this.get(current.id)!;
        this.indexNode(refreshed, now);
        return { node: refreshed, changed: false };
      }

      const id = randomUUID();
      const firstSeen = current ? current.first_seen_at : now;
      const evidence = current ? current.evidence_count + 1 : 1;
      const merged = current ? mergeRefs(parseRefs(current.source_refs), refs) : refs;

      this.ledger.db
        .prepare(
          `INSERT INTO memory_node (
             id, uri, scope, abstract, overview, status, origin,
             evidence_count, first_seen_at, last_seen_at, valid_from,
             superseded_at, superseded_by, source_refs, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          id,
          parsed.uri,
          parsed.scope,
          abstract,
          overview,
          input.origin,
          evidence,
          firstSeen,
          now,
          now,
          JSON.stringify(merged),
          now,
          now,
        );

      if (current) {
        this.ledger.db
          .prepare(
            `UPDATE memory_node
             SET status = 'superseded', superseded_at = ?, superseded_by = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, id, now, current.id);
        this.ledger.history.remove('memory', current.id);
      }

      // Clear any redundant candidate at the same URI once active exists.
      this.ledger.db
        .prepare(
          `UPDATE memory_node
           SET status = 'superseded', superseded_at = ?, superseded_by = ?, updated_at = ?
           WHERE uri = ? AND status = 'candidate'`,
        )
        .run(now, id, now, parsed.uri);

      const created = this.get(id)!;
      this.indexNode(created, now);
      return { node: created, changed: true };
    });
  }

  /** Promote a candidate node to active, superseding any existing active node at the same URI. */
  promote(id: string, now = Date.now()): MemoryNode {
    return this.ledger.atomic(() => {
      const target = this.ledger.db
        .prepare('SELECT * FROM memory_node WHERE id = ?')
        .get(id) as unknown as RawMemoryRow | undefined;
      if (!target) throw new UserError(t('memory.notFound'));
      if (target.status === 'active') return toNode(target);

      const current = this.ledger.db
        .prepare(
          "SELECT * FROM memory_node WHERE uri = ? AND status = 'active' AND id != ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(target.uri, id) as unknown as RawMemoryRow | undefined;
      if (current) {
        this.ledger.db
          .prepare(
            `UPDATE memory_node
             SET status = 'superseded', superseded_at = ?, superseded_by = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, id, now, current.id);
        this.ledger.history.remove('memory', current.id);
      }

      this.ledger.db
        .prepare(
          `UPDATE memory_node
           SET status = 'active', valid_from = ?, superseded_at = NULL, superseded_by = NULL, last_seen_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, now, now, id);
      const updated = this.get(id)!;
      this.indexNode(updated, now);
      return updated;
    });
  }

  /** Inline user edit of abstract/overview and/or status transition (active/archived). */
  update(
    id: string,
    change: { abstract?: string; overview?: string; status?: 'active' | 'archived' },
    now = Date.now(),
  ): MemoryNode {
    return this.ledger.atomic(() => {
      const existing = this.ledger.db
        .prepare('SELECT * FROM memory_node WHERE id = ?')
        .get(id) as unknown as RawMemoryRow | undefined;
      if (!existing) throw new UserError(t('memory.notFound'));

      const abstract =
        change.abstract === undefined
          ? existing.abstract
          : sanitizeText(change.abstract.replace(/\s+/g, ' '), ABSTRACT_MAX);
      const overview =
        change.overview === undefined
          ? existing.overview
          : sanitizeText(change.overview, OVERVIEW_MAX);
      const nextStatus: MemoryStatus = change.status ?? existing.status;

      if (nextStatus === 'active' && existing.status !== 'active') {
        const current = this.ledger.db
          .prepare(
            "SELECT * FROM memory_node WHERE uri = ? AND status = 'active' AND id != ? ORDER BY updated_at DESC LIMIT 1",
          )
          .get(existing.uri, id) as unknown as RawMemoryRow | undefined;
        if (current) {
          this.ledger.db
            .prepare(
              `UPDATE memory_node
               SET status = 'superseded', superseded_at = ?, superseded_by = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(now, id, now, current.id);
          this.ledger.history.remove('memory', current.id);
        }
        this.ledger.db
          .prepare(
            `UPDATE memory_node
             SET status = 'superseded', superseded_at = ?, superseded_by = ?, updated_at = ?
             WHERE uri = ? AND status = 'candidate' AND id != ?`,
          )
          .run(now, id, now, existing.uri, id);
      }

      this.ledger.db
        .prepare(
          `UPDATE memory_node
           SET abstract = ?, overview = ?, status = ?,
               valid_from = CASE WHEN ? = 'active' AND status != 'active' THEN ? ELSE valid_from END,
               superseded_at = CASE WHEN ? = 'active' THEN NULL ELSE superseded_at END,
               superseded_by = CASE WHEN ? = 'active' THEN NULL ELSE superseded_by END,
               last_seen_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(abstract, overview, nextStatus, nextStatus, now, nextStatus, nextStatus, now, now, id);

      const updated = this.get(id)!;
      if (updated.status === 'active') this.indexNode(updated, now);
      else this.ledger.history.remove('memory', id);
      return updated;
    });
  }

  /** Soft-forget a memory node by id (archives it and removes it from FTS5). */
  archive(id: string, now = Date.now()): MemoryNode | undefined {
    return this.ledger.atomic(() => {
      const existing = this.get(id);
      if (!existing) return undefined;
      this.ledger.db
        .prepare("UPDATE memory_node SET status = 'archived', updated_at = ? WHERE id = ?")
        .run(now, id);
      this.ledger.history.remove('memory', id);
      return this.get(id);
    });
  }

  /** Soft-forget all active/candidate nodes matching a URI. Returns how many were archived. */
  archiveByUri(rawUri: string, now = Date.now()): number {
    const parsed = parseMemoryUri(rawUri);
    if (!parsed) throw new UserError(t('memory.badUri'));
    return this.ledger.atomic(() => {
      const rows = this.ledger.db
        .prepare("SELECT id FROM memory_node WHERE uri = ? AND status IN ('active', 'candidate')")
        .all(parsed.uri) as { id: string }[];
      for (const row of rows) {
        this.ledger.db
          .prepare("UPDATE memory_node SET status = 'archived', updated_at = ? WHERE id = ?")
          .run(now, row.id);
        this.ledger.history.remove('memory', row.id);
      }
      return rows.length;
    });
  }

  /**
   * Delete the older versions kept at a URI, and what tidying runs wrote about it, so nothing the
   * user asked to forget stays behind in them. The current entry (or `keepId`) is not touched.
   */
  purgeHistory(rawUri: string, options: { keepId?: string } = {}): void {
    const parsed = parseMemoryUri(rawUri);
    if (!parsed) throw new UserError(t('memory.badUri'));
    this.ledger.atomic(() => {
      const old = this.ledger.db
        .prepare(
          "SELECT id FROM memory_node WHERE uri = ? AND status IN ('superseded', 'candidate')",
        )
        .all(parsed.uri) as { id: string }[];
      for (const { id } of old) {
        if (options.keepId && id === options.keepId) continue;
        this.remove(id);
      }
      const runs = this.ledger.db
        .prepare(
          'SELECT id, changes FROM dream_run WHERE changes IS NOT NULL AND summary IS NOT NULL',
        )
        .all() as { id: string; changes: string }[];
      for (const run of runs) {
        let ops: unknown;
        try {
          ops = JSON.parse(run.changes);
        } catch {
          continue;
        }
        if (
          Array.isArray(ops) &&
          ops.some(
            (op) =>
              op !== null && typeof op === 'object' && (op as { uri?: unknown }).uri === parsed.uri,
          )
        ) {
          this.ledger.db.prepare('UPDATE dream_run SET summary = NULL WHERE id = ?').run(run.id);
        }
      }
    });
  }

  /** Permanently delete a memory node (user action in Settings). */
  remove(id: string): boolean {
    return this.ledger.atomic(() => {
      const existing = this.get(id);
      if (!existing) return false;
      this.ledger.db
        .prepare('UPDATE memory_node SET superseded_by = NULL WHERE superseded_by = ?')
        .run(id);
      this.ledger.db.prepare('DELETE FROM memory_node WHERE id = ?').run(id);
      this.ledger.history.remove('memory', id);
      return true;
    });
  }

  /** Archive stale topics (>30d inactive) and unconfirmed candidates (>14d with evidence < 2). */
  pruneStale(now = Date.now()): number {
    const topicCutoff = now - 30 * 24 * 60 * 60_000;
    const candidateCutoff = now - 14 * 24 * 60 * 60_000;
    return this.ledger.atomic(() => {
      const stale = this.ledger.db
        .prepare(
          `SELECT id FROM memory_node
           WHERE (scope = 'topic' AND status = 'active' AND last_seen_at < ?)
              OR (status = 'candidate' AND evidence_count < 2 AND last_seen_at < ?)`,
        )
        .all(topicCutoff, candidateCutoff) as { id: string }[];
      for (const row of stale) {
        this.ledger.db
          .prepare("UPDATE memory_node SET status = 'archived', updated_at = ? WHERE id = ?")
          .run(now, row.id);
        this.ledger.history.remove('memory', row.id);
      }
      return stale.length;
    });
  }

  /** Deterministically compile the L0 Memory Index from all active nodes, capped at 1,500 tokens. */
  compileIndex(): string {
    const active = this.list({ statuses: ['active'] });
    if (active.length === 0) return '';

    const byRecency = (a: MemoryNode, b: MemoryNode) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt) || a.uri.localeCompare(b.uri);
    const byUri = (a: MemoryNode, b: MemoryNode) => a.uri.localeCompare(b.uri);

    const user = active.filter((n) => n.scope === 'user');
    const reposByRecency = active.filter((n) => n.scope === 'repo').sort(byRecency);
    const topicsByRecency = active.filter((n) => n.scope === 'topic').sort(byRecency);

    const format = (n: MemoryNode) => `- ${n.uri}: ${n.abstract}`;
    const costOf = (n: MemoryNode) => estimateTextTokens(format(n)) + 2;

    const lines: string[] = [];
    let tokens = 0;

    for (const n of user) {
      const line = format(n);
      const cost = estimateTextTokens(line) + 2;
      if (tokens + cost <= MEMORY_INDEX_MAX_TOKENS) {
        lines.push(line);
        tokens += cost;
      }
    }

    // Reserve up to 30% of remaining budget for active topics so many repos never starve topics,
    // while allowing unused topic budget to flow back to repos (and vice versa).
    const remainingAfterUser = Math.max(0, MEMORY_INDEX_MAX_TOKENS - tokens);
    const topicReserve =
      topicsByRecency.length > 0 ? Math.min(450, Math.floor(remainingAfterUser * 0.3)) : 0;
    const initialRepoCap = MEMORY_INDEX_MAX_TOKENS - topicReserve;

    const pickedRepos: MemoryNode[] = [];
    const deferredRepos: MemoryNode[] = [];
    for (const n of reposByRecency) {
      const cost = costOf(n);
      if (tokens + cost <= initialRepoCap) {
        pickedRepos.push(n);
        tokens += cost;
      } else {
        deferredRepos.push(n);
      }
    }

    const pickedTopics: MemoryNode[] = [];
    for (const n of topicsByRecency) {
      const cost = costOf(n);
      if (tokens + cost <= MEMORY_INDEX_MAX_TOKENS) {
        pickedTopics.push(n);
        tokens += cost;
      }
    }

    // Any budget left over from topics can be used by remaining repos.
    for (const n of deferredRepos) {
      const cost = costOf(n);
      if (tokens + cost <= MEMORY_INDEX_MAX_TOKENS) {
        pickedRepos.push(n);
        tokens += cost;
      }
    }

    // Sort selected repos and topics by URI so the compiled index is byte-deterministic for caching.
    pickedRepos.sort(byUri);
    pickedTopics.sort(byUri);
    for (const n of pickedRepos) lines.push(format(n));
    for (const n of pickedTopics) lines.push(format(n));

    return lines.join('\n');
  }

  /** Recompile and persist the frozen L0 Memory Index immediately (after Dreaming or user edits). */
  refreshFrozenIndex(now = Date.now()): { text: string; version: number } {
    const compiled = this.compileIndex();
    const prev = this.ledger.setting(SETTING_INDEX_TEXT);
    const prevVersion = this.indexVersion();
    const nextVersion =
      prev === undefined
        ? prevVersion > 0
          ? prevVersion
          : 1
        : compiled === prev
          ? prevVersion
          : prevVersion + 1;
    if (prev !== compiled) {
      this.ledger.setSetting(SETTING_INDEX_TEXT, compiled);
    }
    if (nextVersion !== prevVersion || this.ledger.setting(SETTING_INDEX_VERSION) === undefined) {
      this.ledger.setSetting(SETTING_INDEX_VERSION, String(nextVersion));
    }
    this.ledger.setSetting(SETTING_INDEX_FROZEN_AT, String(now));
    return { text: compiled, version: nextVersion };
  }

  /**
   * Return the frozen L0 Memory Index for the main assistant's systemPrompt.
   * During an active conversation burst (within `idleMs` of the last freeze OR within `idleMs` of
   * the previous main-conversation turn), returns the cached snapshot verbatim so mid-conversation
   * `save_memory` writes or long multi-minute chats never bust the Prompt Cache mid-burst.
   * Pass `readOnly: true` (e.g. for isolated `routine` checks) to read without mutating freeze state.
   */
  frozenIndex(options: { nowMs?: number; idleMs?: number; readOnly?: boolean } = {}): string {
    const cached = this.ledger.setting(SETTING_INDEX_TEXT);
    if (options.readOnly) {
      return cached ?? this.compileIndex();
    }
    const nowMs = options.nowMs ?? Date.now();
    const idleMs = options.idleMs ?? IDLE_FOLD_MS;
    const frozenAtRaw = this.ledger.setting(SETTING_INDEX_FROZEN_AT);
    const frozenAt = frozenAtRaw ? Number.parseInt(frozenAtRaw, 10) : 0;
    if (cached !== undefined && frozenAt > 0) {
      if (nowMs - frozenAt < idleMs) return cached;
      // Check true user idle gap in main conversation (ignoring background notices) so an active
      // multi-minute burst stays frozen while unattended task completions do not pin stale index.
      const recentChat = this.ledger.db
        .prepare(
          `SELECT at FROM chat_message
           WHERE context_scope = 'main' AND role = 'user' AND internal = 0 AND at <= ?
           ORDER BY id DESC LIMIT 2`,
        )
        .all(nowMs) as { at: number }[];
      const prevChatAt =
        recentChat.length >= 2
          ? recentChat[1]!.at
          : recentChat.length === 1 && recentChat[0]!.at < nowMs
            ? recentChat[0]!.at
            : 0;
      if (prevChatAt > 0 && nowMs - prevChatAt < idleMs) {
        return cached;
      }
    }
    return this.refreshFrozenIndex(nowMs).text;
  }

  /**
   * Resolve active worker memory nodes (`user/profile`, optional `projects/<slug>`, and one or
   * more `repos/<owner>/<name>` / local `repos/local/<alias>` nodes) from one shared source of
   * truth for both worker prompt injection and handoff card disclosure.
   */
  resolveWorkerMemories(
    repoNames?: string | readonly string[],
    projectName?: string,
  ): { profile?: MemoryNode; project?: MemoryNode; repo?: MemoryNode; repos: MemoryNode[] } {
    const profile = this.activeByUri('user/profile');
    const names =
      repoNames === undefined
        ? []
        : typeof repoNames === 'string'
          ? repoNames
            ? [repoNames]
            : []
          : repoNames;
    const repos: MemoryNode[] = [];
    const seen = new Set<string>();
    for (const raw of names) {
      const repoName = raw.trim();
      if (!repoName) continue;
      let found: MemoryNode | undefined;
      if (repoName.startsWith('mount:')) {
        const alias = repoName.slice('mount:'.length);
        found = this.activeByUri(`repos/local/${alias}`) ?? this.activeByUri(`repos/${alias}`);
      } else {
        found = this.activeByUri(`repos/${repoName}`);
      }
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        repos.push(found);
      }
    }
    const projectSlug = projectName
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9._\-\u4e00-\u9fff]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const project = projectSlug ? this.activeByUri(`projects/${projectSlug}`) : undefined;
    const repo = repos[0];
    return {
      ...(profile ? { profile } : {}),
      ...(project ? { project } : {}),
      ...(repo ? { repo } : {}),
      repos,
    };
  }

  /**
   * Compile a bounded L1 `<quokka-memory>` context block for an external CLI worker.
   * Includes active `user/profile`, optional `projects/<project>`, and every matched repository's
   * memory (`repos/<owner>/<name>` or `repos/local/<alias>`), capped at 800 tokens, with fair
   * per-section budgets so a long profile or first repo never starves subsequent repo conventions.
   */
  workerMemory(repoNames?: string | readonly string[], projectName?: string): string | undefined {
    const { profile, project, repos } = this.resolveWorkerMemories(repoNames, projectName);
    if (!profile && repos.length === 0 && !project) return undefined;

    const profileBlock = profile ? `## ${profile.uri}\n${profile.overview}` : undefined;
    const contextSections = [
      ...(project ? [`## ${project.uri}\n${project.overview}`] : []),
      ...repos.map((r) => `## ${r.uri}\n${r.overview}`),
    ];

    const fitSections = (sections: readonly string[], budget: number): string => {
      if (sections.length === 0 || budget <= 0) return '';
      const joined = sections.join('\n\n');
      if (estimateTextTokens(joined) <= budget) return joined;
      // Allocate fair per-section budgets, redistributing surplus from shorter sections.
      const costs = sections.map((s) => estimateTextTokens(s));
      const remaining = new Set(sections.map((_, i) => i));
      const budgets = new Array<number>(sections.length).fill(0);
      let pool = Math.max(0, budget - (sections.length - 1) * 2);
      while (remaining.size > 0 && pool > 0) {
        const share = Math.max(1, Math.floor(pool / remaining.size));
        let progressed = false;
        for (const idx of [...remaining]) {
          if (costs[idx]! <= share) {
            budgets[idx] = costs[idx]!;
            pool -= costs[idx]!;
            remaining.delete(idx);
            progressed = true;
          }
        }
        if (!progressed) {
          const even = Math.floor(pool / remaining.size);
          let extra = pool - even * remaining.size;
          for (const idx of remaining) {
            budgets[idx] = even + (extra > 0 ? 1 : 0);
            if (extra > 0) extra--;
          }
          break;
        }
      }
      return sections
        .map((s, i) => truncateToTokens(s, budgets[i]!))
        .filter(Boolean)
        .join('\n\n');
    };

    const repoJoined = contextSections.length > 0 ? contextSections.join('\n\n') : undefined;
    const parts: string[] = [];
    if (profileBlock && repoJoined) {
      const profileTokens = estimateTextTokens(profileBlock);
      const repoTokens = estimateTextTokens(repoJoined);
      if (profileTokens + repoTokens <= WORKER_MEMORY_MAX_TOKENS) {
        parts.push(profileBlock, repoJoined);
      } else {
        // Guarantee up to 500 tokens for repo/project conventions and 300 for user profile, sharing surplus.
        const repoBase = 500;
        const profileBase = WORKER_MEMORY_MAX_TOKENS - repoBase;
        const profileBudget =
          repoTokens < repoBase
            ? Math.min(WORKER_MEMORY_MAX_TOKENS - repoTokens, profileTokens)
            : Math.min(profileBase, profileTokens);
        const repoBudget = Math.max(repoBase, WORKER_MEMORY_MAX_TOKENS - profileBudget);
        parts.push(
          truncateToTokens(profileBlock, profileBudget),
          fitSections(contextSections, repoBudget),
        );
      }
    } else if (profileBlock) {
      parts.push(truncateToTokens(profileBlock, WORKER_MEMORY_MAX_TOKENS));
    } else if (repoJoined) {
      parts.push(fitSections(contextSections, WORKER_MEMORY_MAX_TOKENS));
    }

    const body = escapeClosingTag(parts.join('\n\n'), 'quokka-memory');
    return [
      '<quokka-memory>',
      'Reference context from Quokka long-term memory. If anything here conflicts with this',
      'repository’s AGENTS.md, project docs, or the current task goal, follow the repository',
      'rules and the current task goal.',
      '',
      body,
      '</quokka-memory>',
    ].join('\n');
  }

  // --- Dream run tracking ---

  dreamRuns(limit = 20): StoredDreamRun[] {
    const rows = this.ledger.db
      .prepare('SELECT * FROM dream_run ORDER BY started_at DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 100)) as unknown as RawDreamRow[];
    return rows.map(toDreamRun);
  }

  lastCompletedDream(): StoredDreamRun | undefined {
    const row = this.ledger.db
      .prepare(
        "SELECT * FROM dream_run WHERE status = 'done' ORDER BY finished_at DESC, started_at DESC LIMIT 1",
      )
      .get() as unknown as RawDreamRow | undefined;
    return row ? toDreamRun(row) : undefined;
  }

  /** Latest finished auto Dreaming run (`done` or `failed`), used to enforce failure backoff. */
  lastAutoDream(): StoredDreamRun | undefined {
    const row = this.ledger.db
      .prepare(
        `SELECT * FROM dream_run
         WHERE trigger = 'auto' AND status IN ('done', 'failed')
         ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC
         LIMIT 1`,
      )
      .get() as unknown as RawDreamRow | undefined;
    return row ? toDreamRun(row) : undefined;
  }

  /** Count consecutive failed auto runs since the last completed (`done`) auto run. */
  consecutiveFailedAutoDreams(): number {
    const rows = this.ledger.db
      .prepare(
        `SELECT status FROM dream_run
         WHERE trigger = 'auto' AND status IN ('done', 'failed')
         ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC
         LIMIT 10`,
      )
      .all() as { status: string }[];
    let count = 0;
    for (const row of rows) {
      if (row.status === 'failed') count++;
      else break;
    }
    return count;
  }

  /** Mark any leftover `running` dream_run rows from a prior crash/SIGKILL as failed on startup. */
  recoverInterruptedDreams(now = Date.now()): number {
    const info = this.ledger.db
      .prepare(
        `UPDATE dream_run
         SET status = 'failed', finished_at = ?, error = COALESCE(error, ?)
         WHERE status = 'running'`,
      )
      .run(now, t('memory.dreamFailed'));
    return Number(info.changes);
  }

  startDreamRun(trigger: 'auto' | 'manual', cursor: DreamCursor, now = Date.now()): StoredDreamRun {
    const id = randomUUID();
    this.ledger.db
      .prepare(
        `INSERT INTO dream_run (
           id, trigger, started_at, finished_at, status,
           cursor_chat_id, cursor_task_at, cursor_approval_at, changes, summary, error
         ) VALUES (?, ?, ?, NULL, 'running', ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(id, trigger, now, cursor.chatId, cursor.taskAt, cursor.approvalAt);
    const row = this.ledger.db
      .prepare('SELECT * FROM dream_run WHERE id = ?')
      .get(id) as unknown as RawDreamRow;
    return toDreamRun(row);
  }

  finishDreamRun(
    id: string,
    result: {
      status: 'done' | 'skipped' | 'failed';
      cursor?: DreamCursor;
      changes?: unknown[];
      summary?: string;
      error?: string;
      now?: number;
    },
  ): StoredDreamRun {
    const now = result.now ?? Date.now();
    this.ledger.db
      .prepare(
        `UPDATE dream_run
         SET status = ?,
             finished_at = ?,
             cursor_chat_id = COALESCE(?, cursor_chat_id),
             cursor_task_at = COALESCE(?, cursor_task_at),
             cursor_approval_at = COALESCE(?, cursor_approval_at),
             changes = ?,
             summary = ?,
             error = ?
         WHERE id = ?`,
      )
      .run(
        result.status,
        now,
        result.cursor?.chatId ?? null,
        result.cursor?.taskAt ?? null,
        result.cursor?.approvalAt ?? null,
        result.changes === undefined ? null : JSON.stringify(result.changes),
        result.summary ?? null,
        result.error ?? null,
        id,
      );
    const row = this.ledger.db
      .prepare('SELECT * FROM dream_run WHERE id = ?')
      .get(id) as unknown as RawDreamRow;
    return toDreamRun(row);
  }

  private indexNode(node: MemoryNode, now: number): void {
    this.ledger.history.index({
      kind: 'memory',
      id: node.id,
      refId: node.uri,
      title: node.uri,
      content: `${node.abstract}\n${node.overview}`,
      at: now,
    });
  }
}
