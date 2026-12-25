// What the user does with an item. Its own action comes from the plugin the item came from, such as
// GitHub's task that fixes a failed CI run; the item then names its task, so a second press opens
// the same one. Dismissing hides it here until its source reports something newer. Done marks it
// done where it came from, through its plugin (a GitHub thread is marked read, as the user), so it
// leaves everywhere. Approval cards are answered, never dismissed.
import type { DoneAtSource, NeedsYouItem } from '@quokka/plugin-sdk';
import type { NeedsYouBatchAction, NeedsYouBatchResult } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate, Operation } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import type { PluginHost } from '../plugins/host.ts';
import { ENDED, type TaskRecord } from '../tasks/store.ts';
import type { NeedsYouEntry } from './store.ts';

export class ActionError extends Error {
  readonly status: 404 | 409;
  constructor(status: 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ActionOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  plugins: PluginHost;
  /** Optional feedback hook invoked after an item is acted on (e.g. proactivity positive telemetry). */
  onAct?: (item: NeedsYouEntry) => void;
  /** Optional feedback hook invoked after an item is dismissed (e.g. proactivity trust valve). */
  onDismiss?: (item: NeedsYouEntry) => void;
}

export class NeedsYouActions {
  private readonly options: ActionOptions;

  constructor(options: ActionOptions) {
    this.options = options;
  }

  act(id: string): TaskRecord {
    const { ledger, plugins } = this.options;
    const item = ledger.needsYou.get(id);
    if (!item) throw new ActionError(404, t('needsYou.notFound'));
    const action = plugins.itemAction(item.source, item.action);
    if (!action) throw new ActionError(409, t('needsYou.noAction'));
    if (item.taskId) {
      const existing = ledger.tasks.get(item.taskId);
      if (existing && !ENDED.includes(existing.status)) return existing;
    }
    const started = plugins.guard(item.source!, () => action.run(item));
    ledger.needsYou.setTask(id, started.id);
    this.options.onAct?.(item);
    return ledger.tasks.get(started.id)!;
  }

  /** Hide an item until its source reports something newer. */
  dismiss(id: string): void {
    const item = this.item(id);
    if (!item.source) throw new ActionError(409, t('needsYou.cannotDismiss'));
    this.options.ledger.needsYou.dismiss(id);
    this.options.onDismiss?.(item);
  }

  /** Undo a recent dismissal so the item returns immediately on every device. */
  restore(id: string): boolean {
    return this.options.ledger.needsYou.restore(id);
  }

  /**
   * Apply `dismiss`, `done`, or `restore` across a list of event-source items. Approval cards are
   * never dismissed or batch-cleared (PRODUCT 3.1).
   */
  async batch(action: NeedsYouBatchAction, ids: string[]): Promise<NeedsYouBatchResult> {
    const unique = [...new Set(ids)];
    let count = 0;
    let failed = 0;
    for (const id of unique) {
      if (action === 'restore') {
        if (this.restore(id)) count += 1;
        else failed += 1;
        continue;
      }
      if (action === 'dismiss') {
        try {
          this.dismiss(id);
          count += 1;
        } catch {
          failed += 1;
        }
        continue;
      }
      try {
        await this.done(id);
        count += 1;
      } catch {
        failed += 1;
      }
    }
    return { count, failed };
  }

  /** Mark an item done where it came from, as the user who pressed it. */
  async done(id: string): Promise<void> {
    const { gate } = this.options;
    const { item, done } = this.doneItem(id);
    const outcome = gate.direct(doneOperation(item, done, 'user'));
    if (!outcome.run) throw new ActionError(409, t('needsYou.cannotDone'));
    try {
      await this.markDone(id);
    } catch (err) {
      gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw err;
    }
    gate.settle(outcome.auditId, 'done');
  }

  /** An item that can be marked done, and its plugin's way to do it; throws otherwise. */
  doneItem(id: string): { item: NeedsYouItem; done: DoneAtSource } {
    const item = this.item(id);
    const done = this.options.plugins.done(item.source);
    if (!done || !done.can(item)) throw new ActionError(409, t('needsYou.cannotDone'));
    return { item, done };
  }

  /** Mark it done at its source, once the gate allowed it, and take it out of Needs you. */
  async markDone(id: string): Promise<void> {
    const { item, done } = this.doneItem(id);
    await this.options.plugins.guard(item.source!, () => done.run(item));
    this.options.ledger.needsYou.remove(id);
  }

  private item(id: string) {
    const item = this.options.ledger.needsYou.get(id);
    if (!item) throw new ActionError(404, t('needsYou.notFound'));
    if (item.kind === 'approval') throw new ActionError(409, t('needsYou.answerCard'));
    return item;
  }
}

/** Marking an item done at its source, as its plugin describes it, by the user or the assistant. */
export function doneOperation(
  item: NeedsYouItem,
  done: DoneAtSource,
  actor: 'user' | 'assistant',
): Operation {
  return {
    ...done.operation(item),
    taskId: actor,
    runtime: actor === 'user' ? 'quokka' : 'pi',
    actor,
  };
}
