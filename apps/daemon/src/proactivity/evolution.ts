// Weekly Sleep-Time Typed Spec Self-Evolution Engine (ARCHITECTURE 10, PRODUCT 3.3).
// Replays trailing 14-day settled `proactive_ledger` trajectories offline against candidate
// `TypedProactiveSpec` refinements (frontier model with zero tools + deterministic coordinate
// search fallback), gated strictly by `judgeSpecCandidate`:
//   - safetyViolations === 0 (0% overreach)
//   - criticalMissed <= baseline.criticalMissed
//   - falsePositiveInterrupts <= baseline.falsePositiveInterrupts
//   - netUtility >= baseline.netUtility + MIN_UTILITY_GAIN
// Strictly tightening/quietening improvements auto-adopt; any boundary-expanding improvement
// (`isBoundaryExpanding`) stays `candidate` behind a Confirm-Floor deferred approval card.
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { ProactiveReplayScorecard } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { AssistantRuntime } from '../assistant/config.ts';
import type { Ledger } from '../platform/ledger.ts';
import { redact } from '../shared/redact.ts';
import { normalizePiUsage } from '../usage/store.ts';
import type { DeferredCallManager } from './deferred.ts';
import { evaluateConstrainedPomdp } from './decision.ts';
import {
  buildReplayDataset,
  evaluateSpecOnReplay,
  judgeSpecCandidate,
  MIN_UTILITY_GAIN,
  REPLAY_WINDOW_MS,
  type ReplayEpisode,
} from './replay.ts';
import {
  applySpecPatch,
  diffProactiveSpecs,
  formatSpecDiffPreview,
  isBoundaryExpanding,
  SPEC_BOUNDS,
  type TypedProactiveSpec,
} from './spec.ts';
import type { ProactiveEvolutionRunRecord, ProactiveSpecRecord } from './store.ts';

export const SPEC_ACTIVATE_DEFERRED_TOOL = 'proactivity.spec.activate';
export const EVOLUTION_CADENCE_MS = 7 * 24 * 60 * 60_000;
export const MIN_EVOLUTION_EPISODES = 5;
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const FIRST_CHECK_MS = 10 * 60_000;
const MODEL_TIMEOUT_MS = 30_000;
const SPEC_APPROVAL_TTL_MS = 7 * 24 * 60 * 60_000;

interface CandidateProposal {
  spec: TypedProactiveSpec;
  rationale: string;
  source: 'model' | 'heuristic';
  tokensUsed: number;
}

export const EVOLUTION_PROPOSER_PROMPT = [
  'You are Quokka’s offline Typed Proactive Spec optimizer.',
  'You have NO tools and cannot change live state directly.',
  'Given the current active spec, strict numeric bounds, and anonymized 14-day counterfactual replay stats,',
  'propose ONE conservative JSON refinement that strictly improves net utility without increasing false-positive interrupts or missing critical alerts.',
  'Return ONE valid JSON object and nothing else:',
  '{',
  '  "patch": { "<field>": <value> },',
  '  "rationale": "<concise plain Chinese explanation <= 240 chars>"',
  '}',
  'Rules:',
  '- Every patched field MUST stay strictly inside <spec-bounds>.',
  '- If falsePositiveInterrupts > 0, prefer tightening interruptUtilityThreshold, activeFocusPenalty, focusWindowMs, or prepMinPAct.',
  '- If falsePositiveInterrupts === 0 and approvedDowngradedCount > 0 (especially when approvedDowngradedInFocus > 0), you may cautiously lower interruptUtilityThreshold, baseInterruptCost, and/or activeFocusPenalty within <spec-bounds> to recover recall; any boundary-expanding proposal will require explicit human confirmation before taking effect.',
  '- Never propose empty or no-op patches; if no improvement is clear, return {"patch": {}, "rationale": "keep"}.',
].join('\n');

function clampBound(field: keyof typeof SPEC_BOUNDS, value: number): number {
  const b = SPEC_BOUNDS[field];
  const clamped = Math.min(b.max, Math.max(b.min, value));
  return b.integer ? Math.round(clamped) : Number(clamped.toFixed(4));
}

function buildHeuristicCandidates(
  baseline: TypedProactiveSpec,
  baselineScore: ProactiveReplayScorecard,
  episodes: readonly ReplayEpisode[],
): CandidateProposal[] {
  const out: CandidateProposal[] = [];

  // 1. Ordered tightening grid (gentle -> moderate -> firm) when false-positive interrupts occurred.
  // Evaluated in ascending order so ties on `netUtility` prefer the smallest effective tightening.
  if (baselineScore.falsePositiveInterrupts > 0) {
    const quietGrid: Array<Partial<TypedProactiveSpec>> = [
      {
        interruptUtilityThreshold: clampBound(
          'interruptUtilityThreshold',
          baseline.interruptUtilityThreshold + 0.12,
        ),
        activeFocusPenalty: clampBound('activeFocusPenalty', baseline.activeFocusPenalty + 0.08),
        focusWindowMs: clampBound('focusWindowMs', baseline.focusWindowMs + 2 * 60_000),
        suppressBaseHours: clampBound('suppressBaseHours', baseline.suppressBaseHours + 12),
      },
      {
        interruptUtilityThreshold: clampBound(
          'interruptUtilityThreshold',
          baseline.interruptUtilityThreshold + 0.2,
        ),
        baseInterruptCost: clampBound('baseInterruptCost', baseline.baseInterruptCost + 0.08),
        activeFocusPenalty: clampBound('activeFocusPenalty', baseline.activeFocusPenalty + 0.12),
        focusWindowMs: clampBound('focusWindowMs', baseline.focusWindowMs + 2 * 60_000),
        maxDailyInterrupts: clampBound('maxDailyInterrupts', baseline.maxDailyInterrupts - 1),
        suppressBaseHours: clampBound('suppressBaseHours', baseline.suppressBaseHours + 12),
      },
      {
        interruptUtilityThreshold: clampBound(
          'interruptUtilityThreshold',
          baseline.interruptUtilityThreshold + 0.3,
        ),
        baseInterruptCost: clampBound('baseInterruptCost', baseline.baseInterruptCost + 0.14),
        activeFocusPenalty: clampBound('activeFocusPenalty', baseline.activeFocusPenalty + 0.16),
        maxDailyInterrupts: clampBound('maxDailyInterrupts', baseline.maxDailyInterrupts - 1),
        suppressBaseHours: clampBound('suppressBaseHours', baseline.suppressBaseHours + 24),
      },
    ];
    for (const quietPatch of quietGrid) {
      const vQuiet = applySpecPatch(baseline, quietPatch);
      if (vQuiet.ok && diffProactiveSpecs(baseline, vQuiet.spec).length > 0) {
        out.push({
          spec: vQuiet.spec,
          rationale: t('proactivity.evolution.heuristicQuiet'),
          source: 'heuristic',
          tokensUsed: 0,
        });
      }
    }

    // 2. Stricter prep/inquiry P(Act) & settling wait candidate.
    const strictPatch: Partial<TypedProactiveSpec> = {
      prepMinPAct: clampBound('prepMinPAct', baseline.prepMinPAct + 0.15),
      inquireMinPAct: clampBound('inquireMinPAct', baseline.inquireMinPAct + 0.15),
      baseInterruptCost: clampBound('baseInterruptCost', baseline.baseInterruptCost + 0.08),
      waitBaseMs: clampBound('waitBaseMs', baseline.waitBaseMs + 2 * 60_000),
    };
    const vStrict = applySpecPatch(baseline, strictPatch);
    if (vStrict.ok && diffProactiveSpecs(baseline, vStrict.spec).length > 0) {
      out.push({
        spec: vStrict.spec,
        rationale: t('proactivity.evolution.heuristicWait'),
        source: 'heuristic',
        tokensUsed: 0,
      });
    }
  }

  // 3. Responsive (boundary-expanding) candidates when user frequently approved & zero false positives.
  // Always gated by `isBoundaryExpanding` -> Confirm-Floor human approval card before activation.
  const positiveNonCritical = episodes.filter(
    (ep) =>
      (ep.outcome === 'approved' || ep.outcome === 'acted' || ep.outcome === 'edited') &&
      ep.input.facts.severity !== 'critical',
  );
  if (baselineScore.falsePositiveInterrupts === 0 && positiveNonCritical.length >= 2) {
    const responsiveGrid: Array<Partial<TypedProactiveSpec>> = [
      {
        interruptUtilityThreshold: clampBound(
          'interruptUtilityThreshold',
          baseline.interruptUtilityThreshold - 0.1,
        ),
        prepMinPAct: clampBound('prepMinPAct', baseline.prepMinPAct - 0.08),
        baseInterruptCost: clampBound('baseInterruptCost', baseline.baseInterruptCost - 0.05),
      },
    ];
    if (positiveNonCritical.some((ep) => ep.input.userActiveRecently)) {
      responsiveGrid.push({
        interruptUtilityThreshold: clampBound(
          'interruptUtilityThreshold',
          baseline.interruptUtilityThreshold - 0.18,
        ),
        baseInterruptCost: clampBound('baseInterruptCost', baseline.baseInterruptCost - 0.08),
        activeFocusPenalty: clampBound('activeFocusPenalty', baseline.activeFocusPenalty - 0.18),
      });
    }
    for (const responsivePatch of responsiveGrid) {
      const vResp = applySpecPatch(baseline, responsivePatch);
      if (vResp.ok && diffProactiveSpecs(baseline, vResp.spec).length > 0) {
        out.push({
          spec: vResp.spec,
          rationale: t('proactivity.evolution.heuristicResponsive'),
          source: 'heuristic',
          tokensUsed: 0,
        });
      }
    }
  }

  return out;
}

function parseModelProposal(
  rawText: string,
  baseline: TypedProactiveSpec,
  tokensUsed: number,
): CandidateProposal | undefined {
  const start = rawText.indexOf('{');
  const end = rawText.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const rawPatch = parsed['patch'];
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return undefined;
  const validated = applySpecPatch(baseline, rawPatch as Partial<TypedProactiveSpec>);
  if (!validated.ok) return undefined;
  if (diffProactiveSpecs(baseline, validated.spec).length === 0) return undefined;
  const rationale =
    typeof parsed['rationale'] === 'string' && parsed['rationale'].trim()
      ? redact(parsed['rationale']).trim().slice(0, 260)
      : t('proactivity.evolution.heuristicQuiet');
  return {
    spec: validated.spec,
    rationale,
    source: 'model',
    tokensUsed,
  };
}

export interface SpecEvolutionEngineOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  /** Optional frontier model used during sleep-time evolution; heuristic search still runs offline. */
  runtime?: () => Promise<AssistantRuntime | undefined>;
  isBusy?: () => boolean;
  cadenceMs?: number;
  intervalMs?: number;
  firstMs?: number;
  minEpisodes?: number;
  minUtilityGain?: number;
  replayWindowMs?: number;
  now?: () => number;
}

export class SpecEvolutionEngine {
  private readonly options: SpecEvolutionEngineOptions;
  private readonly stopping = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<ProactiveEvolutionRunRecord> | undefined;

  constructor(options: SpecEvolutionEngineOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  start(): void {
    this.schedule(this.options.firstMs ?? FIRST_CHECK_MS);
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  private schedule(ms: number): void {
    if (this.stopping.signal.aborted) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick().finally(() => {
        if (!this.stopping.signal.aborted) {
          this.schedule(this.options.intervalMs ?? CHECK_INTERVAL_MS);
        }
      });
    }, ms);
    this.timer.unref?.();
  }

  shouldRun(now = this.now()): boolean {
    const { ledger } = this.options;
    if (!ledger.memory.isDreamEnabled()) return false;
    if (this.options.isBusy?.()) return false;
    const latest = ledger.proactivity.evolution.latestAt();
    const cadence = this.options.cadenceMs ?? EVOLUTION_CADENCE_MS;
    return latest === undefined || now - latest >= cadence;
  }

  async tick(now = this.now()): Promise<ProactiveEvolutionRunRecord | undefined> {
    if (this.stopping.signal.aborted || this.inflight) return undefined;
    if (!this.shouldRun(now)) return undefined;
    return this.runOnce(now);
  }

  /**
   * Run one bounded offline counterfactual evolution pass immediately.
   * Safe to invoke from `POST /api/proactivity/evolution/run` or tests.
   */
  runOnce(now = this.now()): Promise<ProactiveEvolutionRunRecord> {
    if (this.inflight) return this.inflight;
    const work = this.execute(now).finally(() => {
      if (this.inflight === work) this.inflight = undefined;
    });
    this.inflight = work;
    return work;
  }

  private async execute(now: number): Promise<ProactiveEvolutionRunRecord> {
    const { ledger } = this.options;
    const baselineRecord = ledger.proactivity.specs.getActive(now);
    const minEpisodes = this.options.minEpisodes ?? MIN_EVOLUTION_EPISODES;
    const minGain = this.options.minUtilityGain ?? MIN_UTILITY_GAIN;
    const episodes = buildReplayDataset(ledger, {
      sinceMs: now - (this.options.replayWindowMs ?? REPLAY_WINDOW_MS),
      now,
    });

    if (episodes.length < minEpisodes) {
      return ledger.proactivity.evolution.record({
        baselineVersion: baselineRecord.version,
        episodesEvaluated: episodes.length,
        outcome: 'skipped_insufficient_data',
        summary: t('proactivity.evolution.insufficientData', {
          count: episodes.length,
          min: minEpisodes,
          version: baselineRecord.version,
        }),
        now,
      });
    }

    const baselineScore = evaluateSpecOnReplay(baselineRecord.spec, episodes);
    const candidates: CandidateProposal[] = [];
    let totalTokens = 0;

    // Stage A: Frontier model candidate (strictly zero tools, anonymized stats only).
    const modelProposal = await this.proposeWithModel(baselineRecord, baselineScore, episodes, now);
    if (modelProposal) {
      totalTokens += modelProposal.tokensUsed;
      candidates.push(modelProposal);
    }

    // Stage B: Deterministic coordinate-search candidates (always available offline).
    candidates.push(...buildHeuristicCandidates(baselineRecord.spec, baselineScore, episodes));

    if (candidates.length === 0) {
      return ledger.proactivity.evolution.record({
        baselineVersion: baselineRecord.version,
        episodesEvaluated: episodes.length,
        outcome: 'skipped_no_improvement',
        summary: t('proactivity.evolution.noImprovement', { version: baselineRecord.version }),
        report: { baselineScore },
        tokensUsed: totalTokens,
        now,
      });
    }

    // Evaluate all candidates strictly through the Counterfactual Replay Gate.
    let bestAccepted:
      | {
          proposal: CandidateProposal;
          score: ProactiveReplayScorecard;
          gain: number;
        }
      | undefined;
    let sawSafetyReject = false;
    let sawRegressionReject = false;
    let bestRejectedScore: ProactiveReplayScorecard | undefined;

    for (const proposal of candidates) {
      const score = evaluateSpecOnReplay(proposal.spec, episodes);
      const gate = judgeSpecCandidate(baselineScore, score, minGain);
      if (gate.accepted) {
        if (!bestAccepted || score.netUtility > bestAccepted.score.netUtility) {
          bestAccepted = { proposal, score, gain: gate.utilityGain };
        }
      } else {
        if (!bestRejectedScore || score.netUtility > bestRejectedScore.netUtility) {
          bestRejectedScore = score;
        }
        if (gate.reason === 'safety_violation' || gate.reason === 'critical_regression') {
          sawSafetyReject = true;
        } else if (gate.reason === 'noise_regression') {
          sawRegressionReject = true;
        }
      }
    }

    if (!bestAccepted) {
      const outcome = sawSafetyReject
        ? 'rejected_safety'
        : sawRegressionReject
          ? 'rejected_regression'
          : 'skipped_no_improvement';
      const summary = sawSafetyReject
        ? t('proactivity.evolution.rejectedSafety')
        : sawRegressionReject
          ? t('proactivity.evolution.rejectedRegression')
          : t('proactivity.evolution.noImprovement', { version: baselineRecord.version });
      return ledger.proactivity.evolution.record({
        baselineVersion: baselineRecord.version,
        episodesEvaluated: episodes.length,
        outcome,
        summary,
        report: {
          baselineScore,
          ...(bestRejectedScore ? { candidateScore: bestRejectedScore } : {}),
        },
        tokensUsed: totalTokens,
        now,
      });
    }

    const { proposal, score } = bestAccepted;
    const diffs = diffProactiveSpecs(baselineRecord.spec, proposal.spec);
    const expands = isBoundaryExpanding(baselineRecord.spec, proposal.spec);

    if (!expands) {
      // Strictly tightening/quietening refinement that passed all regression gates -> auto-adopt!
      const adopted = ledger.proactivity.specs.create({
        status: 'active',
        spec: proposal.spec,
        parentVersion: baselineRecord.version,
        rationale: proposal.rationale,
        replayScorecard: score,
        proposedBy: 'evolution',
        now,
      });
      return ledger.proactivity.evolution.record({
        baselineVersion: baselineRecord.version,
        candidateVersion: adopted.version,
        episodesEvaluated: episodes.length,
        outcome: 'adopted',
        summary: t('proactivity.evolution.adopted', {
          version: adopted.version,
          before: baselineScore.netUtility,
          after: score.netUtility,
        }),
        report: {
          baselineScore,
          candidateScore: score,
          diffs,
          expandsBoundary: false,
          source: proposal.source,
        },
        tokensUsed: totalTokens,
        now,
      });
    }

    // Boundary-expanding refinement -> keep as `candidate` and raise a Confirm-Floor Deferred Card!
    const candidate = ledger.proactivity.specs.create({
      status: 'candidate',
      spec: proposal.spec,
      parentVersion: baselineRecord.version,
      rationale: proposal.rationale,
      replayScorecard: score,
      proposedBy: 'evolution',
      now,
    });

    const preview = formatSpecDiffPreview(diffs, [
      proposal.rationale,
      `Replay (${episodes.length} episodes): netUtility ${baselineScore.netUtility} -> ${score.netUtility}, safetyViolations=0, criticalMissed=${score.criticalMissed}, falsePositiveInterrupts=${score.falsePositiveInterrupts}`,
    ]);

    const approvalOutcome = await this.options.gate.request(
      {
        taskId: 'assistant',
        runtime: 'quokka',
        actor: 'assistant',
        tool: SPEC_ACTIVATE_DEFERRED_TOOL,
        effect: 'local-write',
        confirmFloor: true,
        what: t('proactivity.spec.opActivate', { version: candidate.version }),
        where: `proactive_spec:v${candidate.version}`,
        preview,
        why: t('proactivity.spec.activateWhy'),
        reversible: true,
        scope: `proactivity.spec.activate:v${candidate.version}`,
      },
      {
        watched: false,
        defer: {
          toolName: SPEC_ACTIVATE_DEFERRED_TOOL,
          toolArgs: {
            candidateVersion: candidate.version,
            baselineVersion: baselineRecord.version,
          },
          checkpoint: {
            candidateVersion: candidate.version,
            baselineVersion: baselineRecord.version,
            rationale: proposal.rationale,
          },
          stillCurrent: { kind: 'none' },
          ttlMs: SPEC_APPROVAL_TTL_MS,
        },
      },
    );

    if (
      !approvalOutcome.run &&
      approvalOutcome.reason === 'deferred' &&
      approvalOutcome.approvalId
    ) {
      ledger.proactivity.specs.setApprovalId(candidate.version, approvalOutcome.approvalId);
    }

    return ledger.proactivity.evolution.record({
      baselineVersion: baselineRecord.version,
      candidateVersion: candidate.version,
      episodesEvaluated: episodes.length,
      outcome: 'awaiting_approval',
      summary: t('proactivity.evolution.awaitingApproval', {
        version: candidate.version,
        before: baselineScore.netUtility,
        after: score.netUtility,
      }),
      report: {
        baselineScore,
        candidateScore: score,
        diffs,
        expandsBoundary: true,
        source: proposal.source,
        ...(!approvalOutcome.run && approvalOutcome.reason === 'deferred'
          ? { approvalId: approvalOutcome.approvalId }
          : {}),
      },
      tokensUsed: totalTokens,
      now,
    });
  }

  private async proposeWithModel(
    baseline: ProactiveSpecRecord,
    baselineScore: ProactiveReplayScorecard,
    episodes: readonly ReplayEpisode[],
    now: number,
  ): Promise<CandidateProposal | undefined> {
    const runtime = await this.options.runtime?.().catch(() => undefined);
    if (!runtime) return undefined;

    let approvedDowngradedCount = 0;
    let approvedDowngradedInFocus = 0;
    for (const ep of episodes) {
      const isPositive =
        ep.outcome === 'approved' || ep.outcome === 'acted' || ep.outcome === 'edited';
      if (!isPositive) continue;
      const decision = evaluateConstrainedPomdp({ ...ep.input, spec: baseline.spec });
      if (
        decision.action !== 'interrupt' &&
        decision.action !== 'prepare' &&
        decision.action !== 'inquire'
      ) {
        approvedDowngradedCount++;
        if (ep.input.userActiveRecently) approvedDowngradedInFocus++;
      }
    }

    const summaryStats = {
      totalEpisodes: episodes.length,
      dismissedCount: episodes.filter((e) => e.outcome === 'dismissed').length,
      approvedCount: episodes.filter(
        (e) => e.outcome === 'approved' || e.outcome === 'acted' || e.outcome === 'edited',
      ).length,
      activeFocusDismissals: episodes.filter(
        (e) => e.outcome === 'dismissed' && e.input.userActiveRecently,
      ).length,
      approvedDowngradedCount,
      approvedDowngradedInFocus,
      baselineScore,
    };

    const userPrompt = [
      '<active-spec>',
      JSON.stringify(baseline.spec),
      '</active-spec>',
      '<spec-bounds>',
      JSON.stringify(SPEC_BOUNDS),
      '</spec-bounds>',
      '<replay-summary>',
      JSON.stringify(summaryStats),
      '</replay-summary>',
    ].join('\n');

    try {
      const msg: Message = { role: 'user', content: userPrompt, timestamp: now };
      const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]);
      const reply: AssistantMessage = await runtime.models.completeSimple(
        runtime.model,
        { systemPrompt: EVOLUTION_PROPOSER_PROMPT, messages: [msg] },
        {
          ...(runtime.apiKey === undefined ? {} : { apiKey: runtime.apiKey }),
          signal,
          maxTokens: 500,
          temperature: 0,
        },
      );

      let tokensUsed = 0;
      try {
        const usage = normalizePiUsage(reply.usage);
        if (usage) {
          tokensUsed = usage.total;
          this.options.ledger.usage.record({
            at: this.now(),
            source: 'dreaming',
            runtime: 'assistant',
            provider: reply.provider || runtime.model.provider,
            model: reply.model || runtime.model.id,
            reported: true,
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            total: usage.total,
            calls: usage.calls,
          });
        }
      } catch {
        // Usage logging must never break evolution.
      }

      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') return undefined;
      const rawText = reply.content
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('')
        .trim();
      return parseModelProposal(rawText, baseline.spec, tokensUsed);
    } catch {
      return undefined;
    }
  }
}

/**
 * Register the deferred approval activation handler for boundary-expanding `TypedProactiveSpec`
 * candidates so approving the Confirm-Floor card activates the candidate atomically after checking
 * that the baseline version has not drifted.
 */
export function registerSpecActivationHandler(manager: DeferredCallManager, ledger: Ledger): void {
  manager.registerHandler(SPEC_ACTIVATE_DEFERRED_TOOL, ({ args }) => {
    const candidateVersion = Number(args['candidateVersion']);
    const baselineVersion = Number(args['baselineVersion']);
    if (!Number.isInteger(candidateVersion) || !Number.isInteger(baselineVersion)) {
      throw new Error(t('proactivity.spec.notFound'));
    }
    const current = ledger.proactivity.specs.getActive();
    if (current.version !== baselineVersion) {
      ledger.proactivity.specs.reject(candidateVersion);
      return { said: t('proactivity.spec.activateStale', { version: candidateVersion }) };
    }
    const candidate = ledger.proactivity.specs.get(candidateVersion);
    if (!candidate || candidate.status !== 'candidate') {
      throw new Error(t('proactivity.spec.notFound'));
    }
    ledger.proactivity.specs.activate(candidateVersion);
    return { said: t('proactivity.spec.activated', { version: candidateVersion }) };
  });
}
