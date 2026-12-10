import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { TaskWatchdog, type WatchdogAlert } from '../src/tasks/watchdog.ts';
import { tempDir } from './helpers.ts';

function setupLedger(t: TestContext) {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  return ledger;
}

test('watchdog detects stalled running/queued tasks, skips waiting tasks, respects dismiss, and auto-clears on progress', (t) => {
  const ledger = setupLedger(t);
  const alerts: WatchdogAlert[] = [];
  const watchdog = new TaskWatchdog({
    ledger,
    stallMs: 10 * 60_000,
    queuedStallMs: 5 * 60_000,
    onAlert: (alert) => alerts.push(alert),
  });

  const t0 = 1_700_000_000_000;
  const running = ledger.tasks.create(
    {
      title: '重构路由',
      goal: '重构',
      runtime: 'pi',
      repository: 'owner/repo',
      repoName: 'owner/repo',
    },
    t0,
  );
  ledger.tasks.update(
    running.id,
    { status: 'running', currentStep: '运行测试', startedAt: t0 },
    t0,
  );

  const waiting = ledger.tasks.create(
    { title: '等审批任务', goal: '推分支', runtime: 'pi', repository: 'owner/repo' },
    t0,
  );
  ledger.tasks.update(
    waiting.id,
    { status: 'waiting', currentStep: '等你批准', startedAt: t0 },
    t0,
  );

  const queued = ledger.tasks.create(
    { title: '排队卡住', goal: '克隆仓库', runtime: 'pi', repository: 'owner/repo' },
    t0,
  );

  // At +4 min: nothing stalled yet.
  assert.deepEqual(watchdog.check(t0 + 4 * 60_000), []);
  assert.deepEqual(ledger.needsYou.list(), []);

  // At +6 min: queued task passes 5 min threshold; running (10 min) and waiting (never) do not.
  const first = watchdog.check(t0 + 6 * 60_000);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.taskId, queued.id);
  assert.equal(first[0]!.kind, 'stalled');
  assert.deepEqual(
    ledger.needsYou.list().map((i) => i.id),
    [`watchdog:${queued.id}`],
  );

  // At +11 min: running task also stalls; waiting task is still never flagged; queued alert does not duplicate.
  const second = watchdog.check(t0 + 11 * 60_000);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.taskId, running.id);
  assert.match(second[0]!.reason, /运行测试/);
  assert.equal(alerts.length, 2);

  // Subsequent tick during the same episode emits no duplicate alert or audit entry.
  assert.deepEqual(watchdog.check(t0 + 12 * 60_000), []);
  assert.equal(alerts.length, 2);
  assert.equal(ledger.audit.list({ q: '长时间没有进展' }).length, 2);

  // Dismissing the running task's alert keeps it hidden across future ticks of the same episode.
  assert.equal(ledger.needsYou.dismiss(`watchdog:${running.id}`, t0 + 12 * 60_000), true);
  watchdog.check(t0 + 13 * 60_000);
  assert.equal(ledger.needsYou.get(`watchdog:${running.id}`), undefined);

  // Recording a new step clears the running task's stall episode automatically.
  ledger.tasks.step(
    running.id,
    { kind: 'tool', title: '读取文件', status: 'done', turn: 1 },
    t0 + 14 * 60_000,
  );
  watchdog.check(t0 + 14 * 60_000 + 1_000);
  assert.equal(watchdog.alertFor(running.id), undefined);

  // Ending the queued task removes its watchdog item automatically.
  ledger.tasks.update(queued.id, { status: 'failed', error: 'clone failed' }, t0 + 15 * 60_000);
  watchdog.check(t0 + 15 * 60_000);
  assert.deepEqual(ledger.needsYou.list(), []);
  assert.deepEqual(watchdog.alerts(), []);
});

test('watchdog detects consecutive tool-failure loops per turn and clears once a step succeeds', (t) => {
  const ledger = setupLedger(t);
  const alerts: WatchdogAlert[] = [];
  const watchdog = new TaskWatchdog({
    ledger,
    failureLoopThreshold: 5,
    onAlert: (alert) => alerts.push(alert),
  });

  const t0 = 1_700_000_000_000;
  const task = ledger.tasks.create(
    { title: '修单测', goal: '修好测试', runtime: 'pi', repository: 'owner/repo' },
    t0,
  );
  ledger.tasks.startTurn(task.id, '修好测试', {}, t0);
  ledger.tasks.update(task.id, { status: 'running', startedAt: t0 }, t0);

  // 4 consecutive failures: below threshold.
  for (let i = 1; i <= 4; i++) {
    ledger.tasks.step(
      task.id,
      { kind: 'tool', title: `运行 · pnpm test #${i}`, status: 'failed', turn: 1 },
      t0 + i * 1_000,
    );
  }
  assert.deepEqual(watchdog.check(t0 + 5_000), []);
  assert.equal(alerts.length, 0);

  // 5th consecutive failure triggers failure-loop alert once.
  ledger.tasks.step(
    task.id,
    { kind: 'tool', title: '运行 · pnpm test #5', status: 'failed', turn: 1 },
    t0 + 6_000,
  );
  const raised = watchdog.check(t0 + 7_000);
  assert.equal(raised.length, 1);
  assert.equal(raised[0]!.kind, 'failure-loop');
  assert.equal(raised[0]!.consecutiveFailures, 5);
  assert.match(raised[0]!.reason, /连续 5 步执行失败/);

  // 6th consecutive failure updates count on the active alert without firing a duplicate notice.
  ledger.tasks.step(
    task.id,
    { kind: 'tool', title: '运行 · pnpm test #6', status: 'failed', turn: 1 },
    t0 + 8_000,
  );
  assert.deepEqual(watchdog.check(t0 + 9_000), []);
  assert.equal(alerts.length, 1);
  assert.equal(watchdog.alertFor(task.id)?.consecutiveFailures, 6);

  // A successful tool step breaks the failure streak and clears the alert.
  ledger.tasks.step(
    task.id,
    { kind: 'tool', title: '运行 · pnpm test #7', status: 'done', turn: 1 },
    t0 + 10_000,
  );
  watchdog.check(t0 + 11_000);
  assert.equal(watchdog.alertFor(task.id), undefined);
  assert.deepEqual(ledger.needsYou.list(), []);
});

test('daemon wires watchdog alerts into Needs you, main conversation notices, get_status, and read_task', async (t) => {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    watchdog: { firstMs: 60_000, intervalMs: 60_000, stallMs: 10 * 60_000 },
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'test-key',
    }),
  });
  t.after(() => running.stop());

  const t0 = Date.now() - 12 * 60_000;
  const task = running.ledger.tasks.create(
    {
      title: '排查卡死任务',
      goal: '排查',
      runtime: 'pi',
      repository: 'owner/repo',
      repoName: 'owner/repo',
    },
    t0,
  );
  running.ledger.tasks.update(
    task.id,
    { status: 'running', currentStep: '等待远端构建', startedAt: t0 },
    t0,
  );

  // Trigger a check deterministically: Needs you + main conversation notice should appear.
  const fired = running.watchdog.check(Date.now());
  assert.equal(fired.length, 1);
  const item = running.ledger.needsYou.get(`watchdog:${task.id}`);
  assert.ok(item);
  assert.equal(item.url, `/tasks/${task.id}`);
  assert.equal(item.taskId, task.id);

  const notice = running.assistant.view().messages.find((m) => m.role === 'notice');
  assert.ok(notice);
  assert.match(notice.text, /任务「排查卡死任务」可能异常/);
  assert.deepEqual(notice.taskIds, [task.id]);

  // Verify get_status and read_task expose the active watchdog alert to the main assistant.
  const toolText = (msg: { content?: unknown } | undefined): string =>
    Array.isArray(msg?.content)
      ? msg.content
          .flatMap((b) =>
            b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
              ? [String((b as { text?: unknown }).text ?? '')]
              : [],
          )
          .join('\n')
      : '';
  let statusOut = '';
  let taskOut = '';
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('get_status', {})], { stopReason: 'toolUse' }),
    (ctx) => {
      statusOut = toolText(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxToolCall('read_task', { id: task.id })], {
        stopReason: 'toolUse',
      });
    },
    (ctx) => {
      taskOut = toolText(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxText('这个任务已经停滞超过 10 分钟了。')]);
    },
  ]);

  await running.assistant.send('刚才那个任务是不是卡住了');
  for (let i = 0; i < 400 && running.assistant.view().replying; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(running.assistant.view().replying, false);

  assert.match(statusOut, /"watchdogAlerts"/);
  assert.match(statusOut, /"stalled"/);
  assert.match(taskOut, /"watchdogAlert"/);
  assert.match(taskOut, /等待远端构建/);
});

test('watchdog detects approval bursts in autonomous modes, skips default mode and pending-next, and clears on task end', (t) => {
  const ledger = setupLedger(t);
  const alerts: WatchdogAlert[] = [];
  const watchdog = new TaskWatchdog({
    ledger,
    approvalBurstThreshold: 5,
    approvalBurstWindowMs: 10 * 60_000,
    onAlert: (alert) => alerts.push(alert),
  });

  const t0 = 1_700_000_000_000;
  const insertApproval = (taskId: string, id: string, at: number, runtime = 'agy') => {
    ledger.db
      .prepare(
        `INSERT INTO approval
           (id, task_id, runtime, actor, tool, effect, what, target, preview, why,
            reversible, confirm_floor, scope, state, created_at, once_only)
         VALUES (?, ?, ?, ?, 'acp.execute', 'external-write', '运行命令', '工作区', 'cmd', 'why',
                 0, 0, 'acp.execute:cmd', 'approved', ?, 1)`,
      )
      .run(id, taskId, runtime, `worker:${runtime}`, at);
  };

  // Autonomous agy task (default mode is `auto`) waiting on its 5th approval card.
  const burstTask = ledger.tasks.create(
    { title: '频繁弹卡任务', goal: '查代码', runtime: 'agy', repository: 'owner/repo' },
    t0,
  );
  ledger.tasks.startTurn(burstTask.id, '查代码', {}, t0);
  ledger.tasks.update(burstTask.id, { status: 'waiting', startedAt: t0 }, t0);

  // Task with agy configured to `default` (explicit ask mode) should NOT trigger approval-burst.
  const askTask = ledger.tasks.create(
    { title: '显式询问任务', goal: '查代码', runtime: 'codex', repository: 'owner/repo' },
    t0,
  );
  ledger.tasks.startTurn(askTask.id, '查代码', {}, t0);
  ledger.tasks.update(askTask.id, { status: 'waiting', startedAt: t0 }, t0);

  // Task paused in closure pending-next should NOT trigger approval-burst.
  const pendingNextTask = ledger.tasks.create(
    { title: '待决定下一步任务', goal: '改代码', runtime: 'agy', repository: 'owner/repo' },
    t0,
  );
  ledger.tasks.startTurn(pendingNextTask.id, '改代码', {}, t0);
  ledger.tasks.update(
    pendingNextTask.id,
    {
      status: 'waiting',
      startedAt: t0,
      closure: {
        stage: 'pending-next',
        headline: '已有未推送改动',
        nextActions: [],
        updatedAt: new Date(t0).toISOString(),
      },
    },
    t0,
  );

  for (let i = 1; i <= 5; i++) {
    insertApproval(askTask.id, `ask-${i}`, t0 + i * 1_000, 'codex');
    insertApproval(pendingNextTask.id, `pn-${i}`, t0 + i * 1_000, 'agy');
  }
  for (let i = 1; i <= 4; i++) {
    insertApproval(burstTask.id, `b-${i}`, t0 + i * 1_000, 'agy');
  }
  assert.deepEqual(watchdog.check(t0 + 10_000), []);

  // 5th worker approval triggers a single approval-burst alert.
  insertApproval(burstTask.id, 'b-5', t0 + 11_000, 'agy');
  const raised = watchdog.check(t0 + 12_000);
  assert.equal(raised.length, 1);
  assert.equal(raised[0]!.taskId, burstTask.id);
  assert.equal(raised[0]!.kind, 'approval-burst');
  assert.equal(raised[0]!.approvalBurstCount, 5);
  assert.match(raised[0]!.reason, /连续触发 5 次审批/);
  assert.equal(alerts.length, 1);

  // Ending the task clears the alert.
  ledger.tasks.update(burstTask.id, { status: 'done', summary: 'done' }, t0 + 20_000);
  watchdog.check(t0 + 21_000);
  assert.equal(watchdog.alertFor(burstTask.id), undefined);
  assert.deepEqual(ledger.needsYou.list(), []);
});
