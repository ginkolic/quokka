import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  claudeRuntime,
  listClaudeModels,
  resolveClaudeMode,
  runClaudeTurn,
} from '../src/tasks/claude-worker.ts';
import {
  SessionResumeError,
  type WorkerAction,
  type WorkerStep,
  type WorkerStreamDelta,
  type WorkerTurn,
  type WorkerUsageSample,
  type WorkspaceAuditEntry,
} from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

const script = fileURLToPath(new URL('./fixtures/fake-claude-cli.ts', import.meta.url));

const cli = (scenario: Record<string, unknown>) => ({
  command: process.execPath,
  args: [script],
  env: { ...process.env, CLAUDECODE: '1', FAKE_CLAUDE_SCENARIO: JSON.stringify(scenario) },
  available: () => true,
});

/** Run one scripted turn and collect everything the worker reported. */
function setup(t: TestContext, scenario: Record<string, unknown>) {
  const cwd = tempDir(t);
  const recordFile = join(cwd, 'record.json');
  const seen = {
    asked: [] as WorkerAction[],
    settled: [] as string[],
    steps: [] as WorkerStep[],
    deltas: [] as WorkerStreamDelta[],
    audits: [] as WorkspaceAuditEntry[],
    usage: [] as WorkerUsageSample[],
    sessions: [] as string[],
    states: [] as string[],
  };
  const run = (allow = true, overrides: Partial<WorkerTurn> = {}) =>
    runClaudeTurn(cli({ recordFile, ...scenario }), {
      taskId: 't1',
      cwd,
      branch: 'quokka/t1',
      prompt: 'Full prompt',
      signal: new AbortController().signal,
      ask: async (action) => {
        seen.asked.push(action);
        return allow ? { settle: (outcome) => void seen.settled.push(outcome) } : undefined;
      },
      step: (step) => seen.steps.push(step),
      onDelta: (delta) => seen.deltas.push(delta),
      onUsage: (sample) => seen.usage.push(sample),
      onSessionId: (id) => seen.sessions.push(id),
      onSessionState: (state) => seen.states.push(state),
      recordWorkspaceAudit: (entry) => seen.audits.push(entry),
      ...overrides,
    });
  const sent = () =>
    JSON.parse(readFileSync(recordFile, 'utf8')) as {
      args: string[];
      received: Record<string, any>[];
      token?: string;
      nested?: string;
    };
  const option = (name: string) => {
    const { args } = sent();
    return args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  };
  return { cwd, run, seen, sent, option };
}

test('a turn loads only the user’s own settings, asks on cards and answers once', async (t) => {
  const command = 'pnpm test\n# every line shows on the card';
  const { run, seen, sent, option } = setup(t, {
    thinking: 'Look first.',
    reply: 'Fixed.',
    calls: [{ id: 'c1', name: 'Bash', input: { command }, ask: true }],
  });
  const result = await run(true, { model: 'opus', thinking: 'high' });

  assert.deepEqual(result, { stopReason: 'end_turn', text: 'Fixed.' });
  // A repository's own .claude/settings.json can hold hooks that run without asking.
  assert.equal(option('--setting-sources'), 'user');
  assert.equal(option('--permission-prompt-tool'), 'stdio');
  assert.equal(option('--permission-mode'), 'acceptEdits');
  assert.equal(option('--model'), 'opus');
  assert.equal(option('--effort'), 'high');
  assert.equal(option('--resume'), undefined);
  assert.equal(sent().nested, undefined);

  assert.equal(seen.asked.length, 1);
  assert.equal(seen.asked[0]!.tool, 'claude.execute');
  assert.equal(seen.asked[0]!.effect, 'external-write');
  assert.equal(seen.asked[0]!.preview, command);
  assert.equal(seen.asked[0]!.nativeApproval, true);
  assert.deepEqual(seen.settled, ['done']);
  const answer = sent().received.find((m) => m['type'] === 'control_response')!;
  // Exactly the input that was shown, and none of the suggested standing rules.
  assert.deepEqual(answer['response'].response, { behavior: 'allow', updatedInput: { command } });

  assert.deepEqual(seen.audits, []); // The gate already recorded it.
  assert.deepEqual(seen.sessions, ['session-1']);
  assert.deepEqual(seen.states, ['fresh']);
  assert.equal(seen.steps.find((s) => s.kind === 'thought')?.detail, 'Look first.');
  assert.deepEqual(
    seen.steps.filter((s) => s.id === 'c1').map((s) => s.status),
    ['running', 'done'],
  );
  // The finished text replaces the draft that streamed it, and a subagent's words are left out.
  const texts = seen.steps.filter((s) => s.kind === 'text');
  assert.deepEqual(
    texts.map((s) => s.detail),
    ['Fixed.'],
  );
  assert.equal(seen.deltas[0]!.itemId, texts[0]!.id);
});

test('a refused action is denied, fails its step and is not recorded as done', async (t) => {
  const { run, seen, sent } = setup(t, {
    calls: [{ id: 'c1', name: 'Write', input: { file_path: '/etc/x', content: 'a' }, ask: true }],
  });
  await run(false);
  assert.equal(seen.asked[0]!.boundary, 'outside');
  assert.equal(seen.asked[0]!.preview, '/etc/x\n+ a');
  const answer = sent().received.find((m) => m['type'] === 'control_response')!;
  assert.equal(answer['response'].response.behavior, 'deny');
  assert.equal(seen.steps.findLast((s) => s.id === 'c1')?.status, 'failed');
  assert.deepEqual(seen.audits, []);
  assert.deepEqual(seen.settled, []);
});

test('what ran without a card is recorded; reads and Quokka’s own tools are not recorded twice', async (t) => {
  const context = setup(t, {});
  const { cwd } = context;
  const { run, seen, sent, option } = setup(t, {
    calls: [
      { id: 'c1', name: 'Bash', input: { command: 'make' }, output: 'no rule', failed: true },
      { id: 'c2', name: 'Read', input: { file_path: join(cwd, 'a.ts') } },
      { id: 'c3', name: 'mcp__quokka__web_search', input: {} },
      { id: 'c4', name: 'mcp__linear__create', input: {} },
    ],
  });
  await run(true, {
    mcpGateway: { name: 'quokka', url: 'http://127.0.0.1:1/mcp', token: 'secret', tools: [] },
  });
  assert.deepEqual(
    seen.audits.map((a) => [a.tool, a.effect, a.outcome]),
    [
      ['claude.execute', 'external-write', 'failed'], // No sandbox, so it could reach anything.
      ['claude.mcp', 'external-write', 'done'],
    ],
  );
  // The token travels in the environment, never in the arguments other processes can list.
  assert.equal(sent().token, 'secret');
  assert.ok(!sent().args.join(' ').includes('secret'));
  assert.equal(option('--allowedTools'), 'mcp__quokka');
});

test('edits inside the workspace are recorded as workspace writes by their short path', async (t) => {
  const scenario: Record<string, unknown> = {};
  const { cwd, run, seen } = setup(t, scenario);
  scenario['calls'] = [
    { id: 'c1', name: 'Edit', input: { file_path: join(cwd, 'src/a.ts'), new_string: 'x' } },
  ];
  await run();
  assert.equal(seen.audits[0]!.effect, 'local-write');
  assert.equal(seen.audits[0]!.reasonCode, 'auto_allowed_workspace');
  assert.match(seen.steps.find((s) => s.id === 'c1')!.title, /· src\/a\.ts$/);
});

test('a follow-up resumes the session with only the new words, and a lost session says so', async (t) => {
  const followUp = { sessionId: 'session-9', followUpPrompt: 'Also add a test' };
  const kept = setup(t, {});
  await kept.run(true, followUp);
  assert.equal(kept.option('--resume'), 'session-9');
  const user = kept.sent().received.find((m) => m['type'] === 'user')!;
  assert.deepEqual(user['message'].content, [{ type: 'text', text: 'Also add a test' }]);
  assert.deepEqual(kept.seen.states, ['resumed']);

  const lost = setup(t, { resumeMissing: true });
  await assert.rejects(lost.run(true, followUp), SessionResumeError);
});

test('usage counts this turn only, per model, not the whole resumed session', async (t) => {
  const { run, seen } = setup(t, {
    result: {
      modelUsage: { 'claude-a': { inputTokens: 999, outputTokens: 999 } },
      model_usage_since_last_result: {
        'claude-a': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 4 },
        'claude-b': { inputTokens: 1, outputTokens: 1 },
      },
    },
  });
  await run();
  assert.deepEqual(
    seen.usage.map((u) => [u.model, u.input, u.output, u.cacheRead]),
    [
      ['claude-a', 10, 2, 4],
      ['claude-b', 1, 1, 0],
    ],
  );
});

test('being signed out, limits, crashes and an unsupported mode are told apart', async (t) => {
  const failed = { is_error: true };
  await assert.rejects(
    setup(t, { error: 'authentication_failed', result: failed }).run(),
    /claude auth login/,
  );
  await assert.rejects(
    setup(t, { error: 'rate_limit', reply: 'resets 3pm', result: failed }).run(),
    /resets 3pm/,
  );
  await assert.rejects(setup(t, { crash: true }).run(), /3.*boom/);
  const other = setup(t, { mode: 'default' });
  await other.run(true, { workerApprovalMode: 'auto' });
  assert.equal(other.seen.audits[0]!.tool, 'claude.mode_degraded');
  assert.equal(resolveClaudeMode('dontAsk'), 'acceptEdits');
});

test('stopping a turn interrupts it and ends as cancelled', async (t) => {
  const stop = new AbortController();
  const { run, sent } = setup(t, { busy: true });
  await assert.doesNotReject(async () => {
    const turn = run(true, {
      signal: stop.signal,
      onSessionId: () => setTimeout(() => stop.abort(), 20),
    });
    assert.equal((await turn).stopReason, 'cancelled');
  });
  assert.ok(sent().received.some((m) => m['request']?.subtype === 'interrupt'));
});

test('the model list leaves out the "default" alias and marks the model it stands for', async () => {
  const catalog = await listClaudeModels(
    cli({
      models: [
        { value: 'default', resolvedModel: 'claude-opus', displayName: 'Default' },
        {
          value: 'opus',
          resolvedModel: 'claude-opus',
          displayName: 'Opus',
          supportedEffortLevels: ['low', 'high'],
        },
        { value: 'haiku', resolvedModel: 'claude-haiku', displayName: 'Haiku' },
      ],
    }),
  );
  assert.equal(catalog.currentModel, 'opus');
  assert.deepEqual(
    catalog.models.map((m) => [m.id, m.thinking]),
    [
      ['opus', ['low', 'high']],
      ['haiku', []],
    ],
  );
  assert.match(claudeRuntime({ available: () => false }).unavailable!()!, /claude/);
});

test('subagent errors and stray subagent or foreign-session result events do not hijack the main turn', async (t) => {
  const { run } = setup(t, {
    reply: 'Main Claude answer.',
    subagentError: 'rate_limit',
    straySubagentResults: true,
  });
  assert.deepEqual(await run(), { stopReason: 'end_turn', text: 'Main Claude answer.' });

  // A subagent's `rate_limit` error must not reclassify an unrelated main error as a rate limit.
  const failed = setup(t, {
    reply: 'generic failure',
    subagentError: 'rate_limit',
    result: { is_error: true, subtype: 'error_during_execution', errors: ['generic failure'] },
  });
  await assert.rejects(failed.run(), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /generic failure/);
    assert.equal(err.name, 'Error');
    return true;
  });
});
