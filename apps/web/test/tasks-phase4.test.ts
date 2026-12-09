// Phase 4 (#115) tests: Tasks list (SegmentedControl, search, grouping, composer), Task detail
// (all 6 states, Stop-left-of-Ask-Assistant header, origin BackLink, in-place Ask Assistant,
// #108/#111 feature gating), and 500ms settle-guard double-click safety on Stop and Delete.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import type { Task, TaskDiff, TaskProposal, TaskStep } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import { createSettleGuard, SETTLE_MS } from '../src/lib/ui-primitives.ts';

type TasksModule = typeof import('../src/pages/tasks.tsx');
type TaskModule = typeof import('../src/pages/task.tsx');
type TaskPartsModule = typeof import('../src/components/task-parts.tsx');
type DetailPartsModule = typeof import('../src/components/task-detail-parts.tsx');
type HandoffModule = typeof import('../src/components/task-handoff-card.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal for ${id}`,
    status: 'running',
    runtime: 'codex',
    repository: 'acme/web',
    branch: 'fix-ci',
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:08:00Z',
    startedAt: '2026-12-01T08:00:00Z',
    ...overrides,
  };
}

function makeState(overrides: Partial<NeedsYouState> = {}): NeedsYouState {
  return {
    connection: 'live',
    items: [],
    approvals: {},
    tasks: [],
    routines: [],
    assistant: {
      runtime: 'pi · claude-sonnet',
      messages: [],
      replying: false,
    },
    settings: {
      assistant: {
        provider: 'openrouter',
        model: 'claude-sonnet',
        thinking: 'low',
        hasKey: true,
        saved: [],
      },
      workers: {
        runtime: 'codex',
        runtimes: [{ name: 'codex' }, { name: 'pi' }],
      },
      approvalMode: { mode: 'auto', autoAvailable: true, fullAvailable: true },
      grants: [],
      plugins: [],
      cleanup: { enabled: false, days: 7 },
    },
    ...overrides,
  } as NeedsYouState;
}

describe('Phase 4: Tasks list and Task detail', () => {
  let tasksMod: TasksModule;
  let taskMod: TaskModule;
  let partsMod: TaskPartsModule;
  let detailPartsMod: DetailPartsModule;
  let handoffMod: HandoffModule;

  before(async () => {
    tasksMod = await loadWebModule<TasksModule>('/src/pages/tasks.tsx');
    taskMod = await loadWebModule<TaskModule>('/src/pages/task.tsx');
    partsMod = await loadWebModule<TaskPartsModule>('/src/components/task-parts.tsx');
    detailPartsMod = await loadWebModule<DetailPartsModule>(
      '/src/components/task-detail-parts.tsx',
    );
    handoffMod = await loadWebModule<HandoffModule>('/src/components/task-handoff-card.tsx');
  });

  test('TasksPage renders title, worker subtitle, SegmentedControl, active/ended sections, and bottom composer', () => {
    const waitingTask = makeTask('t-wait', {
      title: '修复 #123 的 CI 失败',
      status: 'waiting',
      currentStep: '等你批准推送',
      runtime: 'codex',
      repository: 'acme/web',
    });
    const runningTask = makeTask('t-run', {
      title: '调研三种本地向量数据库',
      status: 'running',
      currentStep: '正在读 sqlite-vec 的文档',
      runtime: 'pi',
      repository: '',
    });
    const doneTask = makeTask('t-done', {
      title: '给登录页补上键盘导航测试',
      status: 'done',
      summary: '补了 6 个键盘导航用例',
      pushState: 'unpushed',
      runtime: 'codex',
      repository: 'acme/web',
    });
    const failedTask = makeTask('t-fail', {
      title: '升级依赖到最新小版本',
      status: 'failed',
      error: '安装依赖时超时',
    });
    const stoppedTask = makeTask('t-stop', {
      title: '把截图批量转成 WebP',
      status: 'stopped',
      summary: '转好 40 张，还剩 22 张',
      repository: '',
    });

    const allTasks = [waitingTask, runningTask, doneTask, failedTask, stoppedTask];
    assert.equal(tasksMod.filterTasks(allTasks, 'all', '').length, 5);
    assert.deepEqual(
      tasksMod.filterTasks(allTasks, 'active', '').map((x) => x.id),
      ['t-wait', 't-run'],
    );
    assert.deepEqual(
      tasksMod.filterTasks(allTasks, 'failed', '').map((x) => x.id),
      ['t-fail', 't-stop'],
    );
    assert.deepEqual(
      tasksMod.filterTasks(allTasks, 'all', '向量数据库').map((x) => x.id),
      ['t-run'],
    );
    assert.deepEqual(
      tasksMod.filterTasks(allTasks, 'all', '超时').map((x) => x.id),
      ['t-fail'],
    );

    const html = renderToStaticMarkup(
      createElement(tasksMod.TasksPage, {
        state: makeState({ tasks: allTasks }),
      }),
    );

    assert.ok(html.includes(`<h1`), 'TasksPage should render in-page h1');
    assert.ok(html.includes(t('nav.tasks')));
    assert.ok(html.includes('codex'));
    assert.ok(html.includes('pi'));
    assert.match(html, /role="radiogroup"/);
    assert.ok(html.includes(t('tasks.filterAll')));
    assert.ok(html.includes(t('tasks.filterActive')));
    assert.ok(html.includes(t('tasks.filterFailed')));
    assert.ok(html.includes(t('tasks.p4.searchPlaceholder')));
    assert.ok(html.includes(t('tasks.groupActive')));
    assert.ok(html.includes(t('tasks.groupEnded')));
    assert.ok(html.includes('codex · acme/web'));
    assert.ok(html.includes(t('tasks.p4.composerPlaceholder')));
  });

  test('TaskPage common header places Stop strictly left of Ask Assistant and BackLink returns to origin', () => {
    const task = makeTask('t-ci', {
      title: '修复 #123 的 CI 失败',
      status: 'waiting',
      summary: '失败来自时区变化，已修复测试。',
    });
    const steps: TaskStep[] = [
      {
        id: 1,
        taskId: task.id,
        at: '2026-12-01T08:01:00Z',
        kind: 'tool',
        title: '读取 CI 日志',
        status: 'done',
      },
      {
        id: 2,
        taskId: task.id,
        at: '2026-12-01T08:04:00Z',
        kind: 'tool',
        title: '运行全部测试',
        status: 'done',
      },
    ];
    const diff: TaskDiff = {
      stat: 'test/date.test.ts | 10 +++++-----',
      patch: 'diff --git a/test/date.test.ts b/test/date.test.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n',
    };

    const headerHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: task.id,
        from: 'today',
        state: makeState({
          tasks: [task],
        }),
        initialSteps: steps,
        initialDiff: diff,
      }),
    );

    // Back link points to origin ('today').
    assert.match(headerHtml, /href="\/today"/);
    assert.ok(headerHtml.includes(t('nav.today')));

    // Active task shows Stop in the header and omits the removed Ask Assistant entry point.
    const stopIdx = headerHtml.indexOf(`>${t('task.stop')}<`);
    assert.ok(stopIdx > 0, 'Stop button should render for active task');
    assert.equal(
      headerHtml.includes(`>${t('task.askAssistant')}<`),
      false,
      'Ask Assistant button should not render on the task page',
    );

    // Waiting state sections: Turn 1 user bubble, Conclusion prose, Diff, Task Info steps row, and active composer.
    // (ApprovalCard itself uses client-only usePlace() inside CardQuestion, verified live in browser.)
    assert.ok(headerHtml.includes(task.goal));
    assert.ok(headerHtml.includes(task.summary!));
    assert.ok(headerHtml.includes('test/date.test.ts'));
    assert.ok(headerHtml.includes(t('task.session.stepsLabel')));
    assert.ok(headerHtml.includes(t('task.session.stepsCount', { count: 2 })));
    assert.equal(headerHtml.includes('运行全部测试'), false);
    assert.ok(headerHtml.includes(t('task.p4.composerActive')));

    // Back link also honors other origins (e.g. chat, tasks).
    const fromChat = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: task.id,
        from: 'chat',
        state: makeState({ tasks: [task] }),
      }),
    );
    assert.match(fromChat, /href="\/chat"/);
    assert.ok(fromChat.includes(t('nav.chat')));
  });

  test('TaskPage renders running/research state with real steps only and hides #111 sections until data exists', () => {
    const research = makeTask('t-research', {
      title: '调研三种本地向量数据库',
      status: 'running',
      runtime: 'pi',
      repository: '',
      currentStep: '正在读 sqlite-vec 的文档',
    });
    delete research.branch;
    const steps: TaskStep[] = [
      {
        id: 1,
        taskId: research.id,
        at: '2026-12-01T08:08:00Z',
        kind: 'tool',
        title: '定下三个候选',
        status: 'done',
      },
      {
        id: 2,
        taskId: research.id,
        at: '2026-12-01T08:09:00Z',
        kind: 'tool',
        title: '正在读 sqlite-vec 的文档',
        status: 'running',
      },
    ];
    const state = makeState({
      tasks: [research],
      assistant: {
        runtime: 'pi · claude-sonnet',
        replying: false,
        draft: '',
        messages: [
          {
            id: 10,
            at: '2026-12-01T08:08:00Z',
            role: 'assistant',
            text: '已开启调研任务',
            taskIds: [research.id],
          },
        ],
      },
    });

    const withoutResearchData = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: research.id,
        from: 'today',
        state,
        initialSteps: steps,
      }),
    );
    assert.ok(withoutResearchData.includes(research.goal));
    assert.ok(withoutResearchData.includes('qk-eating-head'));
    assert.ok(withoutResearchData.includes(t('assistant.livePhase.searching')));
    assert.ok(withoutResearchData.includes(t('task.session.stepsCount', { count: 2 })));
    assert.ok(!withoutResearchData.includes('定下三个候选'));
    assert.equal(withoutResearchData.includes(t('task.p4.mandateWorkspaceWrite')), false);
    // #111 sections must be hidden when daemon does not provide structured research data.
    assert.ok(!withoutResearchData.includes(t('task.p4.findingsTitle')));
    assert.ok(!withoutResearchData.includes('读过的资料'));

    // Structured research data keeps read sources in the right rail while omitting flat plan/findings cards while running.
    const withResearchDataTask: Task = {
      ...research,
      research: {
        plan: [
          { text: '定下三个候选', detail: 'sqlite-vec、LanceDB、Chroma', status: 'done' },
          { text: '正在读 sqlite-vec 的文档', status: 'current' },
          { text: '写对比和建议', status: 'planned' },
        ],
        findings: ['LanceDB 嵌入在进程里，不用另起服务。'],
        caveat: '还没测性能，最后的建议以报告为准。',
        sources: [
          {
            ref: 'lancedb.github.io',
            url: 'https://lancedb.github.io/lancedb/basic/',
            kind: 'doc',
            note: '快速上手',
            status: 'done',
          },
          { ref: 'github.com/asg017/sqlite-vec', kind: 'readme', status: 'partial' },
        ],
        updatedAt: '2026-12-01T08:57:00Z',
      },
    };
    const withResearchData = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: research.id,
        from: 'today',
        state: makeState({ tasks: [withResearchDataTask] }),
        initialSteps: steps,
      }),
    );
    assert.ok(!withResearchData.includes('sqlite-vec、LanceDB、Chroma'));
    assert.ok(!withResearchData.includes('写对比和建议'));
    assert.ok(!withResearchData.includes(t('task.p4.findingsTitle')));
    assert.ok(withResearchData.includes('qk-eating-head'));
    assert.ok(withResearchData.includes(t('assistant.livePhase.searching')));
    assert.ok(withResearchData.includes(t('task.p4.sourcesTitle', { count: 2 })));
    assert.ok(withResearchData.includes('>lancedb.github.io<'));
    assert.ok(
      withResearchData.includes(
        'href="https://lancedb.github.io/lancedb/basic/" target="_blank" rel="noopener noreferrer"',
      ),
    );
    assert.ok(withResearchData.includes(`${t('task.p4.sourceKind.doc')} · 快速上手`));
    assert.ok(withResearchData.includes('github.com/asg017/sqlite-vec'));
    assert.ok(
      withResearchData.includes(
        `${t('task.p4.sourceKind.readme')} · ${t('task.p4.sourceStatusPartial')}`,
      ),
    );
    // Bare ref without validated url must stay plain text (never fabricated link or file preview).
    assert.ok(!withResearchData.includes('href="github.com/asg017/sqlite-vec"'));
    assert.ok(
      !withResearchData.includes(
        t('task.p4.sourcePreviewFile', { ref: 'github.com/asg017/sqlite-vec' }),
      ),
    );

    // Stopped research task with no prose falls back to showing interim findings so partial work is preserved.
    const stoppedResearchHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: research.id,
        from: 'today',
        state: makeState({ tasks: [{ ...withResearchDataTask, status: 'stopped' }] }),
        initialSteps: steps,
      }),
    );
    assert.ok(stoppedResearchHtml.includes(t('task.p4.findingsTitle')));
    assert.ok(stoppedResearchHtml.includes('LanceDB 嵌入在进程里，不用另起服务。'));

    // Explicit repository workspace file source renders a clickable preview button; mount sources stay plain text.
    const repoWithSourcesTask = makeTask('t-repo-sources', {
      title: '核对接口文档',
      status: 'running',
      repository: 'acme/web',
      research: {
        sources: [
          { ref: 'README.md', kind: 'readme', note: '本地说明' },
          { ref: '@mount/specs/api.md', kind: 'file', note: '挂载资料' },
        ],
        updatedAt: '2026-12-01T08:58:00Z',
      },
    });
    const repoSourcesHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: repoWithSourcesTask.id,
        from: 'tasks',
        state: makeState({ tasks: [repoWithSourcesTask] }),
      }),
    );
    assert.ok(repoSourcesHtml.includes(t('task.p4.sourcePreviewFile', { ref: 'README.md' })));
    assert.ok(
      !repoSourcesHtml.includes(t('task.p4.sourcePreviewFile', { ref: '@mount/specs/api.md' })),
    );
  });

  test('TaskPage renders done, failed, and stopped states accurately and gates #108 resume', () => {
    // 1. Done state with unpushed branch
    const doneTask = makeTask('t-done', {
      title: '给登录页补上键盘导航测试',
      status: 'done',
      branch: 'login-keyboard-tests',
      pushState: 'unpushed',
      unpushedCommits: 2,
      summary: '补了 6 个键盘导航用例，全部通过。',
      durationMs: 12 * 60_000,
    });
    const doneHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: doneTask.id,
        from: 'tasks',
        state: makeState({ tasks: [doneTask] }),
      }),
    );
    assert.ok(doneHtml.includes(t('task.p4.statusDone')));
    assert.ok(doneHtml.includes('补了 6 个键盘导航用例，全部通过。'));
    assert.ok(!doneHtml.includes(t('task.p4.nextTitle')));
    assert.ok(doneHtml.includes(t('task.p4.composerEnded')));
    assert.ok(!doneHtml.includes(`>${t('task.stop')}<`), 'Ended task must not show Stop');

    // 2. Failed state
    const failedTask = makeTask('t-failed', {
      title: '升级依赖到最新小版本',
      status: 'failed',
      error: '安装依赖时网络连接超时。',
      workspaceState: 'cleaned',
    });
    const failedSteps: TaskStep[] = [
      {
        id: 1,
        taskId: failedTask.id,
        at: '2026-12-01T03:10:00Z',
        kind: 'tool',
        title: '列出可升级包',
        status: 'done',
      },
      {
        id: 2,
        taskId: failedTask.id,
        at: '2026-12-01T03:12:00Z',
        kind: 'tool',
        title: '安装依赖',
        status: 'failed',
        detail: 'ETIMEDOUT registry.npmjs.org',
      },
    ];
    const failedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: failedTask.id,
        from: 'tasks',
        state: makeState({ tasks: [failedTask] }),
        initialSteps: failedSteps,
      }),
    );
    assert.ok(failedHtml.includes(t('task.p4.statusFailed')));
    assert.ok(failedHtml.includes(t('task.p4.failedTitle')));
    assert.ok(failedHtml.includes(t('task.p4.retry')));
    assert.ok(failedHtml.includes(t('task.p4.tryOtherWorker', { runtime: 'pi' })));
    assert.ok(failedHtml.includes(t('task.p4.viewRawLog')));
    assert.ok(!failedHtml.includes(t('assistant.activity.failedSingle', { label: '安装依赖' })));
    assert.ok(failedHtml.includes(t('task.session.stepsCountFailed', { count: 2, failed: 1 })));
    assert.ok(!failedHtml.includes('列出可升级包'));

    // 2b. Failed before workspace creation: hides retry and switch-worker buttons, blocks composer
    const prepFailedTask = makeTask('t-prep-failed', {
      title: '修复 owner/repo 的 CI',
      status: 'failed',
      error: '分支 lumpy-insect 已在远端删除（PR #153 已合并），无需再在此分支修复',
      canRunAgain: false,
    });
    delete prepFailedTask.workspaceState;
    const prepFailedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: prepFailedTask.id,
        from: 'tasks',
        state: makeState({ tasks: [prepFailedTask] }),
        initialSteps: [],
      }),
    );
    assert.ok(prepFailedHtml.includes(t('task.p4.failedTitle')));
    assert.ok(!prepFailedHtml.includes(`>${t('task.p4.retry')}<`));
    assert.ok(!prepFailedHtml.includes(t('task.p4.tryOtherWorker', { runtime: 'pi' })));
    assert.ok(prepFailedHtml.includes(t('task.cannotRunAgain')));

    // 3. Stopped state: #108 resume driven by task.canResume, danger delete button shown
    const stoppedTask = makeTask('t-stopped', {
      title: '把截图批量转成 WebP',
      status: 'stopped',
      repository: '',
      summary: '已转换 40 张截图到 webp/，原图未改动。',
      workspaceState: 'kept-dirty',
      canResume: false,
    });
    delete stoppedTask.branch;
    const stoppedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: stoppedTask.id,
        from: 'tasks',
        state: makeState({ tasks: [stoppedTask] }),
      }),
    );
    assert.ok(stoppedHtml.includes(t('task.p4.statusStopped')));
    assert.ok(stoppedHtml.includes(t('task.p4.stoppedTitle')));
    assert.ok(stoppedHtml.includes(t('task.p4.deletePartial')));
    assert.ok(stoppedHtml.includes('border-status-failed'), 'Delete partial uses danger variant');
    assert.ok(
      !stoppedHtml.includes(`>${t('task.p4.resumeTask')}<`),
      'Resume stays hidden when task.canResume is false',
    );

    // When task.canResume is true (#108), Resume button appears.
    const resumableStoppedTask: Task = { ...stoppedTask, canResume: true };
    const stoppedWithResume = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: resumableStoppedTask.id,
        from: 'tasks',
        state: makeState({ tasks: [resumableStoppedTask] }),
      }),
    );
    assert.ok(stoppedWithResume.includes(`>${t('task.p4.resumeTask')}<`));
  });

  test('in-place Ask Assistant extracts task-scoped Q&A threads independently of task composer', () => {
    const threads = partsMod.extractTaskQuestionThreads(
      {
        runtime: 'pi · claude-sonnet',
        replying: false,
        draft: '',
        messages: [
          {
            id: 1,
            at: '2026-12-01T08:05:00Z',
            role: 'user',
            text: '为什么改测试，不改代码？',
            about: { kind: 'task', id: 't-1', title: '修复 CI' },
          },
          {
            id: 2,
            at: '2026-12-01T08:05:10Z',
            role: 'assistant',
            text: '出错的是测试的时区假设。',
          },
          {
            id: 3,
            at: '2026-12-01T08:06:00Z',
            role: 'user',
            text: '别的任务的问题',
            about: { kind: 'task', id: 't-other', title: '别的任务' },
          },
        ],
      },
      't-1',
    );
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.question.text, '为什么改测试，不改代码？');
    assert.equal(threads[0]?.answer, '出错的是测试的时区假设。');
    assert.equal(threads[0]?.latest, false);
  });

  test('double-clicking Stop or Delete within 500ms ignores the second click (rule 4.4.2)', () => {
    // Simulates the exact Stop -> inline ConfirmStop and Delete -> inline ConfirmDelete state machines
    // backed by the shared settle guard used in TaskPage.
    let clock = 10_000;
    const stopSettle = createSettleGuard({ now: () => clock });
    let confirmStop = false;
    let stopApiCalls = 0;
    let askToggles = 0;

    const onClickStop = stopSettle.guard(
      () => {
        confirmStop = true;
      },
      { moves: true },
    );
    const onConfirmStop = stopSettle.guard(
      () => {
        stopApiCalls++;
        confirmStop = false;
      },
      { moves: true },
    );
    const onToggleAsk = stopSettle.guard(() => {
      askToggles++;
    });

    // Double-click at the Stop button position: 1st opens inline confirm; 2nd (120ms later) hits nothing.
    onClickStop();
    assert.equal(confirmStop, true);
    clock += 120;
    onConfirmStop();
    onToggleAsk();
    assert.equal(stopApiCalls, 0, '2nd click within 500ms must not confirm stop');
    assert.equal(askToggles, 0, '2nd click within 500ms must not trigger Ask Assistant');

    // After 500ms settle window elapses, confirming works cleanly, and another immediate double-click is ignored.
    clock += SETTLE_MS;
    onConfirmStop();
    assert.equal(stopApiCalls, 1);
    clock += 80;
    onConfirmStop();
    assert.equal(stopApiCalls, 1, 'Double-click on confirm must not fire twice');

    // Same double-click check for Delete partial output -> inline danger confirm.
    const cleanSettle = createSettleGuard({ now: () => clock });
    let confirmClean = false;
    let cleanApiCalls = 0;

    const onClickDelete = cleanSettle.guard(
      () => {
        confirmClean = true;
      },
      { moves: true },
    );
    const onConfirmDelete = cleanSettle.guard(
      () => {
        cleanApiCalls++;
        confirmClean = false;
      },
      { moves: true },
    );

    onClickDelete();
    assert.equal(confirmClean, true);
    clock += 150;
    onConfirmDelete();
    assert.equal(cleanApiCalls, 0, '2nd click within 500ms must not execute delete');

    clock += SETTLE_MS;
    onConfirmDelete();
    assert.equal(cleanApiCalls, 1);
  });

  test('parseDiffStatFiles parses git --stat lines and TaskPage hides changes when none exist', () => {
    const parsed = taskMod.parseDiffStatFiles(
      [
        'git push origin fix-ci',
        '',
        'src/date.test.ts            | 24 ++++++++++++------',
        'src/__snapshots__/date.snap | 18 +++++++++-----',
        'package.json                | 11 ++++++---',
        '3 files changed, 42 insertions(+), 11 deletions(-)',
      ].join('\n'),
    );
    assert.equal(parsed.files.length, 3);
    assert.equal(parsed.files[0]?.path, 'src/date.test.ts');
    assert.ok((parsed.files[0]?.added ?? 0) > 0);
    assert.ok((parsed.files[0]?.removed ?? 0) > 0);
    assert.equal(taskMod.parseDiffStatFiles('').files.length, 0);

    // Task with no diff and no push preview must not render the Changes section.
    const noChangeTask = makeTask('t-clean', { status: 'done', summary: '完成，无文件改动。' });
    const noChangeHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: noChangeTask.id,
        from: 'tasks',
        state: makeState({ tasks: [noChangeTask] }),
      }),
    );
    assert.ok(!noChangeHtml.includes(`aria-label="${t('task.p4.changesTitle')}"`));
  });

  test('TasksPage includes PhoneTasks header with Today link and search toggle', () => {
    const task = makeTask('t-1', { title: '修复 CI', status: 'running' });
    const html = renderToStaticMarkup(
      createElement(tasksMod.TasksPage, {
        state: makeState({ tasks: [task] }),
      }),
    );
    assert.ok(html.includes(`href="/today"`));
    assert.ok(html.includes(`aria-label="${t('tasks.p4.searchToggle')}"`));
  });

  test('TaskPage multi-turn keeps chronological order across done, running, and waiting states (DESIGN 4)', () => {
    const turn1Reply = '第一轮结论：GitHub Actions 额度不足。';
    const turn2Prompt = 'billing 没钱的话是不是改为本地构建好点？';
    const turn2Reply = '第二轮建议：桌面构建改为本地打包。';
    const baseMulti = makeTask('t-multi', {
      title: '排查桌面构建',
      goal: '看看 CI 为什么失败',
      status: 'done',
      summary: turn2Reply,
      turnCount: 2,
    });

    // Done: Turn 1 conclusion -> Turn 2 user prompt -> Turn 2 reply, with no duplication.
    const doneHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: baseMulti.id,
        from: 'tasks',
        state: makeState({ tasks: [baseMulti] }),
        initialTurns: [
          {
            num: 1,
            at: '2026-12-03T13:50:00.000Z',
            finishedAt: '2026-12-03T13:55:00.000Z',
            prompt: baseMulti.goal,
            reply: turn1Reply,
          },
          {
            num: 2,
            at: '2026-12-03T14:07:00.000Z',
            finishedAt: '2026-12-03T14:08:00.000Z',
            prompt: turn2Prompt,
            reply: turn2Reply,
          },
        ],
      }),
    );
    const r1Idx = doneHtml.indexOf(turn1Reply);
    const p2Idx = doneHtml.indexOf(turn2Prompt);
    const r2Idx = doneHtml.indexOf(turn2Reply);
    assert.ok(r1Idx >= 0 && p2Idx > r1Idx && r2Idx > p2Idx, 'must render R1 -> P2 -> R2 in order');
    assert.equal(doneHtml.indexOf(turn2Reply, r2Idx + 1), -1, 'Turn 2 reply must not appear twice');

    // Running follow-up: Turn 1 reply stays visible above P2, and Turn 2 live step sits BELOW P2.
    const runningTask = makeTask('t-multi-run', {
      title: '排查桌面构建',
      goal: '看看 CI 为什么失败',
      status: 'running',
      currentStep: '正在分析 desktop-build.yml',
      summary: turn1Reply,
      turnCount: 2,
    });
    const runningHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: runningTask.id,
        from: 'tasks',
        state: makeState({ tasks: [runningTask] }),
        initialTurns: [
          {
            num: 1,
            at: '2026-12-03T13:50:00.000Z',
            finishedAt: '2026-12-03T13:55:00.000Z',
            prompt: runningTask.goal,
            reply: turn1Reply,
          },
          {
            num: 2,
            at: '2026-12-03T14:07:00.000Z',
            prompt: turn2Prompt,
          },
        ],
        initialSteps: [
          {
            id: 1,
            taskId: runningTask.id,
            at: '2026-12-03T13:51:00.000Z',
            kind: 'tool',
            title: '第一轮的旧步骤',
            status: 'done',
            turn: 1,
          },
          {
            id: 2,
            taskId: runningTask.id,
            at: '2026-12-03T14:07:10.000Z',
            kind: 'tool',
            title: '第二轮的实时步骤',
            status: 'running',
            turn: 2,
          },
        ],
      }),
    );
    const runR1Idx = runningHtml.indexOf(turn1Reply);
    const runP2Idx = runningHtml.indexOf(turn2Prompt);
    const runLiveIdx = runningHtml.indexOf('qk-eating-head');
    assert.ok(runR1Idx >= 0 && runP2Idx > runR1Idx && runLiveIdx > runP2Idx);
    assert.equal(runningHtml.includes('第一轮的旧步骤'), false);
    assert.equal(runningHtml.includes('第二轮的实时步骤'), false);
    assert.ok(runningHtml.includes(t('task.session.stepsCount', { count: 2 })));

    // Waiting after Turn 2: Turn 1 stays at top and Turn 2 reply appears once after Turn 2 prompt.
    const waitingTask = makeTask('t-multi-wait', {
      title: '排查桌面构建',
      goal: '看看 CI 为什么失败',
      status: 'waiting',
      summary: turn2Reply,
      turnCount: 2,
    });
    const waitingHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: waitingTask.id,
        from: 'tasks',
        state: makeState({ tasks: [waitingTask] }),
        initialTurns: [
          {
            num: 1,
            at: '2026-12-03T13:50:00.000Z',
            finishedAt: '2026-12-03T13:55:00.000Z',
            prompt: waitingTask.goal,
            reply: turn1Reply,
          },
          {
            num: 2,
            at: '2026-12-03T14:07:00.000Z',
            finishedAt: '2026-12-03T14:08:00.000Z',
            prompt: turn2Prompt,
            reply: turn2Reply,
          },
        ],
      }),
    );
    const waitR1Idx = waitingHtml.indexOf(turn1Reply);
    const waitP2Idx = waitingHtml.indexOf(turn2Prompt);
    const waitR2Idx = waitingHtml.indexOf(turn2Reply);
    assert.ok(waitR1Idx >= 0 && waitP2Idx > waitR1Idx && waitR2Idx > waitP2Idx);
    assert.equal(waitingHtml.indexOf(turn2Reply, waitR2Idx + 1), -1);
    assert.equal(waitingHtml.includes(t('task.turnSessionFreshNotice')), false);
  });

  test('TaskPage surfaces session-resume failure action and marks fresh-session follow-up turns', () => {
    const resumeFailedTask = makeTask('t-resume-fail', {
      title: '续接失败任务',
      goal: '初始目标',
      status: 'failed',
      error: t('task.sessionResumeFailed'),
      sessionResumeFailed: true,
      canRunAgain: true,
      turnCount: 2,
    });
    const failedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: resumeFailedTask.id,
        from: 'tasks',
        state: makeState({ tasks: [resumeFailedTask] }),
      }),
    );
    assert.ok(failedHtml.includes(t('task.sessionResumeFailed')));
    assert.ok(failedHtml.includes(t('task.p4.continueFreshSession')));
    assert.equal(failedHtml.includes(`>${t('task.p4.retry')}<`), false);

    const freshFollowUpTask = makeTask('t-fresh-turn', {
      title: '新会话追问任务',
      goal: '初始目标',
      status: 'done',
      summary: '已在新会话中完成',
      turnCount: 2,
    });
    const freshHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: freshFollowUpTask.id,
        from: 'tasks',
        state: makeState({ tasks: [freshFollowUpTask] }),
        initialTurns: [
          {
            num: 1,
            at: '2026-12-03T13:50:00.000Z',
            finishedAt: '2026-12-03T13:55:00.000Z',
            prompt: freshFollowUpTask.goal,
            reply: '第一轮结果',
          },
          {
            num: 2,
            at: '2026-12-03T14:07:00.000Z',
            finishedAt: '2026-12-03T14:08:00.000Z',
            prompt: '用新会话继续',
            reply: '已在新会话中完成',
            sessionFresh: true,
          },
        ],
      }),
    );
    assert.ok(freshHtml.includes(t('task.turnSessionFresh')));
    assert.ok(freshHtml.includes(t('task.turnSessionFreshNotice')));
  });

  test('TaskPage hides routine steps from stream, keeps Execution Steps row in Task Info, and folds long read sources by default', () => {
    // 1. Consecutive exploratory read steps (8 steps) stay out of the main stream while live indicator + Task Info row render.
    const longStepsTask = makeTask('t-long-steps', {
      title: '重构全部接口测试',
      status: 'running',
      currentStep: '读取 · src/file-8.ts',
    });
    const manySteps: TaskStep[] = Array.from({ length: 8 }, (_, idx) => ({
      id: idx + 1,
      taskId: longStepsTask.id,
      at: `2026-12-01T08:0${idx}:00Z`,
      kind: 'tool',
      category: 'read',
      title: `读取 · src/file-${idx + 1}.ts`,
      status: idx === 7 ? 'running' : 'done',
    }));
    const stepsHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: longStepsTask.id,
        from: 'tasks',
        state: makeState({ tasks: [longStepsTask] }),
        initialSteps: manySteps,
      }),
    );
    assert.ok(stepsHtml.includes('qk-eating-head'));
    assert.ok(stepsHtml.includes(t('assistant.livePhase.searching')));
    assert.ok(stepsHtml.includes(t('task.session.stepsCount', { count: 8 })));
    assert.ok(!stepsHtml.includes('src/file-1.ts'));
    assert.ok(!stepsHtml.includes('src/file-8.ts'));

    // 2. Long read sources (6 sources) fold by default, and flat research plan cards stay out of the main stream.
    const longResearchTask = makeTask('t-long-research', {
      title: '调研本地推理引擎',
      status: 'running',
      repository: '',
      research: {
        plan: [
          { text: '计划步骤 1', status: 'done' },
          { text: '计划步骤 2', status: 'done' },
          { text: '计划步骤 3', status: 'done' },
          { text: '计划步骤 4', status: 'current' },
          { text: '计划步骤 5', status: 'planned' },
          { text: '计划步骤 6', status: 'planned' },
          { text: '计划步骤 7', status: 'planned' },
        ],
        sources: Array.from({ length: 6 }, (_, idx) => ({
          ref: `docs.example.com/page-${idx + 1}`,
          kind: 'doc' as const,
          status: 'done' as const,
        })),
        updatedAt: '2026-12-01T08:57:00Z',
      },
    });
    delete longResearchTask.branch;
    const researchHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: longResearchTask.id,
        from: 'tasks',
        state: makeState({ tasks: [longResearchTask] }),
      }),
    );
    assert.ok(!researchHtml.includes(t('task.p4.progressExpandAll', { count: 7 })));
    assert.ok(researchHtml.includes(t('task.p4.sourcesTitle', { count: 6 })));
    assert.ok(researchHtml.includes(t('task.p4.sourcesExpandMore', { count: 3 })));
    assert.ok(researchHtml.includes('<div hidden="">'));
    // First 3 sources stay visible before the hidden wrapper; source 4 sits inside it.
    const sourcesSectionStart = researchHtml.indexOf(t('task.p4.sourcesTitle', { count: 6 }));
    const sourcesHiddenStart = researchHtml.indexOf('<div hidden="">', sourcesSectionStart);
    const src3Idx = researchHtml.indexOf('docs.example.com/page-3', sourcesSectionStart);
    const src4Idx = researchHtml.indexOf('docs.example.com/page-4', sourcesSectionStart);
    assert.ok(src3Idx > sourcesSectionStart && src3Idx < sourcesHiddenStart);
    assert.ok(src4Idx > sourcesHiddenStart);
  });

  test('TaskPage renders pending approval cards on done tasks without the Next section', () => {
    const doneTask = makeTask('t-done-pr', {
      title: '修复 PR 创建体验',
      goal: '任务页支持内联确认创建 PR',
      status: 'done',
      pushState: 'pushed',
      summary: '已改为任务页内联确认，不再跳审批卡。',
    });
    const pendingCard = {
      id: 'apr-done-1',
      taskId: doneTask.id,
      runtime: 'codex',
      actor: 'tool:github',
      tool: 'github.create_pr',
      effect: 'public' as const,
      confirmFloor: true,
      what: '创建 PR「修复 PR 创体验」',
      where: 'acme/web (fix-ci)',
      preview: '测试预览正文',
      reversible: false,
      why: '公开创建到 GitHub',
      answers: ['once', 'deny'] as ('once' | 'deny')[],
      state: 'waiting' as const,
      createdAt: '2026-12-01T08:09:00Z',
    };
    const doneHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: doneTask.id,
        from: 'tasks',
        state: makeState({
          tasks: [doneTask],
          approvals: { [pendingCard.id]: pendingCard },
        }),
      }),
    );
    assert.ok(doneHtml.includes(pendingCard.what), 'done task should still render pending cards');
    assert.ok(
      !doneHtml.includes(t('task.p4.nextTitle')),
      'done task should not render Next section',
    );
  });

  test('TaskPage surfaces watchdog alert, diff header totals, mandate boundary, and preserves sources/origin on done tasks', () => {
    const stalledTask = makeTask('t-stalled', {
      title: '长时间运行任务',
      status: 'running',
      mandate: 'readonly-compute',
      repository: '',
    });
    delete stalledTask.branch;
    const stalledHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: stalledTask.id,
        from: 'today',
        state: makeState({
          tasks: [stalledTask],
          items: [
            {
              id: `watchdog:${stalledTask.id}`,
              kind: 'event',
              title: '任务「长时间运行任务」长时间没有进展',
              why: '已超过 10 分钟没有新进展',
              createdAt: '2026-12-01T08:15:00Z',
              taskId: stalledTask.id,
              source: 'watchdog',
            },
          ],
        }),
      }),
    );
    assert.ok(stalledHtml.includes(t('task.p4.watchdogTitle')));
    assert.ok(stalledHtml.includes('已超过 10 分钟没有新进展'));
    assert.equal(stalledHtml.includes(t('task.p4.mandateReadonly')), false);

    // Done multi-turn task keeps chronological order BEFORE right-rail delivery/diff/sources,
    // preserves origin link and collapsed read sources, shows diff totals & unpushed commit count,
    // and exposes copy actions for conclusion and branch.
    const doneRich = makeTask('t-done-rich', {
      title: '调研并修复配置',
      status: 'done',
      // The conversation origin link is shown only for tasks the assistant started (#191).
      origin: { kind: 'assistant', label: '助手' },
      branch: 'feat/config-fix',
      pushState: 'unpushed',
      unpushedCommits: 3,
      sessionKept: true,
      turnCount: 2,
      summary: '第二轮最终结论。',
      research: {
        sources: [
          { ref: 'docs.example.com/guide', kind: 'doc', status: 'done' },
          { ref: 'github.com/acme/web', kind: 'readme', status: 'done' },
        ],
        updatedAt: '2026-12-01T08:30:00Z',
      },
    });
    const diff: TaskDiff = {
      stat: 'src/config.ts | 12 +++++++++---',
      patch:
        'diff --git a/src/config.ts b/src/config.ts\n@@ -1,3 +1,5 @@\n-old\n+new1\n+new2\n+new3\n',
    };
    const doneRichHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: doneRich.id,
        from: 'tasks',
        state: makeState({
          tasks: [doneRich],
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages: [
              {
                id: 50,
                at: '2026-12-01T08:00:00Z',
                role: 'assistant',
                text: '已开启任务',
                taskIds: [doneRich.id],
              },
            ],
          },
        }),
        initialDiff: diff,
        initialTurns: [
          {
            num: 1,
            at: '2026-12-01T08:00:00Z',
            finishedAt: '2026-12-01T08:05:00Z',
            prompt: '初始目标',
            reply: '第一轮初步结论。',
          },
          {
            num: 2,
            at: '2026-12-01T08:10:00Z',
            finishedAt: '2026-12-01T08:15:00Z',
            prompt: '补充验证边界情况',
            reply: '第二轮最终结论。',
          },
        ],
      }),
    );

    // Chronological Turn 1 -> Turn 2 appears BEFORE Diff in DOM order, and Next section is omitted.
    const t1Idx = doneRichHtml.indexOf('第一轮初步结论。');
    const t2Idx = doneRichHtml.indexOf('第二轮最终结论。');
    const diffIdx = doneRichHtml.indexOf(t('task.p4.diffSummary', { count: 1 }));
    assert.ok(t1Idx > 0 && t2Idx > t1Idx && diffIdx > t2Idx);
    assert.ok(!doneRichHtml.includes(t('task.p4.nextTitle')));
    // Diff header summary + counts, preserved origin & collapsed sources, copy actions.
    assert.ok(doneRichHtml.includes(t('task.p4.diffSummary', { count: 1 })));
    assert.ok(doneRichHtml.includes('+3'));
    assert.ok(doneRichHtml.includes('−1'));
    assert.ok(doneRichHtml.includes(t('task.p4.sourcesCollapsedHint', { count: 2 })));
    assert.ok(
      doneRichHtml.includes(t('task.p4.originFromChat', { time: '16:00' })) ||
        doneRichHtml.includes('从对话里开的'),
    );
    // Started from Needs you: its result notice is in the conversation, but it isn't labelled as
    // opened from there (#191).
    const fromNeedsYouHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: doneRich.id,
        from: 'tasks',
        state: makeState({
          tasks: [{ ...doneRich, origin: { kind: 'needs-you', label: '来自需要你' } }],
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages: [
              {
                id: 51,
                at: '2026-12-01T09:12:00Z',
                role: 'notice',
                text: '任务完成',
                taskIds: [doneRich.id],
              },
            ],
          },
        }),
      }),
    );
    assert.ok(!fromNeedsYouHtml.includes('从对话里开的'));
    assert.ok(doneRichHtml.includes(`aria-label="${t('task.p4.copyConclusion')}"`));
    assert.ok(doneRichHtml.includes(`aria-label="${t('task.p4.copyBranch')}"`));
    assert.ok(doneRichHtml.includes('qk-task-container'));
    assert.ok(doneRichHtml.includes('qk-task-rail'));
  });

  test('Embedded side panel TaskPage folds initial goal, compacts deep step paths with aligned row icons, uses single-line placeholder, and highlights queued actions', () => {
    const runningTask = makeTask('t-embedded-1', {
      title: '去掉时间线里的任务状态行，信息并入任务卡片',
      goal: '优化对话时间线里重复的任务状态提示，让任务信息只在任务卡片上呈现。',
      status: 'running',
      runtime: 'agy',
      repository: 'ginkolic/quokka',
      branch: 'fix/drop-inline-task-status-line',
      queued: [
        {
          id: 'q-1',
          at: '2026-12-04T07:31:00Z',
          text: '在同一分支上追加一项改动：把发送按钮做成发送/停止同一个按钮。',
        },
      ],
    });

    const embeddedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: runningTask.id,
        embedded: true,
        state: makeState({ tasks: [runningTask] }),
        initialSteps: [
          {
            id: 1,
            taskId: runningTask.id,
            at: '2026-12-04T07:31:00Z',
            kind: 'tool',
            title: '读取 · apps/web/src/components/task-handoff-card.tsx',
            status: 'done',
            detail: 'read 420 lines',
          },
          {
            id: 2,
            taskId: runningTask.id,
            at: '2026-12-04T07:31:15Z',
            kind: 'tool',
            title: '读取 · packages/client-core/test/shared.test.ts',
            status: 'running',
          },
        ],
      }),
    );

    // 1. Embedded side panel renders Turn 1 as a unified user bubble (no expanded 交代给它的 card).
    assert.ok(embeddedHtml.includes(runningTask.goal));
    assert.equal(
      embeddedHtml.includes(t('task.p4.askedTitle')),
      false,
      'embedded side panel should not render the legacy expanded 交代给它的 card',
    );

    // 2. Status appears once on the action bar with Stop (no Ask Assistant entry point).
    const stopIdx = embeddedHtml.indexOf(`>${t('task.stop')}<`);
    assert.ok(stopIdx > 0, 'Stop renders in embedded panel');
    assert.equal(
      embeddedHtml.includes(`>${t('task.askAssistant')}<`),
      false,
      'Ask Assistant does not render in embedded panel',
    );
    assert.equal(
      embeddedHtml.split(t('task.status.running')).length - 1,
      1,
      'status label must appear once in embedded header, not duplicated',
    );

    // 3. Embedded panel shows calm QuokkaEatingMark + searching phase instead of raw step paths.
    assert.ok(embeddedHtml.includes('qk-eating-head'));
    assert.ok(embeddedHtml.includes(t('assistant.livePhase.searching')));
    assert.equal(embeddedHtml.includes('shared.test.ts'), false);

    // 4. Queued follow-up highlights 立即执行 distinctly from muted 排队中 status.
    assert.match(embeddedHtml, new RegExp(`text-status-needs-you[^>]*>${t('task.queuedRunNow')}<`));

    // 5. Embedded composer uses concise single-line placeholder rather than wrapping 2-line desktop copy.
    assert.ok(embeddedHtml.includes(`placeholder="${t('task.p4.composerPhone')}"`));
    assert.equal(embeddedHtml.includes(`placeholder="${t('task.p4.composerActive')}"`), false);
  });

  test('#249 readonly-inspect handoff copy, Markdown initial goal, hidden scratchpad row, reclaimed follow-up, and dirty diff', () => {
    // 1. TaskHandoffCard renders detached inspect copy with no branch name.
    const proposal: TaskProposal = {
      approvalId: 'ap-249',
      title: '评估架构',
      runtime: 'agy',
      repository: 'ginkolic/quokka',
      mandate: 'readonly-inspect',
      where: 'ginkolic/quokka',
      summary: '只读评估代码边界',
      goal: '## 检查清单\n- 检查 `tools.ts`',
      willAsk: ['工作区外的读写或对外操作'],
      state: 'waiting',
    };
    const handoffHtml = renderToStaticMarkup(
      createElement(handoffMod.TaskHandoffCard, {
        proposal,
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(handoffHtml.includes('ginkolic/quokka'));
    assert.equal(
      handoffHtml.includes(t('handoff.inspectCopy', { repo: 'ginkolic/quokka' })),
      false,
    );
    assert.equal(handoffHtml.includes(t('handoff.newBranch')), false);
    assert.equal(handoffHtml.includes('推送分支'), false);

    // 2. TaskInitialGoal strips Markdown in collapsed preview and avoids line-clamp when active.
    const inspectTask = makeTask('t-249', {
      title: '评估 Quokka 架构',
      goal: '## 评估范围\n- 检查 `tools.ts` 与 `gate.ts`\n- 给出 **只读调研** 建议',
      runtime: 'agy',
      mandate: 'readonly-inspect',
      repository: 'ginkolic/quokka',
      status: 'done',
      summary: '调研完成，主助手工具边界清晰。',
      workspaceState: 'active',
      canRunAgain: true,
    });
    delete inspectTask.branch;
    const collapsedGoalHtml = renderToStaticMarkup(
      createElement(detailPartsMod.TaskInitialGoal, {
        task: inspectTask,
        expandedByDefault: false,
      }),
    );
    assert.ok(collapsedGoalHtml.includes('评估范围'));
    assert.equal(collapsedGoalHtml.includes('## 评估范围'), false);
    assert.equal(collapsedGoalHtml.includes('**只读调研**'), false);

    const activeGoalHtml = renderToStaticMarkup(
      createElement(detailPartsMod.TaskInitialGoal, {
        task: inspectTask,
        expandedByDefault: true,
      }),
    );
    assert.equal(activeGoalHtml.includes('line-clamp-5'), false);
    assert.ok(activeGoalHtml.includes(t('task.p4.boundaryInspectRepo')));

    // 3. Clean branchless repo task omits routine mandate labels, hides workspace row, and keeps runtime limit note on the worker row.
    const cleanHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: inspectTask.id,
        state: makeState({ tasks: [inspectTask] }),
        initialSteps: [],
        initialTurns: [
          {
            num: 1,
            at: inspectTask.createdAt,
            prompt: inspectTask.goal,
            ...(inspectTask.summary ? { reply: inspectTask.summary } : {}),
          },
        ],
      }),
    );
    assert.equal(cleanHtml.includes(t('task.p4.mandateInspect')), false);
    assert.equal(cleanHtml.includes(t('task.p4.mandateWorkspaceWrite')), false);
    assert.ok(cleanHtml.includes(t('task.p4.mandateNoteToggle')));
    assert.equal(cleanHtml.includes(t('task.p4.workspaceLabel')), false);
    assert.equal(cleanHtml.includes(t('task.branch')), false);

    // 4. Reclaimed readonly-inspect task stays continuable with fresh-code composer placeholder.
    const reclaimedTask: Task = { ...inspectTask, workspaceState: 'cleaned', canRunAgain: true };
    const reclaimedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: reclaimedTask.id,
        state: makeState({ tasks: [reclaimedTask] }),
        initialSteps: [],
        initialTurns: [
          {
            num: 1,
            at: reclaimedTask.createdAt,
            prompt: reclaimedTask.goal,
            ...(reclaimedTask.summary ? { reply: reclaimedTask.summary } : {}),
          },
        ],
      }),
    );
    assert.ok(reclaimedHtml.includes(t('task.p4.composerReclaimed')));
    assert.equal(reclaimedHtml.includes(t('task.cleanedCannotRunAgain')), false);
    assert.equal(reclaimedHtml.includes(t('task.p4.workspaceLabel')), false);

    // 5. Dirty readonly-inspect repo task surfaces DiffView and workspace cleanup without a branch.
    const dirtyTask: Task = { ...inspectTask, workspaceState: 'kept-dirty' };
    const diff: TaskDiff = {
      stat: ' notes.md | 2 ++\n 1 file changed, 2 insertions(+)',
      patch: [
        'diff --git a/notes.md b/notes.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/notes.md',
        '@@ -0,0 +1,2 @@',
        '+# Accidental Notes',
        '+Some long prose line that wraps nicely.',
      ].join('\n'),
    };
    const dirtyHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: dirtyTask.id,
        state: makeState({ tasks: [dirtyTask] }),
        initialSteps: [],
        initialTurns: [
          {
            num: 1,
            at: dirtyTask.createdAt,
            prompt: dirtyTask.goal,
            ...(dirtyTask.summary ? { reply: dirtyTask.summary } : {}),
          },
        ],
        initialDiff: diff,
      }),
    );
    assert.ok(dirtyHtml.includes('notes.md'));
    assert.ok(dirtyHtml.includes(t('task.p4.workspaceLabel')));
    assert.ok(dirtyHtml.includes(t('task.workspaceKeptDirty')));
    assert.equal(dirtyHtml.includes(`>${t('task.p4.workspaceCleanShort')}<`), false);
    assert.equal(dirtyHtml.includes(t('task.p4.deletePartial')), false);
  });

  test('TaskPage omits workspace files module and auto-allowed count, and labels startup audit as 审批方式 without 自动开始', () => {
    const task: Task = {
      id: 'task-info-clean',
      title: '整理架构文档',
      goal: '梳理模块边界并输出结论',
      status: 'done',
      runtime: 'codex',
      mandate: 'workspace-write',
      createdAt: '2026-12-04T10:00:00+08:00',
      updatedAt: '2026-12-04T10:04:00+08:00',
      summary: '已整理完成。',
      resultSummary: {
        conclusion: '已整理完成。',
        outputFilesCount: 2,
      },
    };
    const html = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: task.id,
        state: makeState({ tasks: [task] }),
        initialSteps: [],
        initialTurns: [
          {
            num: 1,
            at: task.createdAt,
            prompt: task.goal,
            reply: '已整理完成。',
          },
        ],
        initialStartupAudit: {
          id: 42,
          at: task.createdAt,
          actor: 'assistant',
          tool: 'assistant.start_task',
          effect: 'local-write',
          what: '开始任务',
          target: task.title,
          decision: 'allowed',
          decidedBy: 'approval-model',
          outcome: 'done',
          taskId: task.id,
          approvalMode: 'auto',
          proposalOutcome: 'auto_started',
          reasonCode: 'auto_allowed_judge',
        },
      }),
    );

    assert.equal(html.includes(t('task.filesTitle')), false);
    assert.equal(html.includes('工作区文件'), false);
    assert.equal(html.includes('放行了'), false);
    assert.equal(html.includes('发起确认'), false);
    assert.equal(html.includes(t('settings.audit.outcome.autoStarted')), false);
    assert.ok(html.includes(`>${t('task.p4.proposalAuditLabel')}<`));
    assert.equal(t('task.p4.proposalAuditLabel'), '审批方式');
    assert.ok(html.includes(`>${t('approval.mode.auto')}<`));

    // Also verify user-approved Ask-mode startup shows only the approval mode under 审批方式.
    const askHtml = renderToStaticMarkup(
      createElement(detailPartsMod.TaskInfoSection, {
        task,
        runtimeLabel: 'codex',
        over: true,
        startupAudit: {
          id: 43,
          at: task.createdAt,
          actor: 'assistant',
          tool: 'assistant.start_task',
          effect: 'local-write',
          what: '开始任务',
          target: task.title,
          decision: 'approved',
          decidedBy: 'user',
          outcome: 'done',
          taskId: task.id,
          approvalMode: 'ask',
          proposalOutcome: 'approved',
          reasonCode: 'ask_mode',
        },
      }),
    );
    assert.ok(askHtml.includes(`>${t('task.p4.proposalAuditLabel')}<`));
    assert.ok(askHtml.includes(`>${t('approval.mode.ask')}<`));
    assert.equal(askHtml.includes(t('settings.audit.outcome.approved')), false);
    assert.equal(askHtml.includes('发起确认'), false);
  });
});
