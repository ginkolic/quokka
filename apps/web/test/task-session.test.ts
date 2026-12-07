import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTaskDraftStore, type NeedsYouState } from '@quokka/client-core';
import type { Approval, Task, TaskStep, TaskTurn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { NEW_TASK_PATH, routeOf } from '../src/lib/router.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

type TaskModule = typeof import('../src/pages/task.tsx');
type NewSessionModule = typeof import('../src/components/task-new-session.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: 'Single-session UI task',
    goal: 'Check streaming timeline and bottom approvals',
    status: 'running',
    runtime: 'codex',
    model: 'gpt-5.4',
    thinking: 'medium',
    origin: { kind: 'manual', label: '直接新建' },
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
      mounts: [
        {
          alias: 'quokka-local',
          path: '/repo/quokka',
          mode: 'git-worktree',
          available: true,
          createdAt: '2026-12-01T00:00:00Z',
        },
      ],
      projects: [
        {
          id: 'p-1',
          name: 'Platform',
          repositories: [{ name: 'api', source: 'github', repository: 'org/api' }],
        },
      ],
      grants: [],
      devices: { paired: [], connectors: [] },
      plugins: [],
    } as unknown as NeedsYouState['settings'],
    connection: 'live',
    ...overrides,
  };
}

describe('Single-session task UI and direct launcher', () => {
  let vite: ViteDevServer;
  let taskMod: TaskModule;
  let newSessionMod: NewSessionModule;

  before(async () => {
    vite = await createServer({
      root: webRoot,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
    taskMod = (await vite.ssrLoadModule('/src/pages/task.tsx')) as TaskModule;
    newSessionMod = (await vite.ssrLoadModule(
      '/src/components/task-new-session.tsx',
    )) as NewSessionModule;
  });

  after(async () => {
    await vite?.close();
  });

  test('router resolves /tasks/new distinctly from /tasks/:id', () => {
    const rNew = routeOf(NEW_TASK_PATH, 'tasks');
    assert.equal(rNew.place, 'tasks');
    assert.equal(rNew.newTask, true);
    assert.equal(rNew.taskId, undefined);

    const rTask = routeOf('/tasks/abc-123');
    assert.equal(rTask.place, 'tasks');
    assert.equal(rTask.taskId, 'abc-123');
    assert.equal(rTask.newTask, undefined);
  });

  test('TaskPage renders interleaved thought/text/tool-group/tool-step, live task.draft, and bottom-anchored approvals', () => {
    const task = makeTask('t-single', { status: 'waiting', turnCount: 1 });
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

    const goalIdx = html.indexOf(task.goal);
    const thoughtIdx = html.indexOf(t('task.session.thoughtTitle'));
    const textIdx = html.indexOf('我先查看相关文件并验证测试。');
    const readGroupIdx = html.indexOf(t('task.session.readGroupDone', { count: 2 }));
    const editIdx = html.indexOf('修改 · src/a.ts');
    const draftIdx = html.indexOf('修改已完成，准备推送前请你确认。');
    const approvalIdx = html.indexOf('推送分支 fix/session 到远端');

    assert.ok(goalIdx > 0, 'Turn 1 user prompt renders');
    assert.ok(thoughtIdx > goalIdx, 'thought renders after Turn 1 user bubble');
    assert.ok(textIdx > thoughtIdx, 'interleaved text renders after thought');
    assert.ok(readGroupIdx > textIdx, 'grouped exploratory tools render after narration');
    assert.ok(editIdx > readGroupIdx, 'edit step renders individually after exploratory group');
    assert.ok(draftIdx > editIdx, 'live task.draft renders at tail of turn');
    assert.ok(
      approvalIdx > draftIdx,
      'pending approval card is anchored at bottom after live stream',
    );

    assert.ok(html.includes(t('task.session.modelPickerAria')));
    assert.ok(html.includes('codex · gpt-5.4'));
  });

  test('NewTaskSessionView renders targets, mandates, runtimes, cockpit, and example chips', () => {
    const html = renderToStaticMarkup(
      createElement(newSessionMod.NewTaskSessionView, {
        state: makeState(),
        inSplit: true,
        onCreated: () => {},
      }),
    );
    assert.ok(html.includes(t('tasks.newSessionTitle')));
    assert.ok(html.includes(t('tasks.newSessionTargetStandalone')));
    assert.ok(html.includes('quokka-local'));
    assert.ok(html.includes('Platform'));
    assert.ok(html.includes(t('tasks.newSessionMandateWrite')));
    assert.ok(html.includes(t('tasks.newSessionMandateInspect')));
    assert.ok(html.includes(t('tasks.newSessionStart')));
    assert.ok(html.includes(t('tasks.newSessionExample1')));
  });
});
