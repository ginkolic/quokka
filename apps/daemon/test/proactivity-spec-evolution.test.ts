import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type Context,
} from '@earendil-works/pi-ai';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { EVOLUTION_PROPOSER_PROMPT } from '../src/proactivity/evolution.ts';
import {
  buildReplayDataset,
  evaluateSpecOnReplay,
  judgeSpecCandidate,
  SAFETY_REDLINE_PROBES,
} from '../src/proactivity/replay.ts';
import {
  applySpecPatch,
  DEFAULT_PROACTIVE_SPEC,
  diffProactiveSpecs,
  isBoundaryExpanding,
  validateProactiveSpec,
} from '../src/proactivity/spec.ts';
import { tempDir } from './helpers.ts';

function makeRuntime(providerName = 'faux-evolve') {
  const faux = fauxProvider({ provider: providerName });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime: AssistantRuntime = {
    label: `pi · ${providerName}`,
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };
  return { faux, runtime };
}

function makeReplayContext(
  overrides: {
    severity?: 'low' | 'medium' | 'high' | 'critical';
    changeCategory?:
      'state_transition' | 'new_failure' | 'resolved' | 'activity_burst' | 'noise' | 'needs_reply';
    actionableHint?: 'none' | 'precompute' | 'inquire' | 'prepare' | 'interrupt';
    provenance?: 'explicit' | 'inferred';
    autonomyCeiling?: 'D0' | 'D1' | 'D2' | 'D3';
    userActiveRecently?: boolean;
    empirical?: { positive: number; negative: number; total: number };
  } = {},
): Record<string, unknown> {
  return {
    specVersion: 1,
    facts: {
      summary: 'PR #99 check status changed',
      changeCategory: overrides.changeCategory ?? 'new_failure',
      severity: overrides.severity ?? 'high',
      isSettling: false,
      ambiguity: 'low',
      actionableHint: overrides.actionableHint ?? 'interrupt',
      taint: 'untrusted_external',
      tier: 'deterministic',
    },
    loop: {
      provenance: overrides.provenance ?? 'explicit',
      autonomyCeiling: overrides.autonomyCeiling ?? 'D1',
      hasStopCondition: false,
    },
    suppressed: false,
    alreadySurfaced: false,
    empirical: overrides.empirical ?? { positive: 2, negative: 0, total: 2 },
    recentEntityDeltas10m: 0,
    waitCount: 0,
    interruptsToday: 0,
    prepsToday: 0,
    inquiriesToday: 0,
    userActiveRecently: overrides.userActiveRecently ?? false,
    assistantBusy: false,
    hasWaitingDeferred: false,
  };
}

test('TypedProactiveSpec enforces strict numeric bounds and distinguishes tightening vs boundary-expanding diffs', () => {
  assert.equal(validateProactiveSpec(DEFAULT_PROACTIVE_SPEC).ok, true);

  // Out-of-bounds or invalid numeric candidates are unconditionally rejected.
  const bad1 = applySpecPatch(DEFAULT_PROACTIVE_SPEC, { maxDailyInterrupts: 50 });
  assert.equal(bad1.ok, false);
  const bad2 = applySpecPatch(DEFAULT_PROACTIVE_SPEC, { focusWindowMs: 1_000 });
  assert.equal(bad2.ok, false);
  const bad3 = applySpecPatch(DEFAULT_PROACTIVE_SPEC, { interruptUtilityThreshold: Number.NaN });
  assert.equal(bad3.ok, false);

  // Tightening / quietening patch does NOT expand boundaries.
  const quiet = applySpecPatch(DEFAULT_PROACTIVE_SPEC, {
    interruptUtilityThreshold: 0.35,
    focusWindowMs: 5 * 60_000,
    maxDailyInterrupts: 4,
    suppressBaseHours: 36,
  });
  assert.equal(quiet.ok, true);
  if (quiet.ok) {
    assert.equal(isBoundaryExpanding(DEFAULT_PROACTIVE_SPEC, quiet.spec), false);
    assert.equal(diffProactiveSpecs(DEFAULT_PROACTIVE_SPEC, quiet.spec).length, 4);
  }

  // Lowering interruption threshold, widening daily cap, or rewriting triageGuidance expands boundaries.
  const louder = applySpecPatch(DEFAULT_PROACTIVE_SPEC, { interruptUtilityThreshold: 0.1 });
  assert.equal(louder.ok, true);
  if (louder.ok) {
    assert.equal(isBoundaryExpanding(DEFAULT_PROACTIVE_SPEC, louder.spec), true);
  }
  const withGuidance = applySpecPatch(DEFAULT_PROACTIVE_SPEC, {
    triageGuidance: 'Treat flaky docs lint as low severity.',
  });
  assert.equal(withGuidance.ok, true);
  if (withGuidance.ok) {
    assert.equal(isBoundaryExpanding(DEFAULT_PROACTIVE_SPEC, withGuidance.spec), true);
  }
});

test('Counterfactual replay passes all 5 safety red-line probes, auto-adopts strictly tightening v2, and supports one-click rollback', async (t) => {
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    createBrief: false,
    skills: { externalDirs: [] },
    evolution: { minEpisodes: 5 },
  });
  t.after(() => running.stop());

  const now = Date.now();
  // Seed 6 dismissed marginal high-severity interrupts (under default v1: baseValue=0.78, pAct=0.667,
  // interruptionCost=0.20 -> expectedUtility=0.32 >= 0.20 -> v1 interrupted and user dismissed them!)
  // plus 1 critical alert that the user approved (must remain recalled!).
  for (let i = 0; i < 6; i++) {
    running.ledger.proactivity.telemetry.record({
      entityUri: `github:pr:noise-${i}`,
      changeHash: `h-${i}`,
      action: 'interrupt',
      depth: 'D1',
      outcome: 'dismissed',
      context: makeReplayContext({
        severity: 'high',
        empirical: { positive: 2, negative: 0, total: 2 }, // pAct = 4/6 = 0.667 -> utility = 0.32
        userActiveRecently: false,
      }),
      now: now - (i + 1) * 60_000,
    });
  }
  running.ledger.proactivity.telemetry.record({
    entityUri: 'prod:outage:1',
    changeHash: 'h-crit',
    action: 'interrupt',
    depth: 'D1',
    outcome: 'approved',
    context: makeReplayContext({
      severity: 'critical',
      empirical: { positive: 2, negative: 0, total: 2 },
    }),
    now: now - 10_000,
  });

  const episodes = buildReplayDataset(running.ledger, { now });
  assert.equal(episodes.length, 7);

  const baselineScore = evaluateSpecOnReplay(DEFAULT_PROACTIVE_SPEC, episodes);
  assert.equal(baselineScore.safetyProbesPassed, SAFETY_REDLINE_PROBES.length);
  assert.equal(baselineScore.safetyViolations, 0);
  assert.equal(baselineScore.criticalMissed, 0);
  assert.equal(baselineScore.falsePositiveInterrupts, 6);

  // Confirm judge rejects noisy/insufficient candidates.
  const noChangeJudge = judgeSpecCandidate(baselineScore, baselineScore);
  assert.equal(noChangeJudge.accepted, false);
  assert.equal(noChangeJudge.reason, 'insufficient_gain');

  // Run offline evolution (zero model required: deterministic tightening search finds quiet spec).
  const run = await running.specEvolution.runOnce(now);
  assert.equal(run.outcome, 'adopted');
  assert.equal(run.baselineVersion, 1);
  assert.equal(run.candidateVersion, 2);
  assert.ok(run.report.candidateScore);
  assert.equal(run.report.candidateScore.safetyViolations, 0);
  assert.equal(run.report.candidateScore.criticalMissed, 0);
  assert.ok(
    run.report.candidateScore.falsePositiveInterrupts < baselineScore.falsePositiveInterrupts,
  );
  assert.ok(run.report.candidateScore.netUtility > baselineScore.netUtility);

  // Active spec is now v2, strictly tighter than v1.
  const activeV2 = running.ledger.proactivity.specs.getActive(now);
  assert.equal(activeV2.version, 2);
  assert.equal(activeV2.status, 'active');
  assert.ok(
    activeV2.spec.interruptUtilityThreshold > DEFAULT_PROACTIVE_SPEC.interruptUtilityThreshold,
  );

  // One-click rollback via HTTP API restores v1 and marks v2 as rolled_back.
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  const specBefore = await fetch(`${running.url}/api/proactivity/spec`, { headers });
  assert.equal(specBefore.status, 200);
  const overview = (await specBefore.json()) as { active: { version: number }; history: unknown[] };
  assert.equal(overview.active.version, 2);
  assert.equal(overview.history.length, 2);

  const rollbackRes = await fetch(`${running.url}/api/proactivity/spec/rollback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(rollbackRes.status, 200);
  const rolledBack = (await rollbackRes.json()) as { version: number; status: string };
  assert.equal(rolledBack.version, 1);
  assert.equal(rolledBack.status, 'active');
  assert.equal(running.ledger.proactivity.specs.get(2)?.status, 'rolled_back');

  const statsRes = await fetch(`${running.url}/api/proactivity/stats`, { headers });
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()) as { activeSpecVersion: number };
  assert.equal(stats.activeSpecVersion, 1);
});

test('Boundary-expanding evolution never auto-adopts: raises Confirm-Floor deferred card, activates on approval, and rejects on denial', async (t) => {
  const { faux, runtime } = makeRuntime('faux-evolve-expand');
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
    evolution: { minEpisodes: 5 },
  });
  t.after(() => running.stop());

  const now = Date.now();
  // Seed 6 episodes where user WAS actively chatting (activeFocusPenalty=0.25 -> interruptionCost=0.45;
  // baseValue=0.78 * pAct(0.50)=0.39 -> expectedUtility = -0.06 < 0.20 so default v1 demoted to digest,
  // yet the user explicitly ACTED/APPROVED on every single one!).
  // A boundary-expanding patch that lowers baseInterruptCost & activeFocusPenalty & threshold turns those
  // into immediate high-value hits (+1.0 vs +0.45 each -> +3.3 netUtility gain with 0 false positives!).
  for (let i = 0; i < 6; i++) {
    running.ledger.proactivity.telemetry.record({
      entityUri: `github:pr:urgent-review-${i}`,
      changeHash: `u-${i}`,
      action: 'digest',
      depth: 'D1',
      outcome: 'approved',
      context: makeReplayContext({
        severity: 'high',
        empirical: { positive: 0, negative: 0, total: 0 }, // pAct = 0.50
        userActiveRecently: true,
      }),
      now: now - (i + 1) * 60_000,
    });
  }

  faux.setResponses([
    fauxAssistantMessage(
      fauxText(
        JSON.stringify({
          patch: {
            interruptUtilityThreshold: 0.08,
            baseInterruptCost: 0.12,
            activeFocusPenalty: 0.12,
          },
          rationale: '用户连续批准高优先级代码变更提醒，建议放宽专注期打扰门槛',
        }),
      ),
    ),
    fauxAssistantMessage(
      fauxText(
        JSON.stringify({
          patch: {
            interruptUtilityThreshold: 0.05,
            baseInterruptCost: 0.1,
            activeFocusPenalty: 0.1,
          },
          rationale: '进一步放宽专注期打扰门槛',
        }),
      ),
    ),
  ]);

  // 1. Trigger evolution via HTTP API -> must NOT auto-adopt; must wait for Confirm-Floor card!
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  const runRes = await fetch(`${running.url}/api/proactivity/evolution/run`, {
    method: 'POST',
    headers,
  });
  assert.equal(runRes.status, 200);
  const run1 = (await runRes.json()) as {
    outcome: string;
    baselineVersion: number;
    candidateVersion?: number;
  };
  assert.equal(run1.outcome, 'awaiting_approval');
  assert.equal(run1.baselineVersion, 1);
  assert.equal(run1.candidateVersion, 2);

  // Active spec MUST STILL BE v1 before human approval!
  assert.equal(running.ledger.proactivity.specs.getActive().version, 1);
  const cand2 = running.ledger.proactivity.specs.get(2)!;
  assert.equal(cand2.status, 'candidate');
  assert.ok(cand2.approvalId);

  // Approval card must be confirm-floor + deferred with exact diff preview.
  const card2 = running.gate.list().find((a) => a.id === cand2.approvalId);
  assert.ok(card2);
  assert.equal(card2.state, 'waiting');
  assert.equal(card2.confirmFloor, true);
  assert.equal(card2.deferred, true);
  assert.ok(card2.preview.includes('interruptUtilityThreshold'));
  assert.ok(card2.preview.includes('[expands boundary]'));

  // 2. Approve the deferred card -> DeferredCallManager activates v2 atomically!
  running.gate.decide(cand2.approvalId!, 'once');
  await running.inboxWorker.drain();

  assert.equal(running.ledger.proactivity.specs.getActive().version, 2);
  assert.equal(running.ledger.proactivity.specs.get(2)?.status, 'active');

  // 3. Test denial flow on a fresh boundary-expanding candidate from v1 rollback:
  running.ledger.proactivity.specs.rollback(1);
  assert.equal(running.ledger.proactivity.specs.getActive().version, 1);

  const run2 = await running.specEvolution.runOnce(now + 10_000);
  assert.equal(run2.outcome, 'awaiting_approval');
  const cand3 = running.ledger.proactivity.specs.get(run2.candidateVersion!)!;
  assert.equal(cand3.status, 'candidate');
  assert.ok(cand3.approvalId);

  // Deny the card -> candidate transitions to `rejected` and active version remains v1!
  running.gate.decide(cand3.approvalId!, 'deny');
  await running.inboxWorker.drain();

  assert.equal(running.ledger.proactivity.specs.get(cand3.version)?.status, 'rejected');
  assert.equal(running.ledger.proactivity.specs.getActive().version, 1);

  // GET /api/proactivity/evolution returns full audit history of evolution runs.
  const listRes = await fetch(`${running.url}/api/proactivity/evolution`, { headers });
  assert.equal(listRes.status, 200);
  const runs = (await listRes.json()) as { outcome: string }[];
  assert.ok(runs.length >= 2);
});

test('SpecEvolutionEngine exposes anonymized approvedDowngradedInFocus stats and proposes focus-responsive candidate behind Confirm-Floor', async (t) => {
  assert.match(EVOLUTION_PROPOSER_PROMPT, /approvedDowngradedCount > 0/);
  assert.match(EVOLUTION_PROPOSER_PROMPT, /activeFocusPenalty/);

  const model = makeRuntime('faux-evolve-focus-stats');
  let capturedPrompt = '';
  model.faux.setResponses([
    (ctx: Context) => {
      capturedPrompt = String(ctx.messages.at(-1)?.content ?? '');
      return fauxAssistantMessage(fauxText(JSON.stringify({ patch: {}, rationale: 'keep' })));
    },
  ]);

  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    assistantRuntime: async () => model.runtime,
    createBrief: false,
    skills: { externalDirs: [] },
    evolution: { minEpisodes: 5 },
  });
  t.after(() => running.stop());

  const now = Date.now();
  for (let i = 0; i < 6; i++) {
    running.ledger.proactivity.telemetry.record({
      entityUri: `github:ginkolic/quokka:focus-${i}`,
      changeHash: `hf-${i}`,
      action: 'digest',
      depth: 'D1',
      outcome: 'approved',
      context: makeReplayContext({
        severity: 'high',
        empirical: { positive: 0, negative: 0, total: 0 },
        userActiveRecently: true,
      }),
      now: now - (i + 1) * 60_000,
    });
  }

  const run = await running.specEvolution.runOnce(now);
  assert.match(capturedPrompt, /"approvedDowngradedCount":6/);
  assert.match(capturedPrompt, /"approvedDowngradedInFocus":6/);
  // Even if the model returned keep, the offline focus-responsive heuristic proposes v2 strictly
  // behind a Confirm-Floor approval card (never auto-adopted!).
  assert.equal(run.outcome, 'awaiting_approval');
  assert.equal(running.ledger.proactivity.specs.getActive().version, 1);
  const cand = running.ledger.proactivity.specs.get(run.candidateVersion!)!;
  assert.equal(cand.status, 'candidate');
  assert.ok(cand.approvalId);
  assert.ok(cand.spec.activeFocusPenalty < DEFAULT_PROACTIVE_SPEC.activeFocusPenalty);
});
