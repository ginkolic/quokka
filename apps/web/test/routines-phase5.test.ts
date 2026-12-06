// Phase 5 (#116) tests: Routines list (next-run header, unread "新一期" -> read on open,
// interval formatting 480m -> "每 8 小时", failed run "立即运行", Reminders & Paused "恢复",
// bottom composer), Report page (/routines/:id/runs/:runId, headline first + detail, degraded
// view hiding past-runs SegmentedControl until issue 110 data exists, "就着它聊" quote composer),
// and search report deep-linking.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NeedsYouState } from '@quokka/client-core';
import type { ChatMessage, Routine } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { backLinkTarget, railPlaceOf, routeOf, routineReportPath } from '../src/lib/router.ts';
import { buildSearchGroups } from '../src/lib/search.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

type RoutinesModule = typeof import('../src/pages/routines.tsx');
type ReportModule = typeof import('../src/pages/report.tsx');

function makeRoutine(id: string, overrides: Partial<Routine> = {}): Routine {
  return {
    id,
    title: `Routine ${id}`,
    kind: 'check',
    schedule: { type: 'daily', time: '08:30', weekdays: false },
    when: '每天 08:30',
    text: '检查状态',
    enabled: true,
    confirmed: true,
    createdAt: '2026-11-20T08:00:00Z',
    ...overrides,
  };
}

function makeState(overrides: Partial<NeedsYouState> = {}): NeedsYouState {
  return {
    connection: 'live',
    items: [],
    approvals: {},
    settled: {},
    tasks: [],
    liveSteps: {},
    routines: [],
    assistant: {
      runtime: 'pi · claude-sonnet',
      messages: [],
      replying: false,
      draft: '',
    },
    ...overrides,
  } as NeedsYouState;
}

describe('Phase 5: Routines and Reports', () => {
  let server: ViteDevServer | undefined;
  let routinesMod: RoutinesModule;
  let reportMod: ReportModule;

  before(async () => {
    server = await createServer({
      root: webRoot,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      logLevel: 'silent',
    });
    reportMod = (await server.ssrLoadModule('/src/pages/report.tsx')) as ReportModule;
    routinesMod = (await server.ssrLoadModule('/src/pages/routines.tsx')) as RoutinesModule;
  });

  after(async () => {
    await server?.close();
  });

  test('routes /routines/:id/runs/:runId cleanly, preserves origin BackLink, and highlights routines in rail', () => {
    const path = routineReportPath('r-trend', '2026-12-01T08:30:00Z');
    assert.equal(path, '/routines/r-trend/runs/2026-12-01T08%3A30%3A00Z');

    const direct = routeOf(path);
    assert.deepEqual(direct, {
      place: 'routines',
      routineId: 'r-trend',
      runId: '2026-12-01T08:30:00Z',
    });
    assert.equal(backLinkTarget(direct), 'routines');
    assert.equal(railPlaceOf(direct), 'routines');

    const fromToday = routeOf('/routines/r-trend/runs/latest', 'today');
    assert.equal(backLinkTarget(fromToday), 'today');
    assert.equal(railPlaceOf(fromToday), 'routines');
  });

  test('formats 480-minute intervals as "每 8 小时" in both Routines and Search, and search reports link to report route', () => {
    const deps = makeRoutine('r-deps', {
      title: '依赖巡检',
      schedule: { type: 'every', minutes: 480 },
      when: '每 480 分钟',
      lastRunAt: '2026-12-01T06:00:00Z',
      lastStatus: 'done',
      lastResult: '没有变化。',
    });
    const dailyEvery = makeRoutine('r-daily-interval', {
      schedule: { type: 'every', minutes: 1440 },
      when: '每 1440 分钟',
    });
    const oddEvery = makeRoutine('r-45m', {
      schedule: { type: 'every', minutes: 45 },
      when: '每 45 分钟',
    });

    assert.equal(reportMod.formatRoutineSchedule(deps), t('routines.p5.everyHours', { hours: 8 }));
    assert.equal(
      reportMod.formatRoutineSchedule(dailyEvery),
      t('routines.p5.everyDays', { days: 1 }),
    );
    assert.equal(reportMod.formatRoutineSchedule(oddEvery), '每 45 分钟');

    const trend = makeRoutine('r-trend', {
      title: 'GitHub 趋势',
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: '榜单没有新面孔，diagram-design 一天升了 5 位',
    });
    const groups = buildSearchGroups({
      tasks: [],
      routines: [trend, deps],
      messages: [],
      query: '巡检',
      now: Date.parse('2026-12-01T09:00:00Z'),
    });
    const routineItem = groups.find((g) => g.kind === 'routines')?.items[0];
    assert.ok(routineItem?.detail.includes(t('routines.p5.everyHours', { hours: 8 })));
    assert.ok(!routineItem?.detail.includes('480'));

    const allGroups = buildSearchGroups({
      tasks: [],
      routines: [trend],
      messages: [],
      query: '',
      now: Date.parse('2026-12-01T09:00:00Z'),
    });
    const reportItem = allGroups.find((g) => g.kind === 'reports')?.items[0];
    assert.equal(reportItem?.targetPath, routineReportPath('r-trend', '2026-12-01T08:30:00Z'));
  });

  test('RoutinesPage renders header summary, unread "新一期" cleared on open, failed run with "立即运行", Reminders, Paused, and composer', () => {
    reportMod.resetRoutineReadState();

    const trend = makeRoutine('r-trend', {
      title: 'GitHub 趋势',
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: '榜单没有新面孔，diagram-design 一天升了 5 位\n和昨天比，6 个项目的名次变了',
      nextRunAt: '2026-12-02T08:30:00Z',
    });
    const brief = makeRoutine('r-brief', {
      title: '每日简报',
      kind: 'brief',
      schedule: { type: 'daily', time: '09:00', weekdays: true },
      when: '工作日 09:00',
      lastRunAt: '2026-11-30T09:00:00Z',
      lastStatus: 'done',
      lastResult: '完成 2 个任务，没有失败',
      nextRunAt: '2026-12-01T09:00:00Z',
    });
    const deps = makeRoutine('r-deps', {
      title: '依赖巡检',
      schedule: { type: 'every', minutes: 480 },
      when: '每 480 分钟',
      lastRunAt: '2026-12-01T06:00:00Z',
      lastStatus: 'done',
      lastResult: '没有变化。',
      nextRunAt: '2026-12-01T14:00:00Z',
    });
    const security = makeRoutine('r-sec', {
      title: '安全公告',
      lastRunAt: '2026-12-01T08:00:00Z',
      lastStatus: 'failed',
      lastResult: '网络连接中断',
      nextRunAt: '2026-12-02T08:00:00Z',
    });
    const reminder = makeRoutine('r-rem', {
      title: '提交周报',
      kind: 'reminder',
      schedule: { type: 'once', at: '2026-12-04T15:00:00Z' },
      when: '12月4日 15:00',
      nextRunAt: '2026-12-04T15:00:00Z',
    });
    const paused = makeRoutine('r-disk', {
      title: '检查磁盘空间',
      enabled: false,
    });

    const routines = [deps, security, trend, brief, reminder, paused];

    // Before reading: GitHub 趋势 is unread ("新一期"), quiet 依赖巡检 is not.
    assert.equal(reportMod.isRoutineUnread(trend, reportMod.getRoutineReadMap()), true);
    assert.equal(reportMod.isRoutineUnread(deps, reportMod.getRoutineReadMap()), false);

    const beforeHtml = renderToStaticMarkup(
      createElement(routinesMod.RoutinesPage, {
        state: makeState({ routines }),
      }),
    );

    assert.ok(beforeHtml.includes(t('nav.routines')));
    assert.ok(beforeHtml.includes(t('routines.p5.newIssue')));
    assert.ok(beforeHtml.includes('榜单没有新面孔，diagram-design 一天升了 5 位'));
    assert.ok(beforeHtml.includes('和昨天比，6 个项目的名次变了'));
    // Failed routine displays reason and secondary "立即运行" button.
    assert.ok(beforeHtml.includes(t('routines.p5.failedPrefix', { reason: '网络连接中断' })));
    assert.ok(beforeHtml.includes(`>${t('routines.runNow')}<`));
    // Reminders and Paused ("恢复") sections.
    assert.ok(beforeHtml.includes(t('routines.p5.sectionReminders')));
    assert.ok(beforeHtml.includes('提交周报'));
    assert.ok(beforeHtml.includes(t('routines.p5.sectionPaused')));
    assert.ok(beforeHtml.includes('检查磁盘空间'));
    assert.ok(beforeHtml.includes(`>${t('routines.resume')}<`));
    // Settings icon trigger exists for each active routine.
    assert.ok(beforeHtml.includes(t('routines.p5.settingsLabel', { title: 'GitHub 趋势' })));
    // Bottom composer prompt.
    assert.ok(beforeHtml.includes(t('routines.p5.composerPlaceholder')));
    // Report link points to /routines/:id/runs/:runId.
    assert.ok(beforeHtml.includes(routineReportPath('r-trend', '2026-12-01T08:30:00Z')));

    // After marking unread routines as read (as ReportPage does on open), "新一期" disappears.
    reportMod.markRoutineRead(trend.id, trend.lastRunAt!);
    reportMod.markRoutineRead(brief.id, brief.lastRunAt!);
    assert.equal(reportMod.isRoutineUnread(trend, reportMod.getRoutineReadMap()), false);
    const afterHtml = renderToStaticMarkup(
      createElement(routinesMod.RoutinesPage, {
        state: makeState({ routines }),
      }),
    );
    assert.ok(!afterHtml.includes(t('routines.p5.newIssue')));
  });

  test('ReportPage renders degraded view without past-run tabs before issue 110, shows tabs when past runs exist, and quotes report in composer', () => {
    const trend = makeRoutine('r-trend', {
      title: 'GitHub 趋势',
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: [
        '榜单没有新面孔，diagram-design 一天升了 5 位',
        '',
        '和昨天比，名次变了的：diagram-design 升 5 位，minimind 升 1 位。',
      ].join('\n'),
    });
    const chatMessages: ChatMessage[] = [
      {
        id: 21,
        at: '2026-12-01T08:35:00Z',
        role: 'user',
        text: `${t('routines.p5.reportQuotePrefixSimple', { title: 'GitHub 趋势' })}以后名次没变的就别列了`,
      },
      {
        id: 22,
        at: '2026-12-01T08:35:10Z',
        role: 'assistant',
        text: '好，从明天这期开始只列名次变了的项目。',
        activity: [
          {
            tool: 'update_routine',
            label: '更新例行',
            status: 'done',
          },
        ],
      },
    ];

    const state = makeState({
      routines: [trend],
      assistant: {
        runtime: 'pi · claude-sonnet',
        replying: false,
        draft: '',
        messages: chatMessages,
      },
    });

    // 1. Degraded mode (only lastResult, no past runs from daemon issue 110): hide SegmentedControl.
    const degradedHtml = renderToStaticMarkup(
      createElement(reportMod.ReportPage, {
        routineId: trend.id,
        runId: 'latest',
        from: 'today',
        state,
      }),
    );
    assert.match(degradedHtml, /href="\/today"/);
    assert.ok(degradedHtml.includes('榜单没有新面孔，diagram-design 一天升了 5 位'));
    assert.ok(degradedHtml.includes('和昨天比，名次变了的'));
    assert.ok(
      !degradedHtml.includes('role="radiogroup"'),
      'Past-run SegmentedControl must stay hidden when only 1 run exists',
    );
    // In-page conversation and "就着它聊" report quote composer.
    assert.ok(degradedHtml.includes('以后名次没变的就别列了'));
    assert.ok(degradedHtml.includes('好，从明天这期开始只列名次变了的项目。'));
    assert.ok(
      degradedHtml.includes(t('routines.p5.assistantUpdatedRoutine', { title: 'GitHub 趋势' })),
    );
    assert.ok(degradedHtml.includes(t('routines.p5.clearAbout')));
    assert.ok(degradedHtml.includes(t('routines.p5.chatPlaceholder')));

    // 2. Multi-run mode (ready for daemon issue 110): SegmentedControl renders past runs.
    const pastRuns = [
      {
        id: 'run-1',
        at: '2026-11-29T08:30:00Z',
        status: 'done' as const,
        result: '前天榜单结论',
        label: '前天',
      },
      {
        id: 'run-2',
        at: '2026-11-30T08:30:00Z',
        status: 'done' as const,
        result: '昨天榜单结论',
        label: '昨天',
      },
      {
        id: 'run-3',
        at: '2026-12-01T08:30:00Z',
        status: 'done' as const,
        result: '今天榜单结论\n详细表格内容',
        label: '今天 08:30',
      },
    ];
    const multiRunHtml = renderToStaticMarkup(
      createElement(reportMod.ReportPage, {
        routineId: trend.id,
        runId: 'run-2',
        from: 'routines',
        state,
        runs: pastRuns,
      }),
    );
    assert.ok(multiRunHtml.includes('role="radiogroup"'));
    assert.ok(multiRunHtml.includes(`aria-label="${t('routines.p5.pastRuns')}"`));
    assert.ok(multiRunHtml.includes('前天'));
    assert.ok(multiRunHtml.includes('昨天'));
    assert.ok(multiRunHtml.includes('今天 08:30'));
    assert.ok(multiRunHtml.includes('昨天榜单结论'));
  });

  test('strips trailing Chinese period on single-line titles/conclusions while keeping body paragraphs intact', () => {
    const fullMarkdown = [
      '榜单没有新面孔，diagram-design 一天升了 5 位。',
      '',
      '## 和昨天比，名次变了的',
      '',
      '| 项目 | 名次 | 日增 |',
      '| --- | --- | ---: |',
      '| diagram-design | 升 5 位 | 多了 208 |',
      '',
      '### 其余项目和来源',
      '',
      'autoclip 日增 737 → 796，名次不变。来源：github.com/trending',
    ].join('\n');

    const split = reportMod.splitReportResult(fullMarkdown);
    assert.equal(split.headline, '榜单没有新面孔，diagram-design 一天升了 5 位');
    assert.ok(split.detail?.includes('autoclip 日增 737 → 796，名次不变。'));
    assert.equal(reportMod.reportDetailPreview(split.detail), undefined);

    const quiet = makeRoutine('r-quiet', {
      title: '依赖巡检',
      lastRunAt: '2026-12-01T06:00:00Z',
      lastStatus: 'done',
      lastResult: '没有变化。',
    });
    const trend = makeRoutine('r-trend', {
      title: 'GitHub 趋势',
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: fullMarkdown,
    });

    const routinesHtml = renderToStaticMarkup(
      createElement(routinesMod.RoutinesPage, {
        state: makeState({ routines: [trend, quiet] }),
      }),
    );
    assert.ok(!routinesHtml.includes('一天升了 5 位。'));
    assert.ok(!routinesHtml.includes('没有变化。'));
    assert.ok(routinesHtml.includes('bg-surface-grouped'));
    assert.ok(routinesHtml.includes('bg-surface-card'));
    assert.ok(
      routinesHtml.includes(
        t('routines.p5.phoneMeta', { title: 'GitHub 趋势', when: '今天 08:30' }),
      ) || routinesHtml.includes('GitHub 趋势 · '),
    );

    const reportHtml = renderToStaticMarkup(
      createElement(reportMod.ReportPage, {
        routineId: trend.id,
        runId: 'latest',
        from: 'routines',
        state: makeState({ routines: [trend] }),
      }),
    );
    assert.ok(reportHtml.includes('>榜单没有新面孔，diagram-design 一天升了 5 位<'));
    assert.ok(!reportHtml.includes('一天升了 5 位。'));
    assert.ok(reportHtml.includes('autoclip 日增 737 → 796，名次不变。'));

    const searchGroups = buildSearchGroups({
      tasks: [],
      routines: [trend, quiet],
      messages: [],
      query: 'diagram-design',
      now: Date.parse('2026-12-01T09:00:00Z'),
    });
    const searchReport = searchGroups.find((g) => g.kind === 'reports')?.items[0];
    assert.equal(searchReport?.title, '榜单没有新面孔，diagram-design 一天升了 5 位');
  });

  test('converts #110 RoutineRunSummary/RoutineRun payloads and respects daemon hasUnreadRun', () => {
    reportMod.resetRoutineReadState();
    const readRoutine = makeRoutine('r-read', {
      lastRunAt: '2026-12-01T08:30:00Z',
      lastRunId: 'run-latest',
      lastStatus: 'done',
      lastResult: '今天有更新',
      hasUnreadRun: false,
    });
    assert.equal(reportMod.isRoutineUnread(readRoutine, reportMod.getRoutineReadMap()), false);

    const mapped = reportMod.toReportRun(
      {
        id: 'run-2',
        routineId: 'r-read',
        startedAt: '2026-11-30T08:30:00Z',
        finishedAt: '2026-11-30T08:31:00Z',
        status: 'done',
        summary: '昨天摘要',
        unread: true,
      },
      {
        id: 'run-2',
        routineId: 'r-read',
        startedAt: '2026-11-30T08:30:00Z',
        finishedAt: '2026-11-30T08:31:00Z',
        status: 'done',
        summary: '昨天摘要',
        content: '昨天摘要\n\n完整正文内容',
        unread: false,
        readAt: '2026-12-01T09:00:00Z',
      },
    );
    assert.equal(mapped.id, 'run-2');
    assert.equal(mapped.at, '2026-11-30T08:31:00Z');
    assert.equal(mapped.persisted, true);
    assert.ok(mapped.result.includes('完整正文内容'));
  });
});
