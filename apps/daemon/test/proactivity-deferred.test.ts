import assert from 'node:assert/strict';
import { join } from 'node:path';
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
import { tempDir } from './helpers.ts';

function makeRuntime(providerName = 'faux-deferred') {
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

function makeCommentPlugin(executed: { body: string }[]): Plugin {
  return {
    manifest: {
      id: 'mockhub',
      name: 'MockHub',
      summary: 'Test plugin for deferred write tools',
      programs: [],
      services: ['mockhub.local'],
      effects: ['sends-as-user'],
    },
    activate() {
      return {
        tools: [
          {
            name: 'mockhub_comment',
            description: 'Post a comment to an issue (confirm-floor editable write).',
            parameters: obj({
              issue: str({ description: 'Issue number' }),
              body: str({ description: 'Comment text' }),
            }),
            activity: (args: Record<string, unknown>) =>
              `在 #${String(args['issue'] ?? '')} 发评论`,
            plan(args: Record<string, unknown>) {
              const issue = String(args['issue'] ?? '1');
              const body = String(args['body'] ?? '');
              return {
                op: {
                  tool: 'mockhub.comment',
                  effect: 'sends-as-user',
                  what: `在 #${issue} 发表评论`,
                  where: `acme/app#${issue}`,
                  preview: body,
                  reversible: false,
                  why: '将以你的身份发表公开评论',
                  scope: `mockhub.comment:${issue}`,
                  edit: { maxLength: 2000 },
                },
                run(editedContent?: string) {
                  const finalBody = editedContent ?? body;
                  executed.push({ body: finalBody });
                  return { said: `已在 #${issue} 发表评论：${finalBody}` };
                },
              };
            },
          },
        ],
      };
    },
  };
}

test('unattended check defers confirm-floor plugin write, releases lane, survives cold daemon restart, and executes exact edited content', async (t) => {
  const stateDir = tempDir(t);
  const executedBeforeRestart: { body: string }[] = [];
  const { faux, runtime } = makeRuntime('faux-defer-restart');

  const first = await startDaemon({
    stateDir,
    port: 0,
    plugins: [makeCommentPlugin(executedBeforeRestart)],
    pluginsOn: ['mockhub'],
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
  });

  // Also create an ephemeral non-deferred waiting card to verify restarts still void ephemeral cards.
  const ephemeralPending = first.gate.request(
    {
      taskId: 'assistant',
      runtime: 'pi',
      actor: 'assistant',
      tool: 'mockhub.ephemeral',
      effect: 'sends-as-user',
      what: '临时内存审批卡',
      where: 'acme/app',
      preview: 'ephemeral',
      reversible: false,
    },
    { watched: true },
  );
  // Let request commit its waiting approval row.
  await new Promise((r) => setTimeout(r, 20));
  const ephemeralCard = first.gate.list().find((a) => a.what === '临时内存审批卡');
  assert.ok(ephemeralCard);
  assert.equal(ephemeralCard.deferred, undefined);

  // Script unattended check calling a confirm-floor plugin write tool.
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('mockhub_comment', { issue: '88', body: '初始草稿评论' })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage([fauxText('已检查 #88，并准备了评论待你确认。')]),
  ]);

  const routine = first.ledger.routines.create({
    title: '跟进 #88',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查 #88 并在需要时回复评论',
  });
  const startedAt = Date.now();
  const outcome = await first.assistant.runRoutine(routine, { now: startedAt });
  assert.ok(outcome !== 'busy');
  assert.equal(outcome.status, 'done');
  assert.match(outcome.result, /已提交审批卡等待你确认/);
  assert.equal(executedBeforeRestart.length, 0, 'nothing executes before user approves');

  // Persist the routine run just as Scheduler does so follow-up notes attach to it.
  first.ledger.routines.ran(routine.id, { ...outcome, startedAt }, startedAt + 50);

  const deferredCard = first.gate.list().find((a) => a.what === '在 #88 发表评论');
  assert.ok(deferredCard, 'deferred approval card must be waiting');
  assert.equal(deferredCard.deferred, true);
  assert.equal(deferredCard.confirmFloor, true);
  assert.equal(deferredCard.editable, true);
  assert.ok(deferredCard.expiresAt, 'deferred card has 24h TTL');
  assert.equal(first.ledger.proactivity.deferred.get(deferredCard.id)?.state, 'waiting');

  // Simulate full daemon cold restart on the same stateDir!
  await first.stop();
  void ephemeralPending;

  const executedAfterRestart: { body: string }[] = [];
  const restarted = await startDaemon({
    stateDir,
    port: 0,
    plugins: [makeCommentPlugin(executedAfterRestart)],
    pluginsOn: ['mockhub'],
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => restarted.stop());

  // Ephemeral card was voided on restart; durable deferred card survived!
  assert.equal(restarted.gate.read(ephemeralCard.id)?.state, 'void');
  const survived = restarted.gate.read(deferredCard.id);
  assert.ok(survived);
  assert.equal(survived.state, 'waiting');
  assert.equal(survived.deferred, true);

  // User wakes up later, edits the confirm-floor comment, and approves once.
  const decided = restarted.gate.decide(survived.id, 'once', '用户微调后的确认评论');
  assert.equal(decided.state, 'approved');
  assert.equal(decided.edited, true);

  await restarted.inboxWorker.drain();

  assert.deepEqual(executedAfterRestart, [{ body: '用户微调后的确认评论' }]);
  assert.equal(restarted.ledger.proactivity.deferred.get(survived.id)?.state, 'resumed');
  const updatedRoutine = restarted.ledger.routines.get(routine.id)!;
  const run = restarted.ledger.routines.getRun(routine.id, updatedRoutine.lastRunId!)!;
  assert.match(run.content, /已在 #88 发表评论：用户微调后的确认评论/);
  assert.equal(run.unread, true, 'follow-up execution note marks the report unread again');

  const auditEntry = restarted.ledger.audit.list().find((e) => e.approvalId === survived.id);
  assert.equal(auditEntry?.outcome, 'done');
  const telemetry = restarted.ledger.proactivity.telemetry
    .list(20)
    .find((row) => row.artifactRef === survived.id);
  assert.equal(telemetry?.outcome, 'edited');
});

test('deferred approval voids automatically when stillCurrent entity fingerprint changed before approval', async (t) => {
  const stateDir = tempDir(t);
  const running = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  let executed = 0;
  running.deferredCalls.registerHandler('custom.merge', () => {
    executed++;
    return { said: '已执行合并' };
  });

  // Establish initial snapshot fingerprint v1.
  running.ledger.proactivity.snapshots.upsert({
    entityUri: 'pr:acme/app#99',
    observerKind: 'tool_diff',
    fingerprint: 'fp-v1',
    stateJson: '{"sha":"aaa"}',
    observedAt: Date.now(),
    changedAt: Date.now(),
  });

  const outcome = await running.gate.request(
    {
      taskId: 'assistant',
      runtime: 'pi',
      actor: 'assistant',
      tool: 'custom.merge',
      effect: 'external-write',
      what: '合并 PR #99',
      where: 'acme/app#99',
      preview: 'sha=aaa',
      reversible: false,
    },
    {
      watched: false,
      defer: {
        toolName: 'custom.merge',
        toolArgs: { pr: 99 },
        checkpoint: { note: 'merge when ready' },
        stillCurrent: {
          kind: 'entity_fingerprint',
          entityUri: 'pr:acme/app#99',
          expected: 'fp-v1',
        },
      },
    },
  );
  assert.equal(outcome.run, false);
  assert.equal(outcome.reason, 'deferred');
  const approvalId = outcome.approvalId!;

  // World changes before the user taps Approve!
  running.ledger.proactivity.snapshots.upsert({
    entityUri: 'pr:acme/app#99',
    observerKind: 'tool_diff',
    fingerprint: 'fp-v2-new-commits',
    stateJson: '{"sha":"bbb"}',
    observedAt: Date.now() + 1000,
    changedAt: Date.now() + 1000,
  });

  running.gate.decide(approvalId, 'once');
  await running.inboxWorker.drain();

  assert.equal(executed, 0, 'stale deferred operation must never execute');
  assert.equal(running.gate.read(approvalId)?.state, 'void');
  assert.equal(running.ledger.proactivity.deferred.get(approvalId)?.state, 'void');
  const auditEntry = running.ledger.audit.list().find((e) => e.approvalId === approvalId);
  assert.equal(auditEntry?.outcome, 'failed');
});

test('deferred approval expires fail-closed past its TTL without executing', async (t) => {
  const stateDir = tempDir(t);
  const running = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  let executed = 0;
  running.deferredCalls.registerHandler('custom.expire', () => {
    executed++;
    return { said: '不应执行' };
  });

  const outcome = await running.gate.request(
    {
      taskId: 'assistant',
      runtime: 'pi',
      actor: 'assistant',
      tool: 'custom.expire',
      effect: 'sends-as-user',
      what: '发送提醒消息',
      where: 'feishu',
      preview: 'hello',
      reversible: false,
    },
    {
      watched: false,
      defer: {
        toolName: 'custom.expire',
        toolArgs: {},
        checkpoint: {},
        ttlMs: 40,
      },
    },
  );
  assert.equal(outcome.run, false);
  assert.equal(outcome.reason, 'deferred');
  const approvalId = outcome.approvalId!;

  await new Promise((r) => setTimeout(r, 120));
  await running.inboxWorker.drain();

  assert.equal(executed, 0);
  assert.equal(running.gate.read(approvalId)?.state, 'expired');
  assert.equal(running.ledger.proactivity.deferred.get(approvalId)?.state, 'expired');
  const telemetry = running.ledger.proactivity.telemetry
    .list(20)
    .find((row) => row.artifactRef === approvalId);
  assert.equal(telemetry?.outcome, 'expired');
});
