// The event log: every change a client sees, in order, kept in the ledger. Listeners hear an event
// once the transaction that wrote it commits, so they never see a change that was rolled back.
import type { Event, EventData } from '@quokka/protocol';
import type { Ledger } from './ledger.ts';

export type EventListener = (event: Event) => void;

export class EventLog {
  private readonly ledger: Ledger;
  private readonly listeners = new Set<EventListener>();

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  append(data: EventData, now = Date.now()): Event {
    const result = this.ledger.db
      .prepare('INSERT INTO event (at, type, data) VALUES (?, ?, ?)')
      .run(now, data.type, JSON.stringify(data));
    const event: Event = { seq: Number(result.lastInsertRowid), at: iso(now), data };
    this.ledger.afterCommit(() => {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (err) {
          // One broken listener, such as a client that went away, must not stop the others.
          console.error(err);
        }
      }
    });
    return event;
  }

  /** Events after `seq`, oldest first, at most `limit`. */
  after(seq: number, limit = 1000): Event[] {
    const rows = this.ledger.db
      .prepare('SELECT seq, at, data FROM event WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit) as unknown as { seq: number; at: number; data: string }[];
    return rows.map((row) => ({
      seq: row.seq,
      at: iso(row.at),
      data: JSON.parse(row.data) as EventData,
    }));
  }

  /** The newest seq, or 0 before the first event. */
  latest(): number {
    const row = this.ledger.db.prepare('SELECT MAX(seq) AS seq FROM event').get() as {
      seq: number | null;
    };
    return row.seq ?? 0;
  }

  /** The oldest kept seq, or undefined when the log is empty. */
  oldest(): number | undefined {
    const row = this.ledger.db.prepare('SELECT MIN(seq) AS seq FROM event').get() as {
      seq: number | null;
    };
    return row.seq ?? undefined;
  }

  /**
   * Forget events older than `before`, always keeping the newest `keep`. Clients read the current
   * state when they connect, so only one away longer than that misses anything. Returns how many.
   */
  prune(before: number, keep = 1000): number {
    const result = this.ledger.db
      .prepare('DELETE FROM event WHERE at < ? AND seq <= (SELECT MAX(seq) FROM event) - ?')
      .run(before, keep);
    return Number(result.changes);
  }

  /** Hear every committed event from now on. Returns the function that stops it. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
