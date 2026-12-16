import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event, Task, TaskDraft, TaskStep, TaskTurn } from '@quokka/protocol';
import {
  applyTaskDraftUpdate,
  buildTaskSessionStream,
  createTask,
  createTaskDraftStore,
  createWatcher,
  filterProcessSteps,
  filterToolSteps,
  inferTaskStepCategory,
  instructTask,
  processStepPreview,
  resolveTaskLivePhase,
  resultCardsTurn,
  selectMainStreamBlocks,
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

test('buildTaskSessionStream interleaves thought, text, and unified collapsed tool groups', () => {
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
    ['thought', 'text', 'tool-group', 'text'],
  );
  const group = blocks[2]!;
  assert.equal(group.kind, 'tool-group');
  assert.deepEqual(
    group.steps.map((s) => s.id),
    [3, 4, 5, 6],
  );
  assert.equal(group.running, true);
  assert.equal(group.failedCount, 0);
  assert.equal(group.liveOutputs?.[6], 'ok 12 tests');
  const liveText = blocks[3]!;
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
    ['tool-group', 'text'],
  );
  assert.equal(blocks[1]!.kind === 'text' && blocks[1]!.fromReplyFallback, true);
});

test('resolveTaskLivePhase derives calm conversation-aligned phases from active task steps and drafts', () => {
  const baseTask = makeTask('t-phase', {
    status: 'running',
    currentStep: '正在读 sqlite-vec 的文档',
  });

  // Running read/search/web tool -> searching (查资料中).
  const reading = resolveTaskLivePhase({
    task: baseTask,
    steps: [
      {
        id: 1,
        taskId: baseTask.id,
        at: '2026-12-07T08:00:10.000Z',
        kind: 'tool',
        category: 'read',
        title: '读取 · src/app.ts',
        status: 'running',
        turn: 1,
      },
    ],
    turn: 1,
  });
  assert.equal(reading.kind, 'searching');
  assert.equal(reading.hasRunningTool, true);

  // Running edit/command/mcp tool -> working (处理中).
  const runningCmd = resolveTaskLivePhase({
    task: baseTask,
    steps: [
      {
        id: 2,
        taskId: baseTask.id,
        at: '2026-12-07T08:00:20.000Z',
        kind: 'tool',
        category: 'command',
        title: '运行 · pnpm test',
        status: 'running',
        turn: 1,
      },
    ],
    turn: 1,
  });
  assert.equal(runningCmd.kind, 'working');
  assert.equal(runningCmd.hasRunningTool, true);

  // Active thought draft with no running tool -> thinking (思考中).
  const thinking = resolveTaskLivePhase({
    task: baseTask,
    steps: [],
    drafts: {
      'th-1': { taskId: baseTask.id, turn: 1, itemId: 'th-1', kind: 'thought', text: '分析中' },
    },
    turn: 1,
  });
  assert.equal(thinking.kind, 'thinking');
  assert.equal(thinking.hasRunningTool, false);

  // Seeded/unloaded steps with reading currentStep -> searching.
  const seeded = resolveTaskLivePhase({ task: baseTask, steps: [], turn: 1 });
  assert.equal(seeded.kind, 'searching');
  assert.equal(seeded.hasRunningTool, false);

  // Queued task -> thinking.
  const queued = resolveTaskLivePhase({
    task: makeTask('t-q', { status: 'queued' }),
    steps: [],
    turn: 1,
  });
  assert.equal(queued.kind, 'thinking');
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

test('resultCardsTurn keeps the last result under its own turn until the newer turn has one', () => {
  const first: TaskTurn = {
    num: 1,
    at: '2026-12-07T08:00:00.000Z',
    finishedAt: '2026-12-07T08:01:00.000Z',
    prompt: 'one',
    reply: 'first answer',
  };
  const asked: TaskTurn = { num: 2, at: '2026-12-07T08:05:00.000Z', prompt: 'two' };
  const answered: TaskTurn = {
    ...asked,
    finishedAt: '2026-12-07T08:06:00.000Z',
    reply: 'second answer',
  };
  const place = (overrides: Partial<Task>, turns: TaskTurn[]) => {
    const task = makeTask('t-cards', overrides);
    return resultCardsTurn(task, buildTaskSessionStream({ task, turns, steps: undefined }).turns);
  };

  // The first turn has nothing above it to stay under.
  assert.equal(place({ status: 'running' }, [{ ...asked, num: 1 }]), undefined);
  assert.equal(place({ status: 'done' }, [first]), undefined);

  // A follow-up that is queued, at work or waiting for an approval has no result yet.
  for (const status of ['queued', 'running', 'waiting'] as const) {
    assert.equal(place({ status }, [first, asked]), 1, status);
  }
  // It was sent, but the page has not heard yet that the task is at work again.
  assert.equal(place({ status: 'done' }, [first, asked]), 1);

  // The new turn answered, even while the daemon still decides what comes next.
  const later = { updatedAt: '2026-12-07T08:06:00.000Z' };
  assert.equal(place({ status: 'running' }, [first, answered]), undefined);
  assert.equal(place({ status: 'done', ...later }, [first, answered]), undefined);
  // It ended without an answer.
  for (const status of ['stopped', 'failed'] as const) {
    assert.equal(place({ status, ...later }, [first, asked]), undefined, status);
  }
  const pendingNext: Partial<Task> = {
    status: 'waiting',
    closure: {
      stage: 'pending-next',
      headline: 'Pushed, no PR yet',
      nextActions: [],
      updatedAt: later.updatedAt,
    },
  };
  assert.equal(place({ ...pendingNext, ...later }, [first, answered]), undefined);
  // A third message goes under the second answer.
  assert.equal(
    place({ status: 'running' }, [
      first,
      answered,
      { num: 3, at: '2026-12-07T08:09:00.000Z', prompt: 'three' },
    ]),
    2,
  );
});

test('a follow-up just sent never shows an earlier answer as its own', () => {
  const task = makeTask('t-echo', { status: 'done', summary: 'second answer' });
  const turns: TaskTurn[] = [
    { num: 1, at: '2026-12-07T08:00:00.000Z', prompt: 'one', reply: 'first answer' },
    { num: 2, at: '2026-12-07T08:00:30.000Z', prompt: 'two', reply: 'second answer' },
    { num: 3, at: '2026-12-07T08:05:00.000Z', prompt: 'three' },
  ];
  const stream = buildTaskSessionStream({ task, turns, steps: undefined });
  assert.deepEqual(stream.turns[2]?.blocks, []);
  assert.equal(resultCardsTurn(task, stream.turns), 2);
});

test('selectMainStreamBlocks hides intermediate narration on settled turns while preserving active, approval-paused, and stopped/failed turns', () => {
  const steps: TaskStep[] = [
    {
      id: 1,
      taskId: 't-settle',
      at: '2026-12-07T08:00:01.000Z',
      kind: 'thought',
      title: '思考过程',
      detail: '先检查 parser.ts 的边界条件',
      status: 'done',
      turn: 1,
    },
    {
      id: 2,
      taskId: 't-settle',
      at: '2026-12-07T08:00:02.000Z',
      kind: 'text',
      title: '',
      detail: '我先读一下 `src/parser.ts` 看看问题出在哪里。',
      status: 'done',
      turn: 1,
    },
    {
      id: 3,
      taskId: 't-settle',
      at: '2026-12-07T08:00:03.000Z',
      kind: 'tool',
      category: 'read',
      title: '读取 · src/parser.ts',
      status: 'done',
      turn: 1,
    },
    {
      id: 4,
      taskId: 't-settle',
      at: '2026-12-07T08:00:04.000Z',
      kind: 'text',
      title: '',
      detail: '已修复空值处理，所有测试均已通过。',
      status: 'done',
      turn: 1,
    },
  ];
  const turns: TaskTurn[] = [
    {
      num: 1,
      at: '2026-12-07T08:00:00.000Z',
      prompt: '修复边界条件',
      reply: '已修复空值处理，所有测试均已通过。',
      finishedAt: '2026-12-07T08:00:05.000Z',
    },
  ];

  // Done task -> settled turn: main stream keeps only final conclusion; process steps include
  // thought, intermediate narration, and tool step chronologically (without final conclusion).
  const doneStream = buildTaskSessionStream({
    task: makeTask('t-settle', { status: 'done', summary: '已修复空值处理，所有测试均已通过。' }),
    turns,
    steps,
  });
  assert.equal(doneStream.turns[0]!.isSettled, true);
  const doneMain = selectMainStreamBlocks(doneStream.turns[0]!);
  assert.deepEqual(
    doneMain.blocks.map((b) => (b.kind === 'text' ? b.text : b.kind)),
    ['已修复空值处理，所有测试均已通过。'],
  );
  assert.equal(doneMain.conclusionId, 'step-4');
  assert.deepEqual(
    filterProcessSteps(steps, doneStream).map((s) => s.id),
    [1, 2, 3],
  );
  assert.equal(processStepPreview(steps[1]!), '我先读一下 src/parser.ts 看看问题出在哪里。');

  // Waiting in pending-next -> settled turn: also hides intermediate narration.
  const pendingNextStream = buildTaskSessionStream({
    task: makeTask('t-settle', {
      status: 'waiting',
      closure: {
        stage: 'pending-next',
        reasonLabel: '未提交',
        headline: '有未提交修改',
        nextActions: [],
        updatedAt: '2026-12-07T08:00:05.000Z',
      },
    }),
    turns,
    steps,
  });
  assert.equal(pendingNextStream.turns[0]!.isSettled, true);
  assert.equal(selectMainStreamBlocks(pendingNextStream.turns[0]!).blocks.length, 1);

  // Waiting mid-turn on an approval card (no closure, no finishedAt/reply) -> NOT settled.
  const approvalStream = buildTaskSessionStream({
    task: makeTask('t-settle', { status: 'waiting' }),
    turns: [{ num: 1, at: '2026-12-07T08:00:00.000Z', prompt: '修复边界条件' }],
    steps: steps.slice(0, 3),
  });
  assert.equal(approvalStream.turns[0]!.isSettled, false);
  assert.deepEqual(
    selectMainStreamBlocks(approvalStream.turns[0]!).blocks.map((b) =>
      b.kind === 'text' ? b.text : b.kind,
    ),
    ['我先读一下 `src/parser.ts` 看看问题出在哪里。'],
  );
  assert.deepEqual(
    filterProcessSteps(steps.slice(0, 3), approvalStream).map((s) => s.id),
    [1, 2, 3],
  );

  // Stopped / failed turn -> NOT settled: preserves partial narration so findings aren't lost.
  const stoppedStream = buildTaskSessionStream({
    task: makeTask('t-settle', { status: 'stopped' }),
    turns: [{ ...turns[0]!, stopped: true }],
    steps,
  });
  assert.equal(stoppedStream.turns[0]!.isSettled, false);
  assert.equal(selectMainStreamBlocks(stoppedStream.turns[0]!).blocks.length, 2);

  const failedStream = buildTaskSessionStream({
    task: makeTask('t-settle', { status: 'failed' }),
    turns,
    steps,
  });
  assert.equal(failedStream.turns[0]!.isSettled, false);
  assert.equal(selectMainStreamBlocks(failedStream.turns[0]!).blocks.length, 2);

  // Multi-turn: settled Turn 1 hides narration while active Turn 2 keeps live narration.
  const multiSteps: TaskStep[] = [
    ...steps,
    {
      id: 5,
      taskId: 't-settle',
      at: '2026-12-07T08:01:01.000Z',
      kind: 'text',
      title: '',
      detail: '第二轮正在运行回归测试。',
      status: 'done',
      turn: 2,
    },
    {
      id: 6,
      taskId: 't-settle',
      at: '2026-12-07T08:01:02.000Z',
      kind: 'tool',
      category: 'command',
      title: '运行 · pnpm test',
      status: 'running',
      turn: 2,
    },
  ];
  const multiStream = buildTaskSessionStream({
    task: makeTask('t-settle', { status: 'running', turnCount: 2 }),
    turns: [turns[0]!, { num: 2, at: '2026-12-07T08:01:00.000Z', prompt: '顺便跑一下回归测试' }],
    steps: multiSteps,
  });
  assert.equal(multiStream.turns[0]!.isSettled, true);
  assert.equal(multiStream.turns[1]!.isSettled, false);
  assert.equal(selectMainStreamBlocks(multiStream.turns[0]!).blocks.length, 1);
  assert.equal(selectMainStreamBlocks(multiStream.turns[1]!).blocks.length, 1);
  assert.deepEqual(
    filterProcessSteps(multiSteps, multiStream).map((s) => s.id),
    [1, 2, 3, 5, 6],
  );
});
