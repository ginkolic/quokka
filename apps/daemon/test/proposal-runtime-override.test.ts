import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { Approval, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ApprovalError, ApprovalGate } from '../src/approvals/gate.ts';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { tempDir } from './helpers.ts';

function openGate(ctx: Parameters<typeof tempDir>[0]) {
  const ledger = Ledger.open(join(tempDir(ctx), 'ledger.sqlite'));
  const gate = new ApprovalGate(ledger);
  ctx.after(() => {
    gate.closeTimers();
    ledger.close();
  });
  return { ledger, gate };
}

test('ApprovalGate.decide allows inline runtime override on single-agent proposals and clears stale model/thinking', async (ctx) => {
  const { gate } = openGate(ctx);
  const pending = gate.request(
    {
      taskId: 'assistant',
      runtime: 'pi',
      actor: 'assistant',
      tool: 'assistant.start_task',
      effect: 'local-write',
      what: '开始任务「修复构建」',
      where: '隔离工作区',
      preview: '修复构建',
      reversible: true,
      why: t('assistant.why.startTask'),
      proposal: {
        title: '修复构建',
        runtime: 'claude',
        model: 'claude-sonnet-4',
        thinking: 'high',
        where: '隔离工作区',
        summary: '修复构建',
        goal: '修复构建',
        willAsk: ['推送代码'],
      },
    },
    { watched: true },
  );

  const card = gate.list()[0]!;
  assert.equal(card.proposal?.runtime, 'claude');
  assert.equal(card.proposal?.model, 'claude-sonnet-4');
  assert.equal(card.proposal?.thinking, 'high');

  const decided = gate.decide(card.id, 'once', { runtime: 'codex' });
  const outcome = await pending;
  assert.equal(outcome.run, true);
  assert.equal(decided.proposal?.runtime, 'codex');
  assert.equal(decided.proposal?.model, undefined);
  assert.equal(decided.proposal?.thinking, undefined);
});

test('ApprovalGate.decide rejects runtime override on multi-agent lineup proposals and non-once answers', async (ctx) => {
  const { gate } = openGate(ctx);
  const p1 = gate.request(
    {
      taskId: 'assistant',
      runtime: 'pi',
      actor: 'assistant',
      tool: 'assistant.start_task',
      effect: 'local-write',
      what: '开始协作任务',
      where: '隔离工作区',
      preview: '协作任务',
      reversible: true,
      proposal: {
        title: '协作任务',
        runtime: 'claude',
        assignments: [
          {
            runtime: 'claude',
            title: '写代码',
            instruction: '写代码',
            together: false,
            pauseAfter: false,
          },
          {
            runtime: 'codex',
            title: '审阅',
            instruction: '审阅',
            together: false,
            pauseAfter: false,
          },
        ],
        where: '隔离工作区',
        summary: '协作任务',
        goal: '协作任务',
        willAsk: [],
      },
    },
    { watched: true },
  );

  const card = gate.list()[0]!;
  assert.throws(
    () => gate.decide(card.id, 'once', { runtime: 'codex' }),
    (err: unknown) =>
      err instanceof ApprovalError &&
      err.status === 400 &&
      err.message === t('handoff.runtimeFixedLineup'),
  );
  assert.throws(
    () => gate.decide(card.id, 'deny', { runtime: 'codex' }),
    (err: unknown) => err instanceof ApprovalError && err.status === 400,
  );
  gate.decide(card.id, 'deny');
  await p1;
});

test('POST /api/approvals/:id/decision validates runtime readiness and starts task on chosen runtime', async (ctx) => {
  const base = tempDir(ctx);
  const faux = fauxProvider({ provider: 'faux-runtime-test' });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '验证执行器切换',
        goal: '检查构建输出',
        runtime: 'claude',
      }),
    ]),
    fauxAssistantMessage([fauxText('已提议任务，点开始即可启动。')]),
  ]);

  const assistantRuntime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };

  const startedOn: string[] = [];
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    assistantRuntime: async () => assistantRuntime,
    runtimes: {
      claude: {
        name: 'claude',
        async run() {
          startedOn.push('claude');
          return { stopReason: 'end_turn', text: 'claude done' };
        },
      },
      codex: {
        name: 'codex',
        async run() {
          startedOn.push('codex');
          return { stopReason: 'end_turn', text: 'codex done' };
        },
      },
      broken: {
        name: 'broken',
        unavailable: () => 'CLI not installed',
        async run() {
          return { stopReason: 'end_turn', text: 'unreachable' };
        },
      },
    },
    defaultRuntime: 'claude',
  });
  ctx.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  // Trigger a task proposal in Conversation
  const sendRes = await fetch(`${running.url}/api/assistant/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: '帮我起个任务检查构建输出' }),
  });
  assert.equal(sendRes.status, 200);

  // Wait until the waiting proposal card appears
  let proposalApproval: Approval | undefined;
  for (let i = 0; i < 80; i += 1) {
    const waiting = running.gate.list();
    proposalApproval = waiting.find((a) => a.proposal?.title === '验证执行器切换');
    if (proposalApproval) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(proposalApproval, 'expected waiting task proposal');
  assert.equal(proposalApproval.proposal?.runtime, 'claude');

  // Unavailable runtime must be rejected cleanly with 400
  const badRes = await fetch(
    `${running.url}/api/approvals/${encodeURIComponent(proposalApproval.id)}/decision`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ answer: 'once', runtime: 'broken' }),
    },
  );
  assert.equal(badRes.status, 400);
  const badBody = (await badRes.json()) as { message?: string };
  assert.equal(badBody.message, t('handoff.runtimeUnavailable'));

  // Ready runtime override starts the task on codex without another assistant round-trip
  const okRes = await fetch(
    `${running.url}/api/approvals/${encodeURIComponent(proposalApproval.id)}/decision`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ answer: 'once', runtime: 'codex' }),
    },
  );
  assert.equal(okRes.status, 200);
  const decided = (await okRes.json()) as Approval;
  assert.equal(decided.proposal?.runtime, 'codex');
  assert.ok(decided.proposal?.taskId);

  // Verify the created task ran on codex
  const tasksRes = await fetch(`${running.url}/api/tasks`, { headers });
  const tasks = (await tasksRes.json()) as Task[];
  const created = tasks.find((item) => item.id === decided.proposal?.taskId);
  assert.ok(created);
  assert.equal(created.runtime, 'codex');
});
