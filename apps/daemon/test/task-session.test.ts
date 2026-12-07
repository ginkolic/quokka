import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Task, TaskDraft, TaskStep } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import type { WorkerRuntime, WorkerTurn } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await wait(30);
  }
  throw new Error('Timed out waiting for condition');
}

test('Migration 43 supports thought/text task steps and semantic tool categories', (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());

  const task = ledger.tasks.create({
    title: 'Migration 43 test',
    goal: 'Verify interleaved step kinds and categories',
    runtime: 'test',
    repository: '',
  });

  ledger.tasks.step(task.id, {
    externalId: 'th-1',
    kind: 'thought',
    title: '思考过程',
    status: 'done',
    detail: 'Inspecting parser module first.',
    turn: 1,
  });
  ledger.tasks.step(task.id, {
    externalId: 'tool-1',
    kind: 'tool',
    category: 'read',
    title: '读取 · src/parser.ts',
    status: 'done',
    turn: 1,
  });
  ledger.tasks.step(task.id, {
    externalId: 'msg-1',
    kind: 'text',
    title: '回复',
    status: 'done',
    detail: '已定位到边界条件问题并修复。',
    turn: 1,
  });

  const steps = ledger.tasks.steps(task.id);
  assert.deepEqual(
    steps.map((s) => [s.kind, s.category ?? null]),
    [
      ['thought', null],
      ['tool', 'read'],
      ['text', null],
    ],
  );
  assert.equal(steps[0]!.detail, 'Inspecting parser module first.');
  assert.equal(steps[2]!.detail, '已定位到边界条件问题并修复。');
});

test('POST /api/tasks direct launch, SSE event: task.draft delta streaming, and per-turn model/thinking instruct', async (t) => {
  const seenTurns: { model?: string; thinking?: string; prompt: string }[] = [];
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((r) => {
    releaseTurn1 = r;
  });

  const fakeRuntime: WorkerRuntime = {
    name: 'fake',
    run: async (turn: WorkerTurn) => {
      seenTurns.push({
        prompt: turn.prompt,
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
      });
      if (seenTurns.length === 1) {
        turn.onDelta?.({ itemId: 'th-1', kind: 'thought', delta: 'Thinking... ' });
        await wait(70);
        turn.onDelta?.({ itemId: 'th-1', kind: 'thought', delta: 'done.' });
        await wait(70);
        turn.step({
          id: 'th-1',
          kind: 'thought',
          title: '思考过程',
          status: 'done',
          detail: 'Thinking... done.',
        });
        turn.step({
          id: 'read-1',
          kind: 'tool',
          category: 'read',
          title: '读取 · src/app.ts',
          status: 'done',
        });
        turn.onDelta?.({ itemId: 'msg-1', kind: 'text', delta: '第一段' });
        await wait(70);
        turn.onDelta?.({ itemId: 'msg-1', kind: 'text', delta: '内容。' });
        await turn1Gate;
        turn.step({
          id: 'msg-1',
          kind: 'text',
          title: '回复',
          status: 'done',
          detail: '第一段内容。',
        });
        return { text: '第一段内容。', stopReason: 'end_turn' };
      }
      turn.step({
        id: 'msg-2',
        kind: 'text',
        title: '回复',
        status: 'done',
        detail: `已按新模型完成：${turn.model ?? 'default'}`,
      });
      return { text: `已按新模型完成：${turn.model ?? 'default'}`, stopReason: 'end_turn' };
    },
  };

  const running = await startDaemon({
    stateDir: join(tempDir(t), 'state'),
    runtimes: { fake: fakeRuntime },
  });
  t.after(() => {
    releaseTurn1();
    return running.stop();
  });

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  // Connect SSE stream with ?draft=delta before launching the task.
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseRes = await fetch(`${running.url}/api/events?after=0&draft=delta`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  const receivedDrafts: TaskDraft[] = [];
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const blocks = sseBuf.split('\n\n');
        sseBuf = blocks.pop() ?? '';
        for (const block of blocks) {
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (eventName === 'task.draft' && dataLines.length > 0) {
            receivedDrafts.push(JSON.parse(dataLines.join('\n')) as TaskDraft);
          }
        }
      }
    } catch {
      // Aborted on test cleanup.
    }
  })();

  // 1. Direct manual session launch via POST /api/tasks.
  const createRes = await fetch(`${running.url}/api/tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: '直接启动测试',
      goal: '检查流式会话体验',
      mandate: 'readonly-inspect',
      runtime: 'fake',
      model: 'gpt-5.4',
      thinking: 'medium',
    }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as Task;
  assert.equal(created.origin?.kind, 'manual');
  assert.equal(created.mandate, 'readonly-inspect');
  assert.equal(created.model, 'gpt-5.4');
  assert.equal(created.thinking, 'medium');

  // Startup user audit entry was recorded.
  const auditEntries = running.ledger.audit.list({ taskId: created.id });
  assert.ok(
    auditEntries.some((e) => e.tool === 'task.start' && e.actor === 'user'),
    'direct manual start must record a user-initiated startup audit entry',
  );

  // Wait until the SSE stream observes live task.draft deltas (including incremental delta compression).
  await waitFor(() =>
    receivedDrafts.some(
      (d) => d.taskId === created.id && d.itemId === 'msg-1' && d.delta === '内容。',
    )
      ? true
      : undefined,
  );
  assert.ok(
    receivedDrafts.some((d) => d.taskId === created.id && d.kind === 'thought'),
    'thought drafts stream over event: task.draft',
  );
  assert.ok(
    receivedDrafts.some((d) => d.taskId === created.id && d.itemId === 'th-1' && d.done === true),
    'thought draft clears with done:true when step commits',
  );

  // Release Turn 1 and wait for it to finish.
  releaseTurn1();
  const afterTurn1 = await waitFor(() => {
    const cur = running.ledger.tasks.get(created.id);
    return cur && (cur.status === 'done' || cur.status === 'waiting') ? cur : undefined;
  });
  assert.equal(afterTurn1.summary, '第一段内容。');

  const stepsRes = await fetch(`${running.url}/api/tasks/${created.id}/steps`, { headers });
  const steps = (await stepsRes.json()) as TaskStep[];
  assert.ok(steps.some((s) => s.kind === 'thought'));
  assert.ok(steps.some((s) => s.kind === 'tool' && s.category === 'read'));
  assert.ok(steps.some((s) => s.kind === 'text' && s.detail === '第一段内容。'));

  // 2. Follow-up instruct with per-turn model & thinking override.
  const instructRes = await fetch(`${running.url}/api/tasks/${created.id}/instruct`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      text: '换个模型再总结一下',
      model: 'gpt-5.4-mini',
      thinking: 'high',
    }),
  });
  assert.equal(instructRes.status, 200);

  await waitFor(() => (seenTurns.length >= 2 ? true : undefined));
  assert.equal(seenTurns[1]?.model, 'gpt-5.4-mini');
  assert.equal(seenTurns[1]?.thinking, 'high');

  const finalTask = await waitFor(() => {
    const cur = running.ledger.tasks.get(created.id);
    return cur && cur.turnCount === 2 && (cur.status === 'done' || cur.status === 'waiting')
      ? cur
      : undefined;
  });
  assert.equal(finalTask.model, 'gpt-5.4-mini');
  assert.equal(finalTask.thinking, 'high');

  controller.abort();
  await pump;
});
