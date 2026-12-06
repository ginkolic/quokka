// Issue #176 regression tests:
// 1. Chat scroll bottom-pinning, short/empty conversation bottom alignment, tab switch restore,
//    streaming rAF gating without fighting manual scroll-up, stable keys, and latched window floor.
// 2. Compact conversation TaskResultCard (no file list / direct download), and in-app file preview
//    (markdown/text/image preview vs binary download) on Task detail WorkspaceFilesCard.
// 3. Structured "今天的结果" cards (one-sentence conclusion, outputs, PR link, status & duration,
//    graceful degradation without empty shells or truncated body prose for legacy tasks).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildTaskCardSummary,
  classifyTaskFilePreview,
  groupConversation,
  type NeedsYouState,
} from '@quokka/client-core';
import type { ChatMessage, Task, TaskFile } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  computeStableRenderStart,
  createWebChatScrollController,
  filterPendingOutgoing,
  INITIAL_CHAT_WINDOW,
  stableConversationEntryKey,
} from '../src/lib/chat-helpers.ts';

process.env.TZ = 'Asia/Shanghai';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const FIXED_NOW = Date.parse('2026-12-04T15:30:00+08:00');

type ChatModule = typeof import('../src/pages/chat.tsx');
type TodayModule = typeof import('../src/pages/today.tsx');
type TaskDetailPartsModule = typeof import('../src/components/task-detail-parts.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal for ${id}`,
    status: 'done',
    runtime: 'codex',
    createdAt: '2026-12-04T14:00:00+08:00',
    startedAt: '2026-12-04T14:00:00+08:00',
    updatedAt: '2026-12-04T14:05:00+08:00',
    durationMs: 125_000,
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
    settings: {
      assistant: {
        hasKey: true,
        keys: ['openrouter'],
        signedIn: [],
        saved: [],
        providers: [],
        subscriptions: [],
        gateways: [],
        gatewayUrls: {},
        gatewayKeys: [],
      },
      approvals: { mode: 'auto', auto: true, fullAccess: true },
      workers: {
        runtime: 'codex',
        runtimes: [{ name: 'codex' }, { name: 'pi' }],
      },
      cleanup: {},
      grants: [],
      devices: { devices: [], connections: [] },
      plugins: [],
    },
    ...overrides,
  };
}

test('Issue 1 (Web scroll controller): send and conversation switch pin to bottom; manual scroll-up stays put and streaming does not thrash', () => {
  const ctrl = createWebChatScrollController();

  // 1. Entering a long conversation restores immediately to the bottom.
  const entered = ctrl.onEnterConversation({
    scrollTop: 120,
    clientHeight: 700,
    scrollHeight: 2400,
  });
  assert.equal(entered.shouldScrollToBottom, true);
  assert.equal(entered.targetTop, 1700);
  assert.equal(entered.pinnedToBottom, true);
  assert.equal(entered.away, false);

  // 2. Sending a new message immediately pins to the bottom of the visible viewport.
  const sent = ctrl.onSend({ scrollTop: 1700, clientHeight: 700, scrollHeight: 2520 });
  assert.equal(sent.shouldScrollToBottom, true);
  assert.equal(sent.targetTop, 1820);
  assert.equal(sent.away, false);

  // 3. Streaming token on the same wrapped line (no height growth) does NOT trigger redundant scroll.
  const sameLine = ctrl.onContentGrowth(
    { scrollTop: 1820, clientHeight: 700, scrollHeight: 2520 },
    'streaming',
  );
  assert.equal(sameLine.shouldScrollToBottom, false);
  assert.equal(sameLine.away, false);

  // 4. Streaming grows height while pinned -> advances once to keep reply visible above composer.
  const grew = ctrl.onContentGrowth(
    { scrollTop: 1820, clientHeight: 700, scrollHeight: 2660 },
    'streaming',
  );
  assert.equal(grew.shouldScrollToBottom, true);
  assert.equal(grew.targetTop, 1960);

  // 5. User manually scrolls up -> immediately unpins, shows "回到底部", and streaming NEVER pulls back.
  ctrl.onUserScrollUp();
  const scrolledUp = ctrl.onScroll({ scrollTop: 1100, clientHeight: 700, scrollHeight: 2660 });
  assert.equal(scrolledUp.pinnedToBottom, false);
  assert.equal(scrolledUp.away, true);

  const streamingWhileReading = ctrl.onContentGrowth(
    { scrollTop: 1100, clientHeight: 700, scrollHeight: 3100 },
    'streaming',
  );
  assert.equal(streamingWhileReading.shouldScrollToBottom, false);
  assert.equal(streamingWhileReading.pinnedToBottom, false);
  assert.equal(streamingWhileReading.away, true);

  // 6. Clicking "回到底部" re-pins and hides the button.
  const jumped = ctrl.onJumpToBottom({ scrollTop: 1100, clientHeight: 700, scrollHeight: 3100 });
  assert.equal(jumped.shouldScrollToBottom, true);
  assert.equal(jumped.targetTop, 2400);
  assert.equal(jumped.pinnedToBottom, true);
  assert.equal(jumped.away, false);

  // 7. Composer growing taller (viewport shrinking) keeps bottom pinned so message is never obscured.
  const resized = ctrl.onViewportResize({ scrollTop: 2400, clientHeight: 620, scrollHeight: 3100 });
  assert.equal(resized.shouldScrollToBottom, true);
  assert.equal(resized.targetTop, 2480);

  // 8. Switching away and back restores to bottom even if user was scrolled up earlier.
  ctrl.onUserScrollUp();
  ctrl.onScroll({ scrollTop: 300, clientHeight: 620, scrollHeight: 3100 });
  assert.equal(ctrl.isPinned(), false);
  const reEntered = ctrl.onEnterConversation({
    scrollTop: 300,
    clientHeight: 620,
    scrollHeight: 3100,
  });
  assert.equal(reEntered.shouldScrollToBottom, true);
  assert.equal(reEntered.targetTop, 2480);
  assert.equal(reEntered.away, false);
});

test('Issue 1 (Keys & Window stability): grouped assistant key stays stable, render floor stays latched, and confirmed outgoing deduplicates', () => {
  const at = '2026-12-04T14:00:00Z';
  const beforeMerge = groupConversation(
    [
      {
        id: 10,
        at,
        role: 'assistant',
        text: '第一段',
        activity: [{ tool: 'read', label: '读文件', status: 'done' }],
      },
    ],
    true,
  );
  const afterMerge = groupConversation(
    [
      {
        id: 10,
        at,
        role: 'assistant',
        text: '第一段',
        activity: [{ tool: 'read', label: '读文件', status: 'done' }],
      },
      { id: 11, at, role: 'assistant', text: '第二段' },
    ],
    false,
  );
  assert.equal(
    stableConversationEntryKey(beforeMerge.entries[0]!),
    stableConversationEntryKey(afterMerge.entries[0]!),
    'grouped assistant entry key must stay anchored to first messageId across merges',
  );

  // Latched floor prevents unmounting top rows when new messages arrive at bottom.
  assert.equal(computeStableRenderStart(40, 16, INITIAL_CHAT_WINDOW), 16);
  assert.equal(computeStableRenderStart(41, 16, INITIAL_CHAT_WINDOW), 16);
  assert.equal(computeStableRenderStart(45, 16, INITIAL_CHAT_WINDOW), 16);

  // Confirmed outgoing disappears cleanly once server message arrives in messages.
  const outgoing = [
    { key: 1, confirmedId: 101, text: 'hello' },
    { key: 2, text: 'pending' },
  ];
  assert.equal(filterPendingOutgoing(outgoing, [{ id: 100 }]).length, 2);
  assert.deepEqual(
    filterPendingOutgoing(outgoing, [{ id: 100 }, { id: 101 }]).map((o) => o.key),
    [2],
  );
});

test('Issue 2 & 3 (client-core): classifyTaskFilePreview and buildTaskCardSummary handle structured and legacy tasks', () => {
  assert.equal(classifyTaskFilePreview('report.md'), 'markdown');
  assert.equal(classifyTaskFilePreview('docs/README.MARKDOWN'), 'markdown');
  assert.equal(classifyTaskFilePreview('charts/plot.png'), 'image');
  assert.equal(classifyTaskFilePreview('photo.JPEG'), 'image');
  assert.equal(classifyTaskFilePreview('src/index.ts'), 'text');
  assert.equal(classifyTaskFilePreview('Makefile'), 'text');
  assert.equal(classifyTaskFilePreview('bundle.zip'), 'binary');
  assert.equal(classifyTaskFilePreview('slides.pdf'), 'binary');

  // Structured resultSummary takes priority.
  const structuredTask = makeTask('t-structured', {
    branch: 'fix/176',
    prUrl: 'https://github.com/ginkolic/quokka/pull/176',
    durationMs: 125_000,
    resultSummary: {
      conclusion: '修了聊天滚动贴底与结果摘要，测试通过',
      changedFilesCount: 5,
    },
  });
  const view = buildTaskCardSummary(structuredTask);
  assert.equal(view.conclusion, '修了聊天滚动贴底与结果摘要，测试通过');
  assert.equal(view.outputText, t('task.result.changedFiles', { count: 5 }));
  assert.equal(view.prLabel, t('task.result.prLabel', { number: '176' }));
  assert.equal(view.durationText, t('task.result.duration', { time: '2 分钟' }));
  assert.equal(view.hasConclusion, true);

  // Legacy task with long unstructured markdown prose degrades gracefully (NO truncated body prose).
  const legacyProseTask = makeTask('t-legacy-prose', {
    branch: 'feat/legacy',
    summary: [
      '## 排查过程',
      '我先阅读了 apps/web/src/pages/chat.tsx，发现有多个地方影响了布局和滚动。',
      '',
      '## 变更列表',
      '- 修改了滚动锚点逻辑',
      '- 修改了任务卡片布局',
    ].join('\n'),
  });
  const legacyView = buildTaskCardSummary(legacyProseTask);
  assert.equal(legacyView.conclusion, undefined);
  assert.equal(legacyView.hasConclusion, false);
  assert.equal(legacyView.statusLabel, t('task.status.done'));
  assert.equal(legacyView.branch, 'feat/legacy');
});

describe('Issue #176 rendered web UI verification', () => {
  let server: ViteDevServer | undefined;
  let chatMod: ChatModule;
  let todayMod: TodayModule;
  let detailPartsMod: TaskDetailPartsModule;

  before(async () => {
    server = await createServer({
      root: webRoot,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      logLevel: 'silent',
    });
    chatMod = (await server.ssrLoadModule('/src/pages/chat.tsx')) as ChatModule;
    todayMod = (await server.ssrLoadModule('/src/pages/today.tsx')) as TodayModule;
    detailPartsMod = (await server.ssrLoadModule(
      '/src/components/task-detail-parts.tsx',
    )) as TaskDetailPartsModule;
  });

  after(async () => {
    await server?.close();
  });

  test('Issue 1: non-empty conversation aligns messages to viewport bottom without minHeight spacer hacks', () => {
    const html = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: true,
            draft: '正在回复中',
            messages: [
              { id: 1, at: '2026-12-04T15:00:00+08:00', role: 'user', text: '第一条新消息' },
            ],
          },
        }),
      }),
    );

    assert.ok(
      html.includes('self-stretch justify-end'),
      'non-empty conversation must align to bottom',
    );
    assert.ok(!html.includes('data-min-turn'), 'must not inject artificial minHeight turn spacers');
  });

  test('Issue 2: Conversation TaskResultCard is compact with no inline file downloads, while Task Detail previews markdown/text/image in-app and downloads binary', () => {
    const standaloneTask = makeTask('t-report', {
      title: '生成性能对比报告',
      summary: '## 背景\n详细测试正文...\n\n## 结论\n新方案延迟下降 42%，报告已输出。',
      resultSummary: {
        conclusion: '新方案延迟下降 42%，报告已输出。',
        outputFilesCount: 3,
      },
      durationMs: 92_000,
    });
    const messages: ChatMessage[] = [
      {
        id: 20,
        at: '2026-12-04T14:05:00+08:00',
        role: 'notice',
        text: '任务「生成性能对比报告」已完成：新方案延迟下降 42%，报告已输出。',
        taskIds: [standaloneTask.id],
      },
    ];

    const chatHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks: [standaloneTask],
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages,
          },
        }),
      }),
    );

    assert.ok(chatHtml.includes('生成性能对比报告'));
    assert.ok(chatHtml.includes('新方案延迟下降 42%，报告已输出。'));
    assert.ok(chatHtml.includes(t('task.result.outputFiles', { count: 3 })));
    assert.ok(
      chatHtml.includes(`aria-label="${t('task.card.openAria', { title: '生成性能对比报告' })}"`),
    );
    assert.equal(
      chatHtml.includes('查看详情'),
      false,
      'card uses whole-card link without 查看详情',
    );
    assert.ok(
      !chatHtml.includes(t('assistant.taskCard.files')),
      'chat task card must not list files',
    );
    assert.ok(
      !chatHtml.includes('download=""'),
      'chat task card must not render direct download links',
    );
    assert.ok(
      !chatHtml.includes(t('assistant.taskCard.showMore')),
      'chat task card must not dump collapsible full markdown',
    );

    // Task Detail WorkspaceFilesCard: markdown/text/image use in-app preview buttons; binary uses download.
    const files: TaskFile[] = [
      { path: 'report.md', size: 2048 },
      { path: 'notes.txt', size: 512 },
      { path: 'chart.png', size: 16_384 },
      { path: 'archive.zip', size: 65_536 },
    ];
    const filesHtml = renderToStaticMarkup(
      createElement(detailPartsMod.WorkspaceFilesCard, {
        taskId: standaloneTask.id,
        files,
      }),
    );
    assert.ok(filesHtml.includes('data-file-action="preview-markdown"'));
    assert.ok(filesHtml.includes('data-file-action="preview-text"'));
    assert.ok(filesHtml.includes('data-file-action="preview-image"'));
    assert.ok(filesHtml.includes('data-file-action="download"'));
  });

  test('Issue 3: Today Results card shows structured conclusion/outputs/PR/duration and degrades cleanly when summary is missing or unstructured', () => {
    const structuredTask = makeTask('t-today-1', {
      title: '修复聊天与卡片问题',
      branch: 'fix/176',
      prUrl: 'https://github.com/ginkolic/quokka/pull/176',
      durationMs: 185_000,
      resultSummary: {
        conclusion: '修了对话贴底、卡片预览与结果摘要，测试通过',
        changedFilesCount: 6,
      },
      updatedAt: '2026-12-04T15:10:00+08:00',
    });

    const legacyUnstructuredTask = makeTask('t-today-2', {
      title: '调研数据库索引方案',
      branch: 'research/index',
      durationMs: 65_000,
      summary:
        '## 过程\n我先阅读了源码里所有的索引定义文件并整理了对比。\n\n## 详细记录\n很多细节正文内容。',
      updatedAt: '2026-12-04T15:00:00+08:00',
    });

    const shortSummaryTask = makeTask('t-today-3', {
      title: '清理临时脚本',
      durationMs: 15_000,
      resultSummary: {
        conclusion: 'ok',
        outputFilesCount: 2,
      },
      updatedAt: '2026-12-04T14:50:00+08:00',
    });

    const state = makeState({
      items: [],
      tasks: [structuredTask, legacyUnstructuredTask, shortSummaryTask],
    });
    const entries = todayMod.buildTodayResults(state, FIXED_NOW);
    assert.equal(entries.length, 3);

    // 1. Structured task has conclusion, outputs, PR link, status & duration.
    assert.equal(entries[0]?.conclusion, '修了对话贴底、卡片预览与结果摘要，测试通过');
    assert.equal(entries[0]?.prUrl, 'https://github.com/ginkolic/quokka/pull/176');
    assert.equal(entries[0]?.prLabel, t('task.result.prLabel', { number: '176' }));
    assert.ok(entries[0]?.metaItems.includes(t('task.result.changedFiles', { count: 6 })));
    assert.ok(entries[0]?.metaItems.includes(t('task.status.done')));

    // 2. Legacy unstructured prose task MUST NOT truncate body prose into conclusion.
    assert.equal(entries[1]?.conclusion, undefined);
    assert.ok(entries[1]?.metaItems.includes(t('task.status.done')));
    assert.ok(
      entries[1]?.metaItems.includes(t('task.result.branch', { branch: 'research/index' })),
    );

    // 3. Too-short conclusion ("ok") is dropped cleanly; falls back to status + outputs.
    assert.equal(entries[2]?.conclusion, undefined);
    assert.ok(entries[2]?.metaItems.includes(t('task.result.outputFiles', { count: 2 })));

    const html = renderToStaticMarkup(
      createElement(todayMod.TodayPage, {
        state,
        nowOverride: FIXED_NOW,
      }),
    );
    assert.ok(html.includes('修了对话贴底、卡片预览与结果摘要，测试通过'));
    assert.ok(html.includes('PR #176'));
    assert.ok(html.includes(t('task.result.changedFiles', { count: 6 })));
    assert.ok(html.includes(t('task.result.outputFiles', { count: 2 })));
    assert.ok(
      !html.includes('我先阅读了源码里所有的索引定义文件'),
      'Today Results card must never fall back to truncating unstructured body prose',
    );
  });
});
