import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from '@earendil-works/pi-ai';
import type { Plugin } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import {
  fingerprintObservation,
  ReadOnlyProbeError,
  RoutineCheckPreGate,
  routineSnapshotUri,
} from '../src/routines/check-probe.ts';
import { boundStateJson, diffExcerpts, stateExcerpt } from '../src/routines/state-diff.ts';
import { parseCheckStateReply } from '../src/routines/state-reply.ts';
import { urgentRoutineItemId } from '../src/routines/store.ts';
import { TaskWatchReconciler } from '../src/tasks/watch-reconciler.ts';
import { TaskWatchdog } from '../src/tasks/watchdog.ts';

function tempDir(tCtx: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-pregate-'));
  tCtx.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAssistantRuntime(faux: ReturnType<typeof fauxProvider>): AssistantRuntime {
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    label: 'pi · faux',
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };
}

test('state-diff extracts only changed tail fields despite a long unchanged body and strips volatile keys', () => {
  const longBody = 'Detailed design rationale. '.repeat(250);
  const before = {
    body: longBody,
    title: 'Refactor auth middleware',
    checks: 'pending',
    state: 'open',
    requestId: 'req-1',
    fetchedAt: '2026-12-28T01:00:00Z',
  };
  const sameSemantic = {
    ...before,
    requestId: 'req-2',
    fetchedAt: '2026-12-28T01:15:00Z',
  };
  const after = {
    ...before,
    checks: 'failed',
    requestId: 'req-3',
    fetchedAt: '2026-12-28T01:30:00Z',
  };

  const fp1 = fingerprintObservation(before);
  const fp2 = fingerprintObservation(sameSemantic);
  const fp3 = fingerprintObservation(after);
  assert.equal(
    fp1.fingerprint,
    fp2.fingerprint,
    'volatile transport keys must not bust fingerprint',
  );
  assert.notEqual(fp1.fingerprint, fp3.fingerprint);

  const boundedPrev = boundStateJson(fp1.normalizedJson, 16_384);
  const boundedNext = boundStateJson(fp3.normalizedJson, 16_384);
  const diff = diffExcerpts(boundedPrev, boundedNext, 600);
  assert.match(diff.prev, /"checks":"pending"/);
  assert.match(diff.next, /"checks":"failed"/);
  assert.match(diff.next, /"title":"Refactor auth middleware"/);
  assert.doesNotMatch(diff.next, /Detailed design rationale\..*Detailed design rationale\./);

  const initial = stateExcerpt(boundedPrev, 400);
  assert.ok(initial.length <= 400);
  assert.match(initial, /"checks":"pending"/);
});

test('RoutineCheckPreGate short-circuits unchanged quiet checks with zero LLM calls, injects <observed-diff>, commits only on success, and enforces read-only wall', async (tCtx) => {
  const base = tempDir(tCtx);
  let probePayload: Record<string, unknown> = {
    title: 'PR #88',
    body: 'Long PR body. '.repeat(200),
    checks: 'pending',
    state: 'open',
    requestId: 'req-1',
  };
  let probeCalls = 0;

  const demoPlugin: Plugin = {
    manifest: {
      id: 'demo-watch',
      name: 'Demo Watch',
      summary: 'Demo Watch plugin',
      programs: [],
      services: [],
      effects: [],
    },
    activate: () => ({
      tools: [
        {
          name: 'demo_read_pr',
          description: 'Read PR state',
          parameters: { type: 'object', properties: { number: { type: 'number' } } },
          activity: () => '读取 PR 状态',
          plan: () => ({
            op: {
              tool: 'demo-watch.demo_read_pr',
              effect: 'read-only',
              what: 'Read PR state',
              where: 'demo',
              preview: 'read pr',
              reversible: true,
            },
            read: async () => {
              probeCalls += 1;
              return { ...probePayload };
            },
          }),
        },
        {
          name: 'demo_write_pr',
          description: 'Mutate PR',
          parameters: { type: 'object', properties: {} },
          activity: () => '修改 PR',
          plan: () => ({
            op: {
              tool: 'demo-watch.demo_write_pr',
              effect: 'external-write',
              what: 'Mutate PR',
              where: 'demo',
              preview: 'write pr',
              reversible: false,
            },
            run: async () => ({ said: 'mutated' }),
          }),
        },
      ],
    }),
  };

  const faux = fauxProvider({ provider: 'faux' });
  const seenPrompts: string[] = [];
  faux.setResponses([
    // Run 1 (baseline): runs model with <observed-state>
    (ctx) => {
      const user = ctx.messages.at(-1);
      seenPrompts.push(
        typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content),
      );
      return fauxAssistantMessage([fauxText('[QUIET] PR #88 检查仍在运行。')]);
    },
    // Run 3 (after checks -> failed, fails once to verify commit-on-success rollback!)
    () => {
      throw new Error('transient model error');
    },
    // Run 4 (retry of unchanged-since-failure delta still sees the diff!)
    (ctx) => {
      const user = ctx.messages.at(-1);
      seenPrompts.push(
        typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content),
      );
      return fauxAssistantMessage([
        fauxText('[URGENT] PR #88 的 CI 已失败，需要尽快处理。\n[STATE: PR #88 CI failed]'),
      ]);
    },
    // Run 6 (manual runNow bypasses unchanged short-circuit)
    (ctx) => {
      const user = ctx.messages.at(-1);
      seenPrompts.push(
        typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content),
      );
      return fauxAssistantMessage([fauxText('[QUIET] 手动复查：仍是 CI 失败状态。')]);
    },
  ]);

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    webRoot: join(base, 'no-web'),
    routineFirstMs: 60 * 60_000,
    routineIntervalMs: 60 * 60_000,
    assistantRuntime: async () => makeAssistantRuntime(faux),
    plugins: [demoPlugin],
    pluginsOn: ['demo-watch'],
  });
  tCtx.after(() => running.stop());

  // Hard read-only wall rejects write tools before creation.
  await assert.rejects(
    () =>
      running.routinePreGate.assertReadOnly({
        toolName: 'demo_write_pr',
        plugin: 'demo-watch',
        args: {},
      }),
    ReadOnlyProbeError,
  );
  await running.routinePreGate.assertReadOnly({
    toolName: 'demo_read_pr',
    plugin: 'demo-watch',
    args: { number: 88 },
  });

  const t0 = Date.now() - 2 * 60_000;
  const routine = running.ledger.routines.create(
    {
      title: '盯 PR #88 CI',
      kind: 'check',
      schedule: { type: 'every', minutes: 15 },
      text: '检查 PR #88 的 CI 状态，如果失败立即提醒。',
      quietWhenOk: true,
      watchProbe: { toolName: 'demo_read_pr', plugin: 'demo-watch', args: { number: 88 } },
    },
    t0,
  );
  assert.deepEqual(running.ledger.routines.getWatchProbe(routine.id), {
    toolName: 'demo_read_pr',
    plugin: 'demo-watch',
    args: { number: 88 },
  });

  // Helper: make routine due at `atMs` and tick scheduler.
  const tickDue = async (atMs: number) => {
    running.ledger.db
      .prepare('UPDATE routine SET next_run_at = ? WHERE id = ?')
      .run(atMs - 1_000, routine.id);
    await running.scheduler.tick(atMs);
  };

  // Run 1: baseline observation -> calls probe once & model once with <observed-state>.
  await tickDue(t0 + 16 * 60_000);
  assert.equal(probeCalls, 1);
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0]!, /<observed-state tool="demo_read_pr">/);
  assert.match(seenPrompts[0]!, /"checks":"pending"/);

  // Run 2: semantically identical (only volatile requestId changed) -> ZERO LLM calls!
  probePayload = { ...probePayload, requestId: 'req-2' };
  await tickDue(t0 + 31 * 60_000);
  assert.equal(probeCalls, 2);
  assert.equal(seenPrompts.length, 1, 'unchanged state must short-circuit with 0 LLM calls');
  const afterSkip = running.ledger.routines.get(routine.id)!;
  assert.equal(afterSkip.lastStatus, 'done');
  assert.equal(afterSkip.lastResult, t('routine.check.unchangedQuiet'));

  // Run 3: real state change (`checks: pending -> failed`), but LLM fails -> snapshot NOT committed!
  probePayload = { ...probePayload, checks: 'failed', requestId: 'req-3' };
  await tickDue(t0 + 46 * 60_000);
  assert.equal(probeCalls, 3);
  assert.equal(running.ledger.routines.get(routine.id)!.lastStatus, 'failed');

  // Run 4: next scheduled tick retries the SAME changed state and still receives <observed-diff>!
  await tickDue(t0 + 61 * 60_000);
  assert.equal(probeCalls, 4);
  assert.equal(seenPrompts.length, 2);
  assert.match(seenPrompts[1]!, /<observed-diff tool="demo_read_pr">/);
  assert.match(seenPrompts[1]!, /"checks":"pending"/);
  assert.match(seenPrompts[1]!, /"checks":"failed"/);

  // `[URGENT]` stripped from report and surfaced as a notify=true NeedsYou finding!
  const afterUrgent = running.ledger.routines.get(routine.id)!;
  assert.equal(afterUrgent.lastStatus, 'done');
  assert.doesNotMatch(afterUrgent.lastResult ?? '', /\[URGENT\]/);
  const urgentItem = running.ledger.needsYou.get(urgentRoutineItemId(routine.id));
  assert.ok(urgentItem, 'urgent routine finding must appear in Needs you');
  assert.equal(urgentItem.kind, 'event');
  assert.equal(urgentItem.notify, true);

  // Run 5: subsequent unchanged scheduled tick short-circuits with 0 LLM calls AND keeps unread urgent alert!
  await tickDue(t0 + 76 * 60_000);
  assert.equal(probeCalls, 5);
  assert.equal(seenPrompts.length, 2, 'committed snapshot now short-circuits unchanged state');
  assert.ok(
    running.ledger.needsYou.get(urgentRoutineItemId(routine.id)),
    'unchanged quiet run must not wipe an unread urgent alert',
  );

  // Marking the urgent run read clears the urgent NeedsYou item cleanly.
  const runs = running.ledger.routines.listRuns(routine.id)!;
  const urgentRun = runs.runs.find((r) => !r.quiet && r.status === 'done')!;
  running.ledger.routines.markRunRead(routine.id, urgentRun.id);
  assert.equal(running.ledger.needsYou.get(urgentRoutineItemId(routine.id)), undefined);

  // Run 6: manual runNow() bypasses unchanged short-circuit and invokes the model cleanly.
  await running.scheduler.runNow(routine.id);
  assert.equal(probeCalls, 6);
  assert.equal(seenPrompts.length, 3);

  // Deleting routine cleans up observation_snapshot row cleanly.
  const snapBefore = running.ledger.db
    .prepare('SELECT 1 FROM observation_snapshot WHERE entity_uri = ?')
    .get(routineSnapshotUri(routine.id));
  assert.ok(snapBefore);
  running.ledger.routines.remove(routine.id);
  const snapAfter = running.ledger.db
    .prepare('SELECT 1 FROM observation_snapshot WHERE entity_uri = ?')
    .get(routineSnapshotUri(routine.id));
  assert.equal(snapAfter, undefined);
});

test('parseCheckStateReply strips [URGENT] cleanly alongside [STATE] and [SETTLED]', () => {
  const parsed = parseCheckStateReply(
    '[URGENT] 生产接口返回 502。\n详情：/health 连续三次超时。\n[STATE: prod 502]\n[SETTLED: 已触发告警]',
  );
  assert.equal(parsed.urgent, true);
  assert.equal(parsed.stateSummary, 'prod 502');
  assert.equal(parsed.settledReason, '已触发告警');
  assert.equal(parsed.text, '生产接口返回 502。\n详情：/health 连续三次超时。');
});

test('TaskWatchdog alerts and watched PR CI failures set needs_you.notify=true while ordinary reviews stay silent', async (tCtx) => {
  const dir = tempDir(tCtx);
  const ledger = Ledger.open(join(dir, 'ledger.db'));
  tCtx.after(() => ledger.close());

  const now = Date.now();

  // 1. Watchdog stalled alert sets notify: true.
  const stalledTask = ledger.tasks.create(
    {
      title: 'Long migration task',
      goal: 'Run migration',
      runtime: 'codex',
      repository: 'acme/web',
      repoName: 'acme/web',
    },
    now - 20 * 60_000,
  );
  ledger.tasks.update(
    stalledTask.id,
    { status: 'running', startedAt: now - 20 * 60_000 },
    now - 20 * 60_000,
  );
  const watchdog = new TaskWatchdog({
    ledger,
    stallMs: 10 * 60_000,
  });
  const alerts = watchdog.check(now);
  assert.equal(alerts.length, 1);
  const watchdogItem = ledger.needsYou.get(`watchdog:${stalledTask.id}`);
  assert.ok(watchdogItem);
  assert.equal(watchdogItem.kind, 'event');
  assert.equal(watchdogItem.notify, true);

  // 2. TaskWatchReconciler watched PR CI failure sets notify: true on review item.
  const watchedTask = ledger.tasks.create(
    {
      title: 'Fix OAuth callback',
      goal: 'Fix OAuth callback redirect',
      runtime: 'claude',
      repository: 'acme/web',
      repoName: 'acme/web',
      branch: 'fix/oauth',
    },
    now - 5 * 60_000,
  );
  ledger.tasks.update(
    watchedTask.id,
    {
      status: 'done',
      closure: {
        stage: 'watching',
        headline: '已提交 PR，等待 CI',
        nextActions: [],
        watch: {
          kind: 'event-source',
          summary: '等待 PR #99 CI',
          url: 'https://github.com/acme/web/pull/99',
          updatedAt: new Date(now - 5 * 60_000).toISOString(),
        },
        updatedAt: new Date(now - 5 * 60_000).toISOString(),
      },
    },
    now - 5 * 60_000,
  );

  const reconciler = new TaskWatchReconciler({
    ledger,
    repoProvider: () => ({
      clone: async () => {},
      inspectPullRequest: async () => ({
        state: 'open',
        checks: 'failed',
        detail: 'unit-tests failed',
      }),
    }),
  });
  await reconciler.reconcileNow(now);

  const ciReviewItem = ledger.needsYou.get(`review:${watchedTask.id}`);
  assert.ok(ciReviewItem);
  assert.equal(ciReviewItem.kind, 'review');
  assert.equal(ciReviewItem.notify, true);
});
