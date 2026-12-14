import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { NeedsYouItem, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';

type TaskNextCardModule = typeof import('../src/components/task-next-card.tsx');
type NeedsYouRowModule = typeof import('../src/components/needs-you-row.tsx');
type TaskResultCardModule = typeof import('../src/components/task-result-card.tsx');

function makePendingTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-closure-1',
    title: '评估架构演进方案',
    goal: '对比方案 A 与方案 B',
    status: 'waiting',
    runtime: 'agy',
    workspaceState: 'active',
    canRunAgain: true,
    createdAt: '2026-12-06T08:00:00Z',
    updatedAt: '2026-12-06T08:15:00Z',
    closure: {
      stage: 'pending-next',
      reasonLabel: '待选方案',
      headline: '方案 A 与方案 B 对比已完成，请选择推进路径',
      pendingChecks: ['确认采用方案 A 还是方案 B', '是否补充预算测算'],
      nextActions: [
        {
          id: 'pick-a',
          label: '按方案 A 细化落地清单',
          summary: '在当前工作区继续生成里程碑与风险表',
          executor: 'worker',
          instruction: '采用方案 A，补充落地清单',
          primary: true,
        },
        {
          id: 'send-feishu',
          label: '发飞书同步团队',
          summary: '在当前任务经确认后发送到团队群',
          executor: 'worker',
          capabilityHint: '飞书',
          crossesBoundary: true,
          instruction: '将方案结论起草并发送飞书消息',
        },
      ],
      reviewItemId: 'review:task-closure-1',
      updatedAt: '2026-12-06T08:15:00Z',
    },
    ...overrides,
  };
}

describe('TaskNextCard, NeedsYouRow review, and TaskResultCard pending-next', () => {
  let nextCardMod: TaskNextCardModule;
  let rowMod: NeedsYouRowModule;
  let resultCardMod: TaskResultCardModule;

  before(async () => {
    nextCardMod = await loadWebModule<TaskNextCardModule>('/src/components/task-next-card.tsx');
    rowMod = await loadWebModule<NeedsYouRowModule>('/src/components/needs-you-row.tsx');
    resultCardMod = await loadWebModule<TaskResultCardModule>(
      '/src/components/task-result-card.tsx',
    );
  });

  test('renders dynamic next actions, pendingChecks, and universal settle/discard buttons', () => {
    const task = makePendingTask();
    const html = renderToStaticMarkup(createElement(nextCardMod.TaskNextCard, { task }));
    assert.ok(html.includes(t('task.closure.pendingTitle')));
    assert.ok(html.includes('待选方案'));
    assert.ok(html.includes('方案 A 与方案 B 对比已完成，请选择推进路径'));
    assert.ok(html.includes('确认采用方案 A 还是方案 B'));
    assert.ok(html.includes('按方案 A 细化落地清单'));
    assert.ok(html.includes('发飞书同步团队'));
    assert.ok(html.includes(t('task.closure.executorConfirmWithCap', { capability: '飞书' })));
    assert.ok(html.includes(t('task.closure.settle')));
    assert.ok(html.includes(t('task.closure.discard')));
  });

  test('renders quiet external-wait card when closure.stage is watching', () => {
    const task = makePendingTask({
      status: 'done',
      closure: {
        stage: 'watching',
        headline: 'PR 已创建，等待审核与合并',
        nextActions: [],
        watch: {
          kind: 'event-source',
          summary: 'PR #88 等待合并',
          detail: 'CI 检查运行中',
          url: 'https://github.com/owner/repo/pull/88',
          updatedAt: '2026-12-06T08:20:00Z',
        },
        updatedAt: '2026-12-06T08:20:00Z',
      },
    });
    const html = renderToStaticMarkup(createElement(nextCardMod.TaskNextCard, { task }));
    assert.ok(html.includes(t('task.closure.watchingTitle')));
    assert.ok(html.includes('PR #88 等待合并'));
    assert.ok(html.includes('href="https://github.com/owner/repo/pull/88"'));
    assert.ok(html.includes(t('task.closure.settle')));
    assert.equal(html.includes(t('task.closure.discard')), false);
  });

  test('NeedsYouRow renders review item pointing to the task page without direct side-effect button', () => {
    const task = makePendingTask();
    const item: NeedsYouItem = {
      id: 'review:task-closure-1',
      kind: 'review',
      title: task.title,
      why: task.closure!.headline,
      createdAt: task.updatedAt,
      taskId: task.id,
      suggestion: '按方案 A 细化落地清单',
    };
    const html = renderToStaticMarkup(
      createElement(rowMod.NeedsYouRow, {
        item,
        task,
        now: Date.parse('2026-12-06T08:20:00Z'),
        canAsk: true,
      }),
    );
    assert.ok(html.includes(task.title));
    assert.ok(html.includes(`/tasks/${task.id}`));
    assert.ok(html.includes(t('today.reviewAction')));
  });

  test('TaskResultCard surfaces pending-next truthfully with quick actions and settle', () => {
    const task = makePendingTask();
    const html = renderToStaticMarkup(
      createElement(resultCardMod.TaskResultCard, {
        task,
        resultKey: `${task.id}:1`,
        now: Date.parse('2026-12-06T08:20:00Z'),
      }),
    );
    assert.ok(html.includes('border-status-needs-you'));
    assert.ok(html.includes('按方案 A 细化落地清单'));
    assert.ok(html.includes(t('task.closure.settle')));
    assert.ok(html.includes(t('task.closure.viewAllOptions')));
  });

  test('TaskFinishedLine shows the result where it arrived, and only the title row without one', async () => {
    const { TaskFinishedLine } = await loadWebModule<
      typeof import('../src/components/task-finished-line.tsx')
    >('/src/components/task-finished-line.tsx');
    const { closure: _, ...settled } = makePendingTask({ status: 'done' });
    const render = (task: Task) =>
      renderToStaticMarkup(createElement(TaskFinishedLine, { task, at: '2026-12-06T08:15:00Z' }));

    const done = render({ ...settled, resultSummary: { conclusion: '选方案 A，迁移成本最低' } });
    assert.ok(done.includes(settled.title));
    assert.ok(done.includes(t('task.status.done')));
    assert.ok(done.includes('选方案 A，迁移成本最低'));
    assert.ok(done.includes('line-clamp-2'));

    assert.ok(render(makePendingTask()).includes('请选择推进路径'));
    assert.equal(
      render({ ...settled, summary: t('task.noSummary') }).includes('line-clamp-2'),
      false,
    );
    assert.ok(
      render({ ...settled, status: 'failed', error: '额度用完了，没有执行' }).includes(
        'text-status-failed',
      ),
    );
  });
});
