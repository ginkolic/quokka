import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Task, UsageSummary } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { routeOf, settingsPath } from '../src/lib/router.ts';
import { createSettleGuard } from '../src/lib/ui-primitives.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

type TaskDetailPartsModule = typeof import('../src/components/task-detail-parts.tsx');
type UsagePageModule = typeof import('../src/pages/settings-usage.tsx');

describe('token usage web UI', () => {
  let server: ViteDevServer;
  let taskParts: TaskDetailPartsModule;
  let usagePage: UsagePageModule;

  before(async () => {
    server = await createServer({
      root: webRoot,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      logLevel: 'silent',
    });
    taskParts = (await server.ssrLoadModule(
      '/src/components/task-detail-parts.tsx',
    )) as TaskDetailPartsModule;
    usagePage = (await server.ssrLoadModule('/src/pages/settings-usage.tsx')) as UsagePageModule;
  });

  after(async () => {
    await server?.close();
  });

  test('router maps /settings/usage cleanly', () => {
    assert.equal(settingsPath('usage'), '/settings/usage');
    assert.deepEqual(routeOf('/settings/usage'), { place: 'settings', settingsSection: 'usage' });
  });

  test('TaskInfoSection renders reported and unreported token usage rows without cost', () => {
    const baseTask: Task = {
      id: 'task-usage-1',
      title: 'Fix sandbox check',
      goal: 'Fix path check',
      status: 'done',
      runtime: 'codex',
      model: 'gpt-5.3-codex',
      createdAt: '2026-12-04T06:00:00Z',
      updatedAt: '2026-12-04T06:05:00Z',
      mandate: 'workspace-write',
      usage: {
        reported: true,
        input: 62_100,
        output: 21_500,
        cacheRead: 234_800,
        cacheWrite: 0,
        total: 318_400,
        calls: 4,
      },
    };

    const reportedHtml = renderToStaticMarkup(
      createElement(taskParts.TaskInfoSection, {
        task: baseTask,
        runtimeLabel: 'codex · gpt-5.3-codex',
        over: true,
        autoAuditCounts: undefined,
        canCleanWorkspace: false,
        isStandaloneDirty: false,
        confirmClean: false,
        actionBusy: undefined,
        offline: false,
        cleanSettle: createSettleGuard(),
        onAskClean: () => {},
        onCancelClean: () => {},
        onConfirmClean: () => {},
      }),
    );
    assert.ok(reportedHtml.includes(t('task.usage.label')));
    assert.ok(reportedHtml.includes('318K'));
    assert.ok(!reportedHtml.includes('$'), 'must not render billing or dollar estimates');

    const unreportedHtml = renderToStaticMarkup(
      createElement(taskParts.TaskInfoSection, {
        task: {
          ...baseTask,
          runtime: 'agy',
          usage: {
            reported: false,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
            calls: 0,
            unreportedTurns: 1,
          },
        },
        runtimeLabel: 'agy',
        over: true,
        autoAuditCounts: undefined,
        canCleanWorkspace: false,
        isStandaloneDirty: false,
        confirmClean: false,
        actionBusy: undefined,
        offline: false,
        cleanSettle: createSettleGuard(),
        onAskClean: () => {},
        onCancelClean: () => {},
        onConfirmClean: () => {},
      }),
    );
    assert.ok(unreportedHtml.includes(t('task.usage.label')));
    assert.ok(unreportedHtml.includes(t('task.usage.unreported')));
  });

  test('UsageSection renders range segmented control and loading state cleanly', () => {
    const sample: UsageSummary = {
      range: '7d',
      granularity: 'day',
      totals: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, total: 4200, calls: 3 },
      unreportedCount: 0,
      series: [],
      bySource: [],
      byModel: [],
      topTasks: [],
    };
    const html = renderToStaticMarkup(
      createElement(usagePage.UsageSection, {
        fetcher: async () => ({ ok: true as const, value: sample }),
      }),
    );
    assert.ok(html.includes(t('settings.usage.range.today')));
    assert.ok(html.includes(t('settings.usage.range.sevenDays')));
    assert.ok(html.includes(t('settings.usage.range.thirtyDays')));
    assert.ok(html.includes(t('settings.usage.range.all')));
    assert.ok(!html.includes('$'), 'must not render billing or dollar estimates');
  });
});
