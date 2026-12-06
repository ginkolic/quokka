import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Task, TaskTurn, UsageSummary } from '@quokka/protocol';
import { serveApi } from '../src/api/server.ts';
import { ApprovalGate } from '../src/approvals/gate.ts';
import { piJudge } from '../src/approvals/judge.ts';
import { Housekeeping } from '../src/platform/housekeeping.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { TaskRunner } from '../src/tasks/runner.ts';
import type { WorkerRuntime } from '../src/tasks/worker.ts';
import {
  diffNormalizedTokens,
  normalizeAcpUsage,
  normalizeCodexUsage,
  normalizePiUsage,
} from '../src/usage/store.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('usage normalizers keep non-cached input, cacheRead, cacheWrite, output, and total consistent', () => {
  const pi = normalizePiUsage({
    input: 1200,
    output: 300,
    cacheRead: 4000,
    cacheWrite: 500,
    totalTokens: 6000,
  });
  assert.deepEqual(pi, {
    input: 1200,
    output: 300,
    cacheRead: 4000,
    cacheWrite: 500,
    total: 6000,
    calls: 1,
  });

  // OpenAI / Codex inputTokens INCLUDES cachedInputTokens; normalizer subtracts to avoid double-counting.
  const codex = normalizeCodexUsage({
    inputTokens: 10_000,
    cachedInputTokens: 7_500,
    outputTokens: 1_200,
    reasoningOutputTokens: 400,
    totalTokens: 11_200,
  });
  assert.deepEqual(codex, {
    input: 2_500,
    output: 1_200,
    cacheRead: 7_500,
    cacheWrite: 0,
    total: 11_200,
    calls: 1,
  });

  // Snake-case OpenAI-style ACP payload also subtracts cached_input_tokens cleanly.
  const acpOpenAi = normalizeAcpUsage({
    input_tokens: 5000,
    cached_input_tokens: 3000,
    output_tokens: 500,
    total_tokens: 5500,
  });
  assert.deepEqual(acpOpenAi, {
    input: 2000,
    output: 500,
    cacheRead: 3000,
    cacheWrite: 0,
    total: 5500,
    calls: 1,
  });

  // Anthropic-style ACP payload keeps input and cache_read separate.
  const acpAnthropic = normalizeAcpUsage({
    input_tokens: 1000,
    cache_read_tokens: 4000,
    cache_write_tokens: 200,
    output_tokens: 300,
  });
  assert.deepEqual(acpAnthropic, {
    input: 1000,
    output: 300,
    cacheRead: 4000,
    cacheWrite: 200,
    total: 5500,
    calls: 1,
  });

  // ACP / Gemini payload reporting separate thoughtTokens folds them into output.
  const acpGeminiSeparateThought = normalizeAcpUsage({
    inputTokens: 1000,
    cachedReadTokens: 4000,
    outputTokens: 300,
    thoughtTokens: 500,
    totalTokens: 5800,
  });
  assert.deepEqual(acpGeminiSeparateThought, {
    input: 1000,
    output: 800,
    cacheRead: 4000,
    cacheWrite: 0,
    total: 5800,
    calls: 1,
  });

  // ACP payload where inputTokens includes cachedReadTokens AND thoughtTokens are separate.
  const acpCombinedInputWithThought = normalizeAcpUsage({
    inputTokens: 5000,
    cachedReadTokens: 4000,
    outputTokens: 300,
    thoughtTokens: 500,
    totalTokens: 5800,
  });
  assert.deepEqual(acpCombinedInputWithThought, {
    input: 1000,
    output: 800,
    cacheRead: 4000,
    cacheWrite: 0,
    total: 5800,
    calls: 1,
  });

  // OpenAI-style ACP payload where output_tokens already includes reasoning_tokens is not double-counted.
  const acpOpenAiWithReasoning = normalizeAcpUsage({
    input_tokens: 5000,
    cached_input_tokens: 3000,
    output_tokens: 1200,
    reasoning_tokens: 400,
    total_tokens: 6200,
  });
  assert.deepEqual(acpOpenAiWithReasoning, {
    input: 2000,
    output: 1200,
    cacheRead: 3000,
    cacheWrite: 0,
    total: 6200,
    calls: 1,
  });

  // Empty / zero usage returns undefined.
  assert.equal(normalizePiUsage({ input: 0, output: 0, totalTokens: 0 }), undefined);
  assert.equal(normalizeCodexUsage(undefined), undefined);

  // Delta calculation for cumulative resumed threads.
  const delta = diffNormalizedTokens(
    { input: 3500, output: 1800, cacheRead: 9000, cacheWrite: 0, total: 14300, calls: 2 },
    { input: 2500, output: 1200, cacheRead: 7500, cacheWrite: 0, total: 11200, calls: 1 },
  );
  assert.deepEqual(delta, {
    input: 1000,
    output: 600,
    cacheRead: 1500,
    cacheWrite: 0,
    total: 3100,
    calls: 2,
  });
});

test('UsageStore aggregates by range, timezone, source, model (with unreported), and topTasks; housekeeping preserves rows', async () => {
  const dir = tempDir('quokka-usage-store-');
  const ledger = Ledger.open(join(dir, 'ledger.sqlite'));
  try {
    // Reference clock: 2026-12-04 14:30 UTC+8 (2026-12-04T06:30:00Z).
    const now = Date.parse('2026-12-04T06:30:00Z');
    const tzOffsetMinutes = -480; // UTC+8

    const task1 = ledger.tasks.create({
      title: 'Fix sandbox path check',
      goal: 'Fix inside() on Windows',
      runtime: 'codex',
      model: 'gpt-5.3-codex',
      repository: '',
    });
    ledger.tasks.startTurn(task1.id, 'Fix inside() on Windows', {}, now - 3_600_000);
    ledger.tasks.startTurn(task1.id, 'Add UNC test', {}, now - 1_800_000);

    const task2 = ledger.tasks.create({
      title: 'Unreported ACP task',
      goal: 'Run agy',
      runtime: 'agy',
      repository: '',
    });
    ledger.tasks.startTurn(task2.id, 'Run agy', {}, now - 600_000);

    // Today (UTC+8): task1 turn 1 & 2, assistant reply, dreaming, approval-judge, unreported agy
    ledger.usage.record({
      at: now - 3_000_000,
      source: 'task',
      runtime: 'codex',
      model: 'gpt-5.3-codex',
      taskId: task1.id,
      turnNum: 1,
      reported: true,
      input: 10_000,
      cacheRead: 30_000,
      output: 2_000,
      calls: 3,
    });
    ledger.usage.record({
      at: now - 1_200_000,
      source: 'task',
      runtime: 'codex',
      model: 'gpt-5.3-codex',
      taskId: task1.id,
      turnNum: 2,
      reported: true,
      input: 5_000,
      cacheRead: 20_000,
      output: 1_000,
      calls: 2,
    });
    ledger.usage.record({
      at: now - 900_000,
      source: 'assistant',
      runtime: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      reported: true,
      input: 4_000,
      cacheRead: 12_000,
      cacheWrite: 1_000,
      output: 1_500,
      calls: 1,
    });
    ledger.usage.record({
      at: now - 800_000,
      source: 'dreaming',
      runtime: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      reported: true,
      input: 2_000,
      cacheRead: 0,
      output: 500,
      calls: 1,
    });
    ledger.usage.record({
      at: now - 700_000,
      source: 'approval-judge',
      runtime: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      reported: true,
      input: 600,
      cacheRead: 0,
      output: 100,
      calls: 1,
    });
    ledger.usage.record({
      at: now - 500_000,
      source: 'task',
      runtime: 'agy',
      taskId: task2.id,
      turnNum: 1,
      reported: false,
    });

    // 45 days ago (outside 30d, included in all)
    const oldAt = now - 45 * 24 * 60 * 60_000;
    ledger.usage.record({
      at: oldAt,
      source: 'routine-check',
      runtime: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      reported: true,
      input: 3_000,
      cacheRead: 0,
      output: 400,
      calls: 1,
    });

    // Task & Turn hydration
    const hydrated1 = ledger.tasks.get(task1.id)!;
    assert.deepEqual(hydrated1.usage, {
      reported: true,
      input: 15_000,
      output: 3_000,
      cacheRead: 50_000,
      cacheWrite: 0,
      total: 68_000,
      calls: 5,
    });
    const turns1 = ledger.tasks.turns(task1.id);
    assert.equal(turns1[0]!.usage?.total, 42_000);
    assert.equal(turns1[1]!.usage?.total, 26_000);

    const hydrated2 = ledger.tasks.get(task2.id)!;
    assert.deepEqual(hydrated2.usage, {
      reported: false,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      calls: 0,
      unreportedTurns: 1,
    });

    // Summary: 7d
    const sum7d = ledger.usage.summary({ range: '7d', tzOffsetMinutes, now });
    assert.equal(sum7d.granularity, 'day');
    assert.equal(sum7d.series.length, 7);
    assert.equal(sum7d.series.at(-1)!.key, '2026-12-04');
    assert.equal(sum7d.totals.total, 68_000 + 18_500 + 2_500 + 700);
    assert.equal(sum7d.unreportedCount, 1);
    assert.equal(sum7d.series.at(-1)!.usage.total, sum7d.totals.total);

    // Sources: task, assistant, background (dreaming + approval-judge)
    const bgGroup = sum7d.bySource.find((s) => s.group === 'background');
    assert.ok(bgGroup);
    assert.equal(bgGroup.usage.total, 3_200);
    assert.deepEqual(
      bgGroup.children?.map((c) => [c.source, c.usage.total]),
      [
        ['dreaming', 2_500],
        ['approval-judge', 700],
      ],
    );

    // Models: reported + unreported agy explicitly separated
    const agyModel = sum7d.byModel.find((m) => m.runtime === 'agy');
    assert.ok(agyModel);
    assert.equal(agyModel.reported, false);
    assert.equal(agyModel.unreportedCount, 1);
    assert.equal(agyModel.usage.total, 0);

    // Top tasks: only reported task1 appears
    assert.equal(sum7d.topTasks.length, 1);
    assert.equal(sum7d.topTasks[0]!.taskId, task1.id);
    assert.equal(sum7d.topTasks[0]!.turnCount, 2);
    assert.equal(sum7d.topTasks[0]!.usage.total, 68_000);

    // Summary: today (6 x 4h buckets)
    const sumToday = ledger.usage.summary({ range: 'today', tzOffsetMinutes, now });
    assert.equal(sumToday.granularity, '4h');
    assert.equal(sumToday.series.length, 6);
    assert.equal(sumToday.totals.total, sum7d.totals.total);

    // Summary: all (includes 45-day-old routine-check)
    const sumAll = ledger.usage.summary({ range: 'all', tzOffsetMinutes, now });
    assert.equal(sumAll.granularity, 'month');
    assert.equal(sumAll.totals.total, sum7d.totals.total + 3_400);

    // Housekeeping must NEVER prune token_usage rows.
    const hk = new Housekeeping({
      ledger,
      workspaceDays: () => undefined,
      eventKeepMs: 1000,
    });
    await hk.run();
    const afterHk = ledger.usage.summary({ range: 'all', tzOffsetMinutes, now });
    assert.equal(afterHk.totals.total, sumAll.totals.total);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TaskRunner records reported, unreported, and triage usage and exposes them via GET /usage and /tasks', async () => {
  const dir = tempDir('quokka-usage-api-');
  const ledger = Ledger.open(join(dir, 'ledger.sqlite'));
  const gate = new ApprovalGate(ledger);

  const reportedRuntime: WorkerRuntime = {
    name: 'builtin',
    async run(turn) {
      turn.onUsage?.({
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        input: 800,
        output: 200,
        cacheRead: 1_200,
        cacheWrite: 0,
        calls: 2,
      });
      return { stopReason: 'end_turn', text: 'Done with usage' };
    },
  };
  const silentRuntime: WorkerRuntime = {
    name: 'agy',
    async run() {
      return { stopReason: 'end_turn', text: 'Done without usage' };
    },
  };

  const runner = new TaskRunner({
    ledger,
    gate,
    workspaces: join(dir, 'workspaces'),
    runtimes: { agy: silentRuntime },
    builtinRuntime: reportedRuntime,
    defaultRuntime: () => 'agy',
  });

  const server = await serveApi({
    ledger,
    gate,
    tasks: runner,
    actions: undefined as never,
    token: 'test-secret-token',
    port: 0,
  });

  try {
    // 1. User task on builtin (reported)
    const userTask = runner.start({
      title: 'Compute summary',
      goal: 'Run calculation',
      runtime: 'builtin',
      mandate: 'readonly-compute',
    });
    await runner.settled(userTask.id);

    // 2. Speculative triage task on builtin (attributed to background 'triage')
    const triageTask = runner.start({
      title: 'Triage CI failure',
      goal: 'Diagnose CI',
      runtime: 'builtin',
      mandate: 'readonly-compute',
      usageSource: 'triage',
    });
    await runner.settled(triageTask.id);

    // 3. External ACP task with no usage reported
    const acpTask = runner.start({
      title: 'Edit docs with agy',
      goal: 'Update README',
      runtime: 'agy',
    });
    await runner.settled(acpTask.id);

    // 4. Approval judge call via piJudge onUsage hook
    let judgeRecorded = false;
    const judge = piJudge({
      runtime: async () =>
        ({
          model: { provider: 'openai', id: 'gpt-5-mini' },
          apiKey: 'fake',
          thinking: 'off',
          models: {
            completeSimple: async () => ({
              role: 'assistant',
              provider: 'openai',
              model: 'gpt-5-mini',
              stopReason: 'stop',
              content: [{ type: 'text', text: '{"fits":true,"reason":"matches request"}' }],
              usage: { input: 300, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 340 },
            }),
          },
        }) as unknown as Awaited<ReturnType<Parameters<typeof piJudge>[0]['runtime']>>,
      ready: () => true,
      failed: 'failed',
      onUsage: ({ provider, model, usage }) => {
        const norm = normalizePiUsage(usage);
        if (!norm) return;
        judgeRecorded = true;
        ledger.usage.record({
          source: 'approval-judge',
          runtime: 'assistant',
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          reported: true,
          input: norm.input,
          output: norm.output,
          cacheRead: norm.cacheRead,
          cacheWrite: norm.cacheWrite,
          total: norm.total,
          calls: norm.calls,
        });
      },
    });
    const judgement = await judge.judge({
      request: 'Run tests',
      tool: 'bash',
      effect: 'local-write',
      what: 'Run tests',
      where: 'workspace',
      preview: 'pnpm test',
      reversible: true,
      readOutside: false,
      sendsOut: false,
    });
    assert.equal(judgement.fits, true);
    assert.equal(judgeRecorded, true);

    const headers = { Authorization: 'Bearer test-secret-token' };

    // Verify GET /usage
    const usageRes = await fetch(`${server.url}/api/usage?range=7d&tzOffsetMinutes=0`, { headers });
    assert.equal(usageRes.status, 200);
    const summary = (await usageRes.json()) as UsageSummary;
    assert.equal(summary.totals.total, 2200 + 2200 + 340);
    assert.equal(summary.unreportedCount, 1);

    const bg = summary.bySource.find((s) => s.group === 'background');
    assert.ok(bg);
    assert.deepEqual(
      bg.children?.map((c) => [c.source, c.usage.total]),
      [
        ['triage', 2200],
        ['approval-judge', 340],
      ],
    );

    // Verify GET /tasks (list) also hydrates usage for immediate Task Detail rendering
    const listRes = await fetch(`${server.url}/api/tasks`, { headers });
    const listedTasks = (await listRes.json()) as Task[];
    const listedUserTask = listedTasks.find((item) => item.id === userTask.id);
    assert.equal(listedUserTask?.usage?.reported, true);
    assert.equal(listedUserTask?.usage?.total, 2200);
    const listedAcpTask = listedTasks.find((item) => item.id === acpTask.id);
    assert.equal(listedAcpTask?.usage?.reported, false);

    // Verify GET /tasks/:id and /tasks/:id/turns
    const taskRes = await fetch(`${server.url}/api/tasks/${userTask.id}`, { headers });
    const fetchedTask = (await taskRes.json()) as Task;
    assert.equal(fetchedTask.usage?.reported, true);
    assert.equal(fetchedTask.usage?.total, 2200);

    const turnsRes = await fetch(`${server.url}/api/tasks/${userTask.id}/turns`, { headers });
    const fetchedTurns = (await turnsRes.json()) as TaskTurn[];
    assert.equal(fetchedTurns[0]!.usage?.reported, true);
    assert.equal(fetchedTurns[0]!.usage?.total, 2200);

    const acpRes = await fetch(`${server.url}/api/tasks/${acpTask.id}`, { headers });
    const fetchedAcp = (await acpRes.json()) as Task;
    assert.equal(fetchedAcp.usage?.reported, false);
    assert.equal(fetchedAcp.usage?.unreportedTurns, 1);
  } finally {
    await server.close();
    await runner.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
