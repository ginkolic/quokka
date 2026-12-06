import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task } from '@quokka/protocol';
import {
  isPendingNextTask,
  isWatchingTask,
  taskLine,
  taskResultNoticeTask,
  taskRowTime,
} from '../src/derived.ts';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: '修复移动端输入框对齐',
    goal: '修复高度与对齐',
    status: 'waiting',
    runtime: 'agy',
    createdAt: '2026-12-06T08:00:00.000Z',
    updatedAt: '2026-12-06T08:10:00.000Z',
    canRunAgain: true,
    ...overrides,
  };
}

test('isPendingNextTask and isWatchingTask distinguish closure stages cleanly', () => {
  const pending = makeTask({
    status: 'waiting',
    closure: {
      stage: 'pending-next',
      reasonLabel: '未推送',
      headline: '已提交 1 个本地 commit，尚未推送',
      nextActions: [
        {
          id: 'push',
          label: '推送分支到远端',
          summary: '将本地提交推到远端仓库',
          executor: 'tool',
          toolRef: 'task.push',
          instruction: '推送分支',
          primary: true,
        },
      ],
      updatedAt: '2026-12-06T08:10:00.000Z',
    },
  });
  assert.equal(isPendingNextTask(pending), true);
  assert.equal(isWatchingTask(pending), false);

  const waitingOnApproval = makeTask({ status: 'waiting' });
  assert.equal(isPendingNextTask(waitingOnApproval), false);

  const watching = makeTask({
    status: 'done',
    closure: {
      stage: 'watching',
      headline: 'PR 已创建，等待合并',
      nextActions: [],
      watch: {
        kind: 'event-source',
        summary: 'PR #88 等待审核与合并',
        url: 'https://github.com/owner/repo/pull/88',
        updatedAt: '2026-12-06T08:12:00.000Z',
      },
      updatedAt: '2026-12-06T08:12:00.000Z',
    },
  });
  assert.equal(isPendingNextTask(watching), false);
  assert.equal(isWatchingTask(watching), true);
});

test('taskLine and taskRowTime surface factual closure copy instead of fake done', () => {
  const pending = makeTask({
    status: 'waiting',
    closure: {
      stage: 'pending-next',
      reasonLabel: '未推送',
      headline: '已在 fix/composer 分支提交 1 个 commit，尚未推送',
      nextActions: [],
      updatedAt: '2026-12-06T08:10:00.000Z',
    },
  });
  assert.equal(taskLine(pending), '已在 fix/composer 分支提交 1 个 commit，尚未推送');
  assert.deepEqual(taskRowTime(pending, Date.parse('2026-12-06T08:12:00.000Z')), {
    short: '2分钟前',
    full: '2分钟前 结束本轮',
  });

  const watching = makeTask({
    status: 'done',
    closure: {
      stage: 'watching',
      headline: 'PR 已创建',
      nextActions: [],
      watch: {
        kind: 'event-source',
        summary: 'PR #88 等待合并',
        updatedAt: '2026-12-06T08:12:00.000Z',
      },
      updatedAt: '2026-12-06T08:12:00.000Z',
    },
  });
  assert.equal(taskLine(watching), 'PR #88 等待合并');
});

test('taskResultNoticeTask recognizes pending-next notices so Conversation renders TaskResultCard', () => {
  const pending = makeTask({
    status: 'waiting',
    closure: {
      stage: 'pending-next',
      reasonLabel: '待选方案',
      headline: '报告已生成，请选择推进路径',
      nextActions: [],
      updatedAt: '2026-12-06T08:10:00.000Z',
    },
  });
  const noticeText = '任务「修复移动端输入框对齐」阶段完成，待你决定下一步';
  assert.equal(
    taskResultNoticeTask(
      {
        id: 1,
        role: 'notice',
        text: noticeText,
        at: '2026-12-06T08:10:00.000Z',
        taskIds: [pending.id],
      },
      [pending],
    )?.id,
    pending.id,
  );
});
