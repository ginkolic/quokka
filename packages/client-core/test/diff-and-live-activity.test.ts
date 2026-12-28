import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Task, TaskStep, TaskTurn } from '@quokka/protocol';
import {
  buildSplitDiffRows,
  buildTaskSessionStream,
  deriveLiveTurnActivity,
  disambiguateFilePaths,
  parseDiffLines,
  submitProposalDecision,
  tokenizeCodeLine,
} from '../src/index.ts';

describe('disambiguateFilePaths', () => {
  test('keeps unique basenames short and expands colliding basenames to shortest unique suffix', () => {
    const out = disambiguateFilePaths([
      'apps/web/src/index.ts',
      'apps/mobile/src/index.ts',
      'README.md',
      'packages/a/utils/helpers.ts',
      'packages/b/utils/helpers.ts',
    ]);
    assert.deepEqual(out, [
      'web/src/index.ts',
      'mobile/src/index.ts',
      'README.md',
      'a/utils/helpers.ts',
      'b/utils/helpers.ts',
    ]);
  });

  test('normalizes backslashes and terminates cleanly on identical duplicate paths', () => {
    const out = disambiguateFilePaths(['src\\a\\index.ts', 'src/b/index.ts', 'src/a/index.ts']);
    assert.deepEqual(out, ['a/index.ts', 'b/index.ts', 'a/index.ts']);
  });
});

describe('buildSplitDiffRows', () => {
  test('pairs adjacent remove/add runs opposite each other and keeps context/hunk aligned', () => {
    const parsed = parseDiffLines([
      '@@ -1,4 +1,5 @@',
      ' const a = 1;',
      '-const b = 2;',
      '-const c = 3;',
      '+const b = 20;',
      ' const d = 4;',
      '+const e = 5;',
    ]);
    const rows = buildSplitDiffRows(parsed);
    assert.equal(rows.length, 6);
    assert.equal(rows[0]!.kind, 'hunk');

    assert.equal(rows[1]!.kind, 'pair');
    if (rows[1]!.kind === 'pair') {
      assert.equal(rows[1]!.left?.oldNum, 1);
      assert.equal(rows[1]!.right?.newNum, 1);
    }

    // First remove paired with first add
    assert.equal(rows[2]!.kind, 'pair');
    if (rows[2]!.kind === 'pair') {
      assert.equal(rows[2]!.left?.kind, 'remove');
      assert.equal(rows[2]!.right?.kind, 'add');
    }

    // Second remove has no right counterpart
    assert.equal(rows[3]!.kind, 'pair');
    if (rows[3]!.kind === 'pair') {
      assert.equal(rows[3]!.left?.kind, 'remove');
      assert.equal(rows[3]!.right, undefined);
    }

    // Context line on both sides
    assert.equal(rows[4]!.kind, 'pair');
    if (rows[4]!.kind === 'pair') {
      assert.equal(rows[4]!.left?.kind, 'context');
      assert.equal(rows[4]!.right?.kind, 'context');
    }

    // Standalone add has no left counterpart
    assert.equal(rows[5]!.kind, 'pair');
    if (rows[5]!.kind === 'pair') {
      assert.equal(rows[5]!.left, undefined);
      assert.equal(rows[5]!.right?.kind, 'add');
    }
  });
});

describe('tokenizeCodeLine', () => {
  test('tokenizes TypeScript keywords, types, strings, numbers, and comments', () => {
    const tokens = tokenizeCodeLine(
      'export const count: TaskState = 42; // "not a string"',
      'src/app.ts',
    );
    assert.ok(tokens.some((tok) => tok.kind === 'keyword' && tok.text === 'export'));
    assert.ok(tokens.some((tok) => tok.kind === 'keyword' && tok.text === 'const'));
    assert.ok(tokens.some((tok) => tok.kind === 'type' && tok.text === 'TaskState'));
    assert.ok(tokens.some((tok) => tok.kind === 'number' && tok.text === '42'));
    assert.ok(tokens.some((tok) => tok.kind === 'comment' && tok.text.includes('not a string')));
  });

  test('tokenizes Python strings and # comments and leaves prose markdown plain', () => {
    const py = tokenizeCodeLine('def greet(name="world"): # say hi', 'script.py');
    assert.ok(py.some((tok) => tok.kind === 'keyword' && tok.text === 'def'));
    assert.ok(py.some((tok) => tok.kind === 'string' && tok.text === '"world"'));
    assert.ok(py.some((tok) => tok.kind === 'comment' && tok.text === '# say hi'));

    const md = tokenizeCodeLine('const notCode = 123;', 'README.md');
    assert.deepEqual(md, [{ text: 'const notCode = 123;', kind: 'plain' }]);
  });
});

describe('deriveLiveTurnActivity', () => {
  const baseTask: Task = {
    id: 'task-live-1',
    title: 'Fix parser',
    goal: 'Fix parser edge case',
    status: 'running',
    runtime: 'claude',
    createdAt: '2026-12-27T10:00:00Z',
    updatedAt: '2026-12-27T10:01:00Z',
  };

  const baseTurn: TaskTurn = {
    num: 1,
    at: '2026-12-27T10:00:00Z',
    prompt: 'Fix parser edge case',
  };

  test('extracts thought, running step, recent steps, and trimmed live output tail for in-flight turns', () => {
    const steps: TaskStep[] = [
      {
        id: 1,
        taskId: baseTask.id,
        turn: 1,
        kind: 'thought',
        title: '思考',
        detail: 'Checking lexer edge cases before running tests.',
        status: 'done',
        at: '2026-12-27T10:00:10Z',
      },
      {
        id: 2,
        taskId: baseTask.id,
        turn: 1,
        kind: 'tool',
        title: '读取 src/lexer.ts',
        status: 'done',
        at: '2026-12-27T10:00:20Z',
      },
      {
        id: 3,
        taskId: baseTask.id,
        turn: 1,
        kind: 'tool',
        title: '运行 pnpm test',
        status: 'running',
        at: '2026-12-27T10:00:30Z',
      },
    ];
    const stream = buildTaskSessionStream({
      task: baseTask,
      turns: [baseTurn],
      steps,
      drafts: {
        'tool_output:1': {
          taskId: baseTask.id,
          itemId: 'tool_output:1',
          kind: 'tool_output',
          turn: 1,
          text: Array.from({ length: 10 }, (_, idx) => `line ${idx + 1}`).join('\n'),
          done: false,
        },
      },
    });
    const activity = deriveLiveTurnActivity(stream.turns[0]!);
    assert.ok(activity);
    assert.equal(activity.thought, 'Checking lexer edge cases before running tests.');
    assert.equal(activity.totalSteps, 2);
    assert.equal(activity.completedSteps, 1);
    assert.equal(activity.runningStep?.title, '运行 pnpm test');
    assert.ok(activity.runningStep?.outputTail?.startsWith('…\n'));
    assert.ok(activity.runningStep?.outputTail?.includes('line 10'));
    assert.ok(!activity.runningStep?.outputTail?.includes('line 1\n'));
  });

  test('returns undefined once a turn settles cleanly', () => {
    const doneTask: Task = { ...baseTask, status: 'done', summary: 'Fixed it.' };
    const doneTurn: TaskTurn = {
      ...baseTurn,
      reply: 'Fixed it.',
      finishedAt: '2026-12-27T10:02:00Z',
    };
    const steps: TaskStep[] = [
      {
        id: 1,
        taskId: doneTask.id,
        turn: 1,
        kind: 'tool',
        title: '运行 pnpm test',
        status: 'done',
        at: '2026-12-27T10:01:00Z',
      },
    ];
    const stream = buildTaskSessionStream({
      task: doneTask,
      turns: [doneTurn],
      steps,
    });
    assert.equal(deriveLiveTurnActivity(stream.turns[0]!), undefined);
  });
});

describe('submitProposalDecision runtime override', () => {
  test('forwards selected runtime in POST /api/approvals/:id/decision body on once', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fakeFetch: typeof fetch = (async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'apr-1',
          taskId: 'assistant',
          tool: 'assistant.start_task',
          what: '开任务',
          where: '工作区',
          preview: 'goal',
          why: '需要确认',
          reversible: true,
          confirmFloor: false,
          state: 'approved',
          answer: 'once',
          createdAt: '2026-12-27T10:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await submitProposalDecision(
      'apr-1',
      { answer: 'once', runtime: 'codex' },
      { fetch: fakeFetch, base: 'http://127.0.0.1:4747/api' },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(sentBody, { answer: 'once', runtime: 'codex' });
  });
});
