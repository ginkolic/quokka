import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NeedsYouItem, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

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
    mandate: 'workspace-write',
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
          summary: '回到对话起草并经确认后发送',
          executor: 'assistant',
          capabilityHint: '飞书',
          crossesBoundary: true,
          instruction: '将方案结论起草成飞书消息',
        },
      ],
      reviewItemId: 'review:task-closure-1',
      updatedAt: '2026-12-06T08:15:00Z',
    },
    ...overrides,
  };
}

describe('TaskNextCard, NeedsYouRow review, and TaskResultCard pending-next', () => {
  let vite: ViteDevServer;
  let nextCardMod: TaskNextCardModule;
  let rowMod: NeedsYouRowModule;
  let resultCardMod: TaskResultCardModule;

  before(async () => {
    vite = await createServer({
      root: webRoot,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    nextCardMod = (await vite.ssrLoadModule(
      '/src/components/task-next-card.tsx',
    )) as TaskNextCardModule;
    rowMod = (await vite.ssrLoadModule('/src/components/needs-you-row.tsx')) as NeedsYouRowModule;
    resultCardMod = (await vite.ssrLoadModule(
      '/src/components/task-result-card.tsx',
    )) as TaskResultCardModule;
  });

  after(async () => {
    await vite.close();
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
    assert.ok(html.includes(t('task.closure.executorAssistantWithCap', { capability: '飞书' })));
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
});
