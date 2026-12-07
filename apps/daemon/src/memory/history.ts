// Unified local full-text search over conversation history and task records using SQLite FTS5.
// Uses the built-in `trigram` tokenizer for zero-dependency CJK + Latin substring search, with
// an automatic `INSTR` fallback for 1-2 character queries.
import type { Ledger } from '../platform/ledger.ts';

export type HistorySourceKind = 'chat' | 'task' | 'turn' | 'memory';
export type HistorySearchScope = 'all' | 'chat' | 'tasks' | 'memory';

export interface HistoryHit {
  kind: HistorySourceKind;
  /** Message id (as string) for chat, task id for task, or `${taskId}:${turnNum}` for turn. */
  id: string;
  /** Related task id (for turn), repository name (for task), or routine id (for chat). */
  refId?: string;
  title: string;
  snippet: string;
  at: string;
}

interface RawRow {
  source_kind: HistorySourceKind;
  source_id: string;
  ref_id: string;
  title: string;
  content: string;
  created_at: number;
}

const MAX_CONTENT_INDEX = 12_000;
const SNIPPET_MAX = 260;

const iso = (ms: number) => new Date(ms).toISOString();

function cut(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** Extract a concise snippet centered around the first matching query term. */
function makeSnippet(content: string, terms: string[]): string {
  const clean = content.replace(/\s+/g, ' ').trim();
  if (clean.length <= SNIPPET_MAX) return clean;
  const lower = clean.toLowerCase();
  let hit = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
  }
  if (hit < 0) return `${clean.slice(0, SNIPPET_MAX)}…`;
  const start = Math.max(0, hit - Math.floor(SNIPPET_MAX / 3));
  const end = Math.min(clean.length, start + SNIPPET_MAX);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/** Escape a literal term for FTS5 phrase matching. */
function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function kindsFor(scope: HistorySearchScope): HistorySourceKind[] {
  if (scope === 'chat') return ['chat'];
  if (scope === 'tasks') return ['task', 'turn'];
  if (scope === 'memory') return ['memory'];
  return ['chat', 'task', 'turn', 'memory'];
}

export class HistorySearch {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Insert or update one document in the FTS5 index in O(log N) via `history_fts_doc`. */
  index(entry: {
    kind: HistorySourceKind;
    id: string;
    refId?: string;
    title: string;
    content: string;
    at: number;
  }): void {
    const content = entry.content.trim().slice(0, MAX_CONTENT_INDEX);
    const title = entry.title.trim().slice(0, 300);
    const prev = this.ledger
      .stmt('SELECT fts_rowid FROM history_fts_doc WHERE source_kind = ? AND source_id = ?')
      .get(entry.kind, entry.id) as { fts_rowid: number } | undefined;
    if (prev) {
      this.ledger.stmt('DELETE FROM history_fts WHERE rowid = ?').run(prev.fts_rowid);
    }
    if (!content && !title) {
      if (prev) {
        this.ledger
          .stmt('DELETE FROM history_fts_doc WHERE source_kind = ? AND source_id = ?')
          .run(entry.kind, entry.id);
      }
      return;
    }
    const inserted = this.ledger
      .stmt(
        `INSERT INTO history_fts (source_kind, source_id, ref_id, title, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(entry.kind, entry.id, entry.refId ?? '', title, content, entry.at);
    this.ledger
      .stmt(
        `INSERT OR REPLACE INTO history_fts_doc (source_kind, source_id, fts_rowid)
         VALUES (?, ?, ?)`,
      )
      .run(entry.kind, entry.id, Number(inserted.lastInsertRowid));
  }

  /** Remove one document from the FTS5 index in O(log N). */
  remove(kind: HistorySourceKind, id: string): void {
    const prev = this.ledger
      .stmt('SELECT fts_rowid FROM history_fts_doc WHERE source_kind = ? AND source_id = ?')
      .get(kind, id) as { fts_rowid: number } | undefined;
    if (prev) {
      this.ledger.stmt('DELETE FROM history_fts WHERE rowid = ?').run(prev.fts_rowid);
      this.ledger
        .stmt('DELETE FROM history_fts_doc WHERE source_kind = ? AND source_id = ?')
        .run(kind, id);
    }
  }

  /** Search past conversations and tasks. Supports CJK, English, and 1-2 character short terms. */
  search(
    rawQuery: string,
    options: { scope?: HistorySearchScope; limit?: number } = {},
  ): HistoryHit[] {
    const query = rawQuery.trim();
    if (!query) return [];
    const scope = options.scope ?? 'all';
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 8), 1), 15);
    const kinds = kindsFor(scope);
    const kindPlaceholders = kinds.map(() => '?').join(', ');

    const terms = [...new Set(query.split(/\s+/).filter(Boolean))].slice(0, 8);
    const longTerms = terms.filter((t) => [...t].length >= 3);
    const shortTerms = terms.filter((t) => [...t].length < 3);

    const runFts = (joiner: ' ' | ' OR '): RawRow[] => {
      if (longTerms.length === 0) return [];
      const matchExpr = longTerms.map(ftsPhrase).join(joiner);
      const shortClauses = shortTerms.map(
        () => "(INSTR(LOWER(title || ' ' || content), LOWER(?)) > 0)",
      );
      const where = [
        'history_fts MATCH ?',
        `source_kind IN (${kindPlaceholders})`,
        ...shortClauses,
      ].join(' AND ');
      return this.ledger.db
        .prepare(
          `SELECT source_kind, source_id, ref_id, title, content, created_at
           FROM history_fts
           WHERE ${where}
           ORDER BY bm25(history_fts), created_at DESC
           LIMIT ?`,
        )
        .all(matchExpr, ...kinds, ...shortTerms, limit) as unknown as RawRow[];
    };

    let rows: RawRow[] = [];
    if (longTerms.length > 0) {
      rows = runFts(' ');
      if (rows.length === 0 && longTerms.length > 1) rows = runFts(' OR ');
    } else {
      const clauses = terms.map(() => "(INSTR(LOWER(title || ' ' || content), LOWER(?)) > 0)");
      const where = [`source_kind IN (${kindPlaceholders})`, ...clauses].join(' AND ');
      rows = this.ledger.db
        .prepare(
          `SELECT source_kind, source_id, ref_id, title, content, created_at
           FROM history_fts
           WHERE ${where}
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(...kinds, ...terms, limit) as unknown as RawRow[];
    }

    return rows.map((row) => ({
      kind: row.source_kind,
      id: row.source_id,
      ...(row.ref_id ? { refId: row.ref_id } : {}),
      title: cut(row.title, 120),
      snippet: makeSnippet(row.content || row.title, terms),
      at: iso(row.created_at),
    }));
  }
}
