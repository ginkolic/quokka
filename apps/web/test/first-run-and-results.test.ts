// First run on Conversation, reminders that only need seeing, results beyond the first few, search
// that leads to the message, and steps whose approval belongs to the worker.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import type { AuditEntry, Routine, Settings, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildSearchGroups } from '../src/lib/search.ts';
import { shortcutLabel } from '../src/lib/shell-nav.ts';
import { loadWebModule } from './ssr-loader.ts';

process.env.TZ = 'Asia/Shanghai';
const NOW = Date.parse('2026-12-12T10:00:00+08:00');

const state = (overrides: Partial<NeedsYouState> = {}): NeedsYouState => ({
  connection: 'live',
  items: [],
  approvals: {},
  settled: {},
  tasks: [],
  liveSteps: {},
  routines: [],
  assistant: { replying: false, draft: '', messages: [] },
  settings: undefined,
  ...overrides,
});
const settings = {
  workers: { runtimes: [], default: '' },
  plugins: [],
  approvals: { mode: 'auto' },
  askRules: [],
  grants: [],
} as unknown as Settings;

describe('first run, results and records', () => {
  let chat: typeof import('../src/pages/chat.tsx');
  let today: typeof import('../src/pages/today.tsx');
  let row: typeof import('../src/components/needs-you-row.tsx');
  let routines: typeof import('../src/pages/routines.tsx');
  let audit: typeof import('../src/pages/settings-audit.tsx');
  before(async () => {
    chat = await loadWebModule('/src/pages/chat.tsx');
    today = await loadWebModule('/src/pages/today.tsx');
    row = await loadWebModule('/src/components/needs-you-row.tsx');
    routines = await loadWebModule('/src/pages/routines.tsx');
    audit = await loadWebModule('/src/pages/settings-audit.tsx');
  });

  test('Conversation opens on the setup view for a new user, and waits for settings first', () => {
    const render = (s: NeedsYouState) =>
      renderToStaticMarkup(createElement(chat.ChatPage, { state: s }));
    const brief: Routine = {
      id: 'brief',
      title: '每日简报',
      kind: 'brief',
      schedule: { type: 'daily', time: '09:00', weekdays: true },
      when: '工作日 09:00',
      text: '',
      enabled: true,
      confirmed: false,
      createdAt: new Date(NOW).toISOString(),
    };
    assert.ok(render(state({ settings, routines: [brief] })).includes(t('today.setupStart')));
    const loading = render(state({ routines: [brief] }));
    assert.ok(!loading.includes(t('today.setupStart')));
    assert.ok(!loading.includes(t('assistant.notSetTitle')));
  });

  test('a reminder row offers 知道了 and no hidden menu', () => {
    const html = renderToStaticMarkup(
      createElement(row.NeedsYouRow, {
        item: {
          id: 'routine:1',
          kind: 'event',
          title: '喝水',
          why: '提醒',
          createdAt: new Date(NOW).toISOString(),
          source: 'routine',
          url: '/assistant',
        },
        now: NOW,
      }),
    );
    assert.ok(html.includes(t('needsYou.acknowledge')));
    assert.ok(!html.includes(t('needsYou.more')));
  });

  test('every result of today is kept, not only the first three', () => {
    const tasks = Array.from({ length: 5 }, (_, i): Task => ({
      id: `t${i}`,
      title: `任务 ${i}`,
      goal: 'g',
      status: 'done',
      runtime: 'agy',
      createdAt: new Date(NOW - 7_200_000).toISOString(),
      updatedAt: new Date(NOW - i * 60_000).toISOString(),
    }));
    assert.equal(today.buildTodayResults(state({ tasks }), NOW).length, 5);
    assert.equal(today.buildEarlierTodayEntries(state({ tasks }), NOW, false).length, 5);
  });

  test('a reminder that went off is over, with nothing to resume', () => {
    const past: Routine = {
      id: 'r1',
      title: '喝水',
      kind: 'reminder',
      schedule: { type: 'once', at: '2020-01-01T00:00:00Z' },
      when: '1月1日 08:00',
      text: '喝水',
      enabled: false,
      confirmed: true,
      lastRunAt: '2020-01-01T00:00:00Z',
      lastStatus: 'done',
      createdAt: '2019-12-31T00:00:00Z',
    };
    const html = renderToStaticMarkup(
      createElement(routines.RoutinesPage, { state: state({ routines: [past] }) }),
    );
    assert.ok(html.includes(t('routines.finished.section')));
    assert.ok(html.includes(t('routines.finished.reminded')));
    assert.ok(!html.includes(`>${t('routines.resume')}<`));
    assert.ok(!html.includes(t('routines.p5.sectionPaused')));
  });

  test('a chat result knows its message, and 外观 finds the page that has it', () => {
    const find = (query: string) =>
      buildSearchGroups({
        tasks: [],
        routines: [],
        messages: [{ id: 42, at: new Date(NOW).toISOString(), role: 'user', text: '巡检进度' }],
        query,
        now: NOW,
      }).flatMap((group) => group.items);
    assert.equal(find('巡检').find((found) => found.kind === 'chat')?.messageId, 42);
    assert.ok(find('外观').some((found) => found.targetPath === '/settings/general'));
  });

  test('a step the worker took by itself points at its own approval setting', () => {
    const entry = {
      id: 1,
      effect: 'external-write',
      reasonCode: 'auto_allowed_worker_autonomous',
    } as AuditEntry;
    assert.equal(audit.shouldShowWorkerApproval(entry), true);
    assert.equal(audit.shouldShowWorkerApproval({ ...entry, effect: 'read-only' }), false);
    assert.equal(
      audit.shouldShowWorkerApproval({ ...entry, reasonCode: 'auto_allowed_judge' }),
      false,
    );
  });

  test('shortcuts are written the way this keyboard names them', () => {
    assert.equal(shortcutLabel(',', 'Mozilla/5.0 (Macintosh; Intel Mac OS X)'), '⌘ ,');
    assert.equal(shortcutLabel(',', 'Mozilla/5.0 (Windows NT 10.0)'), 'Ctrl ,');
  });
});
