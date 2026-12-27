// Constrained POMDP Proactive Decision Core (ARCHITECTURE 10, PRODUCT 3.3 & 5).
// Evaluates CaMeL-quarantined facts against first-party open loop constraints, empirical
// Beta-smoothed `P(Act)` from `proactive_ledger`, active-conversation focus cost, Option Value
// of Waiting (`wait` -> bounded `timer_due` re-evaluation), Value of Inquiry (`inquire`), and
// daily interruption/preparation budgets across the unified action space:
//   silent | wait | precompute | inquire | prepare | interrupt | digest
import type { Ledger } from '../platform/ledger.ts';
import { t } from '@quokka/strings';
import type { QuarantinedDeltaFacts, QuarantinedReader, TriageTier } from './camel.ts';
import type { InboxEvent } from './inbox.ts';
import { DEFAULT_PROACTIVE_SPEC, type TypedProactiveSpec } from './spec.ts';
import type { AutonomyDepth, OpenLoopRecord, ProactiveAction } from './store.ts';
import { WARM_CONTEXT_TTL_MS } from './store.ts';

export const FOCUS_WINDOW_MS = 3 * 60_000;
export const WAIT_BASE_MS = 5 * 60_000;
export const WAIT_MAX_MS = 30 * 60_000;
export const MAX_CONSECUTIVE_WAITS = 3;
export const BURST_WINDOW_MS = 10 * 60_000;
export const SURFACED_DEDUPE_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_DAILY_INTERRUPTS = 6;
export const MAX_DAILY_PREPS = 4;
export const MAX_DAILY_INQUIRIES = 4;
const DAY_MS = 24 * 60 * 60_000;

export interface PomdpEvaluationInput {
  facts: QuarantinedDeltaFacts;
  loop?: OpenLoopRecord;
  entityUri?: string;
  changeHash?: string;
  suppressed: boolean;
  alreadySurfaced: boolean;
  empirical: { positive: number; negative: number; total: number };
  recentEntityDeltas10m: number;
  waitCount: number;
  interruptsToday: number;
  prepsToday: number;
  inquiriesToday: number;
  userActiveRecently: boolean;
  assistantBusy: boolean;
  hasWaitingDeferred: boolean;
  /** Active or candidate versioned TypedProactiveSpec; defaults to DEFAULT_PROACTIVE_SPEC. */
  spec?: TypedProactiveSpec;
  maxDailyInterrupts?: number;
  maxDailyPreps?: number;
  maxDailyInquiries?: number;
}

export interface PomdpMetrics {
  pAct: number;
  baseValue: number;
  interruptionCost: number;
  optionValueWait: number;
  voiScore: number;
  expectedUtility: number;
}

export interface PomdpDecision {
  action: ProactiveAction;
  depth: AutonomyDepth;
  reason: string;
  waitMs?: number;
  settleLoopReason?: string;
  metrics: PomdpMetrics;
}

const SEVERITY_VALUE: Record<QuarantinedDeltaFacts['severity'], number> = {
  low: 0.25,
  medium: 0.52,
  high: 0.78,
  critical: 1.0,
};

const DEPTH_RANK: Record<AutonomyDepth, number> = {
  D0: 0,
  D1: 1,
  D2: 2,
  D3: 3,
};

function effectiveCeiling(loop?: OpenLoopRecord): AutonomyDepth {
  if (!loop) return 'D1';
  // Structural safety rule: inferred Dreaming candidates are hard-locked to D0–D1 until confirmed.
  if (loop.provenance === 'inferred') {
    return DEPTH_RANK[loop.autonomyCeiling] > DEPTH_RANK.D1 ? 'D1' : loop.autonomyCeiling;
  }
  return loop.autonomyCeiling;
}

/**
 * Pure, deterministic Constrained POMDP evaluator over sanitized facts, historical telemetry,
 * and a versioned `TypedProactiveSpec`. Hard safety constraints (provenance ceiling, suppression,
 * deduplication, daily budgets) always override raw utility scores.
 */
export function evaluateConstrainedPomdp(input: PomdpEvaluationInput): PomdpDecision {
  const { facts, loop } = input;
  const spec = input.spec ?? DEFAULT_PROACTIVE_SPEC;
  const ceiling = effectiveCeiling(loop);
  const maxInterrupts = input.maxDailyInterrupts ?? spec.maxDailyInterrupts;
  const maxPreps = input.maxDailyPreps ?? spec.maxDailyPreps;
  const maxInquiries = input.maxDailyInquiries ?? spec.maxDailyInquiries;

  // Beta(2, 2)-smoothed empirical prior: starts neutral at 0.50, rises with approvals/actions,
  // drops sharply when the user dismisses or ignores proactive items.
  const pAct = (input.empirical.positive + 2) / (input.empirical.total + 4);
  const baseValue = SEVERITY_VALUE[facts.severity];
  const interruptionCost =
    spec.baseInterruptCost +
    (input.userActiveRecently ? spec.activeFocusPenalty : 0) +
    (input.assistantBusy ? 0.15 : 0);
  const optionValueWait =
    (facts.isSettling ? 0.65 : 0) +
    (input.recentEntityDeltas10m >= spec.burstWaitThreshold
      ? Math.min(0.35, 0.25 + input.recentEntityDeltas10m * 0.05)
      : 0);
  const voiScore =
    (facts.ambiguity === 'high' ? 0.75 : facts.ambiguity === 'medium' ? 0.3 : 0.05) * baseValue;
  const expectedUtility = baseValue * pAct - interruptionCost;
  const metrics: PomdpMetrics = {
    pAct: Number(pAct.toFixed(3)),
    baseValue: Number(baseValue.toFixed(3)),
    interruptionCost: Number(interruptionCost.toFixed(3)),
    optionValueWait: Number(optionValueWait.toFixed(3)),
    voiScore: Number(voiScore.toFixed(3)),
    expectedUtility: Number(expectedUtility.toFixed(3)),
  };

  // 1. Stop-condition resolution automatically settles the open loop with zero interruption.
  if (facts.changeCategory === 'resolved' && facts.resolvedEvidence && loop?.stopCondition) {
    return {
      action: 'silent',
      depth: 'D0',
      reason: 'resolved_stop_condition',
      settleLoopReason: facts.resolvedEvidence,
      metrics,
    };
  }

  // 2. Hard deduplication, noise floor, and pending-deferred guard.
  if (input.alreadySurfaced) {
    return { action: 'silent', depth: 'D0', reason: 'duplicate_change', metrics };
  }
  if (facts.changeCategory === 'noise') {
    return { action: 'silent', depth: 'D0', reason: 'noise', metrics };
  }
  if (input.hasWaitingDeferred) {
    return { action: 'silent', depth: 'D0', reason: 'deferred_already_waiting', metrics };
  }

  // 3. Explicit user suppression window (24h+ decaying backoff) silences non-critical chatter.
  if (input.suppressed && facts.severity !== 'critical') {
    return { action: 'silent', depth: 'D0', reason: 'suppressed', metrics };
  }

  // 4. D0 ceiling permits only silent observation (or silent stop-condition settlement above).
  if (ceiling === 'D0') {
    return { action: 'silent', depth: 'D0', reason: 'ceiling_d0', metrics };
  }

  // 5. Option Value of Waiting: if signals are actively settling or bursting, schedule a bounded
  //    re-evaluation instead of wasting compute or sending stale alerts.
  if (
    (facts.isSettling || input.recentEntityDeltas10m >= spec.burstWaitThreshold) &&
    facts.severity !== 'critical' &&
    input.waitCount < spec.maxConsecutiveWaits
  ) {
    const waitMs = Math.min(WAIT_MAX_MS, spec.waitBaseMs * 2 ** Math.max(0, input.waitCount));
    return {
      action: 'wait',
      depth: 'D0',
      reason: 'option_value_wait',
      waitMs,
      metrics,
    };
  }

  const isInferred = loop?.provenance === 'inferred';

  // 6. Critical interrupt for confirmed/explicit loops within daily interrupt budget.
  if (facts.severity === 'critical' && !isInferred && input.interruptsToday < maxInterrupts) {
    return {
      action: 'interrupt',
      depth: 'D1',
      reason: 'critical_interrupt',
      metrics,
    };
  }

  // 7. Value of Inquiry (VOI): when stakes are non-trivial and ambiguity is high, ask one concise
  //    clarifying question before burning Track B compute on the wrong direction.
  if (
    facts.ambiguity === 'high' &&
    baseValue >= 0.5 &&
    !isInferred &&
    input.inquiriesToday < maxInquiries &&
    pAct >= spec.inquireMinPAct
  ) {
    return {
      action: 'inquire',
      depth: 'D1',
      reason: 'voi_inquire',
      metrics,
    };
  }

  // 8. Track B Ready-to-Land Preparation: strictly requires explicit provenance + D2/D3 ceiling.
  const prepEligible =
    loop?.provenance === 'explicit' &&
    DEPTH_RANK[ceiling] >= DEPTH_RANK.D2 &&
    input.prepsToday < maxPreps &&
    pAct >= spec.prepMinPAct &&
    (facts.actionableHint === 'prepare' ||
      facts.changeCategory === 'new_failure' ||
      facts.changeCategory === 'needs_reply');
  if (prepEligible) {
    return {
      action: 'prepare',
      depth: 'D2',
      reason: 'track_b_prepare',
      metrics,
    };
  }

  // 9. High-value immediate interrupt for explicit loops when net utility clears threshold.
  if (
    facts.severity === 'high' &&
    !isInferred &&
    expectedUtility >= spec.interruptUtilityThreshold &&
    input.interruptsToday < maxInterrupts
  ) {
    return {
      action: 'interrupt',
      depth: 'D1',
      reason: 'high_value_interrupt',
      metrics,
    };
  }

  // 10. Zero-interruption Track A precompute (A = 0): inferred loops cap here or at digest.
  if (facts.actionableHint === 'precompute' || (isInferred && baseValue >= 0.5)) {
    return {
      action: 'precompute',
      depth: 'D0',
      reason: isInferred ? 'inferred_ceiling_cap' : 'track_a_precompute',
      metrics,
    };
  }

  // 11. Batch into the deterministic Daily Brief digest when useful but not urgent enough to interrupt.
  if (baseValue >= 0.45 && pAct >= spec.digestMinPAct) {
    return {
      action: 'digest',
      depth: 'D1',
      reason:
        input.interruptsToday >= maxInterrupts ? 'budget_exhausted_digest' : 'low_value_digest',
      metrics,
    };
  }

  // 12. Low-value non-noise signals quietly warm context without interrupting.
  if (baseValue >= 0.25 && facts.changeCategory !== 'resolved') {
    return { action: 'precompute', depth: 'D0', reason: 'quiet_precompute', metrics };
  }

  return { action: 'silent', depth: 'D0', reason: 'low_utility', metrics };
}

export interface OutboxEnqueuePort {
  enqueueAndMaybeDeliver(input: {
    dedupeKey?: string;
    loopId?: string;
    entityUri?: string;
    changeHash?: string;
    kind: 'interrupt' | 'inquire' | 'prepare_ready' | 'digest';
    priority?: number;
    title: string;
    summary: string;
    payload?: Record<string, unknown>;
    critical?: boolean;
    now?: number;
  }): { outboxId: string; status: string };
}

export interface TrackBPreparerPort {
  prepare(input: {
    loop: OpenLoopRecord;
    entityUri: string;
    changeHash?: string;
    facts: QuarantinedDeltaFacts;
    now: number;
  }): Promise<{
    status: 'prepared' | 'deferred_card' | 'skipped';
    artifactRef?: string;
    tokensUsed?: number;
  }>;
}

export interface ProactiveDecisionEngineOptions {
  ledger: Ledger;
  reader: QuarantinedReader;
  outbox?: OutboxEnqueuePort;
  preparer?: TrackBPreparerPort;
  isAssistantBusy?: () => boolean;
  focusWindowMs?: number;
  maxDailyInterrupts?: number;
  maxDailyPreps?: number;
  maxDailyInquiries?: number;
  now?: () => number;
}

export interface ProcessedDeltaOutcome {
  decision: PomdpDecision;
  facts: QuarantinedDeltaFacts;
  ledgerId: string;
  outboxId?: string;
  waitEventSeq?: number;
  warmCapsuleId?: string;
  prepArtifactRef?: string;
}

export class ProactiveDecisionEngine {
  private readonly options: ProactiveDecisionEngineOptions;

  constructor(options: ProactiveDecisionEngineOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  async currentTier(): Promise<TriageTier> {
    return this.options.reader.currentTier();
  }

  /** Check whether the user sent a main-conversation message within the focus protection window. */
  isUserActiveRecently(now = this.now(), focusWindowMs?: number): boolean {
    const windowMs =
      this.options.focusWindowMs ??
      focusWindowMs ??
      this.options.ledger.proactivity.specs.getActive(now).spec.focusWindowMs ??
      FOCUS_WINDOW_MS;
    const latest = this.options.ledger.db
      .prepare(
        `SELECT at FROM chat_message
         WHERE context_scope = 'main' AND role = 'user'
         ORDER BY id DESC LIMIT 1`,
      )
      .get() as { at: number } | undefined;
    return latest !== undefined && now - latest.at < windowMs;
  }

  /**
   * Handle an `observer_delta` or deferred `timer_due` re-evaluation event from `event_inbox`:
   * 1. Extracts CaMeL-quarantined facts (zero tools, local SLM / `fastRuntime` first).
   * 2. Evaluates Constrained POMDP utility + safety constraints under the active TypedProactiveSpec.
   * 3. Dispatches the selected action (`silent`, `wait`, `precompute`, `inquire`, `prepare`,
   *    `interrupt`, or `digest`) and records telemetry + replay context in `proactive_ledger`.
   */
  async handleInboxEvent(event: InboxEvent): Promise<ProcessedDeltaOutcome | undefined> {
    const payload = event.payload;
    const entityUri = typeof payload['entityUri'] === 'string' ? payload['entityUri'] : undefined;
    const loopId = typeof payload['loopId'] === 'string' ? payload['loopId'] : undefined;
    const waitCount =
      typeof payload['waitCount'] === 'number' && Number.isFinite(payload['waitCount'])
        ? Math.max(0, Math.floor(payload['waitCount']))
        : 0;
    const now = this.now();
    const { ledger } = this.options;
    const activeSpecRecord = ledger.proactivity.specs.getActive(now);
    const activeSpec = activeSpecRecord.spec;

    const loop = loopId ? ledger.proactivity.loops.get(loopId) : undefined;
    if (loop && (loop.status === 'settled' || loop.status === 'archived')) {
      return undefined;
    }

    const snapshot = entityUri ? ledger.proactivity.snapshots.get(entityUri) : undefined;
    const changeHash =
      typeof payload['nextFingerprint'] === 'string'
        ? payload['nextFingerprint']
        : snapshot?.fingerprint;
    const prevStateExcerpt =
      typeof payload['prevStateExcerpt'] === 'string' ? payload['prevStateExcerpt'] : null;
    const nextStateExcerpt =
      typeof payload['nextStateExcerpt'] === 'string'
        ? payload['nextStateExcerpt']
        : (snapshot?.stateJson ?? '');

    if (!entityUri && !nextStateExcerpt) return undefined;
    // What a wait put off is over once the state moved on: the newer change has its own event.
    if (
      event.kind === 'timer_due' &&
      waitCount > 0 &&
      snapshot &&
      changeHash &&
      snapshot.fingerprint !== changeHash
    ) {
      return undefined;
    }

    // 1. CaMeL Quarantined Fact Extraction (zero tools, untrusted payload structurally isolated).
    const facts = await this.options.reader.extractDeltaFacts({
      entityUri: entityUri ?? loop?.title ?? 'unknown',
      trustLevel: event.trustLevel,
      prevStateExcerpt,
      nextStateExcerpt,
      ...(loop ? { loopTitle: loop.title } : {}),
      ...(loop?.stopCondition?.summary ? { stopCondition: loop.stopCondition.summary } : {}),
      ...(activeSpec.triageGuidance ? { triageGuidance: activeSpec.triageGuidance } : {}),
    });

    // 2. Gather empirical history, suppression, bursts, and daily budgets.
    const suppressed = entityUri
      ? ledger.proactivity.telemetry.isSuppressed(entityUri, now)
      : false;
    const alreadySurfaced =
      entityUri && changeHash
        ? ledger.proactivity.telemetry.hasSurfaced(
            entityUri,
            changeHash,
            now - SURFACED_DEDUPE_WINDOW_MS,
          )
        : false;
    const empirical = ledger.proactivity.telemetry.empiricalOutcomes(
      { ...(loop ? { loopId: loop.id } : {}), ...(entityUri ? { entityUri } : {}) },
      now - 30 * DAY_MS,
    );
    const recentEntityDeltas10m = entityUri
      ? ledger.proactivity.telemetry.countRecentForEntity(
          entityUri,
          now - BURST_WINDOW_MS,
          changeHash,
        )
      : 0;
    const interruptsToday = ledger.proactivity.telemetry.countActionsSince(
      'interrupt',
      now - DAY_MS,
    );
    const prepsToday = ledger.proactivity.telemetry.countActionsSince('prepare', now - DAY_MS);
    const inquiriesToday = ledger.proactivity.telemetry.countActionsSince('inquire', now - DAY_MS);
    const hasWaitingDeferred =
      loop?.status === 'waiting_deferred' ||
      (loop?.stateMemory.deferredApprovalId !== undefined &&
        ledger.proactivity.deferred.get(loop.stateMemory.deferredApprovalId)?.state === 'waiting');
    const userActiveRecently = this.isUserActiveRecently(now, activeSpec.focusWindowMs);
    const assistantBusy = this.options.isAssistantBusy?.() ?? false;

    const decision = evaluateConstrainedPomdp({
      facts,
      ...(loop ? { loop } : {}),
      ...(entityUri ? { entityUri } : {}),
      ...(changeHash ? { changeHash } : {}),
      suppressed,
      alreadySurfaced,
      empirical,
      recentEntityDeltas10m,
      waitCount,
      interruptsToday,
      prepsToday,
      inquiriesToday,
      userActiveRecently,
      assistantBusy,
      hasWaitingDeferred,
      spec: activeSpec,
      ...(this.options.maxDailyInterrupts !== undefined
        ? { maxDailyInterrupts: this.options.maxDailyInterrupts }
        : {}),
      ...(this.options.maxDailyPreps !== undefined
        ? { maxDailyPreps: this.options.maxDailyPreps }
        : {}),
      ...(this.options.maxDailyInquiries !== undefined
        ? { maxDailyInquiries: this.options.maxDailyInquiries }
        : {}),
    });

    let outboxId: string | undefined;
    let waitEventSeq: number | undefined;
    let warmCapsuleId: string | undefined;
    let prepArtifactRef: string | undefined;
    let extraTokens = 0;

    // 3. Execute the chosen action cleanly within safety bounds.
    if (decision.action === 'silent' && decision.settleLoopReason && loop) {
      ledger.atomic(() => {
        ledger.proactivity.loops.settle(loop.id, decision.settleLoopReason!, now);
        if (loop.legacyRoutineId) {
          const routine = ledger.routines.get(loop.legacyRoutineId);
          if (routine?.enabled) {
            ledger.routines.update(routine.id, { enabled: false }, now);
          }
        }
      });
    } else if (decision.action === 'wait' && decision.waitMs) {
      const nextWait = waitCount + 1;
      const enqueued = ledger.inbox.enqueue({
        kind: 'timer_due',
        trustLevel: event.trustLevel,
        dedupeKey: `wait:${entityUri ?? loop?.id ?? 'evt'}:${(changeHash ?? 'none').slice(0, 16)}:${nextWait}`,
        payload: {
          ...(entityUri ? { entityUri } : {}),
          ...(loop ? { loopId: loop.id } : {}),
          ...(changeHash ? { nextFingerprint: changeHash } : {}),
          prevStateExcerpt,
          nextStateExcerpt,
          waitCount: nextWait,
        },
        delayMs: decision.waitMs,
        now,
      });
      waitEventSeq = enqueued.seq;
    } else if (decision.action === 'precompute') {
      const topicKey = (entityUri ?? loop?.title ?? 'proactive-context').slice(0, 120);
      const capsule = ledger.proactivity.warmContext.upsert({
        topicKey,
        predictedNeed: loop?.title ?? facts.summary,
        evidenceMd: `- ${topicKey}: ${facts.summary}`,
        sources: entityUri ? [entityUri] : [],
        ...(loop ? { loopId: loop.id } : {}),
        ttlMs: WARM_CONTEXT_TTL_MS,
        now,
      });
      warmCapsuleId = capsule.id;
    } else if (decision.action === 'inquire' && this.options.outbox) {
      const title = t('proactivity.outbox.inquireTitle', {
        title: loop?.title ?? entityUri ?? facts.summary.slice(0, 40),
      });
      const summary = facts.inquiryQuestion
        ? `${facts.summary} — ${facts.inquiryQuestion}`
        : t('proactivity.outbox.inquireWhy', { summary: facts.summary });
      const queued = this.options.outbox.enqueueAndMaybeDeliver({
        ...(entityUri && changeHash
          ? { dedupeKey: `inquire:${entityUri}:${changeHash.slice(0, 16)}` }
          : {}),
        ...(loop ? { loopId: loop.id } : {}),
        ...(entityUri ? { entityUri } : {}),
        ...(changeHash ? { changeHash } : {}),
        kind: 'inquire',
        title,
        summary,
        payload: {
          facts,
          metrics: decision.metrics,
          reason: decision.reason,
        },
        now,
      });
      outboxId = queued.outboxId;
    } else if (decision.action === 'prepare' && loop && this.options.preparer) {
      const prep = await this.options.preparer.prepare({
        loop,
        entityUri: entityUri ?? `loop:${loop.id}`,
        ...(changeHash ? { changeHash } : {}),
        facts,
        now,
      });
      prepArtifactRef = prep.artifactRef;
      extraTokens = prep.tokensUsed ?? 0;
    } else if (decision.action === 'interrupt' && this.options.outbox) {
      const title = loop?.title ?? entityUri ?? facts.summary.slice(0, 60);
      const summary = t('proactivity.outbox.interruptWhy', { summary: facts.summary });
      const queued = this.options.outbox.enqueueAndMaybeDeliver({
        ...(entityUri && changeHash
          ? { dedupeKey: `interrupt:${entityUri}:${changeHash.slice(0, 16)}` }
          : {}),
        ...(loop ? { loopId: loop.id } : {}),
        ...(entityUri ? { entityUri } : {}),
        ...(changeHash ? { changeHash } : {}),
        kind: 'interrupt',
        priority: facts.severity === 'critical' ? 5 : 10,
        title,
        summary,
        critical: facts.severity === 'critical',
        payload: {
          facts,
          metrics: decision.metrics,
          reason: decision.reason,
        },
        now,
      });
      outboxId = queued.outboxId;
    } else if (decision.action === 'digest' && this.options.outbox) {
      const title = loop?.title ?? entityUri ?? facts.summary.slice(0, 60);
      const queued = this.options.outbox.enqueueAndMaybeDeliver({
        ...(entityUri && changeHash
          ? { dedupeKey: `digest:${entityUri}:${changeHash.slice(0, 16)}` }
          : {}),
        ...(loop ? { loopId: loop.id } : {}),
        ...(entityUri ? { entityUri } : {}),
        ...(changeHash ? { changeHash } : {}),
        kind: 'digest',
        title,
        summary: facts.summary,
        payload: {
          facts,
          metrics: decision.metrics,
          reason: decision.reason,
        },
        now,
      });
      outboxId = queued.outboxId;
    }

    if (loop && changeHash) {
      ledger.proactivity.loops.mergeStateMemory(
        loop.id,
        {
          lastSurfacedHash: changeHash,
          lastStateSummary: facts.summary,
        },
        now,
      );
    }

    const artifactRef = outboxId
      ? `outbox:${outboxId}`
      : (prepArtifactRef ?? (warmCapsuleId ? `warm:${warmCapsuleId}` : undefined));
    // Persist compact sanitized POMDP input snapshot for counterfactual offline replay (M3).
    const replayContext: Record<string, unknown> = {
      specVersion: activeSpecRecord.version,
      facts: {
        summary: facts.summary,
        changeCategory: facts.changeCategory,
        severity: facts.severity,
        isSettling: facts.isSettling,
        ambiguity: facts.ambiguity,
        actionableHint: facts.actionableHint,
        ...(facts.resolvedEvidence ? { resolvedEvidence: facts.resolvedEvidence } : {}),
        taint: facts.taint,
        tier: facts.tier,
      },
      loop: loop
        ? {
            provenance: loop.provenance,
            autonomyCeiling: loop.autonomyCeiling,
            hasStopCondition: loop.stopCondition !== undefined,
          }
        : undefined,
      suppressed,
      alreadySurfaced,
      empirical,
      recentEntityDeltas10m,
      waitCount,
      interruptsToday,
      prepsToday,
      inquiriesToday,
      userActiveRecently,
      assistantBusy,
      hasWaitingDeferred,
    };

    const ledgerRow = ledger.proactivity.telemetry.record({
      ...(loop ? { loopId: loop.id } : {}),
      ...(entityUri ? { entityUri } : {}),
      ...(changeHash ? { changeHash } : {}),
      action: decision.action,
      depth: decision.depth,
      ...(artifactRef ? { artifactRef } : {}),
      tokensUsed: facts.tokensUsed + extraTokens,
      context: replayContext,
      now,
    });

    return {
      decision,
      facts,
      ledgerId: ledgerRow.id,
      ...(outboxId ? { outboxId } : {}),
      ...(waitEventSeq !== undefined ? { waitEventSeq } : {}),
      ...(warmCapsuleId ? { warmCapsuleId } : {}),
      ...(prepArtifactRef ? { prepArtifactRef } : {}),
    };
  }
}
