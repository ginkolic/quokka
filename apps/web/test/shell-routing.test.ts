// Tests for Phase 1 shell & navigation: routes, legacy redirects, origin back links,
// rail place highlighting, badge exclusivity, search shortcut, and 4-category search overlay.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { ChatMessage, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import {
  applyLegacyRedirect,
  backLinkTarget,
  canGoBackInApp,
  canonicalizePath,
  currentHistoryState,
  ensureInitialHistoryEntry,
  navigateBack,
  navigateTo,
  normalizePlace,
  parseDetailPanel,
  pathMatchesPlace,
  PATHS,
  placeOf,
  railPlaceOf,
  readScrollPosition,
  redirectOf,
  replaceTo,
  routeOf,
  saveScrollPosition,
  withDetailPanel,
  type Place,
} from '../src/lib/router.ts';
import {
  activeDismissLayerCount,
  pushDismissLayer,
  registerEscapeFallback,
} from '../src/lib/back-stack.ts';
import { buildSearchGroups } from '../src/lib/search.ts';
import {
  ALL_PLACES,
  isRailPlaceActive,
  isSearchShortcut,
  isSettingsShortcut,
  navBadgeCount,
  RAIL_FOOT_PLACES,
  RAIL_PRIMARY_PLACES,
  resolveQuokkaAnchorState,
} from '../src/lib/shell-nav.ts';

type UiModule = typeof import('../src/components/ui.tsx');
type AppModule = typeof import('../src/app.tsx');
type ActivityModule = typeof import('../src/components/chat-activity.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal ${id}`,
    status: 'running',
    runtime: 'codex',
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:05:00Z',
    ...overrides,
  };
}

function makeRoutine(id: string, overrides: Partial<Routine> = {}): Routine {
  return {
    id,
    title: `Routine ${id}`,
    kind: 'check',
    schedule: { type: 'daily', time: '08:30', weekdays: false },
    when: '每天 08:30',
    text: 'Check status',
    enabled: true,
    confirmed: true,
    createdAt: '2026-11-30T08:00:00Z',
    ...overrides,
  };
}

describe('web routing and redirects', () => {
  test('maps /, /today, /chat, /tasks/:id, /routines, and /settings/:section cleanly', () => {
    assert.deepEqual(routeOf('/'), { place: 'chat' });
    assert.deepEqual(routeOf('/today'), { place: 'today' });
    assert.deepEqual(routeOf('/chat'), { place: 'chat' });
    assert.deepEqual(routeOf('/tasks'), { place: 'chat' });
    assert.deepEqual(routeOf('/tasks/task-42'), { place: 'tasks', taskId: 'task-42' });
    assert.deepEqual(routeOf('/routines'), { place: 'settings', settingsSection: 'routines' });
    assert.deepEqual(routeOf('/settings'), { place: 'settings', settingsSection: 'assistant' });
    assert.deepEqual(routeOf('/settings/routines'), {
      place: 'settings',
      settingsSection: 'routines',
    });
    assert.deepEqual(routeOf('/settings/projects'), {
      place: 'settings',
      settingsSection: 'projects',
    });
    assert.deepEqual(routeOf('/settings/general'), {
      place: 'settings',
      settingsSection: 'general',
    });
    assert.deepEqual(routeOf('/settings/appearance'), {
      place: 'settings',
      settingsSection: 'general',
    });
    assert.deepEqual(routeOf('/settings/audit'), { place: 'settings', settingsSection: 'records' });
    assert.deepEqual(routeOf('/settings/usage'), { place: 'settings', settingsSection: 'records' });
    assert.equal(placeOf('/unknown-path'), 'chat');
    assert.equal(PATHS.today, '/today');
    assert.equal(PATHS.chat, '/chat');
    assert.equal(PATHS.routines, '/settings/routines');
  });

  test('redirects /assistant -> /chat, /needs-you -> /today, and /routines -> /settings/routines without pushing history', () => {
    assert.equal(redirectOf('/assistant'), '/chat');
    assert.equal(redirectOf('/assistant/'), '/chat');
    assert.equal(redirectOf('/assistant', '?from=x', '#m1'), '/chat?from=x#m1');
    assert.equal(redirectOf('/needs-you'), '/today');
    assert.equal(redirectOf('/needs-you', '?approval=apr-1'), '/today?approval=apr-1');
    assert.equal(redirectOf('/routines'), '/settings/routines');
    // There is no task list: old links land in Conversation, a task's own page stays.
    assert.equal(redirectOf('/tasks'), '/chat');
    assert.equal(redirectOf('/tasks/'), '/chat');
    assert.equal(redirectOf('/tasks/t1'), undefined);
    assert.equal(redirectOf('/today'), undefined);
    assert.equal(redirectOf('/chat'), undefined);

    assert.equal(canonicalizePath('/assistant'), '/chat');
    assert.equal(canonicalizePath('/needs-you?approval=apr-9'), '/today?approval=apr-9');
    assert.equal(canonicalizePath('/routines'), '/settings/routines');
    assert.equal(canonicalizePath('/tasks/t1'), '/tasks/t1');

    let pushed = 0;
    let replacedUrl: string | undefined;
    let replacedState: unknown;
    let dispatched = 0;
    const fakeWin = {
      location: { pathname: '/needs-you', search: '?approval=apr-7', hash: '' } as Location,
      history: {
        state: { from: 'chat' },
        pushState() {
          pushed += 1;
        },
        replaceState(state: unknown, _title: string, url?: string | URL | null) {
          replacedState = state;
          replacedUrl = typeof url === 'string' ? url : url?.toString();
        },
      } as unknown as History,
      dispatchEvent() {
        dispatched += 1;
        return true;
      },
    };

    assert.equal(applyLegacyRedirect(fakeWin), true);
    assert.equal(pushed, 0);
    assert.equal(replacedUrl, '/today?approval=apr-7');
    assert.deepEqual(replacedState, { from: 'chat' });
    assert.equal(dispatched, 1);

    fakeWin.location = { pathname: '/assistant', search: '', hash: '' } as Location;
    assert.equal(applyLegacyRedirect(fakeWin), true);
    assert.equal(pushed, 0);
    assert.equal(replacedUrl, '/chat');

    fakeWin.location = { pathname: '/today', search: '', hash: '' } as Location;
    assert.equal(applyLegacyRedirect(fakeWin), false);
  });

  test('navigateTo keeps the page origin when the same page is opened again without one (#207)', () => {
    const calls: string[] = [];
    const fakeWindow = {
      location: { pathname: '/tasks/t1', search: '', hash: '' },
      history: {
        state: { from: 'today' } as { from?: string } | null,
        pushState(state: { from?: string } | null, _t: string, url: string) {
          calls.push(`push ${url} ${state?.from ?? '-'}`);
          this.state = state;
        },
        replaceState(state: { from?: string } | null, _t: string, url: string) {
          calls.push(`replace ${url} ${state?.from ?? '-'}`);
          this.state = state;
        },
      },
      dispatchEvent: () => true,
    };
    const g = globalThis as { window?: unknown; PopStateEvent?: unknown };
    const saved = { window: g.window, PopStateEvent: g.PopStateEvent };
    g.window = fakeWindow;
    g.PopStateEvent ??= class extends Event {};
    try {
      // A notification or the command palette opens the task you're on: the origin stays Today.
      navigateTo('/tasks/t1');
      assert.deepEqual(calls, []);
      assert.equal(fakeWindow.history.state?.from, 'today');
      assert.equal(backLinkTarget(routeOf('/tasks/t1', 'today')), 'today');
      // Naming a different origin still updates it in place.
      navigateTo('/tasks/t1', 'chat');
      assert.deepEqual(calls, ['replace /tasks/t1 chat']);
      // The side panel's expand link opens the full page with the place you were on.
      fakeWindow.location.pathname = '/today';
      navigateTo('/tasks/t2', 'today');
      assert.equal(calls.at(-1), 'push /tasks/t2 today');
    } finally {
      g.window = saved.window;
      g.PopStateEvent = saved.PopStateEvent;
    }
  });

  test('backLinkTarget shows origin when opened from elsewhere and hides when opened from rail', () => {
    for (const place of ALL_PLACES) {
      assert.equal(backLinkTarget({ place }), undefined);
    }
    assert.equal(backLinkTarget(routeOf('/tasks/t1', 'today')), 'today');
    assert.equal(backLinkTarget(routeOf('/tasks/t1', 'settings')), 'settings');
    assert.equal(backLinkTarget(routeOf('/settings/audit', 'today')), 'today');
    assert.equal(backLinkTarget(routeOf('/chat', 'today')), 'today');
    assert.equal(backLinkTarget(routeOf('/tasks/t1')), 'chat');
    // A page opened from a task has no list to return to, so Back falls to its own default.
    assert.equal(normalizePlace('tasks'), undefined);
  });

  test('rail highlights the place the page belongs to, never the origin it came from', () => {
    const taskFromToday = routeOf('/tasks/task-1', 'today');
    assert.equal(railPlaceOf(taskFromToday), 'tasks');
    assert.equal(isRailPlaceActive('tasks', taskFromToday), true);
    assert.equal(isRailPlaceActive('today', taskFromToday), false);

    const auditFromToday = routeOf('/settings/audit', 'today');
    assert.equal(railPlaceOf(auditFromToday), 'settings');
    assert.equal(isRailPlaceActive('settings', auditFromToday), true);
    assert.equal(isRailPlaceActive('today', auditFromToday), false);

    const chatFromToday = routeOf('/chat', 'today');
    assert.equal(railPlaceOf(chatFromToday), 'chat');
    assert.equal(isRailPlaceActive('chat', chatFromToday), true);
    assert.equal(isRailPlaceActive('today', chatFromToday), false);
  });
});

describe('desktop rail, BackLink, and search overlay', () => {
  let ui: UiModule;
  let hubMod: typeof import('../src/components/quokka-hub.tsx');
  let partsMod: typeof import('../src/components/parts.tsx');
  let activityMod: ActivityModule;

  before(async () => {
    ui = await loadWebModule<UiModule>('/src/components/ui.tsx');
    hubMod = await loadWebModule<typeof import('../src/components/quokka-hub.tsx')>(
      '/src/components/quokka-hub.tsx',
    );
    partsMod = await loadWebModule<typeof import('../src/components/parts.tsx')>(
      '/src/components/parts.tsx',
    );
    activityMod = await loadWebModule<ActivityModule>('/src/components/chat-activity.tsx');
  });

  test('BackLink renders origin label with href and returns empty markup when opened directly', () => {
    assert.equal(renderToStaticMarkup(createElement(ui.BackLink, { from: undefined })), '');

    const fromToday = renderToStaticMarkup(createElement(ui.BackLink, { from: 'today' }));
    assert.match(fromToday, /href="\/today"/);
    assert.match(
      fromToday,
      new RegExp(`aria-label="${t('nav.backTo', { place: t('nav.today') })}"`),
    );
    assert.match(fromToday, new RegExp(`>${t('nav.today')}<`));

    const fromSettings = renderToStaticMarkup(createElement(ui.BackLink, { from: 'settings' }));
    assert.match(fromSettings, /href="\/settings"/);
    assert.match(
      fromSettings,
      new RegExp(`aria-label="${t('nav.backTo', { place: t('nav.settings') })}"`),
    );
    assert.match(fromSettings, new RegExp(`>${t('nav.settings')}<`));
  });

  test('Living Quokka anchor resolves priority states, hides Connected when live, and supports Cmd+K / Cmd+,', () => {
    assert.deepEqual(RAIL_PRIMARY_PLACES, ['chat']);
    assert.deepEqual(RAIL_FOOT_PLACES, ['settings']);

    assert.equal(navBadgeCount('today', 4), 4);
    assert.equal(navBadgeCount('today', 0), 0);
    for (const place of ['chat', 'tasks', 'routines', 'settings'] as Place[]) {
      assert.equal(navBadgeCount(place, 4), 0);
    }

    assert.equal(isSearchShortcut({ key: 'k', metaKey: true }), true);
    assert.equal(isSearchShortcut({ key: 'K', ctrlKey: true }), true);
    assert.equal(isSearchShortcut({ key: 'k' }), false);
    assert.equal(isSearchShortcut({ key: 'k', ctrlKey: true, altKey: true }), false);
    assert.equal(isSearchShortcut({ key: 'j', metaKey: true }), false);

    assert.equal(isSettingsShortcut({ key: ',', metaKey: true }), true);
    assert.equal(isSettingsShortcut({ key: ',', ctrlKey: true }), true);
    assert.equal(isSettingsShortcut({ key: ',' }), false);
    assert.equal(isSettingsShortcut({ key: ',', ctrlKey: true, shiftKey: true }), false);

    const runningTask = makeTask('t-run', {
      status: 'running',
      title: '优化索引',
      updatedAt: '2026-12-01T10:00:00Z',
    });
    assert.equal(
      resolveQuokkaAnchorState({
        connection: 'live',
        needsYouCount: 0,
        tasks: [],
        replying: false,
      }).kind,
      'idle',
    );
    assert.equal(
      resolveQuokkaAnchorState({
        connection: 'live',
        needsYouCount: 0,
        tasks: [runningTask],
        replying: false,
      }).kind,
      'working',
    );
    // Deduplicating the currently open task keeps the anchor calm while preserving rim activity.
    const dedupOnly = resolveQuokkaAnchorState({
      connection: 'live',
      needsYouCount: 0,
      tasks: [runningTask],
      replying: false,
      excludeTaskId: runningTask.id,
    });
    assert.equal(dedupOnly.kind, 'idle');
    assert.equal(dedupOnly.workingTitle, undefined);
    assert.equal(dedupOnly.anyWorking, true);

    const otherTask = makeTask('t-other', { status: 'running', title: '修复测试' });
    const dedupWithOther = resolveQuokkaAnchorState({
      connection: 'live',
      needsYouCount: 0,
      tasks: [runningTask, otherTask],
      replying: false,
      excludeTaskId: runningTask.id,
    });
    assert.equal(dedupWithOther.kind, 'working');
    assert.equal(dedupWithOther.workingTitle, '修复测试');
    assert.equal(dedupWithOther.anyWorking, true);
    assert.equal(
      resolveQuokkaAnchorState({
        connection: 'live',
        needsYouCount: 2,
        tasks: [runningTask],
        replying: true,
      }).kind,
      'needs-you',
    );
    assert.equal(
      resolveQuokkaAnchorState({
        connection: 'reconnecting',
        needsYouCount: 2,
        tasks: [runningTask],
        replying: false,
      }).kind,
      'offline',
    );

    const liveState = {
      items: [
        {
          id: 'item-1',
          kind: 'approval' as const,
          source: 'task',
          title: '推送分支',
          why: '需要确认',
          createdAt: '2026-12-01T10:00:00Z',
        },
      ],
      approvals: {},
      settled: {},
      tasks: [runningTask],
      assistant: undefined,
      routines: [],
      settings: undefined,
      connection: 'live' as const,
    };

    const topHtml = renderToStaticMarkup(
      createElement(hubMod.QuokkaTopBar, {
        route: routeOf('/chat'),
        state: liveState,
        now: Date.parse('2026-12-01T10:05:00Z'),
        hubMode: 'closed',
        onHubModeChange: () => {},
        onOpenPhoneDesk: () => {},
        needsYouBadge: createElement(partsMod.NeedsYouCount, { count: 3 }),
      }),
    );

    // Exactly one Needs you count pill in the Living Quokka anchor, and NO "已连接" text.
    const badgeMatches = topHtml.match(/bg-status-needs-you/g) ?? [];
    assert.equal(badgeMatches.length, 1);
    assert.doesNotMatch(topHtml, new RegExp(t('connection.connected')));

    // Offline state surfaces disconnect copy directly in the anchor.
    const offlineHtml = renderToStaticMarkup(
      createElement(hubMod.QuokkaTopBar, {
        route: routeOf('/chat'),
        state: { ...liveState, connection: 'reconnecting' },
        now: Date.parse('2026-12-01T10:05:00Z'),
        hubMode: 'closed',
        onHubModeChange: () => {},
        onOpenPhoneDesk: () => {},
        needsYouBadge: createElement(partsMod.NeedsYouCount, { count: 3 }),
      }),
    );
    assert.match(offlineHtml, new RegExp(t('connection.reconnecting')));

    // Bottom-left Settings button renders quietly on desktop.
    const gearHtml = renderToStaticMarkup(
      createElement(hubMod.BottomLeftSettingsButton, {
        visible: true,
        dimmed: false,
        from: 'chat',
      }),
    );
    assert.match(gearHtml, /href="\/settings"/);
    assert.match(gearHtml, /left-5/);
  });

  test('QuokkaTopBar shows unified back link on secondary screens and PhoneLeftDesk keeps one Settings footer', () => {
    const baseState = {
      items: [],
      approvals: {},
      settled: {},
      tasks: [],
      assistant: undefined,
      routines: [],
      settings: undefined,
      connection: 'live' as const,
    };

    const taskBar = renderToStaticMarkup(
      createElement(hubMod.QuokkaTopBar, {
        route: routeOf('/tasks/t1'),
        state: baseState,
        now: Date.parse('2026-12-01T10:05:00Z'),
        hubMode: 'closed',
        onHubModeChange: () => {},
        onOpenPhoneDesk: () => {},
        needsYouBadge: null,
      }),
    );
    assert.match(taskBar, /href="\/chat"/);
    assert.match(taskBar, new RegExp(`aria-label="${t('nav.backTo', { place: t('nav.chat') })}"`));
    assert.match(taskBar, new RegExp(`title="${t('nav.backTo', { place: t('nav.chat') })}"`));
    assert.doesNotMatch(taskBar, new RegExp(`>${t('nav.chat')}<`));
    assert.match(taskBar, /border-transparent/);

    // Scrolled full-page task merges title, hairline, and right action into the single 52px bar
    // while keeping Living Quokka centered (deduplicated against activeTaskId) with rim activity.
    const activeTask = makeTask('t1', { status: 'running', title: '排查状态流转' });
    const scrolledTaskBar = renderToStaticMarkup(
      createElement(hubMod.QuokkaTopBar, {
        route: routeOf('/tasks/t1'),
        state: { ...baseState, tasks: [activeTask] },
        now: Date.parse('2026-12-01T10:05:00Z'),
        activeTaskId: 't1',
        topBar: {
          scrolled: true,
          title: createElement('span', { 'data-inline-title': '' }, activeTask.title),
          right: createElement('button', { type: 'button', 'data-right-slot': '' }, 'diff'),
        },
        hubMode: 'closed',
        onHubModeChange: () => {},
        onOpenPhoneDesk: () => {},
        needsYouBadge: null,
      }),
    );
    assert.match(scrolledTaskBar, /border-line/);
    assert.match(scrolledTaskBar, /qk-indeterminate-bar/);
    assert.match(scrolledTaskBar, /data-inline-title=""/);
    assert.match(scrolledTaskBar, /data-right-slot=""/);
    // The open task's title appears once (in the inline left slot), never repeated in the anchor.
    assert.equal(scrolledTaskBar.split('排查状态流转').length - 1, 1);
    // Idle "Quokka" word collapses while the inline title is shown so the mark stays centered cleanly.
    assert.doesNotMatch(scrolledTaskBar, new RegExp(`>${t('app.name')}<`));

    const deskHtml = renderToStaticMarkup(
      createElement(hubMod.PhoneLeftDesk, {
        open: true,
        state: baseState,
        now: Date.parse('2026-12-01T10:05:00Z'),
        currentPlace: 'chat',
        onClose: () => {},
      }),
    );
    assert.match(deskHtml, /href="\/settings"/);
    assert.doesNotMatch(deskHtml, /href="\/tasks"/);
    assert.doesNotMatch(deskHtml, new RegExp(t('connection.connected')));
  });

  test('routine reports: one row each in the hub, and a word without a count on the resting anchor', () => {
    const now = Date.parse('2026-12-01T10:05:00Z');
    const report = (over: Partial<NonNullable<Routine['report']>> = {}) => ({
      runId: 'run-1',
      at: '2026-12-01T10:00:00Z',
      status: 'done' as const,
      summary: 'main 上 1 个失败',
      unread: true,
      ...over,
    });
    const failed = makeRoutine('r-fail', {
      title: '安全公告',
      report: report({ status: 'failed', summary: '助手没能完成这次检查：网络连接中断' }),
    });
    const read = makeRoutine('r-read', {
      title: '依赖巡检',
      report: report({ unread: false, at: '2026-12-01T10:04:00Z', summary: '没有变化' }),
    });
    const paused = makeRoutine('r-paused', {
      title: '检查磁盘',
      enabled: false,
      report: report({ unread: false }),
    });
    const reminder = makeRoutine('r-remind', { title: '交周报', kind: 'reminder' });
    const state = {
      items: [],
      approvals: {},
      settled: {},
      tasks: [],
      assistant: undefined,
      routines: [read, paused, reminder, failed],
      settings: undefined,
      connection: 'live' as const,
    };
    const anchor = (over: object) =>
      renderToStaticMarkup(
        createElement(hubMod.QuokkaTopBar, {
          route: routeOf('/chat'),
          state: { ...state, ...over },
          now,
          hubMode: 'closed',
          onHubModeChange: () => {},
          onOpenPhoneDesk: () => {},
          needsYouBadge: null,
        }),
      );
    const fresh = anchor({});
    assert.ok(fresh.includes(`>${t('shell.hub.newReport')}<`));
    assert.ok(fresh.includes(`aria-label="${t('shell.hub.ariaNewReport')}"`));
    assert.doesNotMatch(fresh, /bg-status-needs-you/);
    assert.ok(!anchor({ routines: [read, paused, reminder] }).includes(t('shell.hub.newReport')));
    // Work in progress says more than a report that can wait.
    assert.ok(
      !anchor({ tasks: [makeTask('t-1', { status: 'running' })] }).includes(
        t('shell.hub.newReport'),
      ),
    );

    const desk = renderToStaticMarkup(
      createElement(hubMod.PhoneLeftDesk, {
        open: true,
        state,
        now,
        currentPlace: 'chat',
        onClose: () => {},
      }),
    );
    assert.ok(desk.includes('助手没能完成这次检查：网络连接中断'));
    assert.ok(desk.indexOf('安全公告') < desk.indexOf('依赖巡检'), 'unread ones come first');
    assert.ok(!desk.includes('检查磁盘'), 'a paused routine that was read leaves');
    assert.ok(!desk.includes('交周报'), 'a reminder has no report');
    assert.ok(desk.includes(t('shell.hub.allRoutines')));
  });

  test('the hub keeps approvals and CI failures apart and groups the other GitHub notices', () => {
    const at = '2026-12-01T10:00:00Z';
    const notice = (id: string, extra = {}) => ({
      id,
      kind: 'event' as const,
      title: `通知 ${id}`,
      why: 'acme/web',
      createdAt: at,
      source: 'github',
      ...extra,
    });
    const render = (items: ReturnType<typeof notice>[]) =>
      renderToStaticMarkup(
        createElement(hubMod.PhoneLeftDesk, {
          open: true,
          state: {
            items,
            approvals: {},
            settled: {},
            tasks: [],
            assistant: undefined,
            routines: [],
            settings: undefined,
            connection: 'live' as const,
          },
          now: Date.parse('2026-12-01T10:05:00Z'),
          currentPlace: 'chat',
          onClose: () => {},
        }),
      );
    const many = render([
      notice('a'),
      notice('b'),
      notice('c'),
      notice('ci', { action: 'fix-ci' }),
    ]);
    assert.ok(many.includes('通知 ci'));
    assert.ok(!many.includes('通知 a'));
    assert.ok(many.includes(t('shell.hub.moreGithub', { count: 3 })));

    const few = render([notice('a'), notice('b')]);
    assert.ok(few.includes('通知 a') && few.includes('通知 b'));
    assert.ok(!few.includes(t('shell.hub.moreGithub', { count: 2 })));
  });

  test('the hub lists every running task, since there is no task list to fall back on', () => {
    const tasks = Array.from({ length: 7 }, (_, i) => makeTask(`t-${i}`, { title: `进行中 ${i}` }));
    const deskHtml = renderToStaticMarkup(
      createElement(hubMod.PhoneLeftDesk, {
        open: true,
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks,
          assistant: undefined,
          routines: [],
          settings: undefined,
          connection: 'live' as const,
        },
        now: Date.parse('2026-12-01T10:05:00Z'),
        currentPlace: 'chat',
        onClose: () => {},
      }),
    );
    for (const task of tasks) assert.ok(deskHtml.includes(task.title));
  });

  test('ConversationLiveIndicator renders eating-leaf brand mark and ChatActivityGroup hides all tool steps', () => {
    const liveHtml = renderToStaticMarkup(
      createElement(activityMod.ConversationLiveIndicator, {
        phase: {
          kind: 'searching',
          label: t('assistant.livePhase.searching'),
          hasRunningTool: true,
        },
        since: Date.now(),
      }),
    );
    assert.match(liveHtml, /role="status"/);
    assert.match(liveHtml, /fill-brand-coat/);
    assert.match(liveHtml, /fill-brand-leaf/);
    assert.match(liveHtml, /qk-eating-stage-1/);
    assert.match(liveHtml, /sr-only/);
    assert.match(liveHtml, new RegExp(t('assistant.livePhase.searching')));

    // Settled routine tool calls render nothing.
    const settledDone = renderToStaticMarkup(
      createElement(activityMod.ChatActivityGroup, {
        activities: [
          { tool: 'list_tasks', label: '查看了任务列表', status: 'done', note: '6 个任务' },
          { tool: 'push_task', label: '请求推送分支', status: 'waiting' },
        ],
      }),
    );
    assert.equal(settledDone, '');

    // Failed tool steps also stay hidden from settled conversation replies.
    const failedLabel = '查看 ginkolic/quokka 的 CI 运行 #47128195883';
    const settledFailed = renderToStaticMarkup(
      createElement(activityMod.ChatActivityGroup, {
        activities: [
          { tool: 'list_tasks', label: '查看了任务列表', status: 'done' },
          { tool: 'get_ci', label: failedLabel, status: 'failed', detail: 'HTTP 502' },
        ],
      }),
    );
    assert.equal(settledFailed, '');
  });

  test('search overlay shows latest 1 per category when empty, filters when typing, and never fabricates data', () => {
    const now = Date.parse('2026-12-01T09:00:00Z');
    assert.deepEqual(
      buildSearchGroups({ tasks: [], routines: [], messages: [], query: '', now }),
      [],
    );

    const tasks: Task[] = [
      makeTask('t1', {
        title: '调研三种本地向量数据库',
        status: 'running',
        currentStep: '正在阅读 sqlite-vec 的文档',
        updatedAt: '2026-12-01T08:57:00Z',
      }),
      makeTask('t2', {
        title: '修复 #123 的 CI 失败',
        status: 'waiting',
        currentStep: '等你批准推送',
        updatedAt: '2026-12-01T08:52:00Z',
      }),
    ];
    const messages: ChatMessage[] = [
      { id: 1, at: '2026-11-30T21:10:00Z', role: 'user', text: '旧问题' },
      { id: 2, at: '2026-11-30T21:10:05Z', role: 'assistant', text: '旧回答' },
      { id: 3, at: '2026-12-01T07:42:00Z', role: 'user', text: '向量数据库该比哪几项' },
      {
        id: 4,
        at: '2026-12-01T07:42:10Z',
        role: 'assistant',
        text: '先比部署方式、数据规模和查询速度。',
      },
    ];
    const routines: Routine[] = [
      makeRoutine('r1', {
        title: 'GitHub 趋势',
        lastRunAt: '2026-12-01T08:30:00Z',
        lastStatus: 'done',
        lastResult: '榜单没有新面孔，diagram-design 一天升了 5 位',
        nextRunAt: '2026-12-02T08:30:00Z',
      }),
      makeRoutine('r2', {
        title: '每日简报',
        kind: 'brief',
        lastRunAt: '2026-11-30T09:00:00Z',
        lastStatus: 'done',
        lastResult: '完成 2 个任务，没有失败',
        nextRunAt: '2026-12-02T09:00:00Z',
      }),
    ];

    const emptyGroups = buildSearchGroups({ tasks, routines, messages, query: '', now });
    assert.deepEqual(
      emptyGroups.map((g) => [g.kind, g.label, g.items.length]),
      [
        ['tasks', t('command.recentTasks'), 1],
        ['chat', t('command.recentChat'), 1],
        ['reports', t('command.recentReports'), 1],
        ['routines', t('command.recentRoutines'), 1],
      ],
    );
    assert.equal(emptyGroups[0]?.items[0]?.title, '修复 #123 的 CI 失败');
    assert.equal(emptyGroups[1]?.items[0]?.title, '向量数据库该比哪几项');
    assert.equal(emptyGroups[2]?.items[0]?.detail, 'GitHub 趋势');
    assert.equal(emptyGroups[3]?.items[0]?.title, 'GitHub 趋势');

    const filtered = buildSearchGroups({ tasks, routines, messages, query: '向量数据库', now });
    assert.deepEqual(
      filtered.map((g) => [g.kind, g.label, g.items.length]),
      [
        ['tasks', t('command.tasks'), 1],
        ['chat', t('command.chat'), 1],
      ],
    );
    assert.equal(filtered[0]?.items[0]?.targetPath, '/tasks/t1');
    assert.equal(filtered[1]?.items[0]?.targetPath, '/chat');

    const settingsMatch = buildSearchGroups({ tasks, routines, messages, query: '深色', now });
    assert.equal(settingsMatch.length, 1);
    assert.equal(settingsMatch[0]?.kind, 'settings');
    assert.equal(settingsMatch[0]?.items[0]?.targetPath, '/settings/general');

    const noMatch = buildSearchGroups({ tasks, routines, messages, query: '不存在的内容xyz', now });
    assert.deepEqual(noMatch, []);
  });

  test('URL detail panel encoding, real in-app back navigation, replaceTo, and scroll memory', () => {
    // Panel serialization/parsing round-trips cleanly and preserves existing params/hash.
    assert.deepEqual(parseDetailPanel('?panel=task%3At-42'), { kind: 'task', taskId: 't-42' });
    assert.deepEqual(parseDetailPanel('?panel=report%3Ar-1%3Arun-9'), {
      kind: 'report',
      routineId: 'r-1',
      runId: 'run-9',
    });
    assert.equal(parseDetailPanel('?panel=bogus'), undefined);
    const withTask = withDetailPanel('/today?approval=a1#top', { kind: 'task', taskId: 't:1' });
    assert.deepEqual(
      parseDetailPanel(withTask.slice(withTask.indexOf('?'), withTask.indexOf('#'))),
      {
        kind: 'task',
        taskId: 't:1',
      },
    );
    assert.equal(withDetailPanel(withTask, undefined), '/today?approval=a1#top');

    // Scroll memory stores and restores offsets per history entry.
    saveScrollPosition(9001, 420.6);
    assert.equal(readScrollPosition(9001), 421);
    assert.equal(readScrollPosition(9999), undefined);

    // Simulated browser history stack to verify navigateBack, replaceTo, and overlay sentinels.
    type Entry = { url: string; state: unknown };
    const entries: Entry[] = [{ url: '/chat', state: null }];
    let index = 0;
    const listeners = new Map<string, Set<(ev: Event) => void>>();

    const syncLocation = (win: {
      location: { pathname: string; search: string; hash: string };
    }) => {
      const parsed = new URL(entries[index]!.url, 'http://quokka.test');
      win.location.pathname = parsed.pathname;
      win.location.search = parsed.search;
      win.location.hash = parsed.hash;
    };

    const fakeWin = {
      location: { pathname: '/chat', search: '', hash: '' },
      history: {
        get state() {
          return entries[index]!.state;
        },
        pushState(state: unknown, _title: string, url: string) {
          entries.splice(index + 1);
          entries.push({ url, state });
          index = entries.length - 1;
          syncLocation(fakeWin);
        },
        replaceState(state: unknown, _title: string, url: string) {
          entries[index] = { url, state };
          syncLocation(fakeWin);
        },
        back() {
          if (index === 0) return;
          index -= 1;
          syncLocation(fakeWin);
          fakeWin.dispatchEvent(new Event('popstate'));
        },
      },
      addEventListener(type: string, fn: (ev: Event) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (ev: Event) => void) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev: Event) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
        return true;
      },
    };

    const g = globalThis as { window?: unknown; PopStateEvent?: unknown };
    const saved = { window: g.window, PopStateEvent: g.PopStateEvent };
    g.window = fakeWin;
    g.PopStateEvent = Event;
    try {
      ensureInitialHistoryEntry();
      assert.equal(canGoBackInApp(), false);

      // Cold deep link fallback navigates forward to fallback instead of leaving app.
      navigateBack('today');
      assert.equal(fakeWin.location.pathname, '/today');
      assert.equal(canGoBackInApp(), true);

      // replaceTo switches section in place while keeping origin and depth intact.
      navigateTo('/settings/assistant', 'today');
      const depthBeforeReplace = currentHistoryState().depth;
      replaceTo('/settings/records?tab=usage');
      assert.equal(fakeWin.location.pathname, '/settings/records');
      assert.equal(fakeWin.location.search, '?tab=usage');
      assert.equal(currentHistoryState().from, 'today');
      assert.equal(currentHistoryState().depth, depthBeforeReplace);

      // Real Back pops straight back to /today in one step without history ping-pong.
      navigateBack('chat');
      assert.equal(fakeWin.location.pathname, '/today');
      assert.equal(entries.length, 3);
      assert.equal(index, 1);

      // LIFO dismiss stack: topmost overlay closes first on Escape, respecting defaultPrevented.
      const dismissed: string[] = [];
      const popA = pushDismissLayer('layer-a', () => dismissed.push('a'));
      const popB = pushDismissLayer('layer-b', () => dismissed.push('b'));
      const popFallback = registerEscapeFallback(() => dismissed.push('fallback'));
      assert.equal(activeDismissLayerCount(), 2);

      const prevented = Object.assign(new Event('keydown', { cancelable: true }), {
        key: 'Escape',
      });
      prevented.preventDefault();
      fakeWin.dispatchEvent(prevented);
      assert.deepEqual(dismissed, []);

      fakeWin.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
      assert.deepEqual(dismissed, ['b']);
      popB();
      fakeWin.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
      assert.deepEqual(dismissed, ['b', 'a']);
      popA();
      fakeWin.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
      assert.deepEqual(dismissed, ['b', 'a', 'fallback']);
      popFallback();

      // Mobile overlay history sentinel: OS back closes overlay without leaving /today;
      // navigating from inside overlay replaces the sentinel so cleanup never pops the new route.
      let overlayClosed = 0;
      const cleanup1 = pushDismissLayer(
        'desk-1',
        () => {
          overlayClosed += 1;
        },
        { historyKey: 'phone-desk' },
      );
      assert.ok(currentHistoryState().overlay?.startsWith('phone-desk:'));
      fakeWin.history.back();
      assert.equal(overlayClosed, 1);
      assert.equal(fakeWin.location.pathname, '/today');
      cleanup1();

      const cleanup2 = pushDismissLayer(
        'desk-2',
        () => {
          overlayClosed += 1;
        },
        { historyKey: 'phone-desk' },
      );
      navigateTo('/settings/devices', 'today');
      cleanup2();
      assert.equal(fakeWin.location.pathname, '/settings/devices');
      assert.equal(currentHistoryState().overlay, undefined);
    } finally {
      g.window = saved.window;
      g.PopStateEvent = saved.PopStateEvent;
    }
  });

  test('setAssistantAbout attaches context without overwriting unsent draft text', async () => {
    const composerMod = await loadWebModule<typeof import('../src/components/composer.tsx')>(
      '/src/components/composer.tsx',
    );
    composerMod.takeAssistantPrefill();
    composerMod.setAssistantAbout({ kind: 'task', id: 't-7', title: '重构路由' });
    const next = composerMod.takeAssistantPrefill();
    assert.equal(next?.text, undefined);
    assert.deepEqual(next?.about, { kind: 'task', id: 't-7', title: '重构路由' });
  });

  test('ReportPage suppresses duplicate BackLink when inShell and keeps it standalone', async () => {
    const reportMod =
      await loadWebModule<typeof import('../src/pages/report.tsx')>('/src/pages/report.tsx');
    const routine = makeRoutine('r-1', {
      title: '每日巡检',
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: '一切正常',
    });
    const state = {
      items: [],
      approvals: {},
      settled: {},
      tasks: [],
      assistant: undefined,
      routines: [routine],
      settings: undefined,
      connection: 'live' as const,
    };
    const standalone = renderToStaticMarkup(
      createElement(reportMod.ReportPage, {
        routineId: 'r-1',
        runId: 'latest',
        state,
        from: 'routines',
      }),
    );
    const inShell = renderToStaticMarkup(
      createElement(reportMod.ReportPage, {
        routineId: 'r-1',
        runId: 'latest',
        state,
        from: 'routines',
        inShell: true,
      }),
    );
    assert.match(standalone, /href="\/settings\/routines"/);
    assert.doesNotMatch(inShell, /href="\/settings\/routines"/);
  });

  test('pathMatchesPlace distinguishes Conversation from tasks and settings subpages (P1-1)', () => {
    assert.equal(pathMatchesPlace('/', 'chat'), true);
    assert.equal(pathMatchesPlace('/chat', 'chat'), true);
    assert.equal(pathMatchesPlace('/tasks/abc', 'chat'), false);
    assert.equal(pathMatchesPlace('/settings/assistant', 'chat'), false);
    assert.equal(pathMatchesPlace('/today', 'today'), true);
    assert.equal(pathMatchesPlace('/settings', 'settings'), true);
    assert.equal(pathMatchesPlace('/settings/assistant', 'settings'), false);
  });

  test('Hub search matches Chinese settings queries and strips raw Markdown from chat previews (P2)', async () => {
    const groups = buildSearchGroups({
      tasks: [],
      routines: [],
      messages: [
        {
          id: 1,
          role: 'user',
          at: '2026-12-25T09:00:00Z',
          text: '## 帮我看看检查表',
        },
        {
          id: 2,
          role: 'assistant',
          at: '2026-12-25T09:00:05Z',
          text: '| 仓库 | 状态 |\n|---|---|\n| acme/web | 通过 |',
        },
      ],
      query: '设置',
      now: Date.parse('2026-12-25T10:00:00Z'),
    });
    const settingsGroup = groups.find((g) => g.kind === 'settings');
    assert.ok(settingsGroup && settingsGroup.items.length >= 5, 'searching 设置 finds settings');

    const darkGroups = buildSearchGroups({
      tasks: [],
      routines: [],
      messages: [],
      query: '深色',
      now: Date.parse('2026-12-25T10:00:00Z'),
    });
    assert.ok(
      darkGroups.some(
        (g) => g.kind === 'settings' && g.items.some((i) => i.id === 'settings:general'),
      ),
      'searching 深色 finds general/appearance settings',
    );

    const chatGroups = buildSearchGroups({
      tasks: [],
      routines: [],
      messages: [
        {
          id: 1,
          role: 'user',
          at: '2026-12-25T09:00:00Z',
          text: '## 帮我看看检查表',
        },
        {
          id: 2,
          role: 'assistant',
          at: '2026-12-25T09:00:05Z',
          text: '| 仓库 | 状态 |\n|---|---|\n| acme/web | 通过 |',
        },
      ],
      query: '检查表',
      now: Date.parse('2026-12-25T10:00:00Z'),
    });
    const chatItem = chatGroups.find((g) => g.kind === 'chat')?.items[0];
    assert.ok(chatItem);
    assert.equal(chatItem.title, '帮我看看检查表');
    assert.doesNotMatch(chatItem.detail, /\|---/);

    const richTextMod = await loadWebModule<typeof import('../src/components/rich-text.tsx')>(
      '/src/components/rich-text.tsx',
    );
    const fallback = richTextMod.plainMarkdownFallback(
      '## 标题\n```ts\nconst x = 1;\n```\n| a | b |\n|---|---|\n**加粗**',
    );
    assert.doesNotMatch(fallback, /^##/m);
    assert.doesNotMatch(fallback, /```/);
    assert.doesNotMatch(fallback, /\|---/);
    assert.match(fallback, /加粗/);

    const auditMod = await loadWebModule<typeof import('../src/pages/settings-audit.tsx')>(
      '/src/pages/settings-audit.tsx',
    );
    assert.equal(auditMod.formatActorLabel('watchdog'), t('settings.audit.actorWatchdog'));
  });
});
