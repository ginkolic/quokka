// User-facing API controller for the Proactivity Kernel (ARCHITECTURE 10):
// lists and manages prospective open loops (`GET /proactivity/loops`, `POST .../confirm`,
// `DELETE .../loops/{id}`) and TTL-bounded warm context capsules (`GET/DELETE /proactivity/warm-context`).
// Every user mutation passes through `gate.direct` into the append-only audit trail.
import type { OpenLoopView, WarmContextItem } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { toOpenLoopView, toWarmContextItem } from './store.ts';

export class ProactivityError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export class ProactivityControl {
  private readonly ledger: Ledger;
  private readonly gate: ApprovalGate;

  constructor(options: { ledger: Ledger; gate: ApprovalGate }) {
    this.ledger = options.ledger;
    this.gate = options.gate;
  }

  listLoops(): OpenLoopView[] {
    return this.ledger.proactivity.loops
      .list({
        statuses: ['candidate', 'active', 'waiting_deferred', 'dormant', 'settled'],
        limit: 100,
      })
      .map(toOpenLoopView);
  }

  confirmLoop(id: string): OpenLoopView {
    const existing = this.ledger.proactivity.loops.get(id);
    if (!existing) throw new ProactivityError(404, t('proactivity.loop.notFound'));
    if (existing.status !== 'candidate') {
      throw new ProactivityError(409, t('proactivity.loop.notCandidate'));
    }
    this.recordDirect(
      'proactivity.loop.confirm',
      t('proactivity.op.confirmLoop', { title: existing.title }),
      existing.title,
      existing.intent,
      true,
    );
    const confirmed = this.ledger.proactivity.loops.confirmCandidate(id);
    if (!confirmed) throw new ProactivityError(409, t('proactivity.loop.notCandidate'));
    return toOpenLoopView(confirmed);
  }

  archiveLoop(id: string): void {
    const existing = this.ledger.proactivity.loops.get(id);
    if (!existing) throw new ProactivityError(404, t('proactivity.loop.notFound'));
    this.recordDirect(
      'proactivity.loop.archive',
      t('proactivity.op.archiveLoop', { title: existing.title }),
      existing.title,
      existing.intent,
      true,
    );
    this.ledger.atomic(() => {
      this.ledger.proactivity.loops.archive(id, 'user_archived');
      if (existing.legacyRoutineId) {
        const routine = this.ledger.routines.get(existing.legacyRoutineId);
        if (routine?.enabled) {
          this.ledger.routines.update(routine.id, { enabled: false });
        }
      }
    });
  }

  listWarmContext(): WarmContextItem[] {
    return this.ledger.proactivity.warmContext.listActive().map(toWarmContextItem);
  }

  removeWarmContext(id: string): void {
    const existing = this.ledger.proactivity.warmContext.get(id);
    if (!existing) throw new ProactivityError(404, t('proactivity.warmContext.notFound'));
    this.recordDirect(
      'proactivity.warm_context.delete',
      t('proactivity.op.removeWarmContext', { topic: existing.topicKey }),
      existing.topicKey,
      existing.predictedNeed,
      false,
    );
    this.ledger.proactivity.warmContext.remove(id);
  }

  private recordDirect(
    tool: string,
    what: string,
    where: string,
    preview: string,
    reversible: boolean,
  ): void {
    const outcome = this.gate.direct({
      taskId: 'user',
      runtime: 'quokka',
      actor: 'user',
      tool,
      effect: 'local-write',
      what,
      where,
      preview,
      reversible,
    });
    if (!outcome.run) throw new ProactivityError(409, t('proactivity.blocked'));
    this.gate.settle(outcome.auditId, 'done');
  }
}
