import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event, Task, TaskDraft, TaskStep, TaskTurn } from '@quokka/protocol';
import {
  applyTaskDraftUpdate,
  buildTaskSessionStream,
  createTask,
  createTaskDraftStore,
  createWatcher,
  filterToolSteps,
  inferTaskStepCategory,
  instructTask,
  type EventSourceLike,
  type WatchOptions,
} from '../src/index.ts';

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: 'Single-session test task',
    goal: 'Inspect the parser and fix edge cases',
    status: 'running',
    runtime: 'codex',
    createdAt: '2026-12-07T08:00:00.000Z',
    updatedAt: '2026-12-07T08:01:00.000Z',
    ...overrides,
  };
}

test('TaskDraftStore accumulates deltas, isolates per-task subscribers, and clears on done', () => {
  const store = createTaskDraftStore();
  let t1Count = 0;
  let t2Count = 0;
  const off1 = store.subscribeTask('t1', () => t1Count++);
  const off2 = store.subscribeTask('t2', () => t2Count++);

  store.apply({
    taskId: 't1',
    turn: 1,
    itemId: 'msg-1',
    kind: 'text',
    text: 'Hello',
  });
  assert.equal(t1Count, 1);
  assert.equal(t2Count, 0);
  assert.equal(store.getTaskSnapshot('t1')['msg-1']?.text, 'Hello');

  store.apply({
    taskId: 't1',
    turn: 1,
    itemId: 'msg-1',
    kind: 'text',
    text: '',
    delta: ' world',
  });
  assert.equal(t1Count, 2);
  assert.equal(t2Count, 0);
  assert.equal(store.getTaskSnapshot('t1')['msg-1']?.text, 'Hello world');

  store.apply({
    taskId: 't1',
    turn: 1,
    itemId: 'msg-1',
    kind: 'text',
    text: '',
    done: true,
  });
  assert.equal(t1Count, 3);
  assert.equal(store.getTaskSnapshot('t1')['msg-1'], undefined);

  const decoded = applyTaskDraftUpdate(undefined, {
    taskId: 't2',
    turn: 1,
    itemId: 'th-1',
    kind: 'thought',
    text: 'Checking files',
  });
  assert.equal(decoded.text, 'Checking files');

  off1();
  off2();
});

test('buildTaskSessionStream interleaves thought, text, grouped exploratory tools, and standalone high-signal steps', () => {
  const task = makeTask('t-stream', { status: 'running', turnCount: 1 });
  const turns: TaskTurn[] = [{ num: 1, at: '2026-12-07T08:00:00.000Z', prompt: task.goal }];
  const steps: TaskStep[] = [
    {
      id: 1,
      taskId: task.id,
      at: '2026-12-07T08:00:02.000Z',
      kind: 'thought',
      title: '思考过程',
      detail: 'Let me inspect parser.ts and lexer.ts first.',
      status: 'done',
      turn: 1,
    },
    {
      id: 2,
      taskId: task.id,
      at: '2026-12-07T08:00:03.000Z',
      kind: 'text',
      title: '说明',
      detail: '先排查 parser 和 lexer 的边界条件。',
      status: 'done',
      turn: 1,
    },
    {
      id: 3,
      taskId: task.id,
      at: '2026-12-07T08:00:04.000Z',
      kind: 'tool',
      category: 'read',
      title: '读取 · src/parser.ts',
      status: 'done',
      turn: 1,
    },
    {
      id: 4,
      taskId: task.id,
      at: '2026-12-07T08:00:05.000Z',
      kind: 'tool',
      category: 'search',
      title: '搜索 · parseDate',
      status: 'done',
      turn: 1,
    },
    {
      id: 5,
      taskId: task.id,
      at: '2026-12-07T08:00:06.000Z',
      kind: 'tool',
      category: 'edit',
      title: '修改 · src/parser.ts',
      status: 'done',
      turn: 1,
    },
    {
      id: 6,
      taskId: task.id,
      at: '2026-12-07T08:00:07.000Z',
      kind: 'tool',
      category: 'command',
      title: '运行 · pnpm test',
      status: 'running',
      turn: 1,
    },
  ];

  // filterToolSteps excludes thought & text records so Today's mini-timeline stays clean.
  assert.deepEqual(
    filterToolSteps(steps).map((s) => s.id),
    [3, 4, 5, 6],
  );
  assert.equal(inferTaskStepCategory({ kind: 'tool', title: '读取 · README.md' }), 'read');

  const drafts: Record<string, TaskDraft> = {
    'cmd-6': {
      taskId: task.id,
      turn: 1,
      itemId: 'cmd-6',
      kind: 'tool_output',
      text: 'ok 12 tests',
    },
    'msg-live': {
      taskId: task.id,
      turn: 1,
      itemId: 'msg-live',
      kind: 'text',
      text: '测试正在通过，马上总结结果',
    },
  };

  const stream = buildTaskSessionStream({ task, turns, steps, drafts });
  assert.equal(stream.hasStreamingDraft, true);
  assert.equal(stream.turns.length, 1);
  const blocks = stream.turns[0]!.blocks;
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['thought', 'text', 'tool-group', 'tool-step', 'tool-step', 'text'],
  );
  const group = blocks[2]!;
  assert.equal(group.kind, 'tool-group');
  assert.deepEqual(
    group.steps.map((s) => s.id),
    [3, 4],
  );
  const cmdBlock = blocks[4]!;
  assert.equal(cmdBlock.kind, 'tool-step');
  assert.equal(cmdBlock.liveOutput, 'ok 12 tests');
  const liveText = blocks[5]!;
  assert.equal(liveText.kind, 'text');
  assert.equal(liveText.streaming, true);
});

test('buildTaskSessionStream falls back to turn.reply for legacy tasks without text steps', () => {
  const task = makeTask('t-legacy', { status: 'done', summary: 'Legacy summary text.' });
  const stream = buildTaskSessionStream({
    task,
    turns: [
      {
        num: 1,
        at: '2026-12-07T08:00:00.000Z',
        prompt: task.goal,
        reply: 'Legacy summary text.',
      },
    ],
    steps: [
      {
        id: 1,
        taskId: task.id,
        at: '2026-12-07T08:00:05.000Z',
        kind: 'tool',
        title: '运行 · npm test',
        status: 'done',
      },
    ],
  });
  const blocks = stream.turns[0]!.blocks;
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['tool-step', 'text'],
  );
  assert.equal(blocks[1]!.kind === 'text' && blocks[1]!.fromReplyFallback, true);
});

test('createTask and instructTask send direct launcher and per-turn model/thinking payloads', async () => {
  const calls: { url: string; method?: string; body?: unknown }[] = [];
  const fakeFetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      ...(init?.method ? { method: init.method } : {}),
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
    });
    return new Response(JSON.stringify(makeTask('t-new')), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  };

  const created = await createTask(
    {
      title: 'Fix bug',
      goal: 'Fix bug in parser',
      mandate: 'readonly-inspect',
      repository: 'org/repo',
      runtime: 'codex',
      model: 'gpt-5.4',
      thinking: 'high',
    },
    { base: '/api', fetch: fakeFetch },
  );
  assert.equal(created.ok, true);
  assert.equal(calls[0]?.url, '/api/tasks');
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(calls[0]?.body, {
    title: 'Fix bug',
    goal: 'Fix bug in parser',
    mandate: 'readonly-inspect',
    repository: 'org/repo',
    runtime: 'codex',
    model: 'gpt-5.4',
    thinking: 'high',
  });

  const instructed = await instructTask('t-new', 'Now add tests', {
    base: '/api',
    fetch: fakeFetch,
    mode: 'interrupt',
    model: 'gpt-5.4-mini',
    thinking: 'medium',
  });
  assert.equal(instructed.ok, true);
  assert.equal(calls[1]?.url, '/api/tasks/t-new/instruct');
  assert.deepEqual(calls[1]?.body, {
    text: 'Now add tests',
    mode: 'interrupt',
    model: 'gpt-5.4-mini',
    thinking: 'medium',
  });
});

test('createWatcher decodes task.draft SSE events and resets on terminal task.updated', async () => {
  const listeners = new Map<string, (ev: { data: string }) => void>();
  let activeStream: EventSourceLike | undefined;
  class FakeEventSource implements EventSourceLike {
    readonly readyState = 1;
    onopen: ((this: never, ev: unknown) => unknown) | null = null;
    onmessage: ((this: never, ev: { data: string }) => unknown) | null = null;
    onerror: ((this: never, ev: unknown) => unknown) | null = null;
    constructor(_url: string) {
      activeStream = this;
      queueMicrotask(() => {
        this.onopen?.call(undefined as never, {});
      });
    }
    addEventListener(type: string, listener: (ev: { data: string }) => void) {
      listeners.set(type, listener);
    }
    close() {}
  }

  const fakeFetch: NonNullable<WatchOptions['fetch']> = async (url) => {
    const body = url.endsWith('/assistant')
      ? { messages: [], replying: false }
      : url.endsWith('/settings')
        ? {
            assistant: {},
            approvalMode: 'ask',
            workers: { runtime: 'codex', runtimes: [] },
            cleanup: {},
            grants: [],
            devices: { paired: [], connectors: [] },
            plugins: [],
          }
        : [];
    return {
      ok: true,
      status: 200,
      headers: { get: (n) => (n === 'Event-Seq' ? '1' : null) },
      json: async () => body,
    };
  };

  const drafts: TaskDraft[] = [];
  const resets: (string | undefined)[] = [];
  const watcher = createWatcher({
    base: '/api',
    fetch: fakeFetch,
    EventSource: FakeEventSource,
    draftDelta: true,
    onTaskDraftChange: (d) => drafts.push(d),
    onTaskDraftReset: (tid) => resets.push(tid),
    onChange: () => {},
  });

  await new Promise((r) => setTimeout(r, 25));
  const emitDraft = listeners.get('task.draft');
  assert.ok(emitDraft, 'watcher must subscribe to task.draft events');
  emitDraft({
    data: JSON.stringify({
      taskId: 't-live',
      turn: 1,
      itemId: 'i-1',
      kind: 'text',
      text: 'Part 1',
    }),
  });
  emitDraft({
    data: JSON.stringify({
      taskId: 't-live',
      turn: 1,
      itemId: 'i-1',
      kind: 'text',
      text: '',
      delta: ' + Part 2',
    }),
  });
  assert.equal(drafts.at(-1)?.text, 'Part 1 + Part 2');

  const doneEvent: Event = {
    seq: 2,
    at: '2026-12-07T08:05:00.000Z',
    data: { type: 'task.updated', task: makeTask('t-live', { status: 'done' }) },
  };
  activeStream?.onmessage?.call(undefined as never, { data: JSON.stringify(doneEvent) });
  assert.ok(resets.includes('t-live'));

  watcher.stop();
});
