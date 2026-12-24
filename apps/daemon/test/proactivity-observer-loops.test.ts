import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import type { Plugin } from '@quokka/plugin-sdk';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import {
  MAX_ACTIVE_FOLLOWUPS,
  MAX_FOLLOWUP_HORIZON_DAYS,
  parseCheckStateReply,
} from '../src/proactivity/loops.ts';
import { fingerprintObservation, ReadOnlyViolationError } from '../src/proactivity/observer.ts';
import { tempDir } from './helpers.ts';

function makeRuntime(providerName = 'faux-loops') {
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

test('ToolDiffObserver produces 0 delta events on repeated identical outputs, emits 1 delta on change, and rejects write tools', async (t) => {
  let writeCalled = 0;
  let currentStatus = { state: 'open', checks: 'pending', pr: 42 };
  let reqSeq = 0;

  const probePlugin: Plugin = {
    manifest: {
      id: 'obs',
      name: 'ObserverTest',
      summary: 'Read + write test plugin',
      programs: [],
      services: ['obs.local'],
      effects: ['read-only', 'external-write'],
    },
    activate() {
      return {
        tools: [
          {
            name: 'obs_read_pr',
            description: 'Read PR state',
            parameters: obj({}),
            activity: () => '查看 PR 状态',
            plan() {
              return {
                op: {
                  tool: 'obs.read_pr',
                  effect: 'read-only',
                  what: '查看 PR 状态',
                  where: 'acme/app#42',
                  preview: '',
                  reversible: true,
                },
                async read() {
                  reqSeq++;
                  // Return reordered keys + changing volatile metadata every time.
                  return reqSeq % 2 === 0
                    ? {
                        checks: currentStatus.checks,
                        pr: currentStatus.pr,
                        state: currentStatus.state,
                        requestId: `req-${reqSeq}`,
                        fetchedAt: Date.now() + reqSeq * 1000,
                        durationMs: 10 + reqSeq,
                      }
                    : {
                        state: currentStatus.state,
                        pr: currentStatus.pr,
                        checks: currentStatus.checks,
                        request_id: `req-${reqSeq}`,
                        observed_at: Date.now() + reqSeq * 1000,
                      };
                },
              };
            },
          },
          {
            name: 'obs_write_pr',
            description: 'Mutate PR',
            parameters: obj({ body: str() }),
            activity: () => '修改 PR',
            plan() {
              return {
                op: {
                  tool: 'obs.write_pr',
                  effect: 'external-write',
                  what: '修改 PR',
                  where: 'acme/app#42',
                  preview: 'write',
                  reversible: false,
                },
                run() {
                  writeCalled++;
                  return { said: 'written' };
                },
              };
            },
          },
        ],
      };
    },
  };

  // Sanity check normalization directly.
  const fpA = fingerprintObservation({ b: 2, a: 1, requestId: '1', fetchedAt: 100 });
  const fpB = fingerprintObservation({ a: 1, b: 2, requestId: '999', fetchedAt: 999 });
  assert.equal(fpA.fingerprint, fpB.fingerprint);

  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    plugins: [probePlugin],
    pluginsOn: ['obs'],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  // 1. Initial baseline + 5 consecutive identical probes -> 0 observer_delta events.
  const initial = await running.observer.probe({
    entityUri: 'pr:acme/app#42',
    toolName: 'obs_read_pr',
  });
  assert.equal(initial.isInitial, true);
  assert.equal(initial.changed, false);

  for (let i = 0; i < 5; i++) {
    const steady = await running.observer.probe({
      entityUri: 'pr:acme/app#42',
      toolName: 'obs_read_pr',
    });
    assert.equal(steady.changed, false);
    assert.equal(steady.inboxSeq, undefined);
  }
  assert.equal(running.ledger.inbox.list({ kind: 'observer_delta' }).length, 0);

  // 2. Genuine state change -> exactly 1 observer_delta enqueued as untrusted_external.
  currentStatus = { state: 'open', checks: 'failed', pr: 42 };
  const changed = await running.observer.probe({
    entityUri: 'pr:acme/app#42',
    toolName: 'obs_read_pr',
  });
  assert.equal(changed.changed, true);
  assert.ok(changed.inboxSeq !== undefined);
  const deltaRow = running.ledger.inbox.get(changed.inboxSeq!)!;
  assert.equal(deltaRow.kind, 'observer_delta');
  assert.equal(deltaRow.trustLevel, 'untrusted_external');

  // 3. Hard read-only capability wall refuses write tools before execution.
  await assert.rejects(
    () =>
      running.observer.probe({
        entityUri: 'pr:acme/app#42',
        toolName: 'obs_write_pr',
        args: { body: 'mutate' },
      }),
    ReadOnlyViolationError,
  );
  assert.equal(writeCalled, 0, 'write tool must never run inside ToolDiffObserver');
});

test('stateful check carries <previous-state> across runs and auto-settles + disables routine on [SETTLED: ...]', async (t) => {
  const parsed = parseCheckStateReply(
    'PR #42 已合并。\n[STATE: PR #42 merged at sha abc]\n[SETTLED: PR #42 已合并]',
  );
  assert.equal(parsed.text, 'PR #42 已合并。');
  assert.equal(parsed.stateSummary, 'PR #42 merged at sha abc');
  assert.equal(parsed.settledReason, 'PR #42 已合并');

  const { faux, runtime } = makeRuntime('faux-stateful-check');
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    plugins: [],
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  const seenPrompts: string[] = [];
  faux.setResponses([
    (ctx) => {
      seenPrompts.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage([
        fauxText('[QUIET] 还在等待 CI。\n[STATE: PR #42 open, CI 2/3 running]'),
      ]);
    },
    (ctx) => {
      seenPrompts.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage([
        fauxText('PR #42 已成功合并。\n[STATE: PR #42 merged]\n[SETTLED: PR #42 已合并]'),
      ]);
    },
  ]);

  const routine = running.ledger.routines.create({
    title: '盯盘 PR #42',
    kind: 'check',
    schedule: { type: 'every', minutes: 30 },
    text: '检查 PR #42 是否合并',
    quietWhenOk: true,
    stopCondition: 'PR #42 合并或关闭',
  });

  // Run 1: quiet run still persists lastStateSummary into open_loop without cluttering report.
  await running.scheduler.runNow(routine.id);
  const afterRun1 = running.ledger.routines.get(routine.id)!;
  assert.equal(afterRun1.enabled, true);
  assert.equal(afterRun1.lastStateSummary, 'PR #42 open, CI 2/3 running');
  const run1 = running.ledger.routines.getRun(routine.id, afterRun1.lastRunId!)!;
  assert.equal(run1.quiet, true);
  assert.doesNotMatch(run1.content, /\[STATE:/);

  // Run 2: receives <previous-state> from Run 1 and settles automatically via [SETTLED: ...].
  await running.scheduler.runNow(routine.id);
  assert.match(seenPrompts[1]!, /<previous-state>/);
  assert.match(seenPrompts[1]!, /PR #42 open, CI 2\/3 running/);
  assert.match(seenPrompts[1]!, /PR #42 合并或关闭/);

  const afterRun2 = running.ledger.routines.get(routine.id)!;
  assert.equal(afterRun2.enabled, false, 'settled check routine must automatically stop');
  const loop = running.ledger.proactivity.loops.getByRoutineId(routine.id)!;
  assert.equal(loop.status, 'settled');
  assert.equal(loop.settledReason, 'PR #42 已合并');
  const run2 = running.ledger.routines.getRun(routine.id, afterRun2.lastRunId!)!;
  assert.doesNotMatch(run2.content, /\[SETTLED:/);
  assert.match(run2.content, /PR #42 已成功合并/);
});

test('schedule_followup enforces 7-day horizon, max 10 active follow-ups, approval gate, and expiration reaping', async (t) => {
  const { faux, runtime } = makeRuntime('faux-followup');
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    plugins: [],
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());
  running.gate.setMode('ask');

  const now = Date.now();
  const in2Hours = new Date(now + 2 * 3600_000).toISOString();
  const in10Days = new Date(now + (MAX_FOLLOWUP_HORIZON_DAYS + 3) * 24 * 3600_000).toISOString();

  // Direct OpenLoopEngine validation: rejects > 7d horizon.
  assert.throws(
    () =>
      running.openLoopEngine.createFollowup({
        title: '太远的跟进',
        checkText: '看看状态',
        at: in10Days,
        now,
      }),
    /7 天/,
  );

  // Assistant calling schedule_followup goes through ApprovalGate.
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('schedule_followup', {
          title: '检查发版流水线',
          checkText: '查看 v2.4 发版流水线是否完成',
          at: in2Hours,
          stopCondition: '发版流水线成功或失败',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已提议安排一次发版跟进检查，等你确认。')]),
  ]);

  await running.assistant.send('两小时后帮我跟进一下 v2.4 发版流水线');
  await running.assistant.whenIdle();

  const card = running.gate.list()[0];
  assert.ok(card, 'schedule_followup must raise an approval card in Ask mode');
  assert.match(card.what, /新建一次性跟进「检查发版流水线」/);
  running.gate.decide(card.id, 'once');

  await new Promise((r) => setTimeout(r, 40));
  const createdRoutine = running.ledger.routines.list().find((r) => r.title === '检查发版流水线');
  assert.ok(createdRoutine);
  assert.equal(createdRoutine.kind, 'check');
  assert.equal(createdRoutine.stopCondition, '发版流水线成功或失败');
  assert.ok(createdRoutine.expiresAt);
  const createdLoop = running.ledger.proactivity.loops.getByRoutineId(createdRoutine.id)!;
  assert.equal(createdLoop.stateMemory.followup, true);
  assert.equal(createdLoop.autonomyCeiling, 'D1');

  // Fill remaining slots up to MAX_ACTIVE_FOLLOWUPS (10) and verify the 11th is refused.
  for (let i = 1; i < MAX_ACTIVE_FOLLOWUPS; i++) {
    running.openLoopEngine.createFollowup({
      title: `跟进 #${i}`,
      checkText: '检查进度',
      at: new Date(now + (i + 1) * 3600_000).toISOString(),
      now,
    });
  }
  assert.equal(running.ledger.proactivity.loops.countActiveFollowups(), MAX_ACTIVE_FOLLOWUPS);
  assert.throws(
    () =>
      running.openLoopEngine.createFollowup({
        title: '超过上限的跟进',
        checkText: '检查进度',
        at: in2Hours,
        now,
      }),
    /上限/,
  );

  // Advance clock past expiration and verify reapExpiredLoops archives loops and disables routines.
  const farFuture = now + 8 * 24 * 3600_000;
  const expired = running.openLoopEngine.reapExpiredLoops(farFuture);
  assert.equal(expired.length, MAX_ACTIVE_FOLLOWUPS);
  assert.equal(running.ledger.proactivity.loops.countActiveFollowups(), 0);
  assert.equal(running.ledger.routines.get(createdRoutine.id)?.enabled, false);
});
