// User-facing API controller for the Proactivity Kernel (ARCHITECTURE 10):
// lists and manages prospective open loops (`GET /proactivity/loops`, `POST .../confirm`,
// `PATCH .../loops/{id}`, `DELETE .../loops/{id}`), TTL-bounded warm context capsules
// (`GET/DELETE /proactivity/warm-context`), focus-protected outbox (`GET /proactivity/outbox`,
// `POST .../dismiss`), and 7-day telemetry summary (`GET /proactivity/stats`).
// Every user mutation passes through `gate.direct` into the append-only audit trail.
import type {
  OpenLoopPatch,
  OpenLoopView,
  ProactiveEvolutionRunView,
  ProactiveOutboxItem,
  ProactiveSpecOverview,
  ProactiveSpecVersionView,
  ProactivityStats,
  WarmContextItem,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import type { TriageTier } from './camel.ts';
import type { SpecEvolutionEngine } from './evolution.ts';
import { inferToolDiffCues } from './observer.ts';
import type { OutboxDispatcher } from './outbox.ts';
import {
  toOpenLoopView,
  toProactiveEvolutionRunView,
  toProactiveOutboxItem,
  toProactiveSpecVersionView,
  toWarmContextItem,
  type AutonomyDepth,
} from './store.ts';

const VALID_CEILINGS = new Set<AutonomyDepth>(['D0', 'D1', 'D2', 'D3']);
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;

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
  private readonly outbox: OutboxDispatcher | undefined;
  private readonly evolution: SpecEvolutionEngine | undefined;
  private readonly triageTier: (() => Promise<TriageTier>) | undefined;

  constructor(options: {
    ledger: Ledger;
    gate: ApprovalGate;
    outbox?: OutboxDispatcher;
    evolution?: SpecEvolutionEngine;
    triageTier?: () => Promise<TriageTier>;
  }) {
    this.ledger = options.ledger;
    this.gate = options.gate;
    this.outbox = options.outbox;
    this.evolution = options.evolution;
    this.triageTier = options.triageTier;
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
    const now = Date.now();
    const inferredCues =
      confirmed.activationCues.length === 0
        ? inferToolDiffCues(
            [confirmed.title, confirmed.intent, confirmed.stopCondition?.summary]
              .filter(Boolean)
              .join('\n'),
          )
        : [];
    const activeLoop =
      inferredCues.length > 0 || (confirmed.activationCues.length > 0 && !confirmed.nextEvalAt)
        ? (this.ledger.proactivity.loops.update(
            confirmed.id,
            {
              ...(inferredCues.length > 0 ? { activationCues: inferredCues } : {}),
              ...(!confirmed.nextEvalAt ? { nextEvalAt: now } : {}),
            },
            now,
          ) ?? confirmed)
        : confirmed;
    this.ledger.proactivity.telemetry.record({
      loopId: activeLoop.id,
      action: 'silent',
      depth: activeLoop.autonomyCeiling,
      outcome: 'approved',
      now,
    });
    return toOpenLoopView(activeLoop);
  }

  updateLoop(id: string, patch: OpenLoopPatch): OpenLoopView {
    const existing = this.ledger.proactivity.loops.get(id);
    if (!existing) throw new ProactivityError(404, t('proactivity.loop.notFound'));

    if (patch.autonomyCeiling !== undefined) {
      if (!VALID_CEILINGS.has(patch.autonomyCeiling)) {
        throw new ProactivityError(400, t('proactivity.loop.badPatch'));
      }
      if (
        existing.provenance === 'inferred' &&
        (patch.autonomyCeiling === 'D2' || patch.autonomyCeiling === 'D3')
      ) {
        throw new ProactivityError(409, t('proactivity.loop.inferredCeilingLocked'));
      }
    }

    let expiresAtMs: number | null | undefined;
    if (patch.expiresAt !== undefined) {
      const trimmed = patch.expiresAt.trim();
      if (!trimmed) {
        expiresAtMs = null;
      } else {
        const parsed = Date.parse(trimmed);
        if (!Number.isFinite(parsed)) {
          throw new ProactivityError(400, t('proactivity.loop.badPatch'));
        }
        expiresAtMs = parsed;
      }
    }

    this.recordDirect(
      'proactivity.loop.update',
      t('proactivity.op.updateLoop', { title: existing.title }),
      existing.title,
      JSON.stringify(patch),
      true,
    );

    const updated = this.ledger.proactivity.loops.update(id, {
      ...(patch.autonomyCeiling !== undefined ? { autonomyCeiling: patch.autonomyCeiling } : {}),
      ...(patch.stopCondition !== undefined
        ? {
            stopCondition: patch.stopCondition.trim()
              ? { kind: 'natural_language', summary: patch.stopCondition.trim() }
              : null,
          }
        : {}),
      ...(expiresAtMs !== undefined ? { expiresAt: expiresAtMs } : {}),
    });
    if (!updated) throw new ProactivityError(404, t('proactivity.loop.notFound'));
    return toOpenLoopView(updated);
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

  listOutbox(): ProactiveOutboxItem[] {
    return this.ledger.proactivity.outbox.list(50).map(toProactiveOutboxItem);
  }

  dismissOutbox(id: string): void {
    const existing = this.ledger.proactivity.outbox.get(id);
    if (!existing) throw new ProactivityError(404, t('proactivity.outbox.notFound'));
    this.recordDirect(
      'proactivity.outbox.dismiss',
      t('proactivity.op.dismissOutbox', { title: existing.title }),
      existing.title,
      existing.summary,
      true,
    );
    if (this.outbox) {
      this.outbox.recordDismissal({ outboxId: id });
    } else {
      this.ledger.proactivity.outbox.markSuppressed(id);
      if (existing.needsYouId) this.ledger.needsYou.remove(existing.needsYouId);
    }
  }

  getSpec(): ProactiveSpecOverview {
    const active = this.ledger.proactivity.specs.getActive();
    const history = this.ledger.proactivity.specs.list(30);
    return {
      active: toProactiveSpecVersionView(active),
      history: history.map(toProactiveSpecVersionView),
    };
  }

  rollbackSpec(version?: number): ProactiveSpecVersionView {
    if (version !== undefined && (!Number.isInteger(version) || version <= 0)) {
      throw new ProactivityError(400, t('proactivity.spec.notFound'));
    }
    const rolled = this.ledger.proactivity.specs.rollback(version);
    if (!rolled) {
      throw new ProactivityError(
        version !== undefined ? 404 : 409,
        version !== undefined
          ? t('proactivity.spec.notFound')
          : t('proactivity.spec.noRollbackTarget'),
      );
    }
    this.recordDirect(
      'proactivity.spec.rollback',
      t('proactivity.spec.opRollback', { version: rolled.version }),
      `proactive_spec:v${rolled.version}`,
      rolled.rationale,
      true,
    );
    return toProactiveSpecVersionView(rolled);
  }

  listEvolutionRuns(): ProactiveEvolutionRunView[] {
    return this.ledger.proactivity.evolution.list(30).map(toProactiveEvolutionRunView);
  }

  async runEvolution(): Promise<ProactiveEvolutionRunView> {
    if (!this.evolution) {
      throw new ProactivityError(409, t('proactivity.blocked'));
    }
    this.recordDirect(
      'proactivity.evolution.run',
      t('proactivity.spec.opRunEvolution'),
      'proactive_spec',
      'offline counterfactual replay',
      true,
    );
    const run = await this.evolution.runOnce();
    return toProactiveEvolutionRunView(run);
  }

  async stats(now = Date.now()): Promise<ProactivityStats> {
    const loopCounts = this.ledger.proactivity.loops.countByStatus();
    const sevenDay = this.ledger.proactivity.telemetry.statsSince(now - SEVEN_DAYS_MS);
    const tier: TriageTier = this.triageTier ? await this.triageTier() : 'deterministic';
    const activeSpec = this.ledger.proactivity.specs.getActive(now);
    return {
      activeLoops: loopCounts.active,
      candidateLoops: loopCounts.candidate,
      waitingDeferred: this.ledger.proactivity.deferred.listByState('waiting').length,
      warmCapsules: this.ledger.proactivity.warmContext.listActive(now, 100).length,
      queuedOutbox: this.ledger.proactivity.outbox.countQueued(),
      warmHits7d: sevenDay.warmHits,
      approvals7d: sevenDay.approvals,
      dismissals7d: sevenDay.dismissals,
      suppressedEntities: this.ledger.proactivity.telemetry.countSuppressedEntities(now),
      triageTier: tier,
      activeSpecVersion: activeSpec.version,
    };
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
