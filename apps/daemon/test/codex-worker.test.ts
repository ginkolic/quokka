import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AuditPage, Settings, Task, WorkerModelCatalog } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { parseAcpModelCatalog } from '../src/tasks/acp-worker.ts';
import {
  codexRuntime,
  listCodexModels,
  resolveCodexNativeMode,
  runCodexTurn,
} from '../src/tasks/codex-worker.ts';
import { piThinkingLevels, splitPiModel } from '../src/tasks/pi-cli-worker.ts';
import { isProtectedPath } from '../src/tasks/permissions.ts';
import {
  SessionResumeError,
  type WorkerAction,
  type WorkerStep,
  type WorkerStreamDelta,
  type WorkerTurn,
  type WorkerUsageSample,
  type WorkspaceAuditEntry,
} from '../src/tasks/worker.ts';
import type { RawPlanEntry } from '../src/tasks/research.ts';
import { tempDir } from './helpers.ts';

const fakeCodexScript = fileURLToPath(
  new URL('./fixtures/fake-codex-app-server.ts', import.meta.url),
);

function fakeCodexConfig(scenario: Record<string, unknown>) {
  return {
    name: 'codex',
    command: process.execPath,
    args: [fakeCodexScript],
    env: {
      ...process.env,
      FAKE_CODEX_SCENARIO: JSON.stringify(scenario),
    },
    available: () => true,
  };
}

function makeTurn(
  cwd: string,
  allow: (action: WorkerAction) => boolean,
  overrides: Partial<WorkerTurn> = {},
) {
  const asked: WorkerAction[] = [];
  const steps: WorkerStep[] = [];
  const settled: string[] = [];
  let savedSessionId: string | undefined;
  let reportedMeta: { model?: string; thinking?: string } | undefined;
  const turn: WorkerTurn = {
    taskId: 't-codex-1',
    cwd,
    branch: 'quokka/t-codex-1',
    prompt: 'Fix the bug in app.ts',
    signal: new AbortController().signal,
    onSessionId: (sid) => {
      savedSessionId = sid;
    },
    onRuntimeMeta: (meta) => {
      reportedMeta = meta;
    },
    ask: async (action) => {
      asked.push(action);
      return allow(action) ? { settle: (outcome) => settled.push(outcome) } : undefined;
    },
    step: (step) => steps.push(step),
    ...overrides,
  };
  return {
    turn,
    asked,
    steps,
    settled,
    sessionId: () => savedSessionId,
    meta: () => reportedMeta,
  };
}

test('listCodexModels probes visible models, reasoning efforts, and config defaults', async () => {
  const catalog = await listCodexModels(fakeCodexConfig({}));
  assert.equal(catalog.runtime, 'codex');
  assert.equal(catalog.supported, true);
  assert.equal(catalog.currentModel, 'gpt-6-luna');
  assert.equal(catalog.currentThinking, 'high');
  assert.deepEqual(
    catalog.models.map((m) => m.id),
    ['gpt-6-luna', 'gpt-5.6-terra'],
  );
  assert.deepEqual(catalog.models[1]!.thinking, ['low', 'high', 'ultra']);
  assert.equal(catalog.models[0]!.vision, true);
});

test('runCodexTurn sends pinned approvalPolicy/sandbox, model, effort, images, and routes approvals', async (t: TestContext) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(join(ws, '.quokka', 'attachments'), { recursive: true });
  writeFileSync(join(ws, '.quokka', 'attachments', 'img-1.png'), Buffer.from([137, 80, 78, 71]));
  const recordFile = join(dir, 'record.json');

  const cfg = fakeCodexConfig({
    recordFile,
    reply: 'Fixed and verified.',
    actions: [
      { kind: 'command', command: 'pnpm test' },
      {
        kind: 'fileChange',
        changes: [{ path: join(ws, 'src', 'app.ts'), diff: '+const ok = true;' }],
      },
      {
        kind: 'fileChange',
        changes: [{ path: join(ws, '.codex', 'config.toml'), diff: '+bad = true' }],
      },
      {
        kind: 'permissions',
        reason: 'network access',
        permissions: { network: { enabled: true } },
      },
    ],
  });

  const h = makeTurn(
    ws,
    (action) => {
      // Allow inside-workspace file change and command, deny protected .codex write and extra permissions.
      if (action.tool === 'codex.file_change' && action.boundary === 'outside') return false;
      if (action.tool === 'codex.permissions') return false;
      return true;
    },
    {
      model: 'gpt-5.6-terra',
      thinking: 'ultra',
      images: [
        {
          mimeType: 'image/png',
          bytes: Buffer.from([137, 80, 78, 71]),
          relativePath: '.quokka/attachments/img-1.png',
        },
      ],
    },
  );

  const result = await runCodexTurn(cfg, h.turn);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.text, 'Fixed and verified.');
  assert.equal(h.sessionId(), 'thr_test_1');
  assert.deepEqual(h.meta(), { model: 'gpt-5.6-terra', thinking: 'ultra' });

  // Verify ApprovalGate received all 4 actions with accurate boundaries.
  assert.equal(h.asked.length, 4);
  assert.equal(h.asked[0]!.tool, 'codex.command');
  assert.equal(h.asked[0]!.preview, 'pnpm test');
  assert.equal(h.asked[1]!.tool, 'codex.file_change');
  assert.equal(h.asked[1]!.boundary, 'inside');
  assert.equal(h.asked[2]!.tool, 'codex.file_change');
  assert.equal(h.asked[2]!.boundary, 'outside');
  assert.equal(h.asked[3]!.tool, 'codex.permissions');
  assert.equal(h.asked[3]!.boundary, 'outside');

  // Verify JSON-RPC wire payload sent to Codex app-server.
  const rec = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
    approvals: { kind: string; res: Record<string, unknown> }[];
  };
  const threadStart = rec.requests.find((r) => r.method === 'thread/start')!;
  assert.equal(threadStart.params['approvalPolicy'], 'on-request');
  assert.equal(threadStart.params['approvalsReviewer'], 'user');
  assert.equal(threadStart.params['sandbox'], 'workspace-write');
  assert.equal(threadStart.params['model'], 'gpt-5.6-terra');

  const turnStart = rec.requests.find((r) => r.method === 'turn/start')!;
  assert.equal(turnStart.params['model'], 'gpt-5.6-terra');
  assert.equal(turnStart.params['effort'], 'ultra');
  const inputs = turnStart.params['input'] as { type: string; path?: string }[];
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1]!.type, 'localImage');

  // Decisions are strictly once (`accept` / `decline`), never `acceptForSession`.
  assert.equal(rec.approvals[0]!.res['decision'], 'accept');
  assert.equal(rec.approvals[1]!.res['decision'], 'accept');
  assert.equal(rec.approvals[2]!.res['decision'], 'decline');
  assert.deepEqual(rec.approvals[3]!.res['permissions'], {});
});

test('runCodexTurn resumes thread on follow-up and fails explicitly if resume fails', async (t: TestContext) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const recordOk = join(dir, 'resume-ok.json');

  const states: string[] = [];
  const okTurn = makeTurn(ws, () => true, {
    sessionId: 'thr_prev_42',
    followUpPrompt: 'Add a test too.',
    onSessionState: (state) => states.push(state),
  });
  await runCodexTurn(fakeCodexConfig({ recordFile: recordOk, reply: 'Test added.' }), okTurn.turn);
  const okRec = JSON.parse(readFileSync(recordOk, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  assert.ok(okRec.requests.some((r) => r.method === 'thread/resume'));
  assert.ok(!okRec.requests.some((r) => r.method === 'thread/start'));
  assert.deepEqual(states, ['resumed']);
  const okTurnStart = okRec.requests.find((r) => r.method === 'turn/start')!;
  assert.equal((okTurnStart.params['input'] as { text: string }[])[0]!.text, 'Add a test too.');

  const recordFail = join(dir, 'resume-fail.json');
  const failTurn = makeTurn(ws, () => true, {
    sessionId: 'thr_missing',
    followUpPrompt: 'Follow up.',
    prompt: 'Full prompt with prior summaries',
    onSessionState: (state) => states.push(state),
  });
  await assert.rejects(
    runCodexTurn(
      fakeCodexConfig({ recordFile: recordFail, failResume: true, reply: 'Recovered.' }),
      failTurn.turn,
    ),
    (err: unknown) => err instanceof SessionResumeError,
  );
  const failRec = JSON.parse(readFileSync(recordFail, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  assert.ok(failRec.requests.some((r) => r.method === 'thread/resume'));
  assert.ok(!failRec.requests.some((r) => r.method === 'thread/start'));
  assert.deepEqual(states, ['resumed']);

  // Without sessionId (explicit fresh session), runCodexTurn starts a new thread and reports 'fresh'.
  const recordFresh = join(dir, 'fresh-start.json');
  const freshTurn = makeTurn(ws, () => true, {
    prompt: 'Full prompt with prior summaries',
    onSessionState: (state) => states.push(state),
  });
  await runCodexTurn(
    fakeCodexConfig({ recordFile: recordFresh, reply: 'Started fresh.' }),
    freshTurn.turn,
  );
  const freshRec = JSON.parse(readFileSync(recordFresh, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  assert.ok(!freshRec.requests.some((r) => r.method === 'thread/resume'));
  assert.ok(freshRec.requests.some((r) => r.method === 'thread/start'));
  assert.deepEqual(states, ['resumed', 'fresh']);
});

test('runCodexTurn sends turn/interrupt when aborted', async (t: TestContext) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const controller = new AbortController();
  const h = makeTurn(ws, () => true, { signal: controller.signal });
  setTimeout(() => controller.abort(), 150);
  const res = await runCodexTurn(fakeCodexConfig({ hang: true }), h.turn);
  assert.equal(res.stopReason, 'cancelled');
});

test('parseAcpModelCatalog infers per-model thinking levels from configOptions + availableModels', () => {
  const catalog = parseAcpModelCatalog('agy', {
    configOptions: [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ],
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
        { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ],
    },
  });
  assert.equal(catalog.supported, true);
  assert.equal(catalog.currentModel, 'gemini-4-neon');
  assert.equal(catalog.currentThinking, 'high');
  assert.deepEqual(catalog.models[0]!.thinking, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(catalog.models[1]!.thinking, ['low', 'medium', 'high']);
  assert.deepEqual(catalog.models[2]!.thinking, []);
});

test('pi model/thinking helpers and protected .codex path work accurately', (t: TestContext) => {
  assert.deepEqual(splitPiModel('openai-codex/gpt-6.1-sol'), {
    provider: 'openai-codex',
    model: 'gpt-6.1-sol',
  });
  assert.deepEqual(splitPiModel('openrouter/deepseek/deepseek-v4.1-flash'), {
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash',
  });
  assert.deepEqual(splitPiModel('sonnet'), { model: 'sonnet' });
  assert.deepEqual(
    piThinkingLevels({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', high: 'high', max: 'max' },
    }),
    ['low', 'high', 'max'],
  );
  assert.deepEqual(piThinkingLevels({ reasoning: false }), []);

  const ws = tempDir(t);
  assert.equal(isProtectedPath(ws, join(ws, '.codex', 'config.toml')), true);
  assert.equal(isProtectedPath(ws, join(ws, 'src', 'index.ts')), false);
});

test('daemon Settings worker model probe, config override, and per-task override end to end', async (t: TestContext) => {
  const dir = tempDir(t);
  const receivedTurns: { model?: string; thinking?: string }[] = [];
  let probeCalls = 0;

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(dir, 'state'),
    runtimes: {
      codex: codexRuntime(fakeCodexConfig({}), {
        listModels: async () => {
          probeCalls++;
          return {
            runtime: 'codex',
            supported: true,
            currentModel: 'gpt-6-luna',
            currentThinking: 'medium',
            models: [
              {
                id: 'gpt-6-luna',
                name: 'GPT-6-Luna',
                thinking: ['low', 'medium', 'high'],
                isDefault: true,
              },
              { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', thinking: ['high', 'ultra'] },
            ],
          };
        },
        runTurn: async (_cfg, turn) => {
          receivedTurns.push({
            ...(turn.model ? { model: turn.model } : {}),
            ...(turn.thinking ? { thinking: turn.thinking } : {}),
          });
          turn.onRuntimeMeta?.({
            model: turn.model ?? 'gpt-6-luna',
            thinking: turn.thinking ?? 'medium',
          });
          return { stopReason: 'end_turn', text: 'done' };
        },
      }),
    },
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  // 1. Model probe + caching + refresh.
  const m1 = (await (await call('/settings/workers/codex/models')).json()) as WorkerModelCatalog;
  assert.equal(m1.models.length, 2);
  assert.equal(probeCalls, 1);
  await call('/settings/workers/codex/models');
  assert.equal(probeCalls, 1);
  await call('/settings/workers/codex/models?refresh=1');
  assert.equal(probeCalls, 2);
  assert.equal((await call('/settings/workers/nope/models')).status, 404);

  // 2. Save per-runtime config in Settings and verify audit trail.
  const cfgRes = await call('/settings/workers/codex', 'PUT', {
    model: 'gpt-5.6-terra',
    thinking: 'ultra',
  });
  assert.equal(cfgRes.status, 200);
  const settings = (await cfgRes.json()) as Settings;
  const codexChoice = settings.workers.runtimes.find((r) => r.name === 'codex')!;
  assert.equal(codexChoice.model, 'gpt-5.6-terra');
  assert.equal(codexChoice.thinking, 'ultra');
  assert.equal(codexChoice.configurable, true);

  const audit = (await (await call('/audit')).json()) as AuditPage;
  assert.equal(audit.entries[0]!.outcome, 'done');

  // 3. Task without explicit model/thinking inherits Settings override.
  const t1Res = await call('/tasks', 'POST', {
    title: 'Default override',
    goal: 'Check inherited config',
  });
  assert.equal(t1Res.status, 200);
  const t1 = (await t1Res.json()) as Task;
  await running.tasks.settled(t1.id);
  assert.deepEqual(receivedTurns[0], { model: 'gpt-5.6-terra', thinking: 'ultra' });

  // 4. Task with explicit model/thinking overrides Settings default.
  const t2Res = await call('/tasks', 'POST', {
    title: 'Single task override',
    goal: 'Use luna low',
    runtime: 'codex',
    model: 'gpt-6-luna',
    thinking: 'low',
  });
  assert.equal(t2Res.status, 200);
  const t2 = (await t2Res.json()) as Task;
  await running.tasks.settled(t2.id);
  assert.deepEqual(receivedTurns[1], { model: 'gpt-6-luna', thinking: 'low' });
  const t2Fetched = (await (await call(`/tasks/${t2.id}`)).json()) as Task;
  assert.equal(t2Fetched.model, 'gpt-6-luna');
  assert.equal(t2Fetched.thinking, 'low');

  // 5. Clear Settings override -> falls back to CLI default, runtime meta still recorded on task.
  const clearRes = await call('/settings/workers/codex', 'PUT', { model: null, thinking: null });
  assert.equal(clearRes.status, 200);
  const clearedSettings = (await clearRes.json()) as Settings;
  const clearedCodex = clearedSettings.workers.runtimes.find((r) => r.name === 'codex')!;
  assert.equal(clearedCodex.model, undefined);
  assert.equal(clearedCodex.thinking, undefined);

  const t3Res = await call('/tasks', 'POST', {
    title: 'Follow default',
    goal: 'Follow CLI default',
  });
  const t3 = (await t3Res.json()) as Task;
  await running.tasks.settled(t3.id);
  assert.deepEqual(receivedTurns[2], {});
  const t3Fetched = (await (await call(`/tasks/${t3.id}`)).json()) as Task;
  assert.equal(t3Fetched.model, 'gpt-6-luna');
  assert.equal(t3Fetched.thinking, 'medium');
});

test('resolveCodexNativeMode maps worker native approval modes directly without global override', () => {
  const cwd = '/tmp/ws';
  assert.equal(resolveCodexNativeMode({ cwd }).approvalPolicy, 'on-request');
  assert.equal(resolveCodexNativeMode({ cwd }).approvalsReviewer, 'user');
  assert.equal(resolveCodexNativeMode({ cwd }).sandbox, 'workspace-write');

  assert.equal(
    resolveCodexNativeMode({ cwd, workerApprovalMode: 'untrusted' }).approvalPolicy,
    'untrusted',
  );
  assert.equal(
    resolveCodexNativeMode({ cwd, workerApprovalMode: 'on-request' }).approvalPolicy,
    'on-request',
  );
  const autoReview = resolveCodexNativeMode({ cwd, workerApprovalMode: 'auto-review' });
  assert.equal(autoReview.approvalPolicy, 'on-request');
  assert.equal(autoReview.approvalsReviewer, 'guardian_subagent');
  assert.equal(autoReview.sandbox, 'workspace-write');

  const fullAccess = resolveCodexNativeMode({ cwd, workerApprovalMode: 'full-access' });
  assert.equal(fullAccess.approvalPolicy, 'never');
  assert.equal(fullAccess.sandbox, 'danger-full-access');
  assert.deepEqual(fullAccess.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('runCodexTurn in Auto mode uses on-request, audits sandbox-autonomous actions, and marks network escalations outside without shellCommand', async (t: TestContext) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const recordFile = join(dir, 'record-auto.json');
  const workspaceAudits: WorkspaceAuditEntry[] = [];

  const cfg = fakeCodexConfig({
    recordFile,
    reply: 'Tests passed in sandbox.',
    actions: [
      {
        kind: 'command',
        id: 'cmd_ro',
        command: 'git status',
        skipApproval: true,
        commandActions: [{ type: 'read', path: 'README.md' }],
      },
      {
        kind: 'command',
        id: 'cmd_test',
        command: 'pnpm test',
        skipApproval: true,
      },
      {
        kind: 'fileChange',
        id: 'fc_1',
        changes: [{ path: join(ws, 'src', 'app.ts'), diff: '+export const ok = 1;' }],
        skipApproval: true,
      },
      {
        kind: 'command',
        id: 'cmd_net',
        command: 'curl https://example.com',
        networkApprovalContext: { host: 'example.com' },
      },
    ],
  });

  const h = makeTurn(
    ws,
    (action) => {
      // Deny the network escalation to verify denied calls do not double-audit as workspace allows.
      return action.boundary !== 'outside';
    },
    {
      approvalMode: 'auto',
      watched: true,
      recordWorkspaceAudit: (entry) => workspaceAudits.push(entry),
    },
  );

  const res = await runCodexTurn(cfg, h.turn);
  assert.equal(res.stopReason, 'end_turn');

  const rec = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  assert.equal(
    rec.requests.find((r) => r.method === 'thread/start')!.params['approvalPolicy'],
    'on-request',
  );
  assert.equal(
    rec.requests.find((r) => r.method === 'turn/start')!.params['approvalPolicy'],
    'on-request',
  );

  // Only the network escalation asked the gate, with strict outside boundary and no shellCommand relaxation.
  assert.equal(h.asked.length, 1);
  assert.equal(h.asked[0]!.tool, 'codex.command');
  assert.equal(h.asked[0]!.boundary, 'outside');
  assert.equal(h.asked[0]!.shellCommand, undefined);
  assert.match(h.asked[0]!.why ?? '', /网络/);

  // Autonomous sandboxed steps were recorded into workspace audit (and denied escalation was not).
  assert.equal(workspaceAudits.length, 3);
  assert.deepEqual(
    workspaceAudits.map((a) => [a.tool, a.effect, a.outcome]),
    [
      ['codex.command', 'read-only', 'done'],
      ['codex.command', 'local-write', 'done'],
      ['codex.file_change', 'local-write', 'done'],
    ],
  );
});

test('daemon Auto mode audits Codex sandbox-autonomous commands and switching its approval mode makes it ask', async (t: TestContext) => {
  const dir = tempDir(t);
  const record1 = join(dir, 'run1.json');
  const record2 = join(dir, 'run2.json');
  let runIndex = 0;

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(dir, 'state'),
    judge: {
      ready: () => true,
      judge: async () => ({ fits: true, reason: '符合任务要求' }),
    },
    runtimes: {
      codex: codexRuntime(fakeCodexConfig({}), {
        runTurn: async (_cfg, turn) => {
          runIndex++;
          const scenario =
            runIndex === 1
              ? {
                  recordFile: record1,
                  reply: 'First run ok',
                  actions: [{ kind: 'command', command: 'pnpm test', skipApproval: true }],
                }
              : {
                  recordFile: record2,
                  reply: 'Second run ok',
                  actions: [{ kind: 'command', command: 'pnpm test' }],
                };
          return runCodexTurn(fakeCodexConfig(scenario), turn);
        },
      }),
    },
    defaultRuntime: 'codex',
  });
  t.after(() => running.stop());
  assert.equal(running.gate.mode(), 'auto');

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  // First task runs in Auto -> Codex uses `on-request`, records workspace audit entry.
  const t1 = running.tasks.start({ title: 'Run tests 1', goal: 'Run pnpm test' });
  await running.tasks.settled(t1.id);
  const rec1 = JSON.parse(readFileSync(record1, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  assert.equal(
    rec1.requests.find((r) => r.method === 'turn/start')!.params['approvalPolicy'],
    'on-request',
  );

  const auditPage = (await (await call(`/audit?taskId=${t1.id}`)).json()) as AuditPage;
  const cmdAudit = auditPage.entries.find((e) => e.tool === 'codex.command')!;
  assert.ok(cmdAudit, 'sandbox-autonomous command appears in audit trail');
  assert.equal(cmdAudit.allowReason, 'workspace');
  // Codex ran it on its own, so only its approval setting can make it ask; a rule here could not.
  assert.equal(cmdAudit.canAskNextTime, false);
  const askAnyway = await call(`/audit/${cmdAudit.id}/ask-next-time`, 'POST');
  assert.equal(askAnyway.status, 409);
  assert.equal(running.gate.askRules().length, 0);

  // User switches Codex's own native approval mode to `untrusted` in Settings → Workers.
  const cfgRes = await fetch(`${running.url}/api/settings/workers/codex`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ approvalMode: 'untrusted' }),
  });
  assert.equal(cfgRes.status, 200);

  // Second task now runs Codex in `untrusted` and surfaces a once-only approval card (`once` / `deny`).
  const t2 = running.tasks.start({ title: 'Run tests 2', goal: 'Run pnpm test' });
  let cardId: string | undefined;
  for (let i = 0; i < 400; i++) {
    const first = running.gate.list()[0];
    if (first) {
      assert.deepEqual(first.answers, ['once', 'deny']);
      assert.equal(first.confirmFloor, false);
      cardId = first.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(cardId, 'untrusted native mode caused Codex to raise a once-only approval card');
  running.gate.decide(cardId!, 'once');
  await running.tasks.settled(t2.id);

  const rec2 = JSON.parse(readFileSync(record2, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  assert.equal(
    rec2.requests.find((r) => r.method === 'turn/start')!.params['approvalPolicy'],
    'untrusted',
  );
});

test('runCodexTurn isolates subagent turn/completed, text, thoughts, plan, and usage while keeping app-server alive', async (t: TestContext) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const recordFile = join(dir, 'record-subagent.json');

  const deltas: WorkerStreamDelta[] = [];
  const plans: (readonly RawPlanEntry[])[] = [];
  const usages: WorkerUsageSample[] = [];
  const workspaceAudits: WorkspaceAuditEntry[] = [];

  const cfg = fakeCodexConfig({
    recordFile,
    reply: 'Main turn finished after subagents.',
    mainThought: 'Main reasoning summary.',
    mainPlan: [{ step: 'Main plan step', status: 'in_progress' }],
    emitInterleavedUsage: true,
    strayMainTurnCompletedId: 'turn_other',
    actions: [
      {
        kind: 'fileChange',
        id: 'item_1',
        changes: [{ path: join(ws, 'src', 'main.ts'), diff: '+export const main = 1;' }],
      },
    ],
    subagents: [
      {
        threadId: 'thr_sub_1',
        turnId: 'turn_sub_1',
        plan: [{ step: 'Subagent internal step', status: 'in_progress' }],
        thought: 'Subagent hidden thought.',
        // Reuse item_1 to confirm subagent item state does not collide with main thread item_1.
        fileChange: {
          itemId: 'item_1',
          path: join(ws, 'src', 'sub.ts'),
          diff: '+export const sub = 1;',
        },
        autonomousCommand: { itemId: 'sub_cmd_1', command: 'pnpm lint' },
        usage: { inputTokens: 60, cachedInputTokens: 10, outputTokens: 20 },
        reply: 'Subagent 1 finished.',
        status: 'completed',
      },
      {
        threadId: 'thr_sub_2',
        // Even if a subagent reuses the same turnId ('turn_1') and fails, it must not terminate the main turn.
        turnId: 'turn_1',
        reply: 'Subagent 2 failed.',
        status: 'failed',
        errorMessage: 'subagent boom',
      },
    ],
    postSubagentActions: [{ kind: 'command', id: 'post_cmd_1', command: 'pnpm test' }],
  });

  const h = makeTurn(ws, () => true, {
    onDelta: (delta) => deltas.push(delta),
    onPlan: (entries) => plans.push(entries),
    onUsage: (sample) => usages.push(sample),
    recordWorkspaceAudit: (entry) => workspaceAudits.push(entry),
  });

  const res = await runCodexTurn(cfg, h.turn);

  // Main turn completed only after post-subagent work ran; subagent completed/failed events did not close app-server.
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.text, 'Main turn finished after subagents.');

  // Main action, subagent fileChange approval (with accurate diff), and post-subagent command all ran and settled cleanly.
  assert.equal(h.asked.length, 3);
  assert.equal(h.asked[0]!.tool, 'codex.file_change');
  assert.match(h.asked[0]!.preview ?? '', /export const main = 1/);
  assert.equal(h.asked[1]!.tool, 'codex.file_change');
  assert.match(h.asked[1]!.preview ?? '', /export const sub = 1/);
  assert.equal(h.asked[2]!.tool, 'codex.command');
  assert.equal(h.asked[2]!.preview, 'pnpm test');
  assert.deepEqual(h.settled, ['done', 'done', 'done']);

  // Verify the fake app-server actually received approval for the post-subagent command (it was still alive).
  const rec = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    approvals: { kind: string; threadId?: string; itemId: string; res: Record<string, unknown> }[];
  };
  assert.deepEqual(
    rec.approvals.map((a) => [a.threadId, a.itemId, a.res['decision']]),
    [
      ['thr_test_1', 'item_1', 'accept'],
      ['thr_sub_1', 'item_1', 'accept'],
      ['thr_test_1', 'post_cmd_1', 'accept'],
    ],
  );

  // Subagent text, thought, and plan must never leak into the main stream or steps.
  assert.deepEqual(
    deltas.filter((d) => d.kind === 'text').map((d) => d.delta),
    ['Main turn finished after subagents.'],
  );
  assert.deepEqual(
    deltas.filter((d) => d.kind === 'thought').map((d) => d.delta),
    ['Main reasoning summary.'],
  );
  assert.deepEqual(
    h.steps.filter((s) => s.kind === 'text').map((s) => s.detail),
    ['Main turn finished after subagents.'],
  );
  assert.deepEqual(
    h.steps.filter((s) => s.kind === 'thought').map((s) => s.detail),
    ['Main reasoning summary.'],
  );
  assert.equal(plans.length, 1);
  assert.equal(plans[0]![0]!.text, 'Main plan step');

  // Subagent tool steps get thread-scoped IDs so they never overwrite main thread steps with the same itemId.
  const toolIds = new Set(h.steps.filter((s) => s.kind === 'tool').map((s) => s.id));
  assert.ok(toolIds.has('item_1'));
  assert.ok(toolIds.has('thr_sub_1:item_1'));
  assert.ok(toolIds.has('thr_sub_1:sub_cmd_1'));
  assert.ok(toolIds.has('post_cmd_1'));

  // Subagent sandbox-autonomous commands are still recorded in workspace audit.
  assert.equal(workspaceAudits.length, 1);
  assert.equal(workspaceAudits[0]!.scope, 'codex.command:pnpm lint');

  // Per-thread usage deduplicates the repeated main snapshot after subagent usage and sums both threads cleanly.
  assert.equal(usages.length, 1);
  assert.equal(usages[0]!.input, 230);
  assert.equal(usages[0]!.cacheRead, 80);
  assert.equal(usages[0]!.output, 100);
  assert.equal(usages[0]!.total, 410);
  assert.equal(usages[0]!.calls, 3);
});

test('runCodexTurn sends turn/interrupt with main turnId even after a subagent emits turn/started', async (t: TestContext) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const recordFile = join(dir, 'record-subagent-abort.json');

  const controller = new AbortController();
  const h = makeTurn(ws, () => true, {
    signal: controller.signal,
    onSessionId: () => setTimeout(() => controller.abort(), 120),
  });

  const res = await runCodexTurn(
    fakeCodexConfig({
      recordFile,
      hang: true,
      subagents: [{ threadId: 'thr_sub_active', turnId: 'turn_sub_99', keepRunning: true }],
    }),
    h.turn,
  );
  assert.equal(res.stopReason, 'cancelled');

  const rec = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    requests: { method: string; params: Record<string, unknown> }[];
  };
  const interrupt = rec.requests.find((r) => r.method === 'turn/interrupt');
  assert.ok(interrupt, 'expected turn/interrupt request');
  assert.equal(interrupt.params['threadId'], 'thr_test_1');
  assert.equal(interrupt.params['turnId'], 'turn_1');
});
