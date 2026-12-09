import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupConversation } from '@quokka/client-core';
import type { ChatMessage, Task } from '@quokka/protocol';
import {
  appendLiveDraftToOutline,
  buildChatOutline,
  CODE_FOLD_LINES,
  computeDesktopOutlineWindow,
  computeInitialRenderStart,
  computeSelectionToolbarPos,
  computeSmoothScrollStep,
  countCodeLines,
  createWebChatScrollController,
  DESKTOP_OUTLINE_MAX_DOTS,
  DESKTOP_OUTLINE_MAX_HEIGHT_PX,
  DESKTOP_OUTLINE_VISIBLE_DOTS,
  extractMarkdownSections,
  extractOutlinePreview,
  holdQueueOnStop,
  INITIAL_CHAT_WINDOW,
  isScrolledAwayFromContent,
  resolveOutlineEntryIndex,
  syncQueueConnection,
  type OutlineGroup,
  type QueuedMessage,
} from '../src/lib/chat-helpers.ts';

test('extractMarkdownSections extracts h2 headings while ignoring fenced code blocks', () => {
  const md = [
    '先用 sqlite-vec。',
    '',
    '## 怎么选',
    '内容',
    '```markdown',
    '## 这是代码里的假标题',
    '```',
    '## **为什么**先用 `sqlite-vec`',
    '### 三级标题不进目录',
    '## 怎么迁移',
  ].join('\n');

  const sections = extractMarkdownSections(md);
  assert.deepEqual(sections, [
    { index: 0, title: '怎么选' },
    { index: 1, title: '为什么先用 sqlite-vec' },
    { index: 2, title: '怎么迁移' },
  ]);
});

test('countCodeLines counts code lines accurately for the 12-line folding threshold', () => {
  assert.equal(CODE_FOLD_LINES, 12);
  assert.equal(countCodeLines(''), 0);
  assert.equal(countCodeLines('const a = 1;\n'), 1);
  const twelve = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n');
  assert.equal(countCodeLines(twelve), 12);
  assert.equal(countCodeLines(`${twelve}\nline 13\n`), 13);
});

test('buildChatOutline groups questions by day and nests answer h2 sections', () => {
  const now = new Date(2026, 11, 1, 9, 0).getTime();
  const messages: ChatMessage[] = [
    {
      id: 1,
      role: 'user',
      text: '本地向量数据库能不能嵌进桌面应用？',
      at: new Date(2026, 10, 30, 21, 10).toISOString(),
    },
    {
      id: 2,
      role: 'assistant',
      text: '可以，优先看嵌入式方案。',
      at: new Date(2026, 10, 30, 21, 10, 20).toISOString(),
    },
    {
      id: 3,
      role: 'user',
      text: 'sqlite-vec 和 LanceDB 该用哪个？',
      at: new Date(2026, 11, 1, 7, 46).toISOString(),
    },
    {
      id: 4,
      role: 'assistant',
      text: '先用 sqlite-vec。\n\n## 怎么选\n对比表格\n\n## 怎么迁移\n步骤',
      at: new Date(2026, 11, 1, 7, 46, 48).toISOString(),
    },
  ];
  const grouped = groupConversation(messages, false);
  const outline = buildChatOutline(grouped.entries, now);
  assert.equal(outline.length, 2);
  assert.equal(outline[0]?.id, 'q-1');
  assert.ok(outline[0]?.day);
  assert.equal(outline[0]?.parts.length, 0);
  assert.equal(outline[1]?.id, 'q-3');
  assert.equal(outline[1]?.day, '今天');
  assert.deepEqual(outline[1]?.parts, [
    { id: 'a-4-h-0', title: '怎么选' },
    { id: 'a-4-h-1', title: '怎么迁移' },
  ]);
});

test('buildChatOutline creates a top-level group for ended single-task result notices', () => {
  const now = new Date(2026, 11, 3, 20, 15).getTime();
  const messages: ChatMessage[] = [
    {
      id: 1,
      role: 'user',
      text: '今天天气怎么样',
      at: new Date(2026, 11, 3, 19, 0).toISOString(),
    },
    {
      id: 2,
      role: 'assistant',
      text: '明后天转多云，18-25°C。',
      at: new Date(2026, 11, 3, 19, 0, 15).toISOString(),
    },
    {
      id: 3,
      role: 'notice',
      text: '任务已完成',
      taskIds: ['t-done'],
      at: new Date(2026, 11, 3, 19, 30).toISOString(),
    },
    {
      id: 4,
      role: 'notice',
      text: '任务进行中',
      taskIds: ['t-running'],
      at: new Date(2026, 11, 3, 19, 35).toISOString(),
    },
  ];
  const tasks: Task[] = [
    {
      id: 't-done',
      title: '修复 ginkolic/quokka 的 CI',
      goal: '检查 CI 失败原因',
      runtime: 'codex',
      status: 'done',
      createdAt: new Date(2026, 11, 3, 19, 20).toISOString(),
      updatedAt: new Date(2026, 11, 3, 19, 30).toISOString(),
    },
    {
      id: 't-running',
      title: '仍在运行中的任务',
      goal: '测试',
      runtime: 'codex',
      status: 'running',
      createdAt: new Date(2026, 11, 3, 19, 34).toISOString(),
      updatedAt: new Date(2026, 11, 3, 19, 35).toISOString(),
    },
  ];

  const grouped = groupConversation(messages, false);
  const outline = buildChatOutline(grouped.entries, now, undefined, tasks);
  assert.equal(outline.length, 2);
  assert.equal(outline[0]?.id, 'q-1');
  assert.equal(outline[0]?.title, '今天天气怎么样');
  assert.equal(outline[1]?.id, 'q-3');
  assert.equal(outline[1]?.title, '修复 ginkolic/quokka 的 CI');
  assert.equal(outline[1]?.taskStatus, 'done');
  assert.equal(outline[1]?.day, undefined);
});

test('buildChatOutline includes about.title for generic questions and deduplicates adjacent task result titles', () => {
  const now = new Date(2026, 11, 3, 20, 15).getTime();
  const messages: ChatMessage[] = [
    {
      id: 1,
      role: 'user',
      text: '这个该怎么处理？',
      about: { kind: 'item', id: 'gh-1', title: '页面展示不对' },
      at: new Date(2026, 11, 3, 10, 12).toISOString(),
    },
    {
      id: 2,
      role: 'user',
      text: '修复 ginkolic/quokka 的 CI',
      about: { kind: 'item', id: 'gh-2', title: '修复 ginkolic/quokka 的 CI' },
      at: new Date(2026, 11, 3, 10, 15).toISOString(),
    },
    {
      id: 3,
      role: 'notice',
      text: '任务已完成',
      taskIds: ['t-ci'],
      at: new Date(2026, 11, 3, 10, 18).toISOString(),
    },
  ];
  const tasks: Task[] = [
    {
      id: 't-ci',
      title: '修复 ginkolic/quokka 的 CI',
      goal: '修 CI',
      runtime: 'codex',
      status: 'done',
      createdAt: new Date(2026, 11, 3, 10, 15).toISOString(),
      updatedAt: new Date(2026, 11, 3, 10, 18).toISOString(),
    },
  ];

  const grouped = groupConversation(messages, false);
  const outline = buildChatOutline(grouped.entries, now, undefined, tasks);
  assert.equal(outline.length, 2);
  assert.equal(outline[0]?.title, '页面展示不对 · 这个该怎么处理？');
  assert.equal(outline[1]?.title, '修复 ginkolic/quokka 的 CI');
});

test('isScrolledAwayFromContent ignores empty minHeight turn padding below real content', () => {
  // Real content ends at y=420 inside a 760px viewport, even though minHeight padded scrollHeight to 1200.
  assert.equal(
    isScrolledAwayFromContent({
      scrollTop: 0,
      clientHeight: 760,
      scrollHeight: 1200,
      contentBottom: 420,
    }),
    false,
  );
  // Real content actually extends 120px below the viewport -> away.
  assert.equal(
    isScrolledAwayFromContent({
      scrollTop: 0,
      clientHeight: 760,
      scrollHeight: 1200,
      contentBottom: 880,
    }),
    true,
  );
  // Without contentBottom, falls back to scrollHeight.
  assert.equal(
    isScrolledAwayFromContent({
      scrollTop: 0,
      clientHeight: 760,
      scrollHeight: 900,
    }),
    true,
  );
});

test('buildChatOutline skips operational notices for ended tasks so outline entries do not duplicate', () => {
  const now = new Date(2026, 11, 3, 20, 15).getTime();
  const title = '修复 #147 桌面端消息与任务界面展示问题';
  const messages: ChatMessage[] = [
    {
      id: 1,
      role: 'notice',
      text: `已开始任务「${title}」`,
      taskIds: ['t-stopped'],
      at: new Date(2026, 11, 3, 6, 23).toISOString(),
    },
    {
      id: 2,
      role: 'notice',
      text: `已停止任务「${title}」`,
      taskIds: ['t-stopped'],
      at: new Date(2026, 11, 3, 6, 23, 30).toISOString(),
    },
    {
      id: 3,
      role: 'notice',
      text: `任务「${title}」已停止`,
      taskIds: ['t-stopped'],
      at: new Date(2026, 11, 3, 6, 24).toISOString(),
    },
  ];
  const tasks: Task[] = [
    {
      id: 't-stopped',
      title,
      goal: '修复界面展示问题',
      runtime: 'codex',
      status: 'stopped',
      error: '任务被停止了',
      createdAt: new Date(2026, 11, 3, 6, 20).toISOString(),
      updatedAt: new Date(2026, 11, 3, 6, 24).toISOString(),
    },
  ];

  const grouped = groupConversation(messages, false);
  const outline = buildChatOutline(grouped.entries, now, undefined, tasks);
  assert.equal(outline.length, 1);
  assert.equal(outline[0]?.id, 'q-3');
  assert.equal(outline[0]?.title, title);
});

test('queue transitions preserve queued messages on Stop and mark offline messages waiting', () => {
  const queue: QueuedMessage[] = [
    { id: 1, text: '索引多久重建一次？', state: 'queued' },
    { id: 2, text: '另一条', state: 'held' },
  ];

  const afterStop = holdQueueOnStop(queue);
  assert.deepEqual(
    afterStop.map((item) => item.state),
    ['held', 'held'],
  );

  const whenOffline = syncQueueConnection(queue, true);
  assert.deepEqual(
    whenOffline.map((item) => item.state),
    ['offline', 'held'],
  );

  const backOnline = syncQueueConnection(whenOffline, false);
  assert.deepEqual(
    backOnline.map((item) => item.state),
    ['queued', 'held'],
  );
});

test('computeSelectionToolbarPos centers above selection and falls back below when clipped', () => {
  const above = computeSelectionToolbarPos({
    top: 220,
    bottom: 260,
    left: 100,
    width: 300,
    barWidth: 168,
    containerWidth: 720,
    scrollTop: 0,
  });
  assert.deepEqual(above, { top: 168, left: 166 });

  // Near the top of the scroll viewport -> drops below the selection.
  const below = computeSelectionToolbarPos({
    top: 120,
    bottom: 160,
    left: 10,
    width: 60,
    barWidth: 168,
    containerWidth: 390,
    scrollTop: 100,
  });
  assert.deepEqual(below, { top: 168, left: 12 });
});

test('computeInitialRenderStart windows long conversations to the tail while honoring targetIndex', () => {
  assert.equal(computeInitialRenderStart(10), 0);
  assert.equal(computeInitialRenderStart(INITIAL_CHAT_WINDOW), 0);
  assert.equal(computeInitialRenderStart(200), 200 - INITIAL_CHAT_WINDOW);
  // Target already inside the trailing window keeps the default tail window.
  assert.equal(computeInitialRenderStart(200, 195), 200 - INITIAL_CHAT_WINDOW);
  // Target earlier than the trailing window expands up to include 4 entries of context above it.
  assert.equal(computeInitialRenderStart(200, 50), 46);
  assert.equal(computeInitialRenderStart(200, 2), 0);
});

test('resolveOutlineEntryIndex maps question, answer, and h2 outline ids back to entry indexes', () => {
  const messages: ChatMessage[] = [
    { id: 10, role: 'user', text: '第一个问题', at: '2026-12-01T08:00:00.000Z' },
    { id: 11, role: 'assistant', text: '## 结论\n内容', at: '2026-12-01T08:00:05.000Z' },
    { id: 12, role: 'assistant', text: '补充一段', at: '2026-12-01T08:00:08.000Z' },
    { id: 13, role: 'user', text: '第二个问题', at: '2026-12-01T08:05:00.000Z' },
  ];
  const { entries } = groupConversation(messages, false);
  assert.equal(resolveOutlineEntryIndex(entries, 'q-10'), 0);
  assert.equal(resolveOutlineEntryIndex(entries, 'a-11'), 1);
  assert.equal(resolveOutlineEntryIndex(entries, 'a-11-h-0'), 1);
  assert.equal(resolveOutlineEntryIndex(entries, 'a-12-h-0'), 1);
  assert.equal(resolveOutlineEntryIndex(entries, 'q-13'), 2);
  assert.equal(resolveOutlineEntryIndex(entries, 'live-h-0'), -1);
});

test('appendLiveDraftToOutline appends streaming h2 sections without mutating base outline', () => {
  const base = [
    { id: 'q-1', title: '问题一', day: '今天', parts: [{ id: 'a-2-h-0', title: '已有小节' }] },
  ];
  // No draft or no headings -> returns the exact same reference.
  assert.equal(appendLiveDraftToOutline(base, undefined), base);
  assert.equal(appendLiveDraftToOutline(base, '还在流式输出，暂无标题'), base);

  const next = appendLiveDraftToOutline(base, '正文\n\n## 新增小节\n内容');
  assert.notEqual(next, base);
  assert.equal(base[0]?.parts.length, 1);
  assert.deepEqual(next[0]?.parts, [
    { id: 'a-2-h-0', title: '已有小节' },
    { id: 'live-h-0', title: '新增小节' },
  ]);
});

test('computeSmoothScrollStep converges monotonically and onSmoothScrollStep keeps pin until user scrolls up', () => {
  let top = 100;
  const target = 200;
  for (let i = 0; i < 20; i++) {
    const next = computeSmoothScrollStep(top, target, 16.67);
    assert.ok(next >= top && next <= target);
    top = next;
  }
  assert.equal(top, target);
  assert.equal(computeSmoothScrollStep(199.2, 200, 16.67), 200);

  const ctrl = createWebChatScrollController();
  ctrl.onEnterConversation({ scrollTop: 0, clientHeight: 500, scrollHeight: 800 });
  const growth = ctrl.onContentGrowth(
    { scrollTop: 300, clientHeight: 500, scrollHeight: 860 },
    'streaming',
  );
  assert.equal(growth.shouldScrollToBottom, true);
  assert.equal(growth.targetTop, 360);

  // Intermediate damped scroll steps must not be misread as manual upward scrolling.
  const step1 = computeSmoothScrollStep(300, 360, 16.67);
  ctrl.onSmoothScrollStep(step1, 360);
  const afterStep1 = ctrl.onScroll({ scrollTop: step1, clientHeight: 500, scrollHeight: 860 });
  assert.equal(afterStep1.pinnedToBottom, true);

  // A genuine manual upward scroll immediately unpins even while smooth follow is settling.
  const afterUserUp = ctrl.onScroll({
    scrollTop: step1 - 10,
    clientHeight: 500,
    scrollHeight: 860,
  });
  assert.equal(afterUserUp.pinnedToBottom, false);
});

test('extractOutlinePreview strips markdown fences and formatting and truncates cleanly', () => {
  const md = [
    '## 补充说明',
    '',
    'Paseo 的 **Relay** 服务是完全开源的（`getpaseo/relay`），支持 [Docker](https://example.com)。',
    '```bash',
    'docker run --rm relay',
    '```',
    '- 支持端到端加密',
  ].join('\n');

  assert.equal(
    extractOutlinePreview(md),
    '补充说明 Paseo 的 Relay 服务是完全开源的（getpaseo/relay），支持 Docker。 支持端到端加密',
  );
  assert.equal(extractOutlinePreview('a'.repeat(40), 12), `${'a'.repeat(12)}…`);
  assert.equal(extractOutlinePreview(''), '');
});

test('buildChatOutline populates reply preview snippet and turn timestamp for desktop hover cards', () => {
  const now = new Date(2026, 11, 8, 11, 30).getTime();
  const qAt = new Date(2026, 11, 8, 11, 8).toISOString();
  const messages: ChatMessage[] = [
    {
      id: 10,
      role: 'user',
      text: '如果想自建 paseo relay，怎么搞',
      at: qAt,
    },
    {
      id: 11,
      role: 'assistant',
      text: 'Paseo 的 Relay 服务是完全开源的，官方也直接发布了 **Docker 镜像**。',
      at: new Date(2026, 11, 8, 11, 8, 25).toISOString(),
    },
  ];
  const grouped = groupConversation(messages, false);
  const outline = buildChatOutline(grouped.entries, now);
  assert.equal(outline.length, 1);
  assert.equal(outline[0]?.at, qAt);
  assert.equal(
    outline[0]?.preview,
    'Paseo 的 Relay 服务是完全开源的，官方也直接发布了 Docker 镜像。',
  );
});

test('computeDesktopOutlineWindow caps rail to 32 scrollable turns (8 visible) and tracks active turn smoothly', () => {
  assert.equal(DESKTOP_OUTLINE_VISIBLE_DOTS, 8);
  assert.equal(DESKTOP_OUTLINE_MAX_DOTS, 32);
  assert.equal(DESKTOP_OUTLINE_MAX_HEIGHT_PX, 168);

  const makeGroups = (count: number): OutlineGroup[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `q-${i + 1}`,
      title: `问题 ${i + 1}`,
      parts: [],
    }));

  // <= 32 turns: render all turns unchanged.
  const shortGroups = makeGroups(8);
  assert.deepEqual(computeDesktopOutlineWindow(shortGroups, 'q-8'), {
    start: 0,
    total: 8,
    items: shortGroups,
  });
  const thirtyTwo = makeGroups(32);
  assert.equal(computeDesktopOutlineWindow(thirtyTwo, 'q-12').items.length, 32);
  assert.equal(computeDesktopOutlineWindow(thirtyTwo, 'q-12').start, 0);

  // > 32 turns: defaults to the latest 32 turns when at the bottom.
  const fifty = makeGroups(50);
  const latest = computeDesktopOutlineWindow(fifty, 'q-50');
  assert.equal(latest.total, 50);
  assert.equal(latest.start, 18);
  assert.equal(latest.items.length, 32);
  assert.equal(latest.items[0]?.id, 'q-19');
  assert.equal(latest.items.at(-1)?.id, 'q-50');

  // Jumping inside the current 32-turn window preserves start (no jitter).
  const stayed = computeDesktopOutlineWindow(fifty, 'q-19', latest.start);
  assert.equal(stayed.start, 18);
  assert.equal(stayed.items[0]?.id, 'q-19');

  // Scrolling above the current window shifts cleanly to include the active turn with buffer.
  const scrolledUp = computeDesktopOutlineWindow(fifty, 'q-10', latest.start);
  assert.equal(scrolledUp.items.length, 32);
  assert.equal(scrolledUp.start, 5);
  assert.ok(scrolledUp.items.some((g) => g.id === 'q-10'));

  // Appending a new turn while at the bottom shifts forward to include the latest turn.
  const fiftyOne = makeGroups(51);
  const appended = computeDesktopOutlineWindow(fiftyOne, 'q-51', latest.start);
  assert.equal(appended.start, 19);
  assert.equal(appended.items.at(-1)?.id, 'q-51');
});
