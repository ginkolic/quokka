// Unit tests for mobile push / lock-screen rules and EventPill compliance (#118, README §4.4 #7,
// §5.3 PhoneNotify): verifies which events push, quiet hours ("夜里先攒着" 22:00–08:00) batching
// and morning flush, and zero decision actions in notifications or event pills.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Approval, NeedsYouItem, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  DEFAULT_MOBILE_PUSH_SETTINGS,
  formatMobilePushBody,
  hasOnlyOpenAction,
  isInQuietHours,
  isPushableDecisionItem,
  mobileDecisionRoute,
  MobilePushScheduler,
  nextQuietHoursEnd,
} from '../src/lib/notifications.ts';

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
    status: 'done',
    runtime: 'codex',
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:10:00Z',
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'r-brief',
    title: '每日简报',
    kind: 'brief',
    schedule: { type: 'daily', time: '09:00', weekdays: true },
    when: '工作日 09:00',
    text: '每日简报',
    enabled: true,
    confirmed: true,
    lastRunAt: '2026-12-01T09:00:00Z',
    lastStatus: 'done',
    lastResult: '完成 2 个任务',
    createdAt: '2026-11-30T08:00:00Z',
    ...overrides,
  };
}

function localTime(year: number, month: number, day: number, hour: number, minute: number): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

test('mobile push fires only for items needing a decision and opens the phone decision route', () => {
  const scheduler = new MobilePushScheduler(DEFAULT_MOBILE_PUSH_SETTINGS);
  const daytime = localTime(2026, 12, 1, 10, 15);

  scheduler.hydrate([], []);

  // Confirm-floor approval (PhoneNotify top card): needs-you.added then approval.updated.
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
  const step1 = scheduler.applyEvent(
    {
      seq: 1,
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
    },
    daytime,
  );
  assert.deepEqual(step1, { deliverNow: [], deferred: [] });

  const step2 = scheduler.applyEvent(
    {
      seq: 2,
      at: commentApproval.createdAt,
      data: { type: 'approval.updated', approval: commentApproval },
    },
    daytime,
  );
  assert.equal(step2.deferred.length, 0);
  assert.equal(step2.deliverNow.length, 1);
  const first = step2.deliverNow[0]!;
  assert.equal(first.title, t('notify.confirmTitle', { what: commentApproval.what }));
  assert.equal(first.body, formatMobilePushBody(commentApproval.why, commentApproval));
  assert.match(first.body, /撤不回/);
  assert.deepEqual(first.route, { pathname: '/decision/[id]', params: { id: 'apr-comment-42' } });
  assert.deepEqual(first.route, mobileDecisionRoute('apr-comment-42'));
  assert.deepEqual(mobileDecisionRoute(), { pathname: '/needs-you' });
  assert.equal(hasOnlyOpenAction(first), true);

  // Reversible approval (PhoneNotify second card): approval.updated then needs-you.added.
  const pushApproval = makeApproval();
  scheduler.applyEvent(
    {
      seq: 3,
      at: pushApproval.createdAt,
      data: { type: 'approval.updated', approval: pushApproval },
    },
    daytime,
  );
  const step4 = scheduler.applyEvent(
    {
      seq: 4,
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
    },
    daytime,
  );
  assert.equal(step4.deliverNow.length, 1);
  const second = step4.deliverNow[0]!;
  assert.equal(second.title, t('notify.decisionTitle', { what: pushApproval.what }));
  assert.match(second.body, /可以撤回/);
  assert.deepEqual(second.route, mobileDecisionRoute('apr-push-1'));
  assert.equal(hasOnlyOpenAction(second), true);

  // Question item also pushes and opens decision route.
  const step5 = scheduler.applyEvent(
    {
      seq: 5,
      at: '2026-12-01T10:20:00Z',
      data: {
        type: 'needs-you.added',
        item: {
          id: 'q-brief',
          kind: 'question',
          title: '确认每日简报时间',
          why: '工作日 09:00',
          createdAt: '2026-12-01T10:20:00Z',
        },
      },
    },
    daytime,
  );
  assert.equal(step5.deliverNow.length, 1);
  assert.equal(hasOnlyOpenAction(step5.deliverNow[0]!), true);
});

test('mobile push stays silent for reports, finished/failed tasks, event feeds, and hydrated items', () => {
  const existingApproval = makeApproval({ id: 'apr-hydrated' });
  const existingItem: NeedsYouItem = {
    id: 'approval:apr-hydrated',
    kind: 'approval',
    title: existingApproval.what,
    why: existingApproval.why,
    approvalId: existingApproval.id,
    createdAt: existingApproval.createdAt,
  };
  const scheduler = new MobilePushScheduler(DEFAULT_MOBILE_PUSH_SETTINGS);
  scheduler.hydrate([existingItem], [existingApproval]);

  const daytime = localTime(2026, 12, 1, 14, 0);

  // Replaying an already-hydrated item produces nothing.
  assert.deepEqual(
    scheduler.applyEvent(
      { seq: 1, at: existingItem.createdAt, data: { type: 'needs-you.added', item: existingItem } },
      daytime,
    ),
    { deliverNow: [], deferred: [] },
  );

  // Reports (`review`) and event feeds (`event`) are not pushed.
  const reportItem: NeedsYouItem = {
    id: 'routine:r-brief',
    kind: 'review',
    title: '每日简报',
    why: '完成 2 个任务',
    source: 'routine',
    createdAt: '2026-12-01T09:00:00Z',
  };
  const feedItem: NeedsYouItem = {
    id: 'github:pr:142',
    kind: 'event',
    title: '重构会话缓存',
    why: '请求你评审',
    source: 'github',
    createdAt: '2026-12-01T09:05:00Z',
  };
  assert.equal(isPushableDecisionItem(reportItem), false);
  assert.equal(isPushableDecisionItem(feedItem), false);

  for (const [idx, eventData] of [
    { type: 'needs-you.added' as const, item: reportItem },
    { type: 'needs-you.added' as const, item: feedItem },
    { type: 'task.updated' as const, task: makeTask({ status: 'done' }) },
    {
      type: 'task.updated' as const,
      task: makeTask({ id: 'task-2', status: 'failed', error: 'err' }),
    },
    { type: 'routine.updated' as const, routine: makeRoutine() },
    {
      type: 'assistant.message' as const,
      message: { id: 1, at: '2026-12-01T14:00:00Z', role: 'assistant' as const, text: '完成' },
    },
  ].entries()) {
    assert.deepEqual(
      scheduler.applyEvent({ seq: idx + 2, at: '2026-12-01T14:00:00Z', data: eventData }, daytime),
      { deliverNow: [], deferred: [] },
    );
  }
});

test('quiet hours ("夜里先攒着") queues nighttime pushes until 08:00 and drops settled items before morning', () => {
  const quietSettings = { quietHoursEnabled: true };
  assert.equal(isInQuietHours(localTime(2026, 12, 1, 21, 59), quietSettings), false);
  assert.equal(isInQuietHours(localTime(2026, 12, 1, 22, 0), quietSettings), true);
  assert.equal(isInQuietHours(localTime(2026, 12, 2, 0, 30), quietSettings), true);
  assert.equal(isInQuietHours(localTime(2026, 12, 2, 7, 59), quietSettings), true);
  assert.equal(isInQuietHours(localTime(2026, 12, 2, 8, 0), quietSettings), false);
  assert.equal(isInQuietHours(localTime(2026, 12, 1, 23, 30), { quietHoursEnabled: false }), false);

  const lateNight = localTime(2026, 12, 1, 23, 15);
  const nextMorning = nextQuietHoursEnd(lateNight, quietSettings);
  assert.equal(nextMorning.getFullYear(), 2026);
  assert.equal(nextMorning.getMonth(), 11);
  assert.equal(nextMorning.getDate(), 2);
  assert.equal(nextMorning.getHours(), 8);
  assert.equal(nextMorning.getMinutes(), 0);

  const earlyMorning = localTime(2026, 12, 2, 3, 10);
  const sameMorning = nextQuietHoursEnd(earlyMorning, quietSettings);
  assert.equal(sameMorning.getDate(), 2);
  assert.equal(sameMorning.getHours(), 8);

  const scheduler = new MobilePushScheduler(quietSettings);
  scheduler.hydrate([], []);

  // Two approvals arrive during quiet hours: both queue instead of ringing at night.
  const apr1 = makeApproval({ id: 'apr-night-1', what: '推送分支 fix-ci 到 origin' });
  const apr2 = makeApproval({
    id: 'apr-night-2',
    what: '在讨论 #42 发表评论',
    confirmFloor: true,
    reversible: false,
  });

  scheduler.applyEvent(
    { seq: 1, at: apr1.createdAt, data: { type: 'approval.updated', approval: apr1 } },
    lateNight,
  );
  const queued1 = scheduler.applyEvent(
    {
      seq: 2,
      at: apr1.createdAt,
      data: {
        type: 'needs-you.added',
        item: {
          id: 'approval:apr-night-1',
          kind: 'approval',
          title: apr1.what,
          why: apr1.why,
          approvalId: apr1.id,
          createdAt: apr1.createdAt,
        },
      },
    },
    lateNight,
  );
  assert.equal(queued1.deliverNow.length, 0);
  assert.equal(queued1.deferred.length, 1);

  scheduler.applyEvent(
    { seq: 3, at: apr2.createdAt, data: { type: 'approval.updated', approval: apr2 } },
    earlyMorning,
  );
  const queued2 = scheduler.applyEvent(
    {
      seq: 4,
      at: apr2.createdAt,
      data: {
        type: 'needs-you.added',
        item: {
          id: 'approval:apr-night-2',
          kind: 'approval',
          title: apr2.what,
          why: apr2.why,
          approvalId: apr2.id,
          createdAt: apr2.createdAt,
        },
      },
    },
    earlyMorning,
  );
  assert.equal(queued2.deliverNow.length, 0);
  assert.equal(queued2.deferred.length, 1);
  assert.equal(scheduler.pendingDeferredCount, 2);

  // Still quiet at 07:59 -> flush returns empty.
  assert.deepEqual(scheduler.flushDeferred(localTime(2026, 12, 2, 7, 59)), []);
  assert.equal(scheduler.pendingDeferredCount, 2);

  // First approval was already handled on desktop overnight -> dropped from morning batch.
  scheduler.applyEvent(
    {
      seq: 5,
      at: '2026-12-02T05:00:00Z',
      data: { type: 'approval.updated', approval: { ...apr1, state: 'approved' } },
    },
    localTime(2026, 12, 2, 5, 0),
  );
  assert.equal(scheduler.pendingDeferredCount, 1);

  // At 08:00 morning -> remaining waiting approval flushes in batch and queue empties.
  const morningBatch = scheduler.flushDeferred(localTime(2026, 12, 2, 8, 0));
  assert.equal(morningBatch.length, 1);
  assert.equal(morningBatch[0]?.approvalId, 'apr-night-2');
  assert.equal(hasOnlyOpenAction(morningBatch[0]!), true);
  assert.equal(scheduler.pendingDeferredCount, 0);
});

test('hasOnlyOpenAction rejects decision actions and EventPill uses 44px touch target with open-only navigation', () => {
  assert.equal(
    hasOnlyOpenAction({ actions: [{ kind: 'open', label: t('notify.actionOpen') }] }),
    true,
  );
  assert.equal(hasOnlyOpenAction({ actions: [] }), false);
  assert.equal(
    hasOnlyOpenAction({
      actions: [
        { kind: 'open', label: t('notify.actionOpen') },
        { kind: 'deny', label: t('approval.deny') },
      ],
    }),
    false,
  );
  assert.equal(
    hasOnlyOpenAction({ actions: [{ kind: 'approve', label: t('approval.approveOnce') }] }),
    false,
  );

  const pillSource = readFileSync(
    fileURLToPath(new URL('../src/components/event-pill.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(pillSource, /minHeight:\s*theme\.size\.touch/);
  assert.match(pillSource, /useSettle\(\)/);
  assert.match(pillSource, /mobileDecisionRoute/);
  assert.match(pillSource, /accessibilityLiveRegion="polite"/);
  assert.doesNotMatch(pillSource, /decideApproval|approval\.approveOnce|approval\.deny/);
});

test('a reminder is pushed each time it is due and is held at night like the rest', () => {
  const scheduler = new MobilePushScheduler({ quietHoursEnabled: true });
  const reminder = (createdAt: string): NeedsYouItem => ({
    id: 'routine:r-water',
    kind: 'event',
    title: '喝水',
    why: '你设的提醒',
    source: 'routine',
    url: '/assistant',
    createdAt,
  });
  const added = (item: NeedsYouItem, now: Date) =>
    scheduler.applyEvent(
      { seq: 1, at: item.createdAt, data: { type: 'needs-you.added', item } },
      now,
    );
  scheduler.hydrate([], []);
  const day = localTime(2026, 12, 1, 10, 0);
  const first = added(reminder('2026-12-01T02:00:00Z'), day);
  assert.equal(first.deliverNow[0]?.title, t('notify.reminderTitle', { what: '喝水' }));
  assert.equal(added(reminder('2026-12-01T02:00:00Z'), day).deliverNow.length, 0);
  assert.equal(added(reminder('2026-12-01T03:00:00Z'), day).deliverNow.length, 1);

  // Dealt with before morning, so nothing is left to send.
  const night = localTime(2026, 12, 1, 23, 0);
  assert.equal(added(reminder('2026-12-01T15:00:00Z'), night).deferred.length, 1);
  assert.equal(scheduler.pendingDeferredCount, 1);
  scheduler.applyEvent(
    { seq: 2, at: '', data: { type: 'needs-you.removed', id: 'routine:r-water' } },
    night,
  );
  assert.equal(scheduler.pendingDeferredCount, 0);

  const missed = { ...reminder('2026-12-01T04:00:00Z'), id: 'routine:r-once', url: '/routines' };
  assert.equal(added(missed, day).deliverNow.length, 0);
});

test('an urgent finding is pushed once and waits out quiet hours', () => {
  const scheduler = new MobilePushScheduler({ quietHoursEnabled: true });
  scheduler.hydrate([], []);
  const added = (id: string, now: Date, notify = true) =>
    scheduler.applyEvent(
      {
        seq: 1,
        at: '',
        data: {
          type: 'needs-you.added',
          item: {
            id,
            kind: 'event',
            source: 'proactivity',
            title: 'PR #88 的 CI 失败',
            why: '你在盯这个 PR',
            createdAt: '2026-12-01T02:00:00Z',
            ...(notify ? { notify } : {}),
          },
        },
      },
      now,
    );
  const day = localTime(2026, 12, 1, 10, 0);
  const [sent] = added('a', day).deliverNow;
  assert.equal(sent?.title, t('notify.findingTitle', { what: 'PR #88 的 CI 失败' }));
  assert.deepEqual(sent?.route, mobileDecisionRoute());
  assert.equal(added('a', day).deliverNow.length, 0);
  assert.equal(added('b', day, false).deliverNow.length, 0);
  assert.equal(added('c', localTime(2026, 12, 1, 23, 0)).deferred.length, 1);
});
