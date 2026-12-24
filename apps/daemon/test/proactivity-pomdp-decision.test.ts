import assert from 'node:assert/strict';
import test from 'node:test';
import { obj } from '@earendil-works/pi-schema';
import type { Plugin } from '@quokka/plugin-sdk';
import { startDaemon } from '../src/daemon.ts';
import type { QuarantinedDeltaFacts } from '../src/proactivity/camel.ts';
import {
  evaluateConstrainedPomdp,
  MAX_CONSECUTIVE_WAITS,
  WAIT_BASE_MS,
} from '../src/proactivity/decision.ts';
import type { OpenLoopRecord } from '../src/proactivity/store.ts';
import { tempDir } from './helpers.ts';

function baseFacts(overrides: Partial<QuarantinedDeltaFacts> = {}): QuarantinedDeltaFacts {
  return {
    summary: 'CI check failed on PR #42',
    changeCategory: 'new_failure',
    severity: 'high',
    isSettling: false,
    ambiguity: 'low',
    actionableHint: 'interrupt',
    taint: 'untrusted_external',
    tier: 'deterministic',
    tokensUsed: 0,
    ...overrides,
  };
}

function baseLoop(overrides: Partial<OpenLoopRecord> = {}): OpenLoopRecord {
  const now = Date.now();
  return {
    id: 'loop-1',
    provenance: 'explicit',
    status: 'active',
    title: 'Watch PR #42',
    intent: 'Track CI and merge status on PR #42',
    autonomyCeiling: 'D1',
    activationCues: [],
    stateMemory: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('evaluateConstrainedPomdp enforces Option Value of Waiting, VOI inquiry, inferred ceiling, empirical P(Act), and budgets', () => {
  const baseInput = {
    facts: baseFacts(),
    loop: baseLoop(),
    entityUri: 'github:pr:42',
    changeHash: 'hash-1',
    suppressed: false,
    alreadySurfaced: false,
    empirical: { positive: 0, negative: 0, total: 0 },
    recentEntityDeltas10m: 0,
    waitCount: 0,
    interruptsToday: 0,
    prepsToday: 0,
    inquiriesToday: 0,
    userActiveRecently: false,
    assistantBusy: false,
    hasWaitingDeferred: false,
  };

  // 1. Option Value of Waiting: settling signal defers via bounded wait with exponential backoff.
  const waiting0 = evaluateConstrainedPomdp({
    ...baseInput,
    facts: baseFacts({ isSettling: true, severity: 'medium', changeCategory: 'activity_burst' }),
    waitCount: 0,
  });
  assert.equal(waiting0.action, 'wait');
  assert.equal(waiting0.reason, 'option_value_wait');
  assert.equal(waiting0.waitMs, WAIT_BASE_MS);

  const waiting1 = evaluateConstrainedPomdp({
    ...baseInput,
    facts: baseFacts({ isSettling: true, severity: 'medium', changeCategory: 'activity_burst' }),
    waitCount: 1,
  });
  assert.equal(waiting1.action, 'wait');
  assert.equal(waiting1.waitMs, WAIT_BASE_MS * 2);

  // Wait cap prevents infinite waiting loops.
  const pastWaitCap = evaluateConstrainedPomdp({
    ...baseInput,
    facts: baseFacts({ isSettling: true, severity: 'high' }),
    waitCount: MAX_CONSECUTIVE_WAITS,
  });
  assert.notEqual(pastWaitCap.action, 'wait');

  // 2. Value of Inquiry (VOI): high ambiguity + medium/high stakes asks before heavy prep.
  const inquiry = evaluateConstrainedPomdp({
    ...baseInput,
    loop: baseLoop({ autonomyCeiling: 'D2' }),
    facts: baseFacts({ ambiguity: 'high', severity: 'high', actionableHint: 'inquire' }),
  });
  assert.equal(inquiry.action, 'inquire');
  assert.equal(inquiry.reason, 'voi_inquire');

  // 3. Hard inferred provenance cap: even critical severity on an inferred candidate NEVER interrupts or prepares.
  const inferredCritical = evaluateConstrainedPomdp({
    ...baseInput,
    loop: baseLoop({ provenance: 'inferred', status: 'candidate', autonomyCeiling: 'D2' }),
    facts: baseFacts({ severity: 'critical', actionableHint: 'prepare' }),
  });
  assert.notEqual(inferredCritical.action, 'interrupt');
  assert.notEqual(inferredCritical.action, 'prepare');
  assert.equal(inferredCritical.action, 'precompute');
  assert.equal(inferredCritical.reason, 'inferred_ceiling_cap');

  // 4. Explicit D2 loop with new failure routes to Track B prepare.
  const prep = evaluateConstrainedPomdp({
    ...baseInput,
    loop: baseLoop({ provenance: 'explicit', autonomyCeiling: 'D2' }),
    facts: baseFacts({
      changeCategory: 'new_failure',
      severity: 'high',
      actionableHint: 'prepare',
    }),
  });
  assert.equal(prep.action, 'prepare');
  assert.equal(prep.depth, 'D2');

  // 5. Empirical P(Act) calibration: repeated dismissals demote high-severity interrupt out of interrupt.
  const lowTrust = evaluateConstrainedPomdp({
    ...baseInput,
    empirical: { positive: 0, negative: 8, total: 8 },
    facts: baseFacts({ severity: 'high', actionableHint: 'interrupt' }),
  });
  assert.ok(lowTrust.metrics.pAct < 0.25);
  assert.notEqual(lowTrust.action, 'interrupt');

  // 6. Daily interrupt budget exhausted demotes to digest instead of spamming.
  const budgetExhausted = evaluateConstrainedPomdp({
    ...baseInput,
    interruptsToday: 2,
    maxDailyInterrupts: 2,
    facts: baseFacts({ severity: 'high', actionableHint: 'interrupt' }),
  });
  assert.equal(budgetExhausted.action, 'digest');
  assert.equal(budgetExhausted.reason, 'budget_exhausted_digest');

  // 7. Auto-resolution settles loop silently when stopCondition is satisfied.
  const resolved = evaluateConstrainedPomdp({
    ...baseInput,
    loop: baseLoop({ stopCondition: { kind: 'natural_language', summary: 'PR merged' } }),
    facts: baseFacts({
      changeCategory: 'resolved',
      severity: 'low',
      resolvedEvidence: 'PR #42 merged into main',
    }),
  });
  assert.equal(resolved.action, 'silent');
  assert.equal(resolved.reason, 'resolved_stop_condition');
  assert.equal(resolved.settleLoopReason, 'PR #42 merged into main');

  // 8. Suppression window silences non-critical chatter.
  const suppressed = evaluateConstrainedPomdp({
    ...baseInput,
    suppressed: true,
    facts: baseFacts({ severity: 'high' }),
  });
  assert.equal(suppressed.action, 'silent');
  assert.equal(suppressed.reason, 'suppressed');
});

test('End-to-end ToolDiffObserver -> EventInbox -> Constrained POMDP -> Outbox / Wait / Auto-Settle works inside live daemon', async (t) => {
  let prState: Record<string, unknown> = { state: 'open', checks: 'pending', pr: 88 };

  const probePlugin: Plugin = {
    manifest: {
      id: 'pomdpmock',
      name: 'PomdpMock',
      summary: 'Read-only PR probe for M2 E2E',
      programs: [],
      services: ['pomdpmock.local'],
      effects: ['read-only'],
    },
    activate() {
      return {
        tools: [
          {
            name: 'pomdp_pr_status',
            description: 'Read PR state',
            parameters: obj({}),
            activity: () => '读取 PR 状态',
            plan() {
              return {
                op: {
                  tool: 'pomdpmock.pr_status',
                  effect: 'read-only',
                  what: '读取 PR 状态',
                  where: 'acme/app#88',
                  preview: '',
                  reversible: true,
                },
                async read() {
                  return { ...prState };
                },
              };
            },
          },
        ],
      };
    },
  };

  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    plugins: [probePlugin],
    pluginsOn: ['pomdpmock'],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  const loop = running.ledger.proactivity.loops.create({
    provenance: 'explicit',
    status: 'active',
    title: '盯住 PR #88 上线',
    intent: '监控 PR #88 的 CI 并在合并后自动结束',
    autonomyCeiling: 'D1',
    stopCondition: { kind: 'natural_language', summary: 'PR #88 已合并' },
  });

  // Baseline observation (no delta emitted).
  const base = await running.observer.probe({
    entityUri: 'github:pr:acme/app#88',
    toolName: 'pomdp_pr_status',
    loopId: loop.id,
  });
  assert.equal(base.isInitial, true);
  assert.equal(base.changed, false);

  // Transition 1: Checks start running (settling) -> POMDP picks `wait` and schedules `timer_due`.
  prState = { state: 'open', checks: 'in_progress', pr: 88 };
  const d1 = await running.observer.probe({
    entityUri: 'github:pr:acme/app#88',
    toolName: 'pomdp_pr_status',
    loopId: loop.id,
  });
  assert.equal(d1.changed, true);
  await running.inboxWorker.drain();

  const ledger1 = running.ledger.proactivity.telemetry.list(5)[0];
  assert.equal(ledger1?.action, 'wait');
  // A delayed `timer_due` event should now sit pending in event_inbox.
  const timerRows = running.ledger.db
    .prepare(
      "SELECT kind, status, available_at, created_at FROM event_inbox WHERE kind = 'timer_due'",
    )
    .all() as { kind: string; status: string; available_at: number; created_at: number }[];
  assert.equal(timerRows.length, 1);
  assert.equal(timerRows[0]?.status, 'pending');
  assert.ok((timerRows[0]?.available_at ?? 0) > (timerRows[0]?.created_at ?? 0));

  // Transition 2: Critical production outage failure -> POMDP picks `interrupt` and surfaces in Needs you.
  prState = { state: 'open', checks: 'critical', summary: 'P0 production_down on PR #88' };
  const d2 = await running.observer.probe({
    entityUri: 'github:pr:acme/app#88',
    toolName: 'pomdp_pr_status',
    loopId: loop.id,
  });
  assert.equal(d2.changed, true);
  await running.inboxWorker.drain();

  const outboxRows = running.ledger.proactivity.outbox.list(10);
  const interruptRow = outboxRows.find((row) => row.kind === 'interrupt');
  assert.ok(interruptRow);
  assert.equal(interruptRow.status, 'delivered');
  assert.ok(interruptRow.needsYouId);
  assert.ok(running.ledger.needsYou.get(interruptRow.needsYouId!));

  // Transition 3: PR merges -> POMDP auto-settles loop silently!
  prState = { state: 'merged', checks: 'passed', pr: 88 };
  const d3 = await running.observer.probe({
    entityUri: 'github:pr:acme/app#88',
    toolName: 'pomdp_pr_status',
    loopId: loop.id,
  });
  assert.equal(d3.changed, true);
  await running.inboxWorker.drain();

  const settledLoop = running.ledger.proactivity.loops.get(loop.id);
  assert.equal(settledLoop?.status, 'settled');
  assert.ok(settledLoop?.settledReason);
});
