import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import type { Approval, NeedsYouItem, Settings } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  clampDetailPanelWidth,
  maxDetailPanelWidth,
  nextPanelWidthForKey,
  PANEL_DEFAULT_WIDTH,
  PANEL_MIN_WIDTH,
} from '../src/lib/panel-width.ts';
import { loadWebModule } from './ssr-loader.ts';

type ChatModule = typeof import('../src/pages/chat.tsx');
type ArtifactsModule = typeof import('../src/components/task-artifacts.tsx');
type TodayModule = typeof import('../src/pages/today.tsx');

let ChatPage: ChatModule['ChatPage'];
let FilePreview: ArtifactsModule['FilePreview'];
let TodayPage: TodayModule['TodayPage'];

before(async () => {
  const [chatMod, artMod, todayMod] = await Promise.all([
    loadWebModule<ChatModule>('/src/pages/chat.tsx'),
    loadWebModule<ArtifactsModule>('/src/components/task-artifacts.tsx'),
    loadWebModule<TodayModule>('/src/pages/today.tsx'),
  ]);
  ChatPage = chatMod.ChatPage;
  FilePreview = artMod.FilePreview;
  TodayPage = todayMod.TodayPage;
});

function baseSettings(): Settings {
  return {
    assistant: {
      configured: true,
      runtime: 'pi · test',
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
      runtimes: [{ name: 'codex' }],
    },
    plugins: [],
    cleanup: { enabled: false, days: 14 },
  } as unknown as Settings;
}

describe('PR 5: resizable panel, pagination, rich workbench previews, and triage filter', () => {
  test('panel-width helpers clamp against viewport and handle keyboard navigation', () => {
    assert.equal(PANEL_DEFAULT_WIDTH, 420);
    assert.equal(maxDetailPanelWidth(1440), 760);
    assert.equal(maxDetailPanelWidth(1280), 704);
    assert.equal(clampDetailPanelWidth(200, 1440), PANEL_MIN_WIDTH);
    assert.equal(clampDetailPanelWidth(999, 1280), 704);

    assert.equal(nextPanelWidthForKey('ArrowLeft', false, 420, 1440), 444);
    assert.equal(nextPanelWidthForKey('ArrowRight', false, 420, 1440), 396);
    assert.equal(nextPanelWidthForKey('ArrowLeft', true, 420, 1440), 484);
    assert.equal(nextPanelWidthForKey('Home', false, 520, 1440), PANEL_MIN_WIDTH);
    assert.equal(nextPanelWidthForKey('End', false, 420, 1440), 760);
    assert.equal(nextPanelWidthForKey('Enter', false, 600, 1440), PANEL_DEFAULT_WIDTH);
    assert.equal(nextPanelWidthForKey('0', false, 600, 1440), PANEL_DEFAULT_WIDTH);
    assert.equal(nextPanelWidthForKey('Escape', false, 600, 1440), undefined);
  });

  test('ChatPage shows Load Earlier Messages control only when hasMore is true', () => {
    const baseState: NeedsYouState = {
      items: [],
      approvals: {},
      settled: {},
      tasks: [],
      routines: [],
      settings: baseSettings(),
      connection: 'live',
      assistant: {
        runtime: 'pi · test',
        replying: false,
        draft: '',
        hasMore: true,
        messages: [
          { id: 50, at: '2026-12-01T08:00:00Z', role: 'user', text: 'hello' },
          { id: 51, at: '2026-12-01T08:00:05Z', role: 'assistant', text: 'world' },
        ],
      },
    };
    const withMoreHtml = renderToStaticMarkup(createElement(ChatPage, { state: baseState }));
    assert.ok(withMoreHtml.includes(t('chat.loadOlder')));

    const noMoreHtml = renderToStaticMarkup(
      createElement(ChatPage, {
        state: {
          ...baseState,
          assistant: { ...baseState.assistant!, hasMore: false },
        },
      }),
    );
    assert.equal(noMoreHtml.includes(t('chat.loadOlder')), false);
  });

  test('FilePreview renders accessible CSV table, pretty JSON with toggle, and line-numbered syntax code', () => {
    const csvHtml = renderToStaticMarkup(
      createElement(FilePreview, {
        entry: {
          state: 'ready',
          file: {
            path: 'reports/metrics.csv',
            size: 38,
            content: 'service,latency_ms\napi,42\nworker,128\n',
            truncated: false,
          },
        },
      }),
    );
    assert.match(csvHtml, /<table\b/);
    assert.match(csvHtml, /<caption\b[^>]*>reports\/metrics\.csv/);
    assert.match(csvHtml, /<th[^>]*scope="col"[^>]*>service<\/th>/);
    assert.ok(csvHtml.includes(t('task.artifact.previewTable')));
    assert.ok(csvHtml.includes(t('task.artifact.previewRaw')));

    const jsonHtml = renderToStaticMarkup(
      createElement(FilePreview, {
        entry: {
          state: 'ready',
          file: {
            path: 'config/output.json',
            size: 21,
            content: '{"ok":true,"count":3}',
            truncated: false,
          },
        },
      }),
    );
    assert.ok(jsonHtml.includes(t('task.artifact.previewFormatted')));
    assert.ok(jsonHtml.includes(t('task.artifact.previewRaw')));
    assert.match(jsonHtml, /text-status-needs-you/); // numeric token highlight

    const codeHtml = renderToStaticMarkup(
      createElement(FilePreview, {
        entry: {
          state: 'ready',
          file: {
            path: 'src/demo.ts',
            size: 26,
            content: 'export const answer = 42;\n',
            truncated: false,
          },
        },
      }),
    );
    assert.match(codeHtml, /text-accent/); // keyword token highlight
    assert.match(codeHtml, />1<\/span>/); // line number gutter
  });

  test('TodayPage renders badge-free SegmentedControl filter only when mixed approvals and events exist', () => {
    const approval: Approval = {
      id: 'apr-1',
      taskId: 'task-1',
      runtime: 'codex',
      effect: 'external-write',
      reversible: true,
      confirmFloor: false,
      what: '推送分支 feat/test',
      where: 'acme/web',
      why: '会离开工作区',
      preview: 'git push origin feat/test',
      answers: ['once', 'deny'],
      state: 'waiting',
      createdAt: '2026-12-01T08:30:00Z',
    };
    const approvalItem: NeedsYouItem = {
      id: 'approval:apr-1',
      kind: 'approval',
      title: approval.what,
      why: approval.why,
      approvalId: approval.id,
      taskId: 'task-1',
      createdAt: approval.createdAt,
    };
    const githubItem: NeedsYouItem = {
      id: 'github:pr:acme/web#9',
      kind: 'event',
      source: 'github',
      title: 'PR #9 等待评审',
      why: 'acme/web',
      createdAt: '2026-12-01T08:25:00Z',
    };
    const mixedState: NeedsYouState = {
      items: [approvalItem, githubItem],
      approvals: { [approval.id]: approval },
      settled: {},
      tasks: [],
      routines: [],
      settings: baseSettings(),
      assistant: { runtime: 'pi · test', replying: false, draft: '', messages: [] },
      connection: 'live',
    };

    const mixedHtml = renderToStaticMarkup(
      createElement(TodayPage, {
        state: mixedState,
        nowOverride: Date.parse('2026-12-01T08:40:00Z'),
      }),
    );
    assert.ok(mixedHtml.includes(t('today.filterAria')));
    assert.ok(mixedHtml.includes(t('today.filterAll')));
    assert.ok(mixedHtml.includes(t('today.filterApprovals')));
    assert.ok(mixedHtml.includes(t('today.filterEvents')));

    const approvalsOnlyHtml = renderToStaticMarkup(
      createElement(TodayPage, {
        state: { ...mixedState, items: [approvalItem] },
        nowOverride: Date.parse('2026-12-01T08:40:00Z'),
      }),
    );
    assert.equal(approvalsOnlyHtml.includes(t('today.filterAria')), false);
  });
});
