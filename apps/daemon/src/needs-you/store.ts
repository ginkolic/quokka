// Needs you: what is waiting on the user now. Every change is also an event, written in the same
// transaction, so a client that catches up from the event log ends with the same list.
import type { NeedsYouAction, NeedsYouItem, NeedsYouKind, NeedsYouTriage } from '@quokka/protocol';
import type { Ledger } from '../platform/ledger.ts';

/** An item and where it sorts. Lower ranks come first; within a rank, the newest. */
export interface NeedsYouEntry extends NeedsYouItem {
  rank: number;
}

interface RawRow {
  id: string;
  kind: NeedsYouKind;
  rank: number;
  title: string;
  why: string;
  created_at: number;
  task_id: string | null;
  approval_id: string | null;
  source: string | null;
  suggestion: string | null;
  url: string | null;
  repository: string | null;
  action: NeedsYouAction | null;
  triage: string | null;
}

const OPTIONAL = [
  ['taskId', 'task_id'],
  ['approvalId', 'approval_id'],
  ['source', 'source'],
  ['suggestion', 'suggestion'],
  ['url', 'url'],
  ['repository', 'repository'],
  ['action', 'action'],
] as const;

function parseTriage(raw: string | null): NeedsYouTriage | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as NeedsYouTriage;
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed.status === 'running' || parsed.status === 'done' || parsed.status === 'failed') &&
      typeof parsed.updatedAt === 'string'
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed triage payload.
  }
  return undefined;
}

function toEntry(row: RawRow): NeedsYouEntry {
  const entry: NeedsYouEntry = {
    id: row.id,
    kind: row.kind,
    title: row.title,
    why: row.why,
    createdAt: new Date(row.created_at).toISOString(),
    rank: row.rank,
  };
  for (const [key, column] of OPTIONAL) {
    const value = row[column];
    if (value !== null) (entry as unknown as Record<string, string>)[key] = value;
  }
  const triage = parseTriage(row.triage);
  if (triage) entry.triage = triage;
  return entry;
}

/** The item as clients see it: without the rank, with fields in one order. */
function toItem({ rank: _, ...item }: NeedsYouEntry): NeedsYouItem {
  const out: NeedsYouItem = {
    id: item.id,
    kind: item.kind,
    title: item.title,
    why: item.why,
    createdAt: new Date(item.createdAt).toISOString(),
  };
  for (const [key] of OPTIONAL) {
    const value = item[key];
    if (value !== undefined) (out as unknown as Record<string, string>)[key] = value;
  }
  if (item.triage !== undefined) out.triage = item.triage;
  return out;
}

const RECENT_DISMISSED_MAX = 100;

export class NeedsYouStore {
  private readonly ledger: Ledger;
  /** Recently dismissed entries kept in memory so the user can undo a swipe or batch dismiss immediately. */
  private readonly recentDismissed = new Map<string, NeedsYouEntry>();

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** In the order the user sees them. */
  list(): NeedsYouItem[] {
    return this.rows('SELECT * FROM needs_you ORDER BY rank, created_at DESC, id').map((row) =>
      toItem(toEntry(row)),
    );
  }

  /** Add an item, or replace the one with its id. False, and no event, when nothing changed. */
  put(entry: NeedsYouEntry, now = Date.now()): boolean {
    const item = toItem(entry);
    return this.ledger.atomic(() => {
      const [old] = this.rows('SELECT * FROM needs_you WHERE id = ?', entry.id);
      if (old && old.rank === entry.rank && same(toItem(toEntry(old)), item)) return false;
      this.ledger.db
        .prepare(
          `INSERT OR REPLACE INTO needs_you
             (id, kind, rank, title, why, created_at, task_id, approval_id, source, suggestion, url,
              repository, action, triage)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          item.id,
          item.kind,
          entry.rank,
          item.title,
          item.why,
          Date.parse(item.createdAt),
          item.taskId ?? null,
          item.approvalId ?? null,
          item.source ?? null,
          item.suggestion ?? null,
          item.url ?? null,
          item.repository ?? null,
          item.action ?? null,
          item.triage ? JSON.stringify(item.triage) : null,
        );
      // A client that already has this id replaces it.
      this.ledger.events.append({ type: 'needs-you.added', item }, now);
      return true;
    });
  }

  get(id: string): NeedsYouEntry | undefined {
    const [row] = this.rows('SELECT * FROM needs_you WHERE id = ?', id);
    return row && toEntry(row);
  }

  /** Name the task working on an item. Clients see the item again, now with its task. */
  setTask(id: string, taskId: string, now = Date.now()): boolean {
    const entry = this.get(id);
    return entry ? this.put({ ...entry, taskId }, now) : false;
  }

  /** Attach or update a speculative read-only triage diagnosis on an existing item. */
  setTriage(id: string, triage: NeedsYouTriage | undefined, now = Date.now()): boolean {
    const entry = this.get(id);
    if (!entry) return false;
    const { triage: _, ...rest } = entry;
    return this.put(triage ? { ...rest, triage } : rest, now);
  }

  /** False when there was no such item. */
  remove(id: string, now = Date.now()): boolean {
    return this.ledger.atomic(() => {
      const result = this.ledger.db.prepare('DELETE FROM needs_you WHERE id = ?').run(id);
      if (Number(result.changes) === 0) return false;
      this.ledger.events.append({ type: 'needs-you.removed', id }, now);
      return true;
    });
  }

  /**
   * Hide an item from a source until the source reports something newer about it. False when
   * there was no such item.
   */
  dismiss(id: string, now = Date.now()): boolean {
    return this.ledger.atomic(() => {
      const entry = this.get(id);
      if (!entry?.source) return false;
      this.ledger.db
        .prepare(
          `INSERT OR REPLACE INTO needs_you_dismissed (id, source, seen_at, dismissed_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, entry.source, Date.parse(entry.createdAt), now);
      const removed = this.remove(id, now);
      if (removed) {
        this.recentDismissed.delete(id);
        this.recentDismissed.set(id, entry);
        while (this.recentDismissed.size > RECENT_DISMISSED_MAX) {
          const oldest = this.recentDismissed.keys().next().value;
          if (oldest === undefined) break;
          this.recentDismissed.delete(oldest);
        }
      }
      return removed;
    });
  }

  /**
   * Undo a recent dismissal: remove the dismissal record and put the item back into Needs you so
   * every connected device restores it immediately. False when the item was not recently dismissed.
   */
  restore(id: string, now = Date.now()): boolean {
    const entry = this.recentDismissed.get(id);
    if (!entry) return false;
    return this.ledger.atomic(() => {
      this.ledger.db.prepare('DELETE FROM needs_you_dismissed WHERE id = ?').run(id);
      this.recentDismissed.delete(id);
      this.put(entry, now);
      return true;
    });
  }

  /**
   * Make a source's items exactly `entries`, in one transaction: the source's other items are
   * removed, and only real changes become events. A dismissed item stays out until it is newer
   * than when it was dismissed; a dismissal the source no longer reports is forgotten.
   */
  reconcile(source: string, all: NeedsYouEntry[], now = Date.now()): void {
    this.ledger.atomic(() => {
      const dismissed = new Map(
        (
          this.ledger.db
            .prepare('SELECT id, seen_at FROM needs_you_dismissed WHERE source = ?')
            .all(source) as { id: string; seen_at: number }[]
        ).map((row) => [row.id, row.seen_at]),
      );
      const reported = new Set(all.map((entry) => entry.id));
      const forget = this.ledger.db.prepare('DELETE FROM needs_you_dismissed WHERE id = ?');
      for (const id of dismissed.keys()) if (!reported.has(id)) forget.run(id);
      const entries = all.filter((entry) => {
        const seen = dismissed.get(entry.id);
        if (seen === undefined) return true;
        if (Date.parse(entry.createdAt) <= seen) return false;
        forget.run(entry.id);
        return true;
      });
      const keep = new Set(entries.map((entry) => entry.id));
      const existingRows = this.rows('SELECT * FROM needs_you WHERE source = ?', source);
      const existingById = new Map<string, NeedsYouItem>();
      for (const row of existingRows) {
        if (!keep.has(row.id)) this.remove(row.id, now);
        else existingById.set(row.id, toItem(toEntry(row)));
      }
      for (const entry of entries) {
        // A task started from an item stays named on it; the source does not know about tasks.
        // Similarly, a read-only triage stays attached while the item's timestamp has not changed.
        const prev = existingById.get(entry.id) ?? this.get(entry.id);
        const taskId = entry.taskId ?? prev?.taskId;
        const triage =
          entry.triage ??
          (prev?.triage && Date.parse(prev.createdAt) === Date.parse(entry.createdAt)
            ? prev.triage
            : undefined);
        this.put(
          { ...entry, source, ...(taskId ? { taskId } : {}), ...(triage ? { triage } : {}) },
          now,
        );
      }
    });
  }

  private rows(sql: string, ...params: string[]): RawRow[] {
    return this.ledger.db.prepare(sql).all(...params) as unknown as RawRow[];
  }
}

const same = (a: NeedsYouItem, b: NeedsYouItem) => JSON.stringify(a) === JSON.stringify(b);
