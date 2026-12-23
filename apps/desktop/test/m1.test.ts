// Unit tests for M1 modules: quokka:// deep links, Calm notification tracker, and window geometry
// clamping/persistence.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Approval, NeedsYouItem, Task } from '@quokka/protocol';
import { findDeepLinkArg, parseDeepLink } from '../src/deep-link.ts';
import {
  isStartupOrSessionUrl,
  navigateHistory,
  navigateWindow,
  type NavigableWindowLike,
} from '../src/navigation.ts';
import { NotificationTracker, type DesktopNotificationPayload } from '../src/notifications.ts';
import {
  clampWindowState,
  DEFAULT_WINDOW_STATE,
  isPersistableBounds,
  loadWindowState,
  reclaimOffscreenBounds,
  saveWindowState,
} from '../src/window-state.ts';

test('parseDeepLink maps quokka:// URLs to SPA routes and rejects unsafe targets', () => {
  assert.equal(parseDeepLink('quokka://today'), '/today');
  assert.equal(parseDeepLink('quokka://today?approval=apr-123'), '/today?approval=apr-123');
  assert.equal(parseDeepLink('quokka://needs-you'), '/needs-you');
  assert.equal(parseDeepLink('quokka://needs-you?approval=apr-123'), '/needs-you?approval=apr-123');
  assert.equal(parseDeepLink('quokka://approval/apr_99'), '/needs-you?approval=apr_99');
  assert.equal(parseDeepLink('quokka://tasks/task-42'), '/tasks/task-42');
  assert.equal(parseDeepLink('quokka://tasks'), '/tasks');
  assert.equal(parseDeepLink('quokka://assistant'), '/assistant');
  assert.equal(parseDeepLink('quokka://routines'), '/routines');
  assert.equal(
    parseDeepLink('quokka://routines/brief-daily/runs/run-9'),
    '/routines/brief-daily/runs/run-9',
  );
  assert.equal(parseDeepLink('quokka://settings'), '/settings');
  assert.equal(parseDeepLink('quokka://settings/devices'), '/settings/devices');
  assert.equal(
    parseDeepLink('quokka://settings/records?tab=usage&range=today'),
    '/settings/records?tab=usage&range=today',
  );

  // Rejects bad schemes, unknown hosts, invalid sections, and path traversal.
  assert.equal(parseDeepLink('https://example.com/needs-you'), undefined);
  assert.equal(parseDeepLink('quokka://unknown'), undefined);
  assert.equal(parseDeepLink('quokka://settings/nonexistent'), undefined);
  assert.equal(parseDeepLink('quokka://routines/r1/bad/run1'), undefined);
  assert.equal(parseDeepLink('quokka://tasks/../../etc/passwd'), undefined);
  assert.equal(parseDeepLink('quokka://approval/bad%20id'), undefined);

  assert.equal(
    findDeepLinkArg(['Quokka.exe', '--flag', 'quokka://needs-you?approval=apr-7']),
    '/needs-you?approval=apr-7',
  );
  assert.equal(findDeepLinkArg(['Quokka.exe', '--hidden']), undefined);
});

test('NotificationTracker suppresses initial hydration noise and emits Calm notifications on live events', () => {
  const counts: number[] = [];
  const notifications: DesktopNotificationPayload[] = [];
  const tracker = new NotificationTracker({
    onNeedsYouCount: (n) => counts.push(n),
    onNotify: (payload) => notifications.push(payload),
  });

  const existingItem: NeedsYouItem = {
    id: 'ny-old',
    kind: 'event',
    title: 'Existing item',
    why: 'Already waiting before startup',
    createdAt: '2026-11-29T00:00:00Z',
  };
  const runningTask: Task = {
    id: 'task-1',
    title: 'Fix CI',
    goal: 'Fix failing test',
    status: 'running',
    runtime: 'pi',
    createdAt: '2026-11-29T00:00:00Z',
    updatedAt: '2026-11-29T00:00:00Z',
  };

  // Initial hydration updates badge count only — zero notification storm.
  tracker.hydrate([existingItem], [], [runningTask]);
  assert.deepEqual(counts, [1]);
  assert.equal(notifications.length, 0);

  // New approval card arrives: approval.requested followed by needs_you.added.
  const approval: Approval = {
    id: 'apr-1',
    taskId: 'task-1',
    runtime: 'pi',
    what: 'Push branch fix-ci to origin',
    where: 'owner/repo',
    preview: 'git push origin fix-ci',
    why: 'Crosses the workspace boundary',
    effect: 'external-write',
    reversible: false,
    confirmFloor: false,
    state: 'waiting',
    answers: ['once', 'task', 'always', 'deny'],
    createdAt: '2026-11-29T00:01:00Z',
  };
  tracker.applyEvent({
    seq: 1,
    at: approval.createdAt,
    data: { type: 'approval.updated', approval },
  });
  tracker.applyEvent({
    seq: 2,
    at: approval.createdAt,
    data: {
      type: 'needs-you.added',
      item: {
        id: 'ny-apr-1',
        kind: 'approval',
        title: approval.what,
        why: approval.why,
        approvalId: approval.id,
        createdAt: approval.createdAt,
      },
    },
  });
  assert.deepEqual(counts, [1, 2]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.route, '/today?approval=apr-1');
  assert.match(notifications[0]?.title ?? '', /Push branch fix-ci to origin/);
  assert.deepEqual(notifications[0]?.actions, [{ kind: 'open', label: '打开' }]);

  // Intermediate running updates and finished/failed tasks stay silent on desktop notifications.
  tracker.applyEvent({
    seq: 3,
    at: '2026-11-29T00:02:00Z',
    data: {
      type: 'task.updated',
      task: { ...runningTask, currentStep: 'Running tests', updatedAt: '2026-11-29T00:02:00Z' },
    },
  });
  assert.equal(notifications.length, 1);

  tracker.applyEvent({
    seq: 4,
    at: '2026-11-29T00:03:00Z',
    data: {
      type: 'task.updated',
      task: {
        ...runningTask,
        status: 'done',
        summary: 'All tests passing',
        updatedAt: '2026-11-29T00:03:00Z',
      },
    },
  });
  assert.equal(notifications.length, 1);

  // Removing Needs you items decrements badge cleanly.
  tracker.applyEvent({
    seq: 5,
    at: '2026-11-29T00:04:00Z',
    data: {
      type: 'needs-you.removed',
      id: 'ny-apr-1',
    },
  });
  assert.equal(tracker.needsYouCount, 1);
});

test('window state clamps off-screen bounds and round-trips through disk', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-win-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'window-state.json');

  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  assert.deepEqual(loadWindowState(file, displays), DEFAULT_WINDOW_STATE);

  saveWindowState(file, { x: 100, y: 80, width: 1400, height: 900 });
  assert.deepEqual(loadWindowState(file, displays), { x: 100, y: 80, width: 1400, height: 900 });

  // Off-screen coordinates (e.g. disconnected external monitor) fall back to centered dimensions.
  const clamped = clampWindowState({ x: 4000, y: 200, width: 300, height: 400 }, displays);
  assert.deepEqual(clamped, { width: 400, height: 600 });

  // Live window off-screen bounds (monitor unplugged or Windows minimized sentinel) are reclaimed
  // onto the primary display, while visible bounds stay untouched.
  assert.equal(
    reclaimOffscreenBounds({ x: 100, y: 80, width: 1280, height: 820 }, displays, displays[0]),
    undefined,
  );
  assert.deepEqual(
    reclaimOffscreenBounds({ x: 4000, y: 200, width: 1280, height: 820 }, displays, displays[0]),
    { x: 320, y: 130, width: 1280, height: 820 },
  );
  assert.deepEqual(
    reclaimOffscreenBounds({ x: -32000, y: -32000, width: 160, height: 28 }, displays, displays[0]),
    { x: 760, y: 240, width: 400, height: 600 },
  );

  // Windows minimized sentinel rectangle must not overwrite saved window-state.json.
  assert.equal(isPersistableBounds({ x: -32000, y: -32000, width: 160, height: 28 }), false);
  assert.equal(isPersistableBounds({ x: 100, y: 80, width: 1280, height: 820 }), true);
});

test('navigateWindow defers and coalesces routes during data: splash and navigateHistory blocks splash/session back-steps', () => {
  assert.equal(isStartupOrSessionUrl(''), true);
  assert.equal(isStartupOrSessionUrl('about:blank'), true);
  assert.equal(isStartupOrSessionUrl('data:text/html;charset=utf-8,splash'), true);
  assert.equal(isStartupOrSessionUrl('http://127.0.0.1:41999/api/session?token=x'), true);
  assert.equal(isStartupOrSessionUrl('http://127.0.0.1:41999/chat'), false);

  const sent: string[] = [];
  const loadListeners = new Set<() => void>();
  const historyUrls = [
    'data:text/html;charset=utf-8,splash',
    'http://127.0.0.1:41999/api/session?token=x',
    'http://127.0.0.1:41999/chat',
    'http://127.0.0.1:41999/tasks/t1',
  ];
  let activeIndex = 0;

  const mockWin: NavigableWindowLike = {
    isDestroyed: () => false,
    webContents: {
      getURL: () => historyUrls[activeIndex] ?? '',
      send: (channel, path) => {
        if (channel === 'desktop:navigate' && typeof path === 'string') sent.push(path);
      },
      on: (_event, fn) => loadListeners.add(fn),
      off: (_event, fn) => loadListeners.delete(fn),
      navigationHistory: {
        canGoBack: () => activeIndex > 0,
        canGoForward: () => activeIndex < historyUrls.length - 1,
        getActiveIndex: () => activeIndex,
        getEntryAtIndex: (i) => (historyUrls[i] ? { url: historyUrls[i]! } : undefined),
        goBack: () => {
          activeIndex = Math.max(0, activeIndex - 1);
        },
        goForward: () => {
          activeIndex = Math.min(historyUrls.length - 1, activeIndex + 1);
        },
      },
    },
  };

  // Two deep links arrive during startup splash -> coalesced into one listener and latest path.
  navigateWindow(mockWin, '/today');
  navigateWindow(mockWin, '/tasks/t1');
  assert.deepEqual(sent, []);
  assert.equal(loadListeners.size, 1);

  // /api/session finishes -> still deferred.
  activeIndex = 1;
  for (const fn of [...loadListeners]) fn();
  assert.deepEqual(sent, []);

  // Real SPA page loads -> delivers latest coalesced target and detaches listener.
  activeIndex = 2;
  for (const fn of [...loadListeners]) fn();
  assert.deepEqual(sent, ['/tasks/t1']);
  assert.equal(loadListeners.size, 0);

  // Back from /chat refuses to step into /api/session or data: splash.
  assert.equal(navigateHistory(mockWin, 'back'), false);
  assert.equal(activeIndex, 2);

  // Forward to /tasks/t1 works, then Back to /chat works.
  assert.equal(navigateHistory(mockWin, 'forward'), true);
  assert.equal(activeIndex, 3);
  assert.equal(navigateHistory(mockWin, 'back'), true);
  assert.equal(activeIndex, 2);
});
