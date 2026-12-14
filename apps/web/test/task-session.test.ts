import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { createTaskDraftStore, type NeedsYouState } from '@quokka/client-core';
import type { Approval, Task, TaskStep, TaskTurn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import { routeOf } from '../src/lib/router.ts';

type TaskModule = typeof import('../src/pages/task.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: 'Single-session UI task',
    goal: 'Check streaming timeline and bottom approvals',
    status: 'running',
    runtime: 'codex',
    model: 'gpt-5.4',
    thinking: 'medium',
    origin: { kind: 'assistant', label: '来自对话' },
    createdAt: '2026-12-07T08:00:00.000Z',
    updatedAt: '2026-12-07T08:01:00.000Z',
    ...overrides,
  };
}

function makeState(overrides: Partial<NeedsYouState> = {}): NeedsYouState {
  return {
    items: [],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: { messages: [], replying: false, draft: '', runtime: 'openai · gpt-5.4' },
    routines: [],
    settings: {
      assistant: { hasKey: false, providers: [], saved: [] },
      approvals: { mode: 'ask', autoAvailable: true, confirmFloor: [] },
      workers: {
        runtime: 'codex',
        runtimes: [{ name: 'codex', model: 'gpt-5.4', thinking: 'medium' }, { name: 'pi' }],
      },
      cleanup: {},
      mounts: [],
      projects: [],
      grants: [],
      devices: { paired: [], connectors: [] },
      plugins: [],
    } as unknown as NeedsYouState['settings'],
    connection: 'live',
    ...overrides,
  };
}

describe('Single-session task UI', () => {
  let taskMod: TaskModule;

  before(async () => {
    taskMod = await loadWebModule<TaskModule>('/src/pages/task.tsx');
  });

  test('router resolves /tasks/:id cleanly without a separate new-session route', () => {
    const rTask = routeOf('/tasks/abc-123');
    assert.equal(rTask.place, 'tasks');
    assert.equal(rTask.taskId, 'abc-123');
  });

  test('TaskPage mirrors Conversation tools/loading: hides all tool steps & thoughts in stream and exposes Execution Steps in Task Info', () => {
    const task = makeTask('t-single', {
      status: 'waiting',
      turnCount: 1,
      workspaceState: 'active',
    });
    const approval: Approval = {
      id: 'ap-bottom',
      taskId: task.id,
      runtime: 'codex',
      where: 'acme/web',
      effect: 'external-write',
      what: '推送分支 fix/session 到远端',
      why: '远端写入需要你确认',
      preview: 'git push -u origin fix/session',
      reversible: false,
      confirmFloor: true,
      answers: ['once', 'deny'],
      state: 'waiting',
      createdAt: '2026-12-07T08:02:00.000Z',
    };
    const turns: TaskTurn[] = [{ num: 1, at: task.createdAt, prompt: task.goal }];
    const steps: TaskStep[] = [
      {
        id: 1,
        taskId: task.id,
        at: '2026-12-07T08:00:05.000Z',
        kind: 'thought',
        title: '思考过程',
        detail: '先定位关键模块',
        status: 'done',
        turn: 1,
      },
      {
        id: 2,
        taskId: task.id,
        at: '2026-12-07T08:00:08.000Z',
        kind: 'text',
        title: '说明',
        detail: '我先查看相关文件并验证测试。',
        status: 'done',
        turn: 1,
      },
      {
        id: 3,
        taskId: task.id,
        at: '2026-12-07T08:00:10.000Z',
        kind: 'tool',
        category: 'read',
        title: '读取 · src/a.ts',
        status: 'done',
        turn: 1,
      },
      {
        id: 4,
        taskId: task.id,
        at: '2026-12-07T08:00:12.000Z',
        kind: 'tool',
        category: 'search',
        title: '搜索 · handleStream',
        status: 'done',
        turn: 1,
      },
      {
        id: 5,
        taskId: task.id,
        at: '2026-12-07T08:00:15.000Z',
        kind: 'tool',
        category: 'edit',
        title: '修改 · src/a.ts',
        status: 'done',
        turn: 1,
      },
    ];
    const draftStore = createTaskDraftStore();
    draftStore.apply({
      taskId: task.id,
      turn: 1,
      itemId: 'live-text-1',
      kind: 'text',
      text: '修改已完成，准备推送前请你确认。',
    });

    const html = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: task.id,
        state: makeState({ tasks: [task], approvals: { [approval.id]: approval } }),
        taskDraftStore: draftStore,
        initialTurns: turns,
        initialSteps: steps,
      }),
    );

    // Streamdown's animated streaming plugin may split characters across <span> nodes once loaded,
    // so check visible text order against text outside markup tags.
    let visible = '';
    let inTag = false;
    for (let i = 0; i < html.length; i++) {
      const ch = html[i]!;
      if (ch === '<') inTag = true;
      else if (ch === '>') inTag = false;
      else if (!inTag) visible += ch;
    }
    const goalIdx = visible.indexOf(task.goal);
    const textIdx = visible.indexOf('我先查看相关文件并验证测试。');
    const draftIdx = visible.indexOf('修改已完成，准备推送前请你确认。');
    const approvalIdx = visible.indexOf('推送分支 fix/session 到远端');

    assert.ok(goalIdx >= 0, 'Turn 1 user prompt renders');
    assert.ok(textIdx > goalIdx, 'interleaved text renders after Turn 1 user bubble');
    assert.equal(
      visible.includes(t('task.session.thoughtTitle')),
      false,
      'inline thought disclosures stay hidden in the calm main stream',
    );
    assert.equal(
      visible.includes('读取 · src/a.ts'),
      false,
      'routine tool steps stay hidden in the main stream',
    );
    assert.equal(
      visible.includes('搜索 · handleStream'),
      false,
      'routine tool steps stay hidden in the main stream',
    );
    assert.equal(
      visible.includes('修改 · src/a.ts'),
      false,
      'routine tool steps stay hidden in the main stream',
    );
    assert.ok(draftIdx > textIdx, 'live task.draft renders at tail of turn');
    assert.ok(
      approvalIdx > draftIdx,
      'pending approval card is anchored at bottom after live stream',
    );
    // Secondary Execution Steps inspector row stays available in Task Info.
    assert.ok(visible.includes(t('task.session.stepsLabel')));
    assert.ok(visible.includes(t('task.session.stepsCount', { count: 3 })));

    // Running task renders QuokkaEatingMark + calm phase label (no inline tool groups, even when
    // exploratory tool steps failed).
    const runningTask = makeTask('t-live', {
      status: 'running',
      startedAt: '2026-12-07T07:55:00.000Z',
    });
    const runningHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: runningTask.id,
        state: makeState({ tasks: [runningTask] }),
        initialTurns: [{ num: 1, at: runningTask.createdAt, prompt: runningTask.goal }],
        initialSteps: [
          {
            id: 9,
            taskId: runningTask.id,
            at: '2026-12-07T08:00:05.000Z',
            kind: 'tool',
            category: 'web',
            title: '运行 · MCP Tool web_fetch',
            status: 'failed',
            detail: '没能读取 example.invalid (HTTP 404)',
            turn: 1,
          },
          {
            id: 10,
            taskId: runningTask.id,
            at: '2026-12-07T08:00:10.000Z',
            kind: 'tool',
            category: 'read',
            title: '读取 · src/parser.ts',
            status: 'running',
            turn: 1,
          },
        ],
      }),
    );
    assert.ok(runningHtml.includes('qk-eating-head'), 'running task shows QuokkaEatingMark');
    assert.ok(
      runningHtml.includes(t('assistant.livePhase.searching')),
      'running read step maps to calm searching phase label',
    );
    assert.equal(runningHtml.includes('读取 · src/parser.ts'), false);
    assert.equal(runningHtml.includes('MCP Tool web_fetch'), false);
    assert.equal(runningHtml.includes('HTTP 404'), false);
    assert.ok(
      runningHtml.includes(t('task.session.stepsCountFailed', { count: 2, failed: 1 })),
      'failed step count stays inspectable via Task Info Execution Steps row',
    );

    // Composer does not include model/thinking picker or mandate footer.
    assert.equal(html.includes(t('task.session.modelPickerAria')), false);

    // Ended active workspace omits "保留中" and inline cleanup button.
    const doneTask = makeTask('t-done-active', {
      status: 'done',
      workspaceState: 'active',
      summary: '已完成。',
    });
    const doneHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: doneTask.id,
        state: makeState({ tasks: [doneTask] }),
        initialTurns: [
          { num: 1, at: doneTask.createdAt, prompt: doneTask.goal, reply: '已完成。' },
        ],
        initialSteps: [],
      }),
    );
    assert.equal(doneHtml.includes(t('task.p4.workspaceActive')), false);
    assert.equal(doneHtml.includes(t('task.p4.workspaceCleanShort')), false);
  });

  test('result cards stay under the answer they came with while a follow-up is at work', () => {
    const turns: TaskTurn[] = [
      {
        num: 1,
        at: '2026-12-07T08:00:00.000Z',
        finishedAt: '2026-12-07T08:01:00.000Z',
        prompt: 'FIRST-ASK',
        reply: 'FIRST-ANSWER',
      },
      { num: 2, at: '2026-12-07T08:05:00.000Z', prompt: 'SECOND-ASK' },
    ];
    const diff = {
      stat: ' src/parser.ts | 2 +-',
      patch:
        'diff --git a/src/parser.ts b/src/parser.ts\n--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1 +1 @@\n-a\n+b\n',
    };
    const cardLabel = `aria-label="${t('task.p4.changesTitle')}"`;
    const render = (task: Task, shown: TaskTurn[]) =>
      renderToStaticMarkup(
        createElement(taskMod.TaskPage, {
          id: task.id,
          state: makeState({ tasks: [task] }),
          initialTurns: shown,
          initialSteps: [],
          initialDiff: diff,
        }),
      );
    const inOrder = (html: string, parts: string[]) => {
      const at = parts.map((part) => html.lastIndexOf(part));
      assert.ok(!at.includes(-1), `all shown: ${parts.join(', ')}`);
      assert.deepEqual(
        at,
        [...at].sort((a, b) => a - b),
        parts.join(' < '),
      );
      assert.equal(html.split(cardLabel).length, 2, 'the card is shown once');
    };
    const base = { turnCount: 2, branch: 'quokka/fix', workspaceState: 'active' as const };

    inOrder(render(makeTask('t-follow', { ...base, status: 'running' }), turns), [
      'FIRST-ANSWER',
      cardLabel,
      'SECOND-ASK',
    ]);
    const answered = [
      turns[0]!,
      { ...turns[1]!, finishedAt: '2026-12-07T08:06:00.000Z', reply: 'SECOND-ANSWER' },
    ];
    inOrder(render(makeTask('t-follow', { ...base, status: 'done' }), answered), [
      'SECOND-ASK',
      'SECOND-ANSWER',
      cardLabel,
    ]);

    // The first agent's part folds once the next one starts; its result stays in view under it.
    const lineup = makeTask('t-lineup', {
      ...base,
      status: 'running',
      assignments: [
        { runtime: 'claude', title: '起草方案', instruction: 'FIRST-ASK', state: 'done' },
        { runtime: 'codex', title: '实现', instruction: 'SECOND-ASK', state: 'current' },
      ],
    });
    const folded = render(lineup, [
      { ...turns[0]!, runtime: 'claude', assignment: 0 },
      { ...turns[1]!, runtime: 'codex', assignment: 1 },
    ]);
    inOrder(folded, ['FIRST-ANSWER', cardLabel]);
    const between = folded.slice(folded.indexOf('FIRST-ANSWER'), folded.indexOf(cardLabel));
    assert.ok(between.includes('</section>'), 'the card is outside the part that folds');
    assert.ok(folded.indexOf(cardLabel) < folded.lastIndexOf('codex 实现'));
  });
});
