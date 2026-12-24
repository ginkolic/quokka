// Housekeeping: a little later after start, then every few hours, the daemon removes what it no
// longer needs: events older than a month, and, only when the user turned it on in Settings,
// workspaces of tasks that ended some days ago (when nothing would be lost). The audit trail is
// never pruned.
import type { Ledger } from './ledger.ts';
import { ORPHAN_ATTACHMENT_KEEP_MS } from '../assistant/attachments.ts';
import { INBOX_KEEP_MS } from '../proactivity/inbox.ts';
import { PROACTIVE_LEDGER_KEEP_MS, PROACTIVE_OUTBOX_KEEP_MS } from '../proactivity/store.ts';
import { cleanReadonlyCaches, cleanWorkspaces } from '../tasks/cleanup.ts';

export const EVENT_KEEP_MS = 30 * 24 * 60 * 60_000;
const INTERVAL_MS = 6 * 60 * 60_000;
const FIRST_MS = 60_000;

export interface HousekeepingOptions {
  ledger: Ledger;
  intervalMs?: number;
  /** How soon after start the first round runs. */
  firstMs?: number;
  /** Days an ended task keeps its workspace; undefined when the user has not turned cleanup on. */
  workspaceDays: () => number | undefined;
  /** Managed `<stateDir>/workspaces` root; prevents ever deleting user-owned directories named `workspaces`. */
  workspacesRoot?: string;
  eventKeepMs?: number;
  /** Prune unbound conversation attachments older than the cutoff. */
  pruneAttachments?: (beforeMs: number) => void;
  orphanAttachmentKeepMs?: number;
}

export class Housekeeping {
  private readonly options: HousekeepingOptions;
  private readonly stopping = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private round: Promise<void> | undefined;

  constructor(options: HousekeepingOptions) {
    this.options = options;
  }

  start(): void {
    this.schedule(this.options.firstMs ?? FIRST_MS);
  }

  /** One round now; a round already running is waited for instead. */
  run(): Promise<void> {
    return (this.round ??= this.clean().finally(() => (this.round = undefined)));
  }

  /** Resolves once no round will touch the ledger again. */
  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    await this.round;
  }

  private schedule(ms: number): void {
    if (this.stopping.signal.aborted) return;
    this.timer = setTimeout(() => {
      void this.run().finally(() => this.schedule(this.options.intervalMs ?? INTERVAL_MS));
    }, ms);
    this.timer.unref?.();
  }

  private async clean(): Promise<void> {
    const { ledger } = this.options;
    try {
      const days = this.options.workspaceDays();
      if (days !== undefined)
        await cleanWorkspaces(ledger, {
          keepMs: days * 24 * 60 * 60_000,
          signal: this.stopping.signal,
          ...(this.options.workspacesRoot ? { workspacesRoot: this.options.workspacesRoot } : {}),
        });
      if (!this.stopping.signal.aborted) {
        await cleanReadonlyCaches(ledger, {
          signal: this.stopping.signal,
          ...(this.options.workspacesRoot ? { workspacesRoot: this.options.workspacesRoot } : {}),
        });
      }
      if (!this.stopping.signal.aborted) {
        const now = Date.now();
        const eventKeepMs = this.options.eventKeepMs ?? EVENT_KEEP_MS;
        ledger.events.prune(now - eventKeepMs);
        const runKeepMs = days !== undefined ? days * 24 * 60 * 60_000 : eventKeepMs;
        ledger.routines.pruneRuns(now - runKeepMs);
        ledger.proactivity.warmContext.pruneExpired(now);
        ledger.inbox.prune(now - INBOX_KEEP_MS);
        ledger.proactivity.outbox.prune(now - PROACTIVE_OUTBOX_KEEP_MS);
        ledger.proactivity.telemetry.prune(now - PROACTIVE_LEDGER_KEEP_MS);
        this.options.pruneAttachments?.(
          now - (this.options.orphanAttachmentKeepMs ?? ORPHAN_ATTACHMENT_KEEP_MS),
        );
      }
    } catch (err) {
      console.error(err);
    }
  }
}
