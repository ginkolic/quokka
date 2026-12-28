// Unit tests for desktop system notifications (#118, README §4.4 #7, §5.9 DesktopNotify):
// verifies which events trigger notifications, which stay silent, and that desktop notifications
// only open the app at the target item with zero approve/deny actions.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Approval, NeedsYouItem, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  buildElectronNotificationOptions,
  formatDecisionNotificationBody,
  isDecisionNeedsYouItem,
  NotificationTracker,
  shouldSuppressDesktopNotification,
  type DesktopNotificationPayload,
} from '../src/notifications.ts';

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'apr-push-1',
    taskId: 'task-ci',
    runtime: 'codex',
    what: '推送分支 fix-ci 到 origin',
    where: 'acme/web',
    preview: 'git push origin fix-ci',
    why: 'codex 说测试已修好',
    effect: 'external-write',
    reversible: true,
    confirmFloor: false,
    state: 'waiting',
    answers: ['once', 'task', 'always', 'deny'],
    createdAt: '2026-12-01T08:04:00Z',
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: '修复 #123 的 CI 失败',
    goal: '修一下 #123 的 CI',
    status: 'running',
    runtime: 'codex',
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:05:00Z',
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'r-trend',
    title: 'GitHub 趋势',
    kind: 'check',
    schedule: { type: 'daily', time: '08:30', weekdays: false },
    when: '每天 08:30',
    text: '检查趋势榜',
    enabled: true,
    confirmed: true,
    lastRunAt: '2026-12-01T08:30:00Z',
    lastStatus: 'done',
    lastResult: 'diagram-design 升了 5 位',
    createdAt: '2026-11-30T08:00:00Z',
    ...overrides,
  };
}

test('desktop notifications fire for decisions in both event orders and distinguish confirm-floor', () => {
  const notifications: DesktopNotificationPayload[] = [];
  const counts: number[] = [];
  const tracker = new NotificationTracker({
    onNeedsYouCount: (n) => counts.push(n),
    onNotify: (payload) => notifications.push(payload),
  });

  tracker.hydrate([], [], []);
  assert.deepEqual(counts, [0]);
  assert.equal(notifications.length, 0);

  // Daemon real order: needs-you.added first, immediately followed by approval.updated.
  const pushApproval = makeApproval();
  tracker.applyEvent({
    seq: 1,
    at: pushApproval.createdAt,
    data: {
      type: 'needs-you.added',
      item: {
        id: 'approval:apr-push-1',
        kind: 'approval',
        title: pushApproval.what,
        why: pushApproval.why,
        approvalId: pushApproval.id,
        taskId: pushApproval.taskId,
        createdAt: pushApproval.createdAt,
      },
    },
  });
  assert.equal(notifications.length, 0);
  tracker.applyEvent({
    seq: 2,
    at: pushApproval.createdAt,
    data: { type: 'approval.updated', approval: pushApproval },
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.kind, 'approval');
  assert.equal(notifications[0]?.title, t('notify.decisionTitle', { what: pushApproval.what }));
  assert.equal(
    notifications[0]?.body,
    formatDecisionNotificationBody(pushApproval.why, pushApproval),
  );
  assert.match(notifications[0]?.body ?? '', /可以撤回/);
  assert.equal(notifications[0]?.route, '/today?approval=apr-push-1');
  assert.deepEqual(notifications[0]?.actions, [{ kind: 'open', label: t('notify.actionOpen') }]);

  // Reverse order: approval.updated first, then needs-you.added (confirm-floor).
  const commentApproval = makeApproval({
    id: 'apr-comment-42',
    taskId: 'assistant',
    runtime: 'assistant',
    what: '在讨论 #42 发表评论',
    why: '以你的身份公开发布',
    effect: 'public',
    reversible: false,
    confirmFloor: true,
    answers: ['once', 'deny'],
  });
  tracker.applyEvent({
    seq: 3,
    at: commentApproval.createdAt,
    data: { type: 'approval.updated', approval: commentApproval },
  });
  tracker.applyEvent({
    seq: 4,
    at: commentApproval.createdAt,
    data: {
      type: 'needs-you.added',
      item: {
        id: 'approval:apr-comment-42',
        kind: 'approval',
        title: commentApproval.what,
        why: commentApproval.why,
        approvalId: commentApproval.id,
        createdAt: commentApproval.createdAt,
      },
    },
  });
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1]?.title, t('notify.confirmTitle', { what: commentApproval.what }));
  assert.match(notifications[1]?.body ?? '', /撤不回/);
  // Watched main-conversation assistant approvals open /chat (and suppress when Chat is focused).
  assert.equal(notifications[1]?.route, '/chat');

  // Unwatched routine approvals belong in Needs you, never Conversation, so they route to /today.
  const routineApproval = makeApproval({
    id: 'apr-routine-7',
    taskId: 'assistant',
    runtime: 'pi',
    routineId: 'rt-daily',
    routineTitle: '每日巡检',
    expiresAt: '2026-12-01T08:19:00Z',
    reasonCode: 'proposal_unwatched',
    what: '开始任务「自动修复」',
    why: '无人值守任务，默认需要确认',
  });
  tracker.applyEvent({
    seq: 5,
    at: routineApproval.createdAt,
    data: {
      type: 'needs-you.added',
      item: {
        id: 'approval:apr-routine-7',
        kind: 'approval',
        title: routineApproval.what,
        why: routineApproval.why,
        approvalId: routineApproval.id,
        taskId: 'assistant',
        createdAt: routineApproval.createdAt,
      },
    },
  });
  tracker.applyEvent({
    seq: 6,
    at: routineApproval.createdAt,
    data: { type: 'approval.updated', approval: routineApproval },
  });
  assert.equal(notifications.length, 3);
  assert.equal(notifications[2]?.route, '/today?approval=apr-routine-7');
  assert.equal(
    shouldSuppressDesktopNotification('http://127.0.0.1:4747/chat', notifications[2]!.route, true),
    false,
  );
  assert.equal(
    shouldSuppressDesktopNotification('http://127.0.0.1:4747/chat', notifications[1]!.route, true),
    true,
  );

  // Question items also require a decision and open /today.
  tracker.applyEvent({
    seq: 7,
    at: '2026-12-01T08:06:00Z',
    data: {
      type: 'needs-you.added',
      item: {
        id: 'q-1',
        kind: 'question',
        title: '确认每日简报时间',
        why: '工作日 09:00',
        createdAt: '2026-12-01T08:06:00Z',
      },
    },
  });
  assert.equal(notifications.length, 4);
  assert.equal(notifications[3]?.kind, 'question');
  assert.equal(notifications[3]?.route, '/today');

  // Subsequent updates to an already-notified approval never double-notify.
  tracker.applyEvent({
    seq: 8,
    at: '2026-12-01T08:07:00Z',
    data: { type: 'approval.updated', approval: { ...pushApproval, state: 'approved' } },
  });
  assert.equal(notifications.length, 4);
});

test('desktop notifications never fire for reports, event feeds, finished/failed tasks, or settled approvals', () => {
  const notifications: DesktopNotificationPayload[] = [];
  const counts: number[] = [];
  const tracker = new NotificationTracker({
    onNeedsYouCount: (n) => counts.push(n),
    onNotify: (payload) => notifications.push(payload),
  });

  tracker.hydrate([], [], [makeTask()]);

  // Routine report in Needs you (`kind: 'review'`) updates badge count, never pushes.
  const briefReport: NeedsYouItem = {
    id: 'routine:brief',
    kind: 'review',
    title: '每日简报',
    why: '完成 2 个任务，没有失败',
    source: 'routine',
    createdAt: '2026-12-01T09:00:00Z',
  };
  assert.equal(isDecisionNeedsYouItem(briefReport), false);
  tracker.applyEvent({
    seq: 1,
    at: briefReport.createdAt,
    data: { type: 'needs-you.added', item: briefReport },
  });

  // Passive event feed item (`kind: 'event'`) updates badge count, never pushes.
  const githubEvent: NeedsYouItem = {
    id: 'github:pr:acme/web:142',
    kind: 'event',
    title: '重构会话缓存',
    why: '请求你评审 · acme/web #142',
    source: 'github',
    createdAt: '2026-12-01T09:01:00Z',
  };
  assert.equal(isDecisionNeedsYouItem(githubEvent), false);
  tracker.applyEvent({
    seq: 2,
    at: githubEvent.createdAt,
    data: { type: 'needs-you.added', item: githubEvent },
  });

  // Finished, failed, and stopped tasks never trigger desktop system notifications.
  tracker.applyEvent({
    seq: 3,
    at: '2026-12-01T09:02:00Z',
    data: { type: 'task.updated', task: makeTask({ status: 'done', summary: '全部通过' }) },
  });
  tracker.applyEvent({
    seq: 4,
    at: '2026-12-01T09:03:00Z',
    data: {
      type: 'task.updated',
      task: makeTask({ id: 'task-2', status: 'failed', error: '超时' }),
    },
  });
  tracker.applyEvent({
    seq: 5,
    at: '2026-12-01T09:04:00Z',
    data: { type: 'task.updated', task: makeTask({ id: 'task-3', status: 'stopped' }) },
  });

  // Routine updates, chat messages, and already-settled approvals never push.
  tracker.applyEvent({
    seq: 6,
    at: '2026-12-01T09:05:00Z',
    data: { type: 'routine.updated', routine: makeRoutine() },
  });
  tracker.applyEvent({
    seq: 7,
    at: '2026-12-01T09:06:00Z',
    data: {
      type: 'assistant.message',
      message: { id: 10, at: '2026-12-01T09:06:00Z', role: 'assistant', text: '好了' },
    },
  });
  const settledApproval = makeApproval({ id: 'apr-old', state: 'expired' });
  tracker.applyEvent({
    seq: 8,
    at: '2026-12-01T09:07:00Z',
    data: { type: 'approval.updated', approval: settledApproval },
  });
  tracker.applyEvent({
    seq: 9,
    at: '2026-12-01T09:07:00Z',
    data: {
      type: 'needs-you.added',
      item: {
        id: 'approval:apr-old',
        kind: 'approval',
        title: settledApproval.what,
        why: settledApproval.why,
        approvalId: settledApproval.id,
        createdAt: settledApproval.createdAt,
      },
    },
  });

  assert.equal(notifications.length, 0);
  // Badge count still reflects Needs you items.
  assert.equal(tracker.needsYouCount, 3);
  assert.ok(counts.includes(2));
});

test('desktop notification options offer only Open and never include approve, deny, or reply actions', () => {
  const payload: DesktopNotificationPayload = {
    id: 'approval:apr-1',
    kind: 'approval',
    title: t('notify.decisionTitle', { what: '推送分支 fix-ci 到 origin' }),
    body: 'codex 说测试已修好 · 可以撤回',
    route: '/today?approval=apr-1',
    actions: [{ kind: 'open', label: t('notify.actionOpen') }],
    approvalId: 'apr-1',
  };

  const macOptions = buildElectronNotificationOptions(payload, 'darwin');
  assert.equal(macOptions.title, payload.title);
  assert.equal(macOptions.body, payload.body);
  assert.deepEqual(macOptions.actions, [{ type: 'button', text: '打开' }]);
  assert.equal('hasReply' in macOptions, false);

  for (const platform of ['win32', 'linux'] as const) {
    const opts = buildElectronNotificationOptions(payload, platform);
    assert.equal(opts.actions, undefined);
    assert.equal('hasReply' in opts, false);
  }

  // Verify main.ts never invokes approval decision APIs from desktop notifications.
  const mainSource = readFileSync(
    fileURLToPath(new URL('../src/main.ts', import.meta.url)),
    'utf8',
  );
  assert.doesNotMatch(mainSource, /\/approvals\/[^'"]*decision/);
  assert.match(mainSource, /buildElectronNotificationOptions/);
  assert.match(mainSource, /notification\.on\('click',\s*openTarget\)/);
  assert.match(mainSource, /notification\.on\('action',\s*openTarget\)/);
});

test('shouldSuppressDesktopNotification normalizes Today and Conversation routes and respects window focus', () => {
  assert.equal(
    shouldSuppressDesktopNotification('http://127.0.0.1:4747/', '/today?approval=apr-1', true),
    false,
  );
  assert.equal(shouldSuppressDesktopNotification('http://127.0.0.1:4747/', '/chat', true), true);
  assert.equal(
    shouldSuppressDesktopNotification('http://127.0.0.1:4747/today', '/today?approval=apr-1', true),
    true,
  );
  assert.equal(
    shouldSuppressDesktopNotification(
      'http://127.0.0.1:4747/needs-you',
      '/today?approval=apr-1',
      true,
    ),
    true,
  );
  assert.equal(
    shouldSuppressDesktopNotification('http://127.0.0.1:4747/chat', '/today?approval=apr-1', true),
    false,
  );
  assert.equal(
    shouldSuppressDesktopNotification(
      'http://127.0.0.1:4747/today',
      '/today?approval=apr-1',
      false,
    ),
    false,
  );
});

test('a reminder notifies each time it is due; a missed check only waits in Needs you', () => {
  const notifications: DesktopNotificationPayload[] = [];
  const tracker = new NotificationTracker({
    onNeedsYouCount: () => {},
    onNotify: (payload) => notifications.push(payload),
  });
  const reminder = (createdAt: string): NeedsYouItem => ({
    id: 'routine:r-water',
    kind: 'event',
    title: '喝水',
    why: '你设的提醒',
    source: 'routine',
    url: '/assistant',
    createdAt,
  });
  const added = (item: NeedsYouItem) =>
    tracker.applyEvent({ seq: 1, at: item.createdAt, data: { type: 'needs-you.added', item } });

  // One from before this start is already in the list and stays quiet.
  tracker.hydrate([reminder('2026-12-01T09:00:00Z')], [], []);
  added(reminder('2026-12-01T09:00:00Z'));
  assert.equal(notifications.length, 0);

  // Due again while the last one is still open: same item, new moment.
  added(reminder('2026-12-01T10:00:00Z'));
  added(reminder('2026-12-01T10:00:00Z'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.kind, 'reminder');
  assert.equal(notifications[0]?.title, t('notify.reminderTitle', { what: '喝水' }));
  assert.equal(notifications[0]?.route, '/today');

  added({ ...reminder('2026-12-01T11:00:00Z'), id: 'routine:r-once', url: '/routines' });
  assert.equal(notifications.length, 1);
});

test('an urgent finding notifies once; other passive events stay quiet', () => {
  const notifications: DesktopNotificationPayload[] = [];
  const tracker = new NotificationTracker({
    onNeedsYouCount: () => {},
    onNotify: (n) => notifications.push(n),
  });
  const item = (id: string, notify?: boolean): NeedsYouItem => ({
    id,
    kind: 'event',
    source: 'proactivity',
    title: 'PR #88 的 CI 失败',
    why: '你在盯这个 PR',
    createdAt: '2026-12-01T08:04:00Z',
    ...(notify ? { notify } : {}),
  });
  for (const [seq, added] of [item('a', true), item('a', true), item('b')].entries())
    tracker.applyEvent({
      seq: seq + 1,
      at: added.createdAt,
      data: { type: 'needs-you.added', item: added },
    });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.kind, 'finding');
  assert.equal(notifications[0]?.route, '/today');
  assert.deepEqual(notifications[0]?.actions, [{ kind: 'open', label: t('notify.actionOpen') }]);

  // Watched PR CI failure (`kind: 'review'` with `notify: true`) also notifies once,
  // while ordinary completed-task review items without `notify` stay quiet.
  const ciFailure: NeedsYouItem = {
    id: 'review:task-ci-1',
    kind: 'review',
    title: 'Fix OAuth callback',
    why: 'PR CI 检查失败：unit-tests failed',
    taskId: 'task-ci-1',
    notify: true,
    createdAt: '2026-12-01T08:05:00Z',
  };
  const ordinaryReview: NeedsYouItem = {
    id: 'review:task-normal-1',
    kind: 'review',
    title: 'Refactor helper',
    why: '改动已完成，等待决定下一步',
    taskId: 'task-normal-1',
    createdAt: '2026-12-01T08:06:00Z',
  };
  tracker.applyEvent({
    seq: 4,
    at: ciFailure.createdAt,
    data: { type: 'needs-you.added', item: ciFailure },
  });
  tracker.applyEvent({
    seq: 5,
    at: ordinaryReview.createdAt,
    data: { type: 'needs-you.added', item: ordinaryReview },
  });
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1]?.kind, 'finding');
  assert.equal(notifications[1]?.title, t('notify.findingTitle', { what: 'Fix OAuth callback' }));
});
