// Tests for Phase 2 Today page, ApprovalCard, NeedsYouRow, all Today states, settle guard
// double-click protection, and badge exclusivity (Today redesign §4.4, §5.1–5.3, §8).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NeedsYouState } from '@quokka/client-core';
import type { Approval, NeedsYouItem, Routine, Settings, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { routeOf, type Place } from '../src/lib/router.ts';
import { navBadgeCount } from '../src/lib/shell-nav.ts';
import { createSettleGuard, SETTLE_MS } from '../src/lib/ui-primitives.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

type TodayModule = typeof import('../src/pages/today.tsx');
type ApprovalModule = typeof import('../src/components/approval-card.tsx');
type AppModule = typeof import('../src/app.tsx');

// Fixtures are written in UTC+8 and the page groups by the local calendar day; pin the zone so
// CI runners in UTC see the same day boundaries.
process.env.TZ = 'Asia/Shanghai';

const FIXED_NOW = Date.parse('2026-12-01T08:40:00+08:00');

function makePushApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'apr-push',
    taskId: 'task-ci',
    runtime: 'codex',
    effect: 'external-write',
    reversible: true,
    confirmFloor: false,
    what: '推送分支 fix-ci 到 origin',
    where: 'acme/web',
    why: '会离开工作区',
    preview: [
      'git push origin fix-ci',
      '',
      'src/date.test.ts            | 24 ++++++++++++------',
      'src/__snapshots__/date.snap | 18 +++++++++-----',
      'package.json                | 11 ++++++---',
      '3 files changed, 42 insertions(+), 11 deletions(-)',
    ].join('\n'),
    answers: ['once', 'task', 'always', 'deny'],
    state: 'waiting',
    createdAt: '2026-12-01T08:32:00+08:00',
    ...overrides,
  };
}

function makeCommentApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'apr-comment',
    taskId: 'assistant',
    runtime: 'assistant',
    effect: 'public',
    reversible: false,
    confirmFloor: true,
    editable: true,
    what: '在 #118 发表评论',
    where: 'acme/web',
    why: '以你的身份公开发布',
    preview: '谢谢反馈。这个问题在 v2.3 已经修复，升级后应该不会再出现。',
    answers: ['once', 'deny'],
    state: 'waiting',
    createdAt: '2026-12-01T08:28:00+08:00',
    ...overrides,
  };
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    assistant: {
      configured: true,
      runtime: 'pi · openrouter/deepseek/deepseek-v4.1-flash',
      thinking: 'low',
      providers: [],
      saved: [],
    },
    approvals: {
      mode: 'auto',
      effectiveMode: 'auto',
      sandboxAvailable: true,
      autoAvailable: true,
      grants: [],
    },
    workers: {
      runtime: 'codex',
      runtimes: [{ name: 'codex' }, { name: 'pi' }],
    },
    plugins: [
      { id: 'github', name: 'GitHub', summary: 'GitHub', on: true, kind: 'bundled', reaches: [] },
      { id: 'web', name: 'Web', summary: 'Web', on: true, kind: 'bundled', reaches: [] },
    ],
    cleanup: { enabled: false, days: 14 },
    ...overrides,
  } as unknown as Settings;
}

function makeSeededState(overrides: Partial<NeedsYouState> = {}): NeedsYouState {
  const push = makePushApproval();
  const comment = makeCommentApproval();
  const ciTask: Task = {
    id: 'task-ci',
    title: '修复 #123 的 CI 失败',
    goal: '修一下 #123 的 CI',
    status: 'waiting',
    runtime: 'codex',
    repository: 'acme/web',
    branch: 'fix-ci',
    currentStep: '等待批准推送分支',
    summary: '日期库升级后时区变了，测试已固定到 UTC，本地全部通过。',
    createdAt: '2026-12-01T08:32:00+08:00',
    startedAt: '2026-12-01T08:32:00+08:00',
    updatedAt: '2026-12-01T08:39:00+08:00',
  };
  const researchTask: Task = {
    id: 'task-research',
    title: '调研三种本地向量数据库',
    goal: '对比 sqlite-vec、LanceDB 和 Qdrant',
    status: 'running',
    runtime: 'pi',
    currentStep: '正在阅读 sqlite-vec 的文档',
    createdAt: '2026-12-01T08:37:00+08:00',
    startedAt: '2026-12-01T08:37:00+08:00',
    updatedAt: '2026-12-01T08:39:00+08:00',
  };
  const doneTask: Task = {
    id: 'task-done',
    title: '给登录页补上键盘导航测试',
    goal: '补齐键盘导航测试',
    status: 'done',
    runtime: 'codex',
    repository: 'acme/web',
    summary: '补了 8 个键盘导航用例，全部通过。',
    createdAt: '2026-12-01T06:25:00+08:00',
    startedAt: '2026-12-01T06:25:00+08:00',
    updatedAt: '2026-12-01T06:40:00+08:00',
  };

  const items: NeedsYouItem[] = [
    {
      id: `approval:${push.id}`,
      kind: 'approval',
      title: push.what,
      why: push.why,
      approvalId: push.id,
      taskId: ciTask.id,
      createdAt: push.createdAt,
    },
    {
      id: `approval:${comment.id}`,
      kind: 'approval',
      title: comment.what,
      why: comment.why,
      approvalId: comment.id,
      createdAt: comment.createdAt,
    },
    {
      id: 'github:ci:acme/web:main',
      kind: 'event',
      title: 'main 的 CI 失败：build-and-test',
      why: 'acme/web · build-and-test',
      source: 'github',
      action: 'fix-ci',
      url: 'https://github.com/acme/web/actions',
      createdAt: '2026-12-01T08:20:00+08:00',
    },
    {
      id: 'github:pr:acme/web:142',
      kind: 'event',
      title: '重构会话缓存，减少重复请求',
      why: '请求你评审 · acme/web #142',
      source: 'github',
      url: 'https://github.com/acme/web/pull/142',
      createdAt: '2026-12-01T07:40:00+08:00',
    },
    {
      id: 'github:issue:acme/web:131',
      kind: 'event',
      title: '#131 登录后偶尔跳回首页',
      why: '提到了你 · acme/web #131',
      source: 'github',
      url: 'https://github.com/acme/web/issues/131',
      createdAt: '2026-12-01T06:40:00+08:00',
    },
    {
      id: 'github:issue:acme/web:140',
      kind: 'event',
      title: '#140 窄屏下登录按钮错位',
      why: '指派给你 · acme/web #140',
      source: 'github',
      url: 'https://github.com/acme/web/issues/140',
      createdAt: '2026-12-01T05:40:00+08:00',
    },
    {
      id: 'github:pr:acme/web:145',
      kind: 'event',
      title: '更新贡献指南',
      why: '请求你评审 · acme/web #145',
      source: 'github',
      url: 'https://github.com/acme/web/pull/145',
      createdAt: '2026-12-01T05:00:00+08:00',
    },
  ];

  const routines: Routine[] = [
    {
      id: 'r-trend',
      title: 'GitHub 趋势',
      kind: 'check',
      schedule: { type: 'daily', time: '08:30', weekdays: false },
      when: '每天 08:30',
      text: '看榜单',
      enabled: true,
      confirmed: true,
      lastRunAt: '2026-12-01T08:30:00+08:00',
      lastStatus: 'done',
      lastResult: '榜单没有新面孔，diagram-design 一天升了 5 位。',
      createdAt: '2026-11-25T08:00:00+08:00',
    },
    {
      id: 'r-sec',
      title: '安全公告',
      kind: 'check',
      schedule: { type: 'daily', time: '08:00', weekdays: false },
      when: '每天 08:00',
      text: '检查安全公告',
      enabled: true,
      confirmed: true,
      lastRunAt: '2026-12-01T08:00:00+08:00',
      lastStatus: 'failed',
      lastResult: '网络连接中断',
      createdAt: '2026-11-25T08:00:00+08:00',
    },
    {
      id: 'r-deps',
      title: '依赖巡检',
      kind: 'check',
      schedule: { type: 'every', minutes: 480 },
      when: '每 480 分钟',
      text: '检查依赖',
      enabled: true,
      confirmed: true,
      lastRunAt: '2026-12-01T06:00:00+08:00',
      lastStatus: 'done',
      lastResult: '没有变化。',
      createdAt: '2026-11-25T08:00:00+08:00',
    },
  ];

  return {
    items,
    approvals: { [push.id]: push, [comment.id]: comment },
    settled: {},
    tasks: [ciTask, researchTask, doneTask],
    liveSteps: {
      [researchTask.id]: [
        {
          id: 1,
          taskId: researchTask.id,
          at: '2026-12-01T08:37:00+08:00',
          kind: 'tool',
          title: '选定 3 种方案',
          status: 'done',
        },
        {
          id: 2,
          taskId: researchTask.id,
          at: '2026-12-01T08:38:00+08:00',
          kind: 'tool',
          title: '读完 LanceDB 的文档',
          status: 'done',
        },
        {
          id: 3,
          taskId: researchTask.id,
          at: '2026-12-01T08:39:00+08:00',
          kind: 'tool',
          title: '正在阅读 sqlite-vec 的文档',
          status: 'running',
        },
      ],
    },
    assistant: {
      runtime: 'pi · openrouter/deepseek/deepseek-v4.1-flash',
      vision: true,
      replying: false,
      draft: '',
      messages: [
        {
          id: 10,
          at: '2026-12-01T07:45:00+08:00',
          role: 'user',
          text: '向量数据库选哪个比较省心？',
        },
        {
          id: 11,
          at: '2026-12-01T07:47:00+08:00',
          role: 'assistant',
          text: '先用 sqlite-vec，涨到几十万条再换 LanceDB。',
        },
      ],
    },
    routines,
    settings: makeSettings(),
    connection: 'live',
    ...overrides,
  };
}

describe('Phase 2 Today page, states, settle guard, and badge rules', () => {
  let server: ViteDevServer | undefined;
  let todayMod: TodayModule;
  let approvalMod: ApprovalModule;
  let appMod: AppModule;

  before(async () => {
    server = await createServer({
      root: webRoot,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      logLevel: 'silent',
    });
    todayMod = (await server.ssrLoadModule('/src/pages/today.tsx')) as TodayModule;
    approvalMod = (await server.ssrLoadModule(
      '/src/components/approval-card.tsx',
    )) as ApprovalModule;
    appMod = (await server.ssrLoadModule('/src/app.tsx')) as AppModule;
  });

  after(async () => {
    await server?.close();
  });

  test('parsePreviewGitStat extracts command, totals, and proportional file diff bars', () => {
    const push = makePushApproval();
    const stat = approvalMod.parsePreviewGitStat(push.preview);
    assert.ok(stat);
    assert.equal(stat.command, 'git push origin fix-ci');
    assert.equal(stat.totalAdded, 42);
    assert.equal(stat.totalRemoved, 11);
    assert.equal(stat.files.length, 3);
    assert.equal(stat.files[0]?.path, 'src/date.test.ts');
    assert.ok((stat.files[0]?.addPx ?? 0) > 0);
    assert.ok((stat.files[0]?.removePx ?? 0) > 0);

    assert.equal(approvalMod.parsePreviewGitStat('echo hello'), undefined);
  });

  test('resolveTodayMode distinguishes signed-out, loading, setup, first-day, quiet, and active', () => {
    const base = makeSeededState();
    assert.equal(
      todayMod.resolveTodayMode({ ...base, connection: 'signedOut' }, false),
      'signed-out',
    );
    assert.equal(todayMod.resolveTodayMode({ ...base, items: undefined }, false), 'loading');
    assert.equal(todayMod.resolveTodayMode(base, true), 'active');
    assert.equal(todayMod.resolveTodayMode({ ...base, items: [] }, true), 'quiet');

    const freshSetup = makeSeededState({
      items: [],
      approvals: {},
      tasks: [],
      assistant: { runtime: 'pi · test', replying: false, draft: '', messages: [] },
      routines: [
        {
          id: 'brief',
          title: '每日简报',
          kind: 'brief',
          schedule: { type: 'daily', time: '09:00', weekdays: true },
          when: '工作日 09:00',
          text: '简报',
          enabled: true,
          confirmed: false,
          createdAt: '2026-12-01T08:00:00+08:00',
        },
      ],
    });
    assert.equal(todayMod.resolveTodayMode(freshSetup, false), 'setup');
    assert.equal(todayMod.resolveTodayMode(freshSetup, true), 'first-day');
  });

  test('renders Many state: expanded first approval, max 3 collapsed rows + "还有 3 件", right column, and phone hero card without direct approve', () => {
    const state = makeSeededState();
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        nowOverride: FIXED_NOW,
      }),
    );

    // Desktop headline & expanded push approval with diff stat
    assert.ok(html.includes(t('today.headline', { count: 7 })));
    assert.ok(html.includes('推送分支 fix-ci 到 origin'));
    assert.ok(html.includes('git push origin fix-ci'));
    assert.ok(html.includes('+42'));
    assert.ok(html.includes('−11'));
    assert.ok(html.includes(t('approval.approveOnce')));
    assert.ok(html.includes(t('approval.deny')));
    assert.ok(html.includes(t('approval.moreWays')));
    assert.ok(html.includes(t('approval.askQuestion')));

    // Collapsed list: 6 remaining items -> 3 visible + "还有 3 件"
    assert.ok(html.includes('在 #118 发表评论'));
    assert.ok(html.includes(t('today.viewAndDecide')));
    assert.ok(html.includes(t('approval.irreversible')));
    assert.ok(html.includes(t('needsYou.fixCi')));
    assert.ok(html.includes(t('needsYou.askAssistant')));
    assert.ok(html.includes(t('today.moreItems', { count: 3 })));
    assert.ok(
      !html.includes('更新贡献指南'),
      'items beyond 3 should stay folded behind "还有 N 件"',
    );

    // Since you left + failed routine with 立即运行 + answered chat
    assert.ok(html.includes(t('today.sinceLeft')));
    assert.ok(html.includes('GitHub 趋势'));
    assert.ok(html.includes('安全公告'));
    assert.ok(html.includes(t('routines.runNow')));
    assert.ok(html.includes('先用 sqlite-vec'));

    // Right column: In progress with 3 steps, Earlier today
    assert.ok(html.includes(t('today.inProgress')));
    assert.ok(html.includes('调研三种本地向量数据库'));
    assert.ok(html.includes('选定 3 种方案'));
    assert.ok(html.includes('正在阅读 sqlite-vec 的文档'));
    assert.ok(html.includes(t('today.earlierToday')));
    assert.ok(!html.includes('放行了'));
    assert.ok(!html.includes('点开核对'));

    // Phone Today hero card must NEVER show direct approve button inside its article (Today §5.2)
    const phoneSectionMatch = html.match(/id="phone-needs-heading"[\s\S]*?<\/section>/);
    assert.ok(phoneSectionMatch);
    assert.ok(phoneSectionMatch[0].includes(t('today.viewAndDecide')));
    assert.ok(!phoneSectionMatch[0].includes(t('approval.approveOnce')));
  });

  test('renders Quiet state with calm hero card and Today results', () => {
    const state = makeSeededState({ items: [], approvals: {} });
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        nowOverride: FIXED_NOW,
      }),
    );

    assert.ok(html.includes(t('today.headlineQuiet')));
    assert.ok(html.includes(t('today.quietTitle')));
    assert.ok(html.includes(t('today.quietRunning', { count: 1 })));
    assert.ok(!html.includes('放行了'));
    assert.ok(html.includes(t('today.todayResults')));
  });

  test('renders Offline state: banner visible, approval locked, rerun hidden, composer disabled', () => {
    const state = makeSeededState({ connection: 'reconnecting' });
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        offlineOverride: true,
        nowOverride: FIXED_NOW,
      }),
    );

    assert.ok(html.includes(t('today.offlineTitle')));
    assert.ok(html.includes(t('today.reconnectNow')));
    assert.ok(html.includes(t('today.offlineLockNote')));
    assert.ok(html.includes(t('today.composerOffline')));
    assert.ok(!html.includes(t('approval.approveOnce')));
    assert.ok(!html.includes(t('routines.runNow')));
  });

  test('renders NoModel state: desktop keeps 3 connection paths, phone puts compact link below Needs you, and 问助手 stays hidden', () => {
    const state = makeSeededState({
      assistant: { replying: false, draft: '', messages: [] },
    });
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        noModelOverride: true,
        nowOverride: FIXED_NOW,
      }),
    );

    assert.ok(html.includes(t('today.noModelTitle')));
    assert.ok(html.includes(t('today.noModelApiKey')));
    assert.ok(html.includes(t('today.noModelLocal')));
    assert.ok(html.includes(t('today.noModelSub')));
    assert.ok(html.includes(t('today.noModelSubNote')));
    assert.ok(html.includes(t('today.composerNoModel')));
    assert.ok(!html.includes(t('approval.askQuestion')));

    // Desktop no-model card stays hidden on phone (<640px).
    assert.match(html, /aria-labelledby="today-no-model"[^>]*hidden[^>]*tablet:flex/);
    // Phone compact row sits AFTER the phone Needs you section so urgent cards stay above the fold.
    const needsIdx = html.indexOf('id="phone-needs-heading"');
    const compactIdx = html.indexOf(t('today.noModelCompact'));
    assert.ok(needsIdx > 0 && compactIdx > needsIdx);
  });

  test('renders Setup and FirstDay states cleanly', () => {
    const setupState = makeSeededState({
      items: [],
      approvals: {},
      tasks: [],
      routines: [
        {
          id: 'brief',
          title: '每日简报',
          kind: 'brief',
          schedule: { type: 'daily', time: '09:00', weekdays: true },
          when: '工作日 09:00',
          text: '简报',
          enabled: true,
          confirmed: false,
          createdAt: '2026-12-01T08:00:00+08:00',
        },
      ],
      settings: makeSettings({
        plugins: [
          {
            id: 'github',
            name: 'GitHub',
            summary: 'GitHub',
            on: false,
            kind: 'bundled',
            reaches: [],
          },
        ] as unknown as Settings['plugins'],
      }),
    });

    const setupHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: setupState,
        modeOverride: 'setup',
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(setupHtml.includes(t('today.setupTitle')));
    assert.ok(setupHtml.includes(t('today.setupBriefKeep')));
    assert.ok(setupHtml.includes(t('today.setupFloorNote')));
    assert.ok(setupHtml.includes(t('today.setupStart')));

    const firstDayHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: setupState,
        modeOverride: 'first-day',
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(firstDayHtml.includes(t('today.firstDayTitle')));
    assert.ok(firstDayHtml.includes(t('today.firstDayExample1')));
    assert.ok(firstDayHtml.includes(t('today.firstDayExample2')));
    assert.ok(firstDayHtml.includes(t('today.firstDayExample3')));
    assert.ok(firstDayHtml.includes(t('today.firstDayHowHeading')));
    assert.ok(firstDayHtml.includes(t('today.firstDayGithubTitle')));
  });

  test('double-click settle guard: second click within 500ms after Today approve hits nothing', () => {
    let clock = 10_000;
    const settle = createSettleGuard({ now: () => clock });
    const actions: string[] = [];

    const onApproveFirst = settle.guard(() => actions.push('approve-1'), { moves: true });
    const onUnderlyingRow = settle.guard(() => actions.push('open-next-row'), { moves: true });
    const onComposerSend = settle.guard(() => actions.push('send-chat'));

    // First click approves card 1 and collapses layout under pointer.
    onApproveFirst();
    assert.deepEqual(actions, ['approve-1']);

    // Second click at the exact same spot 150ms later hits neither a row nor composer Send.
    clock += 150;
    onApproveFirst();
    onUnderlyingRow();
    onComposerSend();
    assert.deepEqual(actions, ['approve-1']);

    // Still guarded at 499ms.
    clock += SETTLE_MS - 151;
    onUnderlyingRow();
    onComposerSend();
    assert.deepEqual(actions, ['approve-1']);

    // At 500ms, user clicks work again.
    clock += 1;
    onUnderlyingRow();
    assert.deepEqual(actions, ['approve-1', 'open-next-row']);
  });

  test('Needs you count badge appears ONLY on Today entry across rail and page (DESIGN 2)', () => {
    const state = makeSeededState();
    const sidebarHtml = renderToStaticMarkup(
      createElement(appMod.Sidebar, {
        route: routeOf('/today'),
        count: state.items!.length,
        connection: 'live',
        runtime: state.assistant?.runtime,
        onOpenCommand: () => {},
      }),
    );

    // Exactly one count pill in Sidebar, on Today only.
    assert.equal((sidebarHtml.match(/bg-status-needs-you/g) ?? []).length, 1);
    assert.equal(navBadgeCount('today', 7), 7);
    for (const place of ['chat', 'tasks', 'routines', 'settings'] as Place[]) {
      assert.equal(navBadgeCount(place, 7), 0);
    }

    // Today page itself has no count badges (rounded-full pill carrying a number).
    const todayHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        nowOverride: FIXED_NOW,
      }),
    );
    assert.doesNotMatch(todayHtml, /qk-badge-bump/);
  });

  test('shell Header omits duplicate title for IN_PAGE_TITLE_PLACES while keeping frameless drag & safe areas', () => {
    assert.equal(appMod.IN_PAGE_TITLE_PLACES.has('today'), true);
    assert.equal(appMod.IN_PAGE_TITLE_PLACES.has('tasks'), true);
    assert.equal(appMod.IN_PAGE_TITLE_PLACES.has('routines'), true);
    assert.equal(appMod.IN_PAGE_TITLE_PLACES.has('settings'), true);
    assert.equal(appMod.IN_PAGE_TITLE_PLACES.has('chat'), false);

    // Web and native desktop omit the header bar completely on in-page-title places.
    for (const path of ['/today', '/tasks', '/routines', '/settings']) {
      assert.equal(
        renderToStaticMarkup(createElement(appMod.Header, { route: routeOf(path) })),
        '',
      );
    }
    assert.equal(
      renderToStaticMarkup(
        createElement(appMod.Header, { route: routeOf('/today'), titleBar: 'native' }),
      ),
      '',
    );

    // Frameless Windows overlay preserves drag region and right-side window-control safe area, with no h1.
    const winHtml = renderToStaticMarkup(
      createElement(appMod.Header, {
        route: routeOf('/today'),
        titleBar: 'win-overlay',
        reserveWindowControls: true,
      }),
    );
    assert.match(winHtml, /qk-drag/);
    assert.match(winHtml, /pr-36/);
    assert.doesNotMatch(winHtml, /<h1/);

    // Frameless macOS inset preserves drag region and left-side traffic-light safe area, with no h1.
    const macHtml = renderToStaticMarkup(
      createElement(appMod.Header, { route: routeOf('/today'), titleBar: 'mac-inset' }),
    );
    assert.match(macHtml, /qk-drag/);
    assert.match(macHtml, /pl-20/);
    assert.doesNotMatch(macHtml, /<h1/);

    // Chat does not render its own in-page title and still uses the shell header.
    const chatHtml = renderToStaticMarkup(
      createElement(appMod.Header, { route: routeOf('/chat') }),
    );
    assert.match(chatHtml, new RegExp(`<h1[^>]*>${t('nav.chat')}</h1>`));

    // Frameless Windows Chat keeps outer <header> full-width (no pr-36 shift on mx-auto) while
    // reserving pr-36 inside the inner row and hiding the duplicate title below desktop.
    const winChatHtml = renderToStaticMarkup(
      createElement(appMod.Header, {
        route: routeOf('/chat'),
        titleBar: 'win-overlay',
        reserveWindowControls: true,
      }),
    );
    assert.doesNotMatch(winChatHtml, /^<header[^>]*pr-36/);
    assert.match(winChatHtml, /pr-36/);
    assert.match(winChatHtml, /border-b-0 desktop:border-b/);
    assert.match(winChatHtml, /hidden desktop:inline-flex/);
  });

  test('external disappearance of the expanded approval collapses to null and triggers settle guard without auto-opening next card', () => {
    let clock = 50_000;
    const settle = createSettleGuard({ now: () => clock });
    const clicks: string[] = [];
    const onUnderlyingRow = settle.guard(() => clicks.push('row'), { moves: true });

    // Initial arrival with focusedId = undefined locks onto the first waiting approval.
    const initial = todayMod.reconcileExpandedApproval(
      undefined,
      undefined,
      ['apr-push', 'apr-comment'],
      true,
    );
    assert.deepEqual(initial, {
      nextFocusedId: 'apr-push',
      expandedId: 'apr-push',
      disappeared: false,
    });

    // When apr-push is handled on another device (or audit), apr-comment must NOT auto-open.
    const afterRemote = todayMod.reconcileExpandedApproval(
      initial.nextFocusedId,
      initial.expandedId,
      ['apr-comment'],
      true,
    );
    assert.deepEqual(afterRemote, {
      nextFocusedId: null,
      expandedId: undefined,
      disappeared: true,
    });

    // Caller guards clicks with settle.moved() when `disappeared` is true.
    if (afterRemote.disappeared) settle.moved();
    clock += 120;
    onUnderlyingRow();
    assert.deepEqual(
      clicks,
      [],
      'clicks within 500ms after external disappearance must be ignored',
    );

    clock += SETTLE_MS;
    onUnderlyingRow();
    assert.deepEqual(clicks, ['row']);

    // Even if focusedId had still been undefined while prevExpandedId disappeared, still collapses to null.
    const raceDisappear = todayMod.reconcileExpandedApproval(
      undefined,
      'apr-push',
      ['apr-comment'],
      true,
    );
    assert.deepEqual(raceDisappear, {
      nextFocusedId: null,
      expandedId: undefined,
      disappeared: true,
    });

    // Once collapsed to null, newly arriving approvals stay collapsed until explicitly opened.
    const afterNewArrival = todayMod.reconcileExpandedApproval(
      null,
      undefined,
      ['apr-comment', 'apr-new'],
      true,
    );
    assert.deepEqual(afterNewArrival, {
      nextFocusedId: null,
      expandedId: undefined,
      disappeared: false,
    });

    // Explicitly opened card disappearing externally also collapses to null with disappeared: true.
    const explicitVanish = todayMod.reconcileExpandedApproval(
      'apr-comment',
      'apr-comment',
      ['apr-new'],
      true,
    );
    assert.deepEqual(explicitVanish, {
      nextFocusedId: null,
      expandedId: undefined,
      disappeared: true,
    });

    // Deep-linked ?approval=id stays pending while items are still loading.
    const whileLoading = todayMod.reconcileExpandedApproval('apr-comment', undefined, [], false);
    assert.deepEqual(whileLoading, {
      nextFocusedId: 'apr-comment',
      expandedId: undefined,
      disappeared: false,
    });
  });

  test('?approval=<id> opens the matching phone decision view and desktop expanded card', () => {
    assert.equal(todayMod.approvalParamFromSearch('?approval=apr-comment'), 'apr-comment');
    assert.equal(todayMod.approvalParamFromSearch('?foo=1&approval=apr-push'), 'apr-push');
    assert.equal(todayMod.approvalParamFromSearch('?approval='), undefined);
    assert.equal(todayMod.approvalParamFromSearch(''), undefined);

    const state = makeSeededState({
      items: [
        {
          id: 'ny-push',
          kind: 'approval',
          title: '推送分支 fix-ci 到 origin',
          why: '需要确认',
          approvalId: 'apr-push',
          taskId: 'task-ci',
          createdAt: '2026-12-01T08:52:00Z',
        },
        {
          id: 'ny-comment',
          kind: 'approval',
          title: '在讨论 #42 发表评论',
          why: '公开发布',
          approvalId: 'apr-comment',
          taskId: 'assistant',
          createdAt: '2026-12-01T08:50:00Z',
        },
      ],
      approvals: {
        'apr-push': makePushApproval({ id: 'apr-push', what: '推送分支 fix-ci 到 origin' }),
        'apr-comment': makeCommentApproval({
          id: 'apr-comment',
          what: '在讨论 #42 发表评论',
        }),
      },
    });

    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        searchOverride: '?approval=apr-comment',
        nowOverride: FIXED_NOW,
      }),
    );
    // Dedicated phone Decision dialog opens for the requested approval id.
    assert.match(
      html,
      new RegExp(
        `role="dialog"[^>]*aria-label="${t('approval.card', { what: '在讨论 #42 发表评论' })}"`,
      ),
    );
    // Desktop Today focuses the requested approval card instead of the first waiting item.
    assert.match(html, /在讨论 #42 发表评论/);
  });

  test('phone-width web Today surface.grouped container stretches full bleed without w-full/self-center conflict', () => {
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: makeSeededState(),
        nowOverride: FIXED_NOW,
      }),
    );
    const rootClassMatch = html.match(/^<div class="([^"]+)"/);
    assert.ok(rootClassMatch, 'TodayPage root div should have a class attribute');
    const tokens = rootClassMatch[1]!.split(/\s+/);
    assert.ok(tokens.includes('bg-surface-grouped'));
    assert.ok(tokens.includes('-mx-4'));
    assert.ok(tokens.includes('self-stretch'));
    assert.ok(!tokens.includes('w-full'), 'w-full prevents -mx-4 from bleeding across main px-4');
    assert.ok(!tokens.includes('self-center'), 'self-center must only apply at tablet+');
  });

  test('Decision view and desktop ApprovalCard show plain-text replyTo bubble when present and omit it when absent (#124)', () => {
    const withDefaultAuthor = makeCommentApproval({
      id: 'apr-reply-default',
      replyTo: { text: '升级到 v2.3 以后还会出现吗？' },
    });
    const withNamedAuthorAndUnsafeText = makeCommentApproval({
      id: 'apr-reply-named',
      replyTo: {
        author: 'carol',
        text: '<script>alert(1)</script> **加粗** [链接](https://evil.example)',
      },
    });
    const withoutReplyTo = makeCommentApproval({
      id: 'apr-no-reply',
    });

    // 1. Phone Decision view + desktop card with replyTo (no author -> falls back to 对方)
    const stateWithDefault = makeSeededState({
      items: [
        {
          id: `approval:${withDefaultAuthor.id}`,
          kind: 'approval',
          title: withDefaultAuthor.what,
          why: withDefaultAuthor.why,
          approvalId: withDefaultAuthor.id,
          createdAt: withDefaultAuthor.createdAt,
        },
      ],
      approvals: { [withDefaultAuthor.id]: withDefaultAuthor },
    });
    const htmlWithDefault = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: stateWithDefault,
        searchOverride: `?approval=${withDefaultAuthor.id}`,
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(htmlWithDefault.includes(`aria-label="${t('approval.replyToLabel')}"`));
    assert.ok(htmlWithDefault.includes(`>${t('approval.replyToDefaultAuthor')}<`));
    assert.ok(htmlWithDefault.includes('升级到 v2.3 以后还会出现吗？'));
    const quoteIdx = htmlWithDefault.indexOf('升级到 v2.3 以后还会出现吗？');
    const draftIdx = htmlWithDefault.indexOf(t('today.approvalPreviewTarget'));
    assert.ok(quoteIdx > 0 && draftIdx > quoteIdx, 'replyTo bubble should appear above 你将发出');

    // 2. Named author + plain-text safety: HTML & Markdown are never rendered
    const namedCardHtml = renderToStaticMarkup(
      createElement(approvalMod.ApprovalCard, {
        approval: withNamedAuthorAndUnsafeText,
        now: FIXED_NOW,
      }),
    );
    assert.ok(namedCardHtml.includes('>carol<'));
    assert.ok(!namedCardHtml.includes(`>${t('approval.replyToDefaultAuthor')}<`));
    assert.ok(namedCardHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(namedCardHtml.includes('**加粗** [链接](https://evil.example)'));
    assert.ok(!namedCardHtml.includes('<script>'));
    assert.ok(!namedCardHtml.includes('<strong>加粗</strong>'));
    assert.ok(!namedCardHtml.includes('href="https://evil.example"'));

    // 3. Without replyTo: neither phone Decision view nor desktop ApprovalCard shows replyTo bubble
    const stateWithout = makeSeededState({
      items: [
        {
          id: `approval:${withoutReplyTo.id}`,
          kind: 'approval',
          title: withoutReplyTo.what,
          why: withoutReplyTo.why,
          approvalId: withoutReplyTo.id,
          createdAt: withoutReplyTo.createdAt,
        },
      ],
      approvals: { [withoutReplyTo.id]: withoutReplyTo },
    });
    const htmlWithout = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: stateWithout,
        searchOverride: `?approval=${withoutReplyTo.id}`,
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(!htmlWithout.includes(`aria-label="${t('approval.replyToLabel')}"`));
    assert.ok(!htmlWithout.includes(t('approval.replyToDefaultAuthor')));
  });

  test('phone-width Today previews up to 3 event items when no approvals are waiting', () => {
    const seeded = makeSeededState();
    const eventOnlyItems = seeded.items!.filter((item) => item.kind !== 'approval');
    assert.equal(eventOnlyItems.length, 5);
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: makeSeededState({ items: eventOnlyItems, approvals: {} }),
        nowOverride: FIXED_NOW,
      }),
    );

    const phoneSectionMatch = html.match(/id="phone-needs-heading"[\s\S]*?<\/section>/);
    assert.ok(phoneSectionMatch);
    const phoneSection = phoneSectionMatch[0];
    assert.ok(phoneSection.includes(t('today.headline', { count: 5 })));
    assert.ok(phoneSection.includes('main 的 CI 失败：build-and-test'));
    assert.ok(phoneSection.includes('重构会话缓存，减少重复请求'));
    assert.ok(phoneSection.includes('#131 登录后偶尔跳回首页'));
    assert.ok(!phoneSection.includes('#140 窄屏下登录按钮错位'));
    assert.ok(phoneSection.includes(t('today.viewAllCount', { count: 5 })));
  });

  test('buildSinceLeftEntries clears automatically after leaving Today or reading Chat/Routines and keeps long replies concise', () => {
    const longReply =
      '这条我看是对的，可以放心批。理由是它和任务对得上，而且只读：它在任务工作区里对 packages/strings/src/zh-CN.ts 做字符串搜索，不写文件也不联网。';
    const state = makeSeededState({
      assistant: {
        runtime: 'pi · test',
        replying: false,
        draft: '',
        messages: [
          { id: 1, at: '2026-12-01T07:45:00+08:00', role: 'user', text: '这个审批对吗' },
          { id: 2, at: '2026-12-01T07:47:00+08:00', role: 'assistant', text: longReply },
        ],
      },
    });

    // Fresh device (no seen cutoff): shows concise entries capped at 3, with long reply split into headline + detail.
    const initial = todayMod.buildSinceLeftEntries(state, FIXED_NOW);
    assert.equal(initial.length, 3);
    const chatEntry = initial.find((entry) => entry.kind === 'chat');
    assert.ok(chatEntry);
    assert.equal(chatEntry.headline, '这条我看是对的，可以放心批');
    assert.ok(chatEntry.detail?.startsWith('理由是它和任务对得上'));

    // Rendered card clamps long content cleanly (line-clamp-1 headline + line-clamp-1 muted detail).
    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(html.includes('line-clamp-1 font-semibold'));
    assert.ok(html.includes('line-clamp-1 text-secondary'));

    // Once the user leaves Today after all items ran, NO fallback occurs: section disappears completely.
    const afterAll = Date.parse('2026-12-01T08:40:00+08:00');
    assert.deepEqual(todayMod.buildSinceLeftEntries(state, FIXED_NOW, afterAll), []);
    assert.deepEqual(todayMod.buildSinceLeftEntries(state, FIXED_NOW, { today: afterAll }), []);

    // If the user read the reply in Chat (chat cutoff >= reply.at) after leaving Today earlier,
    // that chat reply never reappears on Today while newer unseen routines still show.
    const seenAfterChat = todayMod.buildSinceLeftEntries(state, FIXED_NOW, {
      today: Date.parse('2026-12-01T07:40:00+08:00'),
      chat: Date.parse('2026-12-01T07:47:00+08:00'),
    });
    assert.equal(
      seenAfterChat.some((entry) => entry.kind === 'chat'),
      false,
    );
    assert.equal(
      seenAfterChat.some((entry) => entry.id === 'routine:r-trend'),
      true,
    );

    // Visiting Routines or marking a routine read hides that routine from "你上次离开之后".
    const seenAfterRoutines = todayMod.buildSinceLeftEntries(state, FIXED_NOW, {
      today: Date.parse('2026-12-01T07:40:00+08:00'),
      routines: Date.parse('2026-12-01T08:35:00+08:00'),
      chat: Date.parse('2026-12-01T07:47:00+08:00'),
    });
    assert.deepEqual(seenAfterRoutines, []);

    const readTrend = todayMod.buildSinceLeftEntries(state, FIXED_NOW, {
      routineReadMap: { 'r-trend': '2026-12-01T08:30:00+08:00' },
    });
    assert.equal(
      readTrend.some((entry) => entry.id === 'routine:r-trend'),
      false,
    );
  });

  test('ApprovalCard collapses long confirm-floor previews by default with an expand toggle and keeps short ones inline', () => {
    const shortCard = makeCommentApproval({
      id: 'apr-short',
      preview: '已修复，辛苦复核。',
    });
    const shortHtml = renderToStaticMarkup(
      createElement(approvalMod.ApprovalCard, {
        approval: shortCard,
        now: FIXED_NOW,
      }),
    );
    assert.ok(shortHtml.includes('已修复，辛苦复核。'));
    assert.equal(shortHtml.includes(t('approval.previewExpand')), false);

    const longPreview = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段详细说明`).join('\n');
    const longCard = makeCommentApproval({
      id: 'apr-long',
      preview: longPreview,
    });
    const longHtml = renderToStaticMarkup(
      createElement(approvalMod.ApprovalCard, {
        approval: longCard,
        now: FIXED_NOW,
      }),
    );
    assert.ok(longHtml.includes('第 1 段详细说明'));
    assert.equal(longHtml.includes('第 10 段详细说明'), false);
    assert.ok(longHtml.includes(t('approval.previewExpandLines', { lines: 12 })));
    assert.ok(longHtml.includes('aria-expanded="false"'));
  });

  test('RunningTasksSection compacts long steps, appends a live working row when all steps settled, and folds secondary parallel tasks', () => {
    const primaryTask: Task = {
      id: 'task-147',
      title: '重开修复 #147 桌面端消息与任务界面展示问题',
      goal: 'fix #147',
      status: 'running',
      runtime: 'agy',
      currentStep: '读取 · File packages/client-core/src/index.ts',
      createdAt: '2026-12-01T08:28:00+08:00',
      startedAt: '2026-12-01T08:28:00+08:00',
      updatedAt: '2026-12-01T08:39:00+08:00',
    };
    const secondaryTask: Task = {
      id: 'task-queued',
      title: '补充移动端截图回归测试',
      goal: 'add mobile tests',
      status: 'queued',
      runtime: 'codex',
      createdAt: '2026-12-01T08:25:00+08:00',
      updatedAt: '2026-12-01T08:25:00+08:00',
    };
    const state = makeSeededState({
      tasks: [primaryTask, secondaryTask],
      liveSteps: {
        [primaryTask.id]: [
          {
            id: 1,
            taskId: primaryTask.id,
            at: '2026-12-01T08:30:00+08:00',
            kind: 'tool',
            title:
              '运行 · Select-String -Path "apps\\mobile\\src\\components\\assistant-pane.tsx" -Pattern "leadingActivity|trailingActivity"',
            status: 'done',
          },
          {
            id: 2,
            taskId: primaryTask.id,
            at: '2026-12-01T08:35:00+08:00',
            kind: 'tool',
            title: '读取 · File apps/web/src/pages/chat.tsx',
            status: 'done',
          },
          {
            id: 3,
            taskId: primaryTask.id,
            at: '2026-12-01T08:38:00+08:00',
            kind: 'tool',
            title: '读取 · File packages/client-core/src/index.ts',
            status: 'done',
          },
        ],
      },
    });

    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        nowOverride: FIXED_NOW,
      }),
    );

    const asideMatch = html.match(/id="today-active-side"[\s\S]*?<\/section>/);
    assert.ok(asideMatch, 'expected desktop right-column RunningTasksSection');
    const aside = asideMatch[0];

    // Primary task shows 2 compacted done steps (no raw `File ` prefix) + 1 live working ring row.
    assert.ok(aside.includes('读取 · pages/chat.tsx'));
    assert.ok(aside.includes('读取 · client-core/src/index.ts'));
    assert.ok(!aside.includes('读取 · File '));
    assert.ok(aside.includes(t('task.step.working')));
    assert.ok(aside.includes('qk-working-ring'));
    // Full cleaned title is preserved in hover tooltip while visible text uses single-line truncation.
    assert.ok(aside.includes('title="读取 · apps/web/src/pages/chat.tsx"'));
    assert.ok(aside.includes('truncate'));
    // Secondary task renders compactly (one live line, no second <ol> timeline) with queued label.
    assert.equal((aside.match(/<ol\b/g) ?? []).length, 1);
    assert.ok(aside.includes('补充移动端截图回归测试'));
    assert.ok(aside.includes(t('task.status.queued')));
  });

  test('Today omits auto-allowed stats card and dialog in both active and quiet states', () => {
    const activeHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: makeSeededState(),
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(!activeHtml.includes('放行了'));
    assert.ok(!activeHtml.includes('点开核对'));

    const quietHtml = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state: makeSeededState({ items: [], approvals: {} }),
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(!quietHtml.includes('放行了'));
    assert.ok(!quietHtml.includes('点开核对'));
  });
});
