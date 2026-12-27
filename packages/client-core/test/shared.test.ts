import assert from 'node:assert/strict';
import { test } from 'node:test';
import { t } from '@quokka/strings';
import type {
  Approval,
  ChatActivity,
  ChatMessage,
  Event,
  NeedsYouItem,
  Routine,
  Settings,
  Task,
  TaskProposal,
  TaskStep,
  TaskTurn,
} from '@quokka/protocol';
import {
  applyLiveSteps,
  approvalDisplayPreview,
  approvalPreviewMeta,
  approvalReplyToView,
  approvalSourceLabel,
  approvalSubmitContent,
  auditPage,
  beginApprovalEdit,
  buildTaskCardSummary,
  cancelApprovalEdit,
  canContinueTaskResult,
  canMarkItemDone,
  cardQuestionThread,
  chatAboutRef,
  classifyTaskFilePreview,
  cleanStepTitle,
  clockTime,
  collectOrphanProposals,
  compactStepTitle,
  concisePreview,
  createQuokkaClient,
  createWatcher,
  dayAndTime,
  dayHeading,
  dayKey,
  dedupeMessages,
  defaultTaskPrDraft,
  duration,
  effectiveSinceLeftCutoff,
  ended,
  entryAt,
  filterVisibleProposals,
  finishApprovalEdit,
  formatActivityDuration,
  formatTaskStartedAt,
  groupConversation,
  groupRoutines,
  groupTasks,
  hasExpandableRoutineContent,
  INITIAL_APPROVAL_EDIT,
  inferTaskStepCategory,
  isAfterSinceLeftCutoff,
  isApprovalEdited,
  isConversationApproval,
  isGithubRepo,
  isGithubThread,
  isRoutineAlreadyRead,
  latestCompletedAssistantReplyMs,
  latestRoutineRunMs,
  mergeTaskSteps,
  messageQuoteTitle,
  routineMessageKind,
  parseDiffFiles,
  parseDiffLines,
  parsePairingUrl,
  previewableSourceFilePath,
  relativeTime,
  requestStopReply,
  approvalRuntimeLabel,
  viewTaskLabel,
  resolveComposerAction,
  resolveConversationActivities,
  resolveConversationTaskCards,
  resolveLiveReplyPhase,
  resolveTaskResultCards,
  routinePreview,
  safeSourceExternalUrl,
  selectOutsideConversationNeedsYouItem,
  selectPhoneNeedsPreview,
  selectRunningTaskTimeline,
  selectTaskPlanWindow,
  selectTaskProgressWindow,
  selectTaskSourcesWindow,
  selectTaskWatchdogAlert,
  selectVisibleAssistantSegments,
  selectVisibleTaskSteps,
  selectWorkspaceFilesWindow,
  taskBoundaryMessage,
  taskResultError,
  taskConversationConclusion,
  taskResultKey,
  taskResultNoticeTask,
  taskResultStoppedNote,
  taskResultSummary,
  taskTurnView,
  segmentItems,
  sidebarOrder,
  splitReportResult,
  suggestedAction,
  summarizeActivity,
  taskElapsedMs,
  filterToolSteps,
  needsGithubHint,
  taskLine,
  taskLineSaysStatus,
  taskOriginMessage,
  taskRowTime,
  updateApprovalEdit,
  type EventSourceLike,
  type NeedsYouState,
} from '../src/index.ts';

test('parsePairingUrl validates protocol, path and secret', () => {
  assert.deepEqual(parsePairingUrl('https://desk.tail1234.ts.net/pair#abc_123'), {
    origin: 'https://desk.tail1234.ts.net',
    secret: 'abc_123',
  });
  assert.equal(parsePairingUrl('http://desk.tail1234.ts.net/pair#abc'), undefined);
  assert.deepEqual(parsePairingUrl('http://127.0.0.1:4747/pair#abc', { allowHttp: true }), {
    origin: 'http://127.0.0.1:4747',
    secret: 'abc',
  });
  assert.equal(parsePairingUrl('https://desk.tail1234.ts.net/other#abc'), undefined);
  assert.equal(parsePairingUrl('https://desk.tail1234.ts.net/pair#'), undefined);
  assert.equal(parsePairingUrl('https://desk.tail1234.ts.net/pair#has space'), undefined);
  assert.equal(parsePairingUrl('not-a-url'), undefined);
});

test('relativeTime formats past, future and now, and works without Intl.RelativeTimeFormat', async () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  assert.ok(relativeTime('2026-11-28T10:00:00.000Z', now).includes('2'));
  assert.ok(relativeTime('2026-11-28T12:05:00.000Z', now).includes('5'));

  // Simulate Android Hermes where Intl.RelativeTimeFormat is undefined at module evaluation time.
  const orig = Intl.RelativeTimeFormat;
  try {
    (Intl as unknown as { RelativeTimeFormat: unknown }).RelativeTimeFormat = undefined;
    const mod = (await import(`../src/time.ts?hermes=${Date.now()}`)) as {
      relativeTime: typeof relativeTime;
    };
    assert.equal(mod.relativeTime('2026-11-28T10:00:00.000Z', now), '2 小时前');
    assert.equal(mod.relativeTime('2026-11-28T12:05:00.000Z', now), '5 分钟后');
    assert.equal(mod.relativeTime('2026-11-28T12:00:10.000Z', now), '刚刚');
  } finally {
    (Intl as unknown as { RelativeTimeFormat: unknown }).RelativeTimeFormat = orig;
  }
});

test('derived helpers group segments, rank tasks and extract card threads', () => {
  const approval: Approval = {
    id: 'a1',
    taskId: 't1',
    runtime: 'pi',
    what: 'Push branch',
    where: 'owner/repo',
    preview: 'git push',
    why: 'boundary',
    effect: 'external-write',
    reversible: true,
    confirmFloor: false,
    answers: ['once', 'deny'],
    state: 'waiting',
    createdAt: '2026-11-28T10:00:00.000Z',
  };
  const items: NeedsYouItem[] = [
    {
      id: 'approval:a1',
      kind: 'approval',
      approvalId: 'a1',
      title: 'Push',
      why: 'boundary',
      createdAt: '2026-11-28T10:00:00.000Z',
    },
    {
      id: 'gh:1',
      kind: 'event',
      source: 'github',
      title: 'PR #1',
      why: 'review',
      url: 'https://github.com/owner/repo/pull/1',
      createdAt: '2026-11-28T10:00:00.000Z',
    },
    {
      id: 'gh:2',
      kind: 'event',
      source: 'github',
      action: 'fix-ci',
      title: 'CI failed',
      why: 'ci',
      createdAt: '2026-11-28T10:00:00.000Z',
    },
  ];
  const segments = segmentItems(items, { a1: approval });
  assert.equal(segments.length, 2);
  assert.equal(segments[0]!.kind, 'approval');
  assert.equal(segments[1]!.kind, 'rows');
  if (segments[1]!.kind === 'rows') assert.equal(segments[1]!.items.length, 2);

  assert.equal(isGithubThread(items[1]!), true);
  assert.equal(isGithubThread(items[2]!), false);
  assert.equal(canMarkItemDone({ id: 'github:12345', source: 'github' }), true);
  assert.equal(canMarkItemDone({ id: 'github:issue:owner/repo#147', source: 'github' }), false);
  assert.equal(canMarkItemDone({ id: 'brief-confirm', source: 'routine' }), false);
  assert.equal(suggestedAction(items[2]!, undefined, undefined, true), 'fix-ci');
  assert.equal(suggestedAction(items[1]!, undefined, undefined, true), 'ask');

  const running: Task = {
    id: 't1',
    title: 'Running',
    goal: 'g',
    status: 'running',
    runtime: 'pi',
    currentStep: 'reading files',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:01:00.000Z',
  };
  const waiting: Task = {
    ...running,
    id: 't2',
    status: 'waiting',
    createdAt: '2026-11-28T09:00:00.000Z',
  };
  const done: Task = {
    ...running,
    id: 't3',
    status: 'done',
    summary: '# Summary line\nDetails',
  };
  assert.equal(ended(running), false);
  assert.equal(ended(done), true);
  assert.equal(taskLine(running), 'reading files');
  assert.equal(taskLine(done), 'Details', 'text comes before a heading');
  assert.equal(taskLine({ ...done, summary: '## 结论\n\n建议用方案 A。' }), '建议用方案 A。');
  assert.equal(taskLine({ ...done, summary: '## 只有标题' }), '只有标题');
  assert.equal(
    taskLine({ ...done, summary: '## 对比\n\n| 方案 | 速度 |\n|---|---|\n| A | 快 |' }),
    '对比',
    'a table row is not a summary',
  );
  assert.equal(
    taskLine({ ...done, summary: '分支名：quokka/a4c66654\n## 结果' }),
    '结果',
    'a heading comes before a branch or commit line',
  );
  assert.equal(
    taskLine({
      ...done,
      summary:
        '- 分支名：`quokka/a4c66654`（提交 `e54d870`）\n- **已梳理** [Quokka](https://example.com) 当前能力',
    }),
    '已梳理 Quokka 当前能力',
  );
  assert.equal(
    taskLine({
      ...done,
      summary: '- 分支名：quokka/a4c66654（提交 e54d870）',
    }),
    '分支名：quokka/a4c66654（提交 e54d870）',
  );
  assert.equal(
    taskLine({
      ...done,
      summary: '---\n```ts\nconst x = 1;\n```\n> 1. [x] 完成验证',
    }),
    '完成验证',
  );
  // #189: the ledger's conclusion beats the worker's mid-run text, and an error, as on the result card.
  assert.equal(
    taskLine({
      ...done,
      summary: '已定位问题并运行 Prettier 修复了报错的 7 个文件，正在等待本地完整的 pnpm check…',
      resultSummary: { conclusion: '修好了 7 个文件的格式，pnpm check 通过。' },
    }),
    '修好了 7 个文件的格式，pnpm check 通过。',
  );
  assert.equal(
    taskLine({
      ...done,
      status: 'failed',
      error: 'timed out',
      resultSummary: { conclusion: '测试没跑完：超时。' },
    }),
    '测试没跑完：超时。',
  );
  assert.equal(
    taskLine({
      ...done,
      summary: '## 结论\n\n建议用方案 A。',
      resultSummary: { conclusion: '  ' },
    }),
    '建议用方案 A。',
    'a blank conclusion falls back to the summary',
  );
  assert.equal(
    taskLine({ ...running, resultSummary: { conclusion: '上一轮的结论' } }),
    'reading files',
    "a running task shows its current step, not an earlier turn's conclusion",
  );
  assert.deepEqual(
    [running, waiting].sort(sidebarOrder).map((t) => t.id),
    ['t2', 't1'],
  );

  const thread = cardQuestionThread(
    {
      replying: false,
      draft: '',
      messages: [
        {
          id: 1,
          at: '2026-11-28T10:00:00.000Z',
          role: 'user',
          text: 'safe?',
          about: { kind: 'approval', id: 'a1', title: 'Push' },
        },
        { id: 2, at: '2026-11-28T10:00:05.000Z', role: 'assistant', text: 'Yes, reversible.' },
      ],
    },
    'a1',
  );
  assert.equal(thread?.question.text, 'safe?');
  assert.equal(thread?.answer, 'Yes, reversible.');
  assert.equal(thread?.latest, true);
});

test('tool steps leave out the reply, also under the title older records kept', () => {
  const step = (id: number, kind: 'tool' | 'message', title: string) => ({
    id,
    taskId: 't1',
    at: '2026-12-01T00:00:00.000Z',
    kind,
    title,
    status: 'done' as const,
  });
  const steps = [
    step(1, 'message', 'worker 的总结'),
    step(2, 'message', '执行器的总结'),
    step(3, 'tool', '运行 pnpm test'),
  ];
  assert.deepEqual(
    filterToolSteps(steps).map((s) => s.id),
    [3],
  );
});

test('time helpers format duration, dayAndTime, clockTime, dayKey and dayHeading', () => {
  assert.ok(duration(30_000).length > 0);
  assert.ok(duration(5 * 60_000).includes('5'));
  assert.ok(duration(75 * 60_000).includes('1'));
  assert.equal(duration(60 * 60_000), '1 小时');
  assert.equal(duration(61 * 60_000), '1 小时 1 分钟');
  const now = new Date(2026, 10, 28, 12, 0, 0).getTime();
  const sameDay = new Date(2026, 10, 28, 9, 5, 0).toISOString();
  const yesterday = new Date(2026, 10, 27, 18, 30, 0).toISOString();
  const lastYear = new Date(2025, 4, 2, 10, 0, 0).toISOString();
  assert.ok(dayAndTime(sameDay, now).includes('09:05'));
  assert.equal(clockTime(sameDay), '09:05');
  assert.equal(dayKey(sameDay), '2026-11-28');
  assert.equal(dayHeading(sameDay, now), '今天');
  assert.equal(dayHeading(yesterday, now), '昨天');
  assert.equal(dayHeading(lastYear, now), '2025年5月2日');
});

test('auditPage builds query parameters for pagination, filter and search', async () => {
  const seen: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    seen.push(String(input));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ entries: [] }),
    };
  }) as unknown as typeof fetch;
  await auditPage(undefined, { base: '/api', fetch: fakeFetch });
  await auditPage(42, { base: '/api', fetch: fakeFetch });
  await auditPage(
    { before: 10, filter: 'attention', q: '  push  ' },
    { base: '/api', fetch: fakeFetch },
  );
  await auditPage({ filter: 'all', q: '   ' }, { base: '/api', fetch: fakeFetch });
  assert.deepEqual(seen, [
    '/api/audit',
    '/api/audit?before=42',
    '/api/audit?before=10&filter=attention&q=push',
    '/api/audit',
  ]);
});

test('createWatcher supports initialState hydration, incremental resume and forced reconnect', async () => {
  class StubSource implements EventSourceLike {
    static opened: StubSource[] = [];
    readyState = 1;
    onopen: EventSourceLike['onopen'] = null;
    onmessage: EventSourceLike['onmessage'] = null;
    onerror: EventSourceLike['onerror'] = null;
    readonly named = new Map<string, (ev: { data: string }) => void>();
    closed = false;
    readonly url: string;
    readonly init: { headers?: Record<string, string> } | undefined;
    constructor(url: string, init?: { headers?: Record<string, string> }) {
      this.url = url;
      this.init = init;
      StubSource.opened.push(this);
    }
    addEventListener(type: string, listener: (ev: { data: string }) => void) {
      this.named.set(type, listener);
    }
    open() {
      this.readyState = 1;
      (this.onopen as (ev: unknown) => void)?.({});
    }
    send(event: Event) {
      (this.onmessage as (ev: { data: string }) => void)?.({ data: JSON.stringify(event) });
    }
    reset() {
      this.named.get('reset')?.({ data: '{}' });
    }
    failClosed() {
      this.readyState = 2;
      (this.onerror as (ev: unknown) => void)?.({});
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }

  const settings: Settings = {
    assistant: {
      hasKey: false,
      keys: [],
      signedIn: [],
      saved: [],
      providers: [],
      subscriptions: [],
      gateways: [],
      gatewayUrls: {},
      gatewayKeys: [],
    },
    approvals: { mode: 'ask', auto: false },
    workers: { runtime: 'pi', runtimes: [{ name: 'pi' }] },
    cleanup: {},
    grants: [],
    devices: { devices: [], connections: [] },
    plugins: [],
  };

  let fetches = 0;
  let nextStatus = 200;
  const states: NeedsYouState[] = [];
  const cachedItem: NeedsYouItem = {
    id: 'cached',
    kind: 'event',
    title: 'Cached',
    why: 'why',
    createdAt: '2026-11-28T10:00:00.000Z',
  };

  const client = createQuokkaClient({
    base: 'https://desk.tail.ts.net/api',
    token: 'qkd_abc',
  });

  const handle = client.createWatcher({
    initialState: { items: [cachedItem] },
    EventSource: StubSource,
    retryMs: 5,
    fetch: async (url) => {
      if (url.endsWith('/needs-you')) {
        fetches++;
        if (nextStatus !== 200)
          return {
            ok: false,
            status: nextStatus,
            headers: { get: () => null },
            json: async () => ({}),
          };
        return { ok: true, status: 200, headers: { get: () => '1' }, json: async () => [] };
      }
      if (url.endsWith('/settings'))
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => settings };
      if (url.endsWith('/assistant'))
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ replying: false, messages: [] }),
        };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
    },
    onChange: (s) => states.push(s),
  });

  // Immediately hydrated from cache while reconnecting
  assert.equal(states[0]?.connection, 'reconnecting');
  assert.deepEqual(states[0]?.items, [cachedItem]);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetches, 1);
  assert.equal(StubSource.opened.length, 1);
  assert.equal(StubSource.opened[0]!.url, 'https://desk.tail.ts.net/api/events?after=1');
  StubSource.opened[0]!.open();
  StubSource.opened[0]!.send({
    seq: 4,
    at: '2026-11-28T10:01:00.000Z',
    data: { type: 'needs-you.added', item: cachedItem },
  });

  // Pause and resume catches up incrementally from lastSeq without re-fetching all REST endpoints
  handle.pause();
  assert.equal(StubSource.opened[0]!.closed, true);
  assert.equal(states.at(-1)?.connection, 'reconnecting');
  handle.resume();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetches, 1);
  assert.equal(StubSource.opened.length, 2);
  assert.equal(StubSource.opened[1]!.url, 'https://desk.tail.ts.net/api/events?after=4');
  StubSource.opened[1]!.open();
  assert.equal(states.at(-1)?.connection, 'live');

  // If the daemon sends `reset` after pruning history, watcher falls back to a full sync
  StubSource.opened[1]!.reset();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetches, 2);
  assert.equal(StubSource.opened.length, 3);

  // Explicit reconnect always forces a full sync
  handle.reconnect();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetches, 3);
  assert.equal(StubSource.opened.length, 4);

  // If a resumed stream is refused (e.g. token revoked while paused), fallback sync detects 401
  handle.pause();
  nextStatus = 401;
  handle.resume();
  assert.equal(StubSource.opened.length, 5);
  StubSource.opened[4]!.failClosed();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(states.at(-1)?.connection, 'signedOut');

  handle.stop();
});

test('createWatcher falls back to full sync on resume if paused before first sync completes', async () => {
  class StubSource implements EventSourceLike {
    static count = 0;
    readyState = 1;
    onopen: EventSourceLike['onopen'] = null;
    onmessage: EventSourceLike['onmessage'] = null;
    onerror: EventSourceLike['onerror'] = null;
    constructor() {
      StubSource.count++;
    }
    addEventListener() {}
    close() {
      this.readyState = 2;
    }
  }

  let fetches = 0;
  let releaseFirst: (() => void) | undefined;
  const handle = createWatcher({
    base: '/api',
    EventSource: StubSource,
    fetch: async (url) => {
      if (url.endsWith('/needs-you')) {
        fetches++;
        if (fetches === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        return { ok: true, status: 200, headers: { get: () => '3' }, json: async () => [] };
      }
      if (url.endsWith('/assistant'))
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ replying: false, messages: [] }),
        };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
    },
    onChange: () => {},
  });

  // Pause before initial fetch resolves, then release the stale fetch and resume
  handle.pause();
  releaseFirst?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(StubSource.count, 0);

  handle.resume();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetches, 2);
  assert.equal(StubSource.count, 1);
  handle.stop();
});

test('taskOriginMessage links only assistant-started tasks to the turn that started them (#191)', () => {
  const task: Task = {
    id: 'tk',
    title: 'Fix CI',
    goal: 'g',
    status: 'done',
    runtime: 'pi',
    createdAt: '2026-11-28T09:01:00.000Z',
    updatedAt: '2026-11-28T09:30:00.000Z',
  };
  const msg = (
    id: number,
    role: ChatMessage['role'],
    at: string,
    extra: Partial<ChatMessage> = {},
  ) => ({ id, role, at, text: '', ...extra }) as ChatMessage;
  const resultNotice = msg(3, 'notice', '2026-11-28T09:12:00.000Z', { taskIds: ['tk'] });
  const proposal = msg(2, 'assistant', '2026-11-28T09:00:00.000Z', {
    proposals: [{ taskId: 'tk', state: 'started' } as TaskProposal],
  });
  const direct = msg(1, 'assistant', '2026-11-28T08:59:00.000Z', { taskIds: ['tk'] });

  // Started from Needs you: its result notice lands in the conversation, but that's not its origin.
  assert.equal(
    taskOriginMessage({ ...task, origin: { kind: 'needs-you', label: 'CI' } }, [resultNotice]),
    undefined,
  );
  assert.equal(taskOriginMessage(task, [resultNotice]), undefined, 'no origin, no chat link');

  const assistantTask = { ...task, origin: { kind: 'assistant' as const, label: '助手' } };
  assert.equal(taskOriginMessage(assistantTask, [proposal, resultNotice])?.id, 2);
  assert.equal(taskOriginMessage(assistantTask, [direct, resultNotice])?.id, 1);
  assert.equal(
    taskOriginMessage(assistantTask, [resultNotice]),
    undefined,
    'a result notice is never taken for the starting message',
  );
  assert.equal(taskOriginMessage(assistantTask, undefined), undefined);
});

test('groupTasks, parseDiffFiles, mergeTaskSteps, taskElapsedMs, isGithubRepo, and applyLiveSteps', () => {
  const base: Task = {
    id: 't0',
    title: 'Base',
    goal: 'g',
    status: 'running',
    runtime: 'pi',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:01:00.000Z',
  };
  const waiting: Task = { ...base, id: 't-wait', status: 'waiting' };
  const running: Task = {
    ...base,
    id: 't-run',
    status: 'running',
    startedAt: '2026-11-28T10:05:00.000Z',
  };
  const done: Task = { ...base, id: 't-done', status: 'done' };
  const failed: Task = { ...base, id: 't-fail', status: 'failed' };

  const grouped = groupTasks([done, running, failed, waiting]);
  assert.deepEqual(
    grouped.active.map((t) => t.id),
    ['t-wait', 't-run'],
  );
  assert.deepEqual(
    grouped.ended.map((t) => t.id),
    ['t-done', 't-fail'],
  );
  // #193: ended tasks follow the end time their rows show, newest first, not creation order.
  const endedAt = (id: string, createdAt: string, updatedAt: string): Task => ({
    ...base,
    id,
    status: 'done',
    createdAt,
    updatedAt,
  });
  assert.deepEqual(
    groupTasks([
      endedAt('e1', '2026-11-28T09:20:00.000Z', '2026-11-28T09:30:00.000Z'),
      endedAt('e2', '2026-11-28T08:40:00.000Z', '2026-11-28T08:49:00.000Z'),
      endedAt('e3', '2026-11-28T07:55:00.000Z', '2026-11-28T08:07:00.000Z'),
      endedAt('e4', '2026-11-28T07:30:00.000Z', '2026-11-28T08:38:00.000Z'),
    ]).ended.map((t) => t.id),
    ['e1', 'e2', 'e4', 'e3'],
  );

  const now = Date.parse('2026-11-28T10:07:00.000Z');
  assert.equal(taskElapsedMs(running, now), 2 * 60_000);
  assert.equal(taskElapsedMs(waiting, now), 7 * 60_000);

  assert.equal(isGithubRepo('owner/repo'), true);
  assert.equal(isGithubRepo('local-folder'), false);
  assert.equal(isGithubRepo('/abs/path/repo'), false);
  assert.equal(isGithubRepo(undefined), false);

  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,3 @@',
    ' const x = 1;',
    '-const y = 2;',
    '+const y = 3;',
    '+const z = 4;',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const parsed = parseDiffFiles({ stat: '2 files changed', patch });
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0]!.path, 'src/a.ts');
  assert.equal(parsed.files[0]!.added, 2);
  assert.equal(parsed.files[0]!.removed, 1);
  assert.equal(parsed.files[0]!.status, 'modified');
  assert.equal(parsed.added, 3);
  assert.equal(parsed.removed, 2);

  const lines = parseDiffLines(parsed.files[0]!.lines);
  assert.deepEqual(
    lines.map((l) => [l.kind, l.oldNum, l.newNum]),
    [
      ['hunk', undefined, undefined],
      ['context', 1, 1],
      ['remove', 2, undefined],
      ['add', undefined, 2],
      ['add', undefined, 3],
    ],
  );

  const newFilePatch = [
    'diff --git a/docs/new.md b/docs/new.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/docs/new.md',
    '@@ -0,0 +1,2 @@',
    '+# Hi',
    '+World',
  ].join('\n');
  const parsedNew = parseDiffFiles({ stat: '', patch: newFilePatch });
  assert.equal(parsedNew.files[0]!.status, 'added');
  assert.equal(parsedNew.files[0]!.added, 2);
  assert.equal(parsedNew.files[0]!.removed, 0);

  assert.equal(
    cleanStepTitle('"Crawl4AI license AND \\"Jina Reader\\""'),
    'Crawl4AI license AND "Jina Reader"',
  );
  assert.equal(cleanStepTitle('"foo" OR "bar"'), '"foo" OR "bar"');

  const s1: TaskStep = {
    id: 1,
    taskId: 't-run',
    at: '2026-11-28T10:00:01.000Z',
    kind: 'tool',
    title: 'read',
    status: 'running',
  };
  const s1Done: TaskStep = { ...s1, status: 'done' };
  const s2: TaskStep = {
    id: 2,
    taskId: 't-run',
    at: '2026-11-28T10:00:02.000Z',
    kind: 'tool',
    title: 'test',
    status: 'done',
  };
  const merged = mergeTaskSteps([s1], [s1Done, s2]);
  assert.deepEqual(
    merged?.map((s) => [s.id, s.status]),
    [
      [1, 'done'],
      [2, 'done'],
    ],
  );

  const stepEv: Event = {
    seq: 10,
    at: '2026-11-28T10:00:02.000Z',
    data: { type: 'task.step', step: s2 },
  };
  const live = applyLiveSteps(undefined, stepEv);
  assert.deepEqual(live?.['t-run'], [s2]);
});

test('groupConversation merges pure-activity turns and summarizeActivity picks key status/highlight', () => {
  const at = '2026-11-29T10:00:00.000Z';
  const a1: ChatActivity = {
    tool: 'list_tasks',
    label: '查看了任务列表',
    status: 'done',
    durationMs: 110,
    note: '12 个任务',
  };
  const a2: ChatActivity = {
    tool: 'read_task',
    label: '读取了任务「Firecrawl」',
    status: 'done',
    durationMs: 220,
    target: { kind: 'task', id: 't1' },
  };
  const messages: ChatMessage[] = [
    { id: 1, at, role: 'user', text: '我说的就是firecrawl这个任务' },
    { id: 2, at, role: 'assistant', text: '', activity: [a1] },
    { id: 3, at, role: 'assistant', text: '', activity: [a2] },
    { id: 4, at, role: 'assistant', text: '任务记录里没有模型字段。' },
  ];

  const settled = groupConversation(messages, false);
  assert.equal(settled.entries.length, 2);
  assert.equal(settled.entries[0]!.kind, 'message');
  assert.equal(entryAt(settled.entries[0]!), at);
  assert.equal(settled.entries[1]!.kind, 'assistant');
  if (settled.entries[1]!.kind === 'assistant') {
    assert.equal(settled.entries[1]!.id, 4);
    assert.equal(settled.entries[1]!.at, at);
    assert.equal(entryAt(settled.entries[1]!), at);
    assert.deepEqual(settled.entries[1]!.leadingActivity, [a1, a2]);
    assert.equal(settled.entries[1]!.text, '任务记录里没有模型字段。');
  }

  // While replying, trailing pure-activity messages lift into livePrefixActivity.
  const midReply = groupConversation(messages.slice(0, 3), true);
  assert.equal(midReply.entries.length, 1);
  assert.deepEqual(midReply.livePrefixActivity, [a1, a2]);

  const summary = summarizeActivity([a1, a2])!;
  assert.equal(summary.state, 'done');
  assert.equal(summary.total, 2);
  assert.equal(summary.highlight.tool, 'read_task');
  assert.equal(summary.totalDurationMs, 330);
  assert.equal(formatActivityDuration(330), '0.3s');
  assert.equal(formatActivityDuration(20), undefined);

  const failedSummary = summarizeActivity([
    a1,
    { tool: 'web_fetch', label: '读了 docs.firecrawl.dev', status: 'failed', durationMs: 3200 },
  ])!;
  assert.equal(failedSummary.state, 'failed');
  assert.equal(failedSummary.failedCount, 1);
  assert.equal(failedSummary.highlight.tool, 'web_fetch');
});

test('routine view helpers group active/paused and clean long Markdown previews', () => {
  const base = {
    schedule: { type: 'daily' as const, time: '09:00', weekdays: true },
    when: '工作日 09:00',
    confirmed: true,
    createdAt: '2026-11-28T00:00:00.000Z',
  };
  const brief: Routine = {
    ...base,
    id: 'r-brief',
    title: '早报',
    kind: 'brief',
    text: '',
    enabled: false,
    lastRunAt: '2026-11-29T01:00:00.000Z',
    lastStatus: 'done',
    lastResult: '0 项需要你，0 个任务完成，0 个失败',
  };
  const check: Routine = {
    ...base,
    id: 'r-check',
    title: '每日 GitHub 热门项目',
    kind: 'check',
    text: '查看当天 GitHub Trending，挑 8-12 个值得关注的项目。\n按今日 star 排序。',
    enabled: true,
    lastRunAt: '2026-11-29T00:30:00.000Z',
    lastStatus: 'done',
    lastResult: '## 今日榜单\n\n- **foo/bar** — [简介](https://example.com) `Python`\n\n> 热度上升',
  };
  const reminder: Routine = {
    ...base,
    id: 'r-rem',
    title: '交周报',
    kind: 'reminder',
    text: '下午 3 点交周报',
    enabled: true,
  };

  const grouped = groupRoutines([check, reminder, brief]);
  assert.deepEqual(
    grouped.active.map((r) => r.id),
    ['r-check', 'r-rem'],
  );
  assert.deepEqual(
    grouped.paused.map((r) => r.id),
    ['r-brief'],
  );

  assert.equal(routinePreview(undefined), undefined);
  assert.equal(routinePreview('   \n  '), undefined);
  assert.equal(routinePreview(check.lastResult), '今日榜单 foo/bar — 简介 Python 热度上升');
  assert.equal(hasExpandableRoutineContent(check), true);
  assert.equal(hasExpandableRoutineContent(reminder), false);
  assert.equal(hasExpandableRoutineContent(brief), false);

  const genericHeadingReport = [
    '## 结论',
    '',
    '本轮最新的强匹配岗位是 Shopee 和 Manus 的 Agent Harness 岗位。',
    '',
    '## 新加坡在招岗位',
    '| # | 公司 |',
  ].join('\n');
  const splitGeneric = splitReportResult(genericHeadingReport);
  assert.equal(
    splitGeneric.headline,
    '本轮最新的强匹配岗位是 Shopee 和 Manus 的 Agent Harness 岗位',
  );
  assert.ok(splitGeneric.detail?.startsWith('## 新加坡在招岗位'));
  assert.ok(splitGeneric.body?.startsWith('本轮最新的强匹配岗位是'));
  assert.ok(!splitGeneric.body?.startsWith('## 结论'));

  const tableOnlyAfterHeading = '### Summary\n\n| # | Company |\n| --- | --- |\n| 1 | Shopee |';
  const splitTable = splitReportResult(tableOnlyAfterHeading);
  assert.equal(splitTable.headline, '');
  assert.ok(splitTable.detail?.startsWith('| # | Company |'));

  assert.equal(
    routineMessageKind(
      {
        id: 1,
        at: base.createdAt,
        role: 'notice',
        text: 'x',
        routineId: 'r-check',
        routineKind: 'check',
      },
      [],
    ),
    'check',
  );
  assert.equal(
    routineMessageKind(
      { id: 2, at: base.createdAt, role: 'notice', text: 'x', routineId: 'r-check' },
      [check, reminder, brief],
    ),
    'check',
  );
  assert.equal(
    routineMessageKind({ id: 3, at: base.createdAt, role: 'notice', text: 'x' }, [check]),
    undefined,
  );
});

test('chatAboutRef, messageQuoteTitle, and grouped assistant messageIds', () => {
  assert.deepEqual(chatAboutRef({ kind: 'approval', id: 'a1', title: 'push' }), {
    approvalId: 'a1',
  });
  assert.deepEqual(chatAboutRef({ kind: 'task', id: 't1', title: 'fix' }), { taskId: 't1' });
  assert.deepEqual(chatAboutRef({ kind: 'item', id: 'github:1', title: 'PR' }), {
    itemId: 'github:1',
  });
  assert.deepEqual(chatAboutRef({ kind: 'message', id: '42', title: '摘要' }), { messageId: 42 });

  assert.equal(
    messageQuoteTitle({ text: '## 结论\n\n- **通过** [文档](https://example.com)' }, '助手的回复'),
    '结论 通过 文档',
  );
  assert.equal(
    messageQuoteTitle({ routineTitle: '早报', text: '今天有 3 项需要你处理' }, '系统通知'),
    '早报 · 今天有 3 项需要你处理',
  );
  assert.equal(messageQuoteTitle({ text: '   ' }, '助手的回复'), '助手的回复');
  assert.equal(messageQuoteTitle({ text: 'a'.repeat(100) }, 'fallback', 10), 'aaaaaaaaa…');

  const grouped = groupConversation([
    {
      id: 10,
      at: '2026-11-29T00:00:00.000Z',
      role: 'assistant',
      text: '',
      activity: [{ tool: 'list_tasks', label: '查看了任务列表', status: 'done' }],
    },
    {
      id: 11,
      at: '2026-11-29T00:00:01.000Z',
      role: 'assistant',
      text: '已检查。',
    },
  ]);
  assert.equal(grouped.entries.length, 1);
  assert.equal(grouped.entries[0]?.kind, 'assistant');
  if (grouped.entries[0]?.kind === 'assistant') {
    assert.equal(grouped.entries[0].id, 11);
    assert.deepEqual(grouped.entries[0].messageIds, [10, 11]);
  }
});

test('a task row shows one short time and keeps the full meaning beside it', () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const base: Task = {
    id: 't',
    title: 'T',
    goal: 'G',
    status: 'running',
    runtime: 'codex',
    createdAt: '2026-12-01T09:00:00Z',
    startedAt: '2026-12-01T09:52:00Z',
    updatedAt: '2026-12-01T09:59:00Z',
  };
  const running = taskRowTime(base, now);
  assert.ok(running.full.includes(running.short));
  assert.notEqual(running.full, running.short);
  assert.notEqual(
    taskRowTime({ ...base, turnCount: 2 }, now).full,
    running.full,
    'a later turn says it is the turn that has run this long',
  );

  const done: Task = { ...base, status: 'done', updatedAt: '2026-12-01T08:00:00Z' };
  const short = taskRowTime(done, now);
  const long = taskRowTime({ ...done, durationMs: 600_000 }, now);
  assert.equal(long.short, short.short);
  assert.ok(long.full.startsWith(short.full) && long.full.length > short.full.length);
});

test('only a waiting task with a line leaves its status word out', () => {
  const base: Task = {
    id: 't',
    title: 'T',
    goal: 'G',
    status: 'waiting',
    runtime: 'codex',
    createdAt: '2026-12-01T09:00:00Z',
    updatedAt: '2026-12-01T09:00:00Z',
  };
  assert.equal(taskLineSaysStatus({ ...base, currentStep: 'waiting for a push' }), true);
  assert.equal(taskLineSaysStatus(base), false);
  assert.equal(taskLineSaysStatus({ ...base, status: 'running', currentStep: 'working' }), false);
  assert.equal(taskLineSaysStatus({ ...base, status: 'failed', error: 'timed out' }), false);
});

test('the GitHub hint shows only when the plugin is known to be off', () => {
  const settings = (on: boolean) =>
    ({ plugins: [{ id: 'github', on }] }) as unknown as NonNullable<NeedsYouState['settings']>;
  assert.equal(needsGithubHint({ settings: undefined }), false);
  assert.equal(needsGithubHint({ settings: settings(true) }), false);
  assert.equal(needsGithubHint({ settings: settings(false) }), true);
});

test('approvalReplyToView falls back to 对方 when author is omitted and returns undefined when absent or blank', () => {
  assert.equal(approvalReplyToView({}), undefined);
  assert.equal(approvalReplyToView({ replyTo: { text: '   ' } }), undefined);
  assert.deepEqual(
    approvalReplyToView({
      replyTo: { text: '升级到 v2.3 以后还会出现吗？' },
    }),
    {
      author: '对方',
      text: '升级到 v2.3 以后还会出现吗？',
    },
  );
  assert.deepEqual(
    approvalReplyToView({
      replyTo: { author: '   ', text: '无作者名原话' },
    }),
    {
      author: '对方',
      text: '无作者名原话',
    },
  );
  assert.deepEqual(
    approvalReplyToView({
      replyTo: {
        author: 'alice',
        text: '还有这个问题吗？',
        url: 'https://github.com/acme/web/issues/118#issuecomment-1',
      },
    }),
    {
      author: 'alice',
      text: '还有这个问题吗？',
      url: 'https://github.com/acme/web/issues/118#issuecomment-1',
    },
  );
});

test('cleanStepTitle strips internal Quokka workspace prefixes, Windows URI slashes, and ACP File prefix', () => {
  assert.equal(
    cleanStepTitle('File /C:/Users/Alice/.quokka/workspaces/2be2c8fa-28f2/README.md'),
    'README.md',
  );
  assert.equal(
    cleanStepTitle('File /home/user/.quokka/workspaces/abc/docs/DESIGN.md'),
    'docs/DESIGN.md',
  );
  assert.equal(cleanStepTitle('File /C:/repo/app/index.ts'), 'C:/repo/app/index.ts');
  assert.equal(
    cleanStepTitle('读取 · File apps/web/src/pages/chat.tsx'),
    '读取 · apps/web/src/pages/chat.tsx',
  );
  assert.equal(
    cleanStepTitle(
      '读取 · File /C:/Users/Alice/.quokka/workspaces/abc/packages/client-core/src/index.ts',
    ),
    '读取 · packages/client-core/src/index.ts',
  );
  assert.equal(cleanStepTitle('"git status"'), 'git status');
});

test('compactStepTitle shortens deep paths, shell commands, and URLs without altering plain steps', () => {
  assert.equal(compactStepTitle('选定 3 种方案'), '选定 3 种方案');
  assert.equal(
    compactStepTitle('读取 · File apps/web/src/pages/chat.tsx'),
    '读取 · pages/chat.tsx',
  );
  assert.equal(
    compactStepTitle('读取 · File packages/client-core/src/index.ts'),
    '读取 · client-core/src/index.ts',
  );
  assert.equal(
    compactStepTitle('修改 · apps/daemon/src/tasks/acp-worker.ts (+2)'),
    '修改 · tasks/acp-worker.ts (+2)',
  );
  assert.equal(
    compactStepTitle(
      '运行 · Select-String -Path "apps\\mobile\\src\\components\\assistant-pane.tsx" -Pattern "foo" -Context 2,4',
    ),
    '运行 · Select-String -Path "assistant-pane.tsx" -Pattern "foo" -Context 2,4',
  );
  assert.equal(compactStepTitle('运行 · pwsh -NoProfile -Command "pnpm test"'), '运行 · pnpm test');
  // Git branch slashes without file extension must remain untouched.
  assert.equal(
    compactStepTitle('运行 · git push origin feat/ui/today-fix'),
    '运行 · git push origin feat/ui/today-fix',
  );
  assert.equal(
    compactStepTitle('读取网页 · https://docs.example.com/sqlite-vec/install'),
    '读取网页 · docs.example.com/sqlite-vec/install',
  );
});

test('selectRunningTaskTimeline keeps a live ring visible, scopes multi-turn steps, and handles queued tasks', () => {
  const baseTask: Task = {
    id: 't-live',
    title: '修复 #147',
    goal: 'fix',
    status: 'running',
    runtime: 'agy',
    currentStep: '读取 · File packages/client-core/src/index.ts',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:12:00.000Z',
  };
  const allDoneSteps: TaskStep[] = [
    {
      id: 1,
      taskId: 't-live',
      at: '2026-12-03T10:01:00.000Z',
      kind: 'tool',
      title:
        '运行 · Select-String -Path "apps\\mobile\\src\\components\\assistant-pane.tsx" -Pattern "foo"',
      status: 'done',
      turn: 1,
    },
    {
      id: 2,
      taskId: 't-live',
      at: '2026-12-03T10:02:00.000Z',
      kind: 'tool',
      title: '读取 · File apps/web/src/pages/chat.tsx',
      status: 'done',
      turn: 1,
    },
    {
      id: 3,
      taskId: 't-live',
      at: '2026-12-03T10:03:00.000Z',
      kind: 'tool',
      title: '读取 · File packages/client-core/src/index.ts',
      status: 'done',
      turn: 1,
    },
  ];

  // When all recent steps are done, keep the last 2 done steps + 1 live working row without duplicating step 3.
  const betweenTools = selectRunningTaskTimeline(baseTask, allDoneSteps, 3);
  assert.equal(betweenTools.length, 3);
  assert.deepEqual(
    betweenTools.map((item) => [item.status, item.label]),
    [
      ['done', '读取 · pages/chat.tsx'],
      ['done', '读取 · client-core/src/index.ts'],
      ['running', '正在工作'],
    ],
  );
  assert.equal(betweenTools[0]?.fullLabel, '读取 · apps/web/src/pages/chat.tsx');

  // Compact mode (maxItems = 1) shows only the live active item.
  const compact = selectRunningTaskTimeline(baseTask, allDoneSteps, 1);
  assert.equal(compact.length, 1);
  assert.deepEqual([compact[0]?.status, compact[0]?.label], ['running', '正在工作']);

  // Multi-turn task on Turn 2 must not leak Turn 1 completed steps.
  const turn2Task: Task = {
    ...baseTask,
    turnCount: 2,
    currentStep: '收到新指示，重新开始这一轮',
  };
  const turn2Timeline = selectRunningTaskTimeline(turn2Task, allDoneSteps, 3);
  assert.deepEqual(
    turn2Timeline.map((item) => [item.status, item.label]),
    [['running', '收到新指示，重新开始这一轮']],
  );

  // Queued task uses queued status instead of a running ring.
  const { currentStep: _ignored, ...withoutCurrentStep } = baseTask;
  const queuedTask: Task = { ...withoutCurrentStep, status: 'queued' };
  const queuedTimeline = selectRunningTaskTimeline(queuedTask, allDoneSteps, 3);
  assert.deepEqual(
    queuedTimeline.map((item) => [item.status, item.label]),
    [['queued', '排队中']],
  );
});

test('taskTurnView preserves chronological follow-up replies and active follow-up progress', () => {
  const baseTask: Task = {
    id: 't-multi',
    title: '排查桌面构建',
    goal: '检查 GitHub Actions 为什么失败',
    status: 'done',
    runtime: 'codex',
    summary: 'Turn 2 建议改本地构建',
    createdAt: '2026-12-03T13:50:00.000Z',
    updatedAt: '2026-12-03T14:08:00.000Z',
    turnCount: 2,
  };
  const turns: TaskTurn[] = [
    {
      num: 1,
      at: '2026-12-03T13:50:00.000Z',
      finishedAt: '2026-12-03T13:55:00.000Z',
      prompt: baseTask.goal,
      reply: 'Turn 1 发现是 billing 额度用完。',
    },
    {
      num: 2,
      at: '2026-12-03T14:07:00.000Z',
      finishedAt: '2026-12-03T14:08:00.000Z',
      prompt: 'billing 没钱的话是不是改为本地构建好点？',
      reply: 'Turn 2 建议改本地构建',
    },
  ];
  const steps: TaskStep[] = [
    {
      id: 1,
      taskId: baseTask.id,
      at: '2026-12-03T13:51:00.000Z',
      kind: 'tool',
      title: 'gh run view',
      status: 'done',
      turn: 1,
    },
    {
      id: 2,
      taskId: baseTask.id,
      at: '2026-12-03T14:07:20.000Z',
      kind: 'tool',
      title: '读取 desktop-build.yml',
      status: 'running',
      turn: 2,
    },
  ];

  // Done multi-turn: Turn 1 stays initialReply; Turn 2 reply stays attached to followUps[0].
  const doneView = taskTurnView(baseTask, turns, steps);
  assert.equal(doneView.isMultiTurn, true);
  assert.equal(doneView.initialReply, 'Turn 1 发现是 billing 额度用完。');
  assert.equal(doneView.followUps.length, 1);
  assert.equal(doneView.followUps[0]?.reply, 'Turn 2 建议改本地构建');
  assert.equal(doneView.activeFollowUpInFlight, false);

  // SSE delivered summary for Turn 2 before GET /turns returned reply: falls back without blank gap.
  const staleTurns: TaskTurn[] = [
    turns[0]!,
    { num: 2, at: '2026-12-03T14:07:00.000Z', prompt: turns[1]!.prompt },
  ];
  const sseDoneView = taskTurnView(baseTask, staleTurns, steps);
  assert.equal(sseDoneView.initialReply, 'Turn 1 发现是 billing 额度用完。');
  assert.equal(sseDoneView.followUps[0]?.reply, 'Turn 2 建议改本地构建');

  // Queued / running follow-up: flags activeFollowUpInFlight, scopes steps to Turn 2, provides fallback step label.
  const queuedView = taskTurnView(
    { ...baseTask, status: 'queued', summary: turns[0]!.reply! },
    staleTurns,
    [steps[0]!],
  );
  assert.equal(queuedView.activeFollowUpInFlight, true);
  assert.deepEqual(queuedView.activeTurnSteps, []);
  assert.ok(queuedView.activeStepLabel);

  const runningView = taskTurnView(
    {
      ...baseTask,
      status: 'running',
      currentStep: '读取 desktop-build.yml',
      summary: turns[0]!.reply!,
    },
    staleTurns,
    steps,
  );
  assert.equal(runningView.activeFollowUpInFlight, true);
  assert.deepEqual(
    runningView.activeTurnSteps.map((s) => s.id),
    [2],
  );
  assert.equal(runningView.activeStepLabel, '读取 desktop-build.yml');

  // Single-turn task stays non-multi-turn and keeps all steps.
  const singleView = taskTurnView(
    { ...baseTask, turnCount: 1, summary: 'Turn 1 结论' },
    undefined,
    steps,
  );
  assert.equal(singleView.isMultiTurn, false);
  assert.equal(singleView.initialReply, 'Turn 1 结论');
  assert.equal(singleView.followUps.length, 0);
  assert.equal(singleView.activeTurnSteps.length, 2);
});

test('taskResultNoticeTask matches task-ended notices and excludes operational notices', () => {
  const baseTask: Task = {
    id: 't-base',
    title: '修复 #147 桌面端消息与任务界面展示问题',
    goal: '修复界面',
    status: 'stopped',
    runtime: 'codex',
    createdAt: '2026-12-03T06:20:00.000Z',
    updatedAt: '2026-12-03T06:24:00.000Z',
  };
  const stoppedTask: Task = {
    ...baseTask,
    id: 't-stop',
    error: '任务被停止了',
  };
  const doneTask: Task = {
    ...baseTask,
    id: 't-done',
    status: 'done',
    summary: '之前构建没有成功：缺少依赖，现已修复。',
  };
  const runningTask: Task = {
    ...baseTask,
    id: 't-run',
    status: 'running',
  };
  const tasks = [stoppedTask, doneTask, runningTask];
  const makeNotice = (text: string, taskId: string): ChatMessage => ({
    id: 1,
    role: 'notice',
    text,
    taskIds: [taskId],
    at: '2026-12-03T06:24:00.000Z',
  });

  // Real task-ended notices match.
  assert.equal(
    taskResultNoticeTask(
      makeNotice('任务「修复 #147 桌面端消息与任务界面展示问题」已停止', 't-stop'),
      tasks,
    )?.id,
    't-stop',
  );
  assert.equal(
    taskResultNoticeTask(
      makeNotice(
        '任务「修复 #147 桌面端消息与任务界面展示问题」已完成：之前构建没有成功：缺少依赖，现已修复。',
        't-done',
      ),
      tasks,
    )?.id,
    't-done',
  );
  assert.equal(
    taskResultNoticeTask(
      makeNotice('任务「修复 #147 桌面端消息与任务界面展示问题」失败：超时', 't-stop'),
      tasks,
    )?.id,
    't-stop',
  );

  // Operational notices do NOT turn into duplicate result cards when the task ends.
  for (const operational of [
    '已开始任务「修复 #147 桌面端消息与任务界面展示问题」',
    '已停止任务「修复 #147 桌面端消息与任务界面展示问题」',
    '已继续任务「修复 #147 桌面端消息与任务界面展示问题」',
    '已将新指示加入任务「修复 #147 桌面端消息与任务界面展示问题」的队列',
    '已打断当前轮次并向任务「修复 #147 桌面端消息与任务界面展示问题」发送新指示',
    '已推送任务「修复 #147 桌面端消息与任务界面展示问题」的分支 fix-147',
    '任务「修复 #147 桌面端消息与任务界面展示问题」可能异常：长时间无进展',
    '你拒绝了：推送分支。什么都没做。',
    '推送分支没有成功：权限不足',
    '推送分支没有执行：当时没人确认，卡片已过期。',
    '推送分支没有执行：卡片已失效。',
  ]) {
    assert.equal(
      taskResultNoticeTask(makeNotice(operational, 't-stop'), tasks),
      undefined,
      `should ignore operational notice: ${operational}`,
    );
  }

  // Active tasks never return a result card.
  assert.equal(
    taskResultNoticeTask(makeNotice('任务「修复 #147」已停止', 't-run'), tasks),
    undefined,
  );
});

test('taskResultSummary/Error/StoppedNote/canContinueTaskResult keep stopped tasks calm and non-redundant', () => {
  // Bare stopped task: never shows red error, omits redundant "任务被停止了".
  assert.equal(taskResultError({ status: 'stopped', error: '任务被停止了' }), undefined);
  assert.equal(taskResultStoppedNote({ status: 'stopped', error: '任务被停止了' }), undefined);
  assert.equal(taskResultSummary({ status: 'stopped', summary: '任务被停止了' }), '');

  // Stopped task with partial summary or custom note keeps them cleanly without red error.
  assert.equal(
    taskResultSummary({ status: 'stopped', summary: '第一轮已完成重构' }),
    '第一轮已完成重构',
  );
  assert.equal(taskResultError({ status: 'stopped', error: '用户手动中止' }), undefined);
  assert.equal(taskResultStoppedNote({ status: 'stopped', error: '用户手动中止' }), '用户手动中止');

  // Failed task still surfaces its error as red error text.
  assert.equal(
    taskResultError({ status: 'failed', error: '执行器意外中断了' }),
    '执行器意外中断了',
  );
  assert.equal(taskResultStoppedNote({ status: 'failed', error: '执行器意外中断了' }), undefined);

  // Follow-up eligibility checks workspaceState and canRunAgain.
  assert.equal(canContinueTaskResult({ workspaceState: 'active', canRunAgain: true }), true);
  assert.equal(canContinueTaskResult({ workspaceState: 'cleaned', canRunAgain: true }), false);
  assert.equal(canContinueTaskResult({ workspaceState: 'active', canRunAgain: false }), false);
  assert.equal(canContinueTaskResult({}), true);
});

test('concisePreview distills long replies and Markdown reports into headline + optional detail', () => {
  assert.equal(concisePreview(undefined), undefined);
  assert.equal(concisePreview('   \n  '), undefined);

  // Short single-line reply stays a single headline with no redundant detail.
  assert.deepEqual(concisePreview('先用 sqlite-vec，涨到几十万条再换 LanceDB。'), {
    headline: '先用 sqlite-vec，涨到几十万条再换 LanceDB',
  });

  // Long single-paragraph Chinese reply splits at first sentence so Today stays uncluttered.
  const longReply =
    '这条我看是对的，可以放心批。理由是它和任务对得上，而且只读：它在任务工作区里对 packages/strings/src/zh-CN.ts 做字符串搜索。';
  assert.deepEqual(concisePreview(longReply), {
    headline: '这条我看是对的，可以放心批',
    detail:
      '理由是它和任务对得上，而且只读：它在任务工作区里对 packages/strings/src/zh-CN.ts 做字符串搜索',
  });

  // Multi-line Markdown report keeps the first line as headline and ignores following headings/tables.
  const report = [
    '榜单没有新面孔，diagram-design 一天升了 5 位',
    '',
    '## 和昨天比，名次变了的',
    '',
    '| 项目 | 名次 |',
    '| --- | --- |',
  ].join('\n');
  assert.deepEqual(concisePreview(report), {
    headline: '榜单没有新面孔，diagram-design 一天升了 5 位',
  });

  // Multi-paragraph text uses line 1 as headline and line 2 as detail.
  assert.deepEqual(concisePreview('已经检查完 3 个 PR\n其中 #142 缺一个单测。'), {
    headline: '已经检查完 3 个 PR',
    detail: '其中 #142 缺一个单测',
  });
});

test('since-left cutoffs and read helpers prevent already-seen items from reappearing', () => {
  assert.equal(effectiveSinceLeftCutoff('chat', undefined), undefined);
  assert.equal(effectiveSinceLeftCutoff('chat', { today: 100, chat: 250 }), 250);
  assert.equal(effectiveSinceLeftCutoff('chat', { today: 300, chat: 250 }), 300);
  assert.equal(effectiveSinceLeftCutoff('routine', { today: 100, routines: 400 }), 400);

  assert.equal(isAfterSinceLeftCutoff('2026-12-03T06:22:00Z', undefined), true);
  assert.equal(
    isAfterSinceLeftCutoff('2026-12-03T06:22:00Z', Date.parse('2026-12-03T06:22:00Z')),
    false,
  );
  assert.equal(
    isAfterSinceLeftCutoff('2026-12-03T06:22:01Z', Date.parse('2026-12-03T06:22:00Z')),
    true,
  );

  // Daemon-tracked read state (lastRunId present without hasUnreadRun=true) marks done routines read.
  assert.equal(
    isRoutineAlreadyRead({
      id: 'r1',
      lastStatus: 'done',
      lastRunAt: '2026-12-03T08:00:00Z',
      lastRunId: 'run-1',
    }),
    true,
  );
  assert.equal(
    isRoutineAlreadyRead({
      id: 'r1',
      lastStatus: 'done',
      lastRunAt: '2026-12-03T08:00:00Z',
      lastRunId: 'run-1',
      hasUnreadRun: true,
    }),
    false,
  );
  assert.equal(
    isRoutineAlreadyRead(
      { id: 'r1', lastStatus: 'done', lastRunAt: '2026-12-03T08:00:00Z' },
      { r1: '2026-12-03T08:00:00Z' },
    ),
    true,
  );
  // Failed routines are not treated as already read via readMap alone.
  assert.equal(
    isRoutineAlreadyRead({
      id: 'r1',
      lastStatus: 'failed',
      lastRunAt: '2026-12-03T08:00:00Z',
      lastRunId: 'run-1',
    }),
    false,
  );

  assert.equal(
    latestCompletedAssistantReplyMs([
      { id: 1, at: '2026-12-03T06:00:00Z', role: 'user', text: 'hi' },
      { id: 2, at: '2026-12-03T06:01:00Z', role: 'assistant', text: 'hello' },
      { id: 3, at: '2026-12-03T06:05:00Z', role: 'assistant', text: 'brief', routineId: 'r1' },
    ]),
    Date.parse('2026-12-03T06:01:00Z'),
  );
  assert.equal(
    latestRoutineRunMs([
      {
        id: 'r1',
        title: 'A',
        kind: 'check',
        schedule: { type: 'daily', time: '08:00', weekdays: false },
        when: '每天 08:00',
        text: 'a',
        enabled: true,
        confirmed: true,
        lastRunAt: '2026-12-03T08:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
      },
      {
        id: 'r2',
        title: 'B',
        kind: 'check',
        schedule: { type: 'daily', time: '09:00', weekdays: false },
        when: '每天 09:00',
        text: 'b',
        enabled: true,
        confirmed: true,
        lastRunAt: '2026-12-03T09:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
      },
    ]),
    Date.parse('2026-12-03T09:00:00Z'),
  );
});

test('groupConversation merges multi-segment assistant turns into one entry with ordered segments (#147)', () => {
  const at = '2026-12-03T10:00:00.000Z';
  const a1: ChatActivity = { tool: 'list_tasks', label: '查看了任务列表', status: 'done' };
  const a2: ChatActivity = { tool: 'read_task', label: '读取了任务详情', status: 'done' };
  const messages: ChatMessage[] = [
    { id: 1, at, role: 'user', text: '帮我排查一下三个问题' },
    { id: 2, at, role: 'assistant', text: '第一段：我先查看任务列表。', activity: [a1] },
    { id: 3, at, role: 'assistant', text: '第二段：再读一下具体任务记录。', activity: [a2] },
    { id: 4, at, role: 'assistant', text: '第三段：已经确认根因并整理好结论。' },
  ];

  const grouped = groupConversation(messages, false);
  assert.equal(grouped.entries.length, 2);
  const reply = grouped.entries[1];
  assert.equal(reply?.kind, 'assistant');
  if (reply?.kind === 'assistant') {
    assert.equal(reply.id, 4);
    assert.deepEqual(reply.messageIds, [2, 3, 4]);
    assert.equal(reply.segments.length, 3);
    assert.equal(reply.segments[0]?.text, '第一段：我先查看任务列表。');
    assert.deepEqual(reply.segments[0]?.activity, [a1]);
    assert.equal(reply.segments[1]?.text, '第二段：再读一下具体任务记录。');
    assert.deepEqual(reply.segments[1]?.activity, [a2]);
    assert.equal(reply.segments[2]?.text, '第三段：已经确认根因并整理好结论。');
    assert.deepEqual(reply.segments[2]?.activity, []);
    assert.equal(
      reply.text,
      '第一段：我先查看任务列表。\n\n第二段：再读一下具体任务记录。\n\n第三段：已经确认根因并整理好结论。',
    );
  }

  // Trailing pure-activity turn after an already-flushed text segment lifts into livePrefixActivity while replying.
  const midStream = groupConversation(
    [messages[0]!, messages[1]!, { id: 5, at, role: 'assistant', text: '', activity: [a2] }],
    true,
  );
  assert.equal(midStream.entries.length, 2);
  assert.deepEqual(midStream.livePrefixActivity, [a2]);
});

test('resolveTaskResultCards deduplicates by stable (taskId, resultId) and preserves multi-turn results (#147)', () => {
  const singleTask: Task = {
    id: 't-single',
    title: '修复构建',
    goal: '修复构建',
    status: 'done',
    runtime: 'codex',
    summary: '已修复。',
    turnCount: 1,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:05:00.000Z',
  };
  const multiTask: Task = {
    id: 't-multi',
    title: '多次复测',
    goal: '跑测试',
    status: 'done',
    runtime: 'codex',
    summary: '全部测试通过',
    turnCount: 2,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:20:00.000Z',
  };

  // 1. Single-turn task with duplicate ended event + backfill notice (even with different text) -> 1 card.
  const singleEntries = groupConversation([
    {
      id: 10,
      role: 'notice',
      text: '任务已完成',
      taskIds: ['t-single'],
      at: '2026-12-03T10:05:00.000Z',
    },
    {
      id: 11,
      role: 'notice',
      text: '任务「修复构建」已完成：已修复。',
      taskIds: ['t-single'],
      at: '2026-12-03T10:05:01.000Z',
    },
  ]).entries;
  const singleRes = resolveTaskResultCards(singleEntries, [singleTask]);
  assert.equal(singleRes.cardsByMessageId.size, 1);
  assert.equal(singleRes.cardsByMessageId.get(11)?.resultKey, taskResultKey('t-single', 'turn:1'));
  assert.deepEqual([...singleRes.duplicateMessageIds], [10]);

  // 2. Multi-turn task with 2 distinct completions -> keeps ONLY the latest result card.
  const multiEntries = groupConversation([
    {
      id: 20,
      role: 'notice',
      text: '任务「多次复测」已完成：全部测试通过',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:05:00.000Z',
    },
    {
      id: 25,
      role: 'notice',
      text: '任务「多次复测」已完成：全部测试通过',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:20:00.000Z',
    },
  ]).entries;
  const multiRes = resolveTaskResultCards(multiEntries, [multiTask]);
  assert.equal(multiRes.cardsByMessageId.size, 1);
  assert.equal(multiRes.cardsByMessageId.get(25)?.resultKey, taskResultKey('t-multi', 'turn:2'));
  assert.deepEqual([...multiRes.duplicateMessageIds], [20]);

  // 3. Multi-turn task with duplicate notice for Turn 1 + real Turn 2 -> collapses to only the latest card.
  const multiDupEntries = groupConversation([
    {
      id: 30,
      role: 'notice',
      text: '任务「多次复测」已完成：第一轮',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:05:00.000Z',
    },
    {
      id: 31,
      role: 'notice',
      text: '任务「多次复测」已完成：第一轮',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:05:01.000Z',
    },
    {
      id: 35,
      role: 'notice',
      text: '任务「多次复测」已完成：第二轮',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:20:00.000Z',
    },
  ]).entries;
  const multiDupRes = resolveTaskResultCards(multiDupEntries, [multiTask]);
  assert.equal(multiDupRes.cardsByMessageId.size, 1);
  assert.equal(multiDupRes.cardsByMessageId.get(35)?.resultKey, taskResultKey('t-multi', 'turn:2'));
  assert.deepEqual([...multiDupRes.duplicateMessageIds], [30, 31]);

  // 4. Explicit resultId keeps the latest result card for the task and preserves its explicit resultId.
  const explicitEntries = groupConversation([
    {
      id: 40,
      role: 'notice',
      text: '任务「多次复测」已完成：A',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:05:00.000Z',
      resultId: 'res-a',
    } as ChatMessage,
    {
      id: 41,
      role: 'notice',
      text: '任务「多次复测」已完成：A（回填）',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:05:02.000Z',
      resultId: 'res-a',
    } as ChatMessage,
    {
      id: 42,
      role: 'notice',
      text: '任务「多次复测」已完成：A',
      taskIds: ['t-multi'],
      at: '2026-12-03T10:05:03.000Z',
      resultId: 'res-b',
    } as ChatMessage,
  ]).entries;
  const explicitRes = resolveTaskResultCards(explicitEntries, [multiTask]);
  assert.equal(explicitRes.cardsByMessageId.size, 1);
  assert.equal(explicitRes.cardsByMessageId.get(42)?.resultKey, taskResultKey('t-multi', 'res-b'));
  assert.deepEqual([...explicitRes.duplicateMessageIds], [40, 41]);

  // 5. dedupeMessages collapses overlapping message ids across history/SSE/reconnect.
  const deduped = dedupeMessages([
    { id: 10, role: 'notice', text: 'old', at: '2026-12-03T10:05:00.000Z' },
    { id: 12, role: 'assistant', text: 'hi', at: '2026-12-03T10:06:00.000Z' },
    { id: 10, role: 'notice', text: 'replayed', at: '2026-12-03T10:05:00.000Z' },
  ]);
  assert.deepEqual(
    deduped.map((m) => [m.id, m.text]),
    [
      [10, 'replayed'],
      [12, 'hi'],
    ],
  );
});

test('task detail progress, plan, and read sources fold only when lists grow long', () => {
  // Progress steps: <= 5 total never fold; 6+ fold earlier tool steps while keeping trailing items visible.
  assert.deepEqual(selectTaskProgressWindow(5, 0), { hiddenCount: 0, foldable: false });
  assert.deepEqual(selectTaskProgressWindow(4, 1), { hiddenCount: 0, foldable: false });
  assert.deepEqual(selectTaskProgressWindow(6, 0), { hiddenCount: 2, foldable: true });
  assert.deepEqual(selectTaskProgressWindow(5, 1), { hiddenCount: 2, foldable: true });
  assert.deepEqual(selectTaskProgressWindow(20, 1), { hiddenCount: 17, foldable: true });

  // Structured plan: <= 5 never fold; > 5 anchors around current / first planned / tail.
  assert.equal(
    selectTaskPlanWindow([
      { status: 'done' },
      { status: 'done' },
      { status: 'current' },
      { status: 'planned' },
      { status: 'planned' },
    ]).foldable,
    false,
  );
  assert.deepEqual(
    selectTaskPlanWindow([
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'current' },
      { status: 'planned' },
      { status: 'planned' },
      { status: 'planned' },
      { status: 'planned' },
    ]),
    { start: 2, end: 6, hiddenBefore: 2, hiddenAfter: 2, foldable: true },
  );
  assert.deepEqual(
    selectTaskPlanWindow([
      { status: 'current' },
      { status: 'planned' },
      { status: 'planned' },
      { status: 'planned' },
      { status: 'planned' },
      { status: 'planned' },
    ]),
    { start: 0, end: 4, hiddenBefore: 0, hiddenAfter: 2, foldable: true },
  );
  assert.deepEqual(
    selectTaskPlanWindow([
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'current' },
    ]),
    { start: 3, end: 7, hiddenBefore: 3, hiddenAfter: 0, foldable: true },
  );
  assert.deepEqual(
    selectTaskPlanWindow([
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
      { status: 'done' },
    ]),
    { start: 2, end: 6, hiddenBefore: 2, hiddenAfter: 0, foldable: true },
  );

  // Read sources: <= 4 never fold; 5+ fold to 3 visible rows.
  assert.deepEqual(selectTaskSourcesWindow(3), {
    visibleCount: 3,
    hiddenCount: 0,
    foldable: false,
  });
  assert.deepEqual(selectTaskSourcesWindow(4), {
    visibleCount: 4,
    hiddenCount: 0,
    foldable: false,
  });
  assert.deepEqual(selectTaskSourcesWindow(5), { visibleCount: 3, hiddenCount: 2, foldable: true });
  assert.deepEqual(selectTaskSourcesWindow(18), {
    visibleCount: 3,
    hiddenCount: 15,
    foldable: true,
  });
});

test('safeSourceExternalUrl and previewableSourceFilePath gate external links and workspace previews safely', () => {
  assert.equal(
    safeSourceExternalUrl('https://docs.trychroma.com/getting-started?v=1#top'),
    'https://docs.trychroma.com/getting-started?v=1#top',
  );
  assert.equal(safeSourceExternalUrl('http://localhost:8080/docs'), 'http://localhost:8080/docs');
  assert.equal(safeSourceExternalUrl('javascript:alert(1)'), undefined);
  assert.equal(safeSourceExternalUrl('file:///etc/passwd'), undefined);
  assert.equal(safeSourceExternalUrl('https://user:secret@example.com/private'), undefined);
  assert.equal(safeSourceExternalUrl('docs.trychroma.com'), undefined);

  // External URLs take precedence over workspace preview.
  assert.equal(
    previewableSourceFilePath(
      {
        ref: 'github.com/asg017/sqlite-vec',
        url: 'https://github.com/asg017/sqlite-vec',
        kind: 'readme',
      },
      { canPreviewWorkspace: true, hasRepository: true },
    ),
    undefined,
  );
  // Bare web host refs without URL are not workspace files.
  assert.equal(
    previewableSourceFilePath(
      { ref: 'github.com/asg017/sqlite-vec', kind: 'readme' },
      { canPreviewWorkspace: true, hasRepository: true },
    ),
    undefined,
  );
  // Mount paths, absolute paths, and traversal paths are never previewed via /tasks/:id/file.
  assert.equal(
    previewableSourceFilePath(
      { ref: '@mount/docs/guide.md', kind: 'file' },
      { canPreviewWorkspace: true, hasRepository: false, workspaceFiles: [] },
    ),
    undefined,
  );
  assert.equal(
    previewableSourceFilePath(
      { ref: '../secret.txt', kind: 'file' },
      { canPreviewWorkspace: true, hasRepository: true },
    ),
    undefined,
  );
  // Standalone tasks match exact workspace files; cleaned workspaces disallow preview.
  assert.equal(
    previewableSourceFilePath(
      { ref: 'report.md', kind: 'file' },
      {
        canPreviewWorkspace: true,
        hasRepository: false,
        workspaceFiles: [{ path: 'report.md' }],
      },
    ),
    'report.md',
  );
  assert.equal(
    previewableSourceFilePath(
      { ref: 'missing.md', kind: 'file' },
      {
        canPreviewWorkspace: true,
        hasRepository: false,
        workspaceFiles: [{ path: 'report.md' }],
      },
    ),
    undefined,
  );
  assert.equal(
    previewableSourceFilePath(
      { ref: 'README.md', kind: 'readme' },
      { canPreviewWorkspace: true, hasRepository: true },
    ),
    'README.md',
  );
  assert.equal(
    previewableSourceFilePath(
      { ref: 'README.md', kind: 'readme' },
      { canPreviewWorkspace: false, hasRepository: true },
    ),
    undefined,
  );
});

test('approvalPreviewMeta keeps short text inline and collapses long multi-line or long single-line text', () => {
  const short = approvalPreviewMeta('已修复，辛苦复核。');
  assert.equal(short.collapsible, false);
  assert.equal(short.compact, '已修复，辛苦复核。');
  assert.equal(short.lineCount, 1);

  const manyLines = Array.from({ length: 9 }, (_, i) => `第 ${i + 1} 行说明`).join('\n');
  const collapsed = approvalPreviewMeta(manyLines);
  assert.equal(collapsed.collapsible, true);
  assert.equal(collapsed.lineCount, 9);
  assert.equal(collapsed.text, manyLines);
  assert.ok(collapsed.compact.endsWith('…'));
  assert.equal(collapsed.compact.includes('第 6 行说明'), false);

  const longSingle = '长'.repeat(300);
  const charCollapsed = approvalPreviewMeta(longSingle);
  assert.equal(charCollapsed.collapsible, true);
  assert.equal(charCollapsed.lineCount, 1);
  assert.ok(Array.from(charCollapsed.compact).length <= 241);
  assert.ok(charCollapsed.compact.endsWith('…'));
});

test('defaultTaskPrDraft normalizes title newlines and falls back from summary to goal', () => {
  assert.deepEqual(
    defaultTaskPrDraft({ title: '第一行\n第二行', summary: '完成总结', goal: '原始目标' }),
    { title: '第一行 第二行', body: '完成总结' },
  );
  assert.deepEqual(defaultTaskPrDraft({ title: '只有目标', summary: '   ', goal: '原始目标' }), {
    title: '只有目标',
    body: '原始目标',
  });
});

test('resolveConversationTaskCards prevents duplicate cards across handoff proposals, operational notices, and task results', () => {
  const runningTask: Task = {
    id: 't-handoff',
    title: '修正放行步数统计并给移动端加图片附件',
    goal: '修正放行步数统计',
    status: 'running',
    runtime: 'agy',
    currentStep: '读取 · packages/strings/src/zh-CN.ts',
    createdAt: '2026-12-03T12:06:00.000Z',
    updatedAt: '2026-12-03T12:06:20.000Z',
  };
  const stoppedTask: Task = {
    id: 't-stopped',
    title: '旧版无提案任务',
    goal: '检查构建',
    status: 'stopped',
    runtime: 'codex',
    createdAt: '2026-12-03T11:00:00.000Z',
    updatedAt: '2026-12-03T11:05:00.000Z',
  };
  const inlineTask: Task = {
    id: 't-inline',
    title: '统计 CSV 行数',
    goal: '统计行数',
    status: 'done',
    runtime: 'builtin',
    summary: '共 42 行',
    createdAt: '2026-12-03T11:30:00.000Z',
    updatedAt: '2026-12-03T11:30:05.000Z',
  };
  const watchdogTask: Task = {
    id: 't-stuck',
    title: '长耗时分析',
    goal: '分析日志',
    status: 'running',
    runtime: 'codex',
    createdAt: '2026-12-03T11:40:00.000Z',
    updatedAt: '2026-12-03T11:55:00.000Z',
  };

  const waitingProposal: TaskProposal = {
    approvalId: 'apr-handoff',
    title: runningTask.title,
    runtime: 'agy',
    where: 'ginkolic/quokka',
    summary: '修正放行步数统计',
    goal: runningTask.goal,
    willAsk: ['推送分支'],
    state: 'waiting',
  };
  const startedProposal: TaskProposal = {
    ...waitingProposal,
    state: 'started',
    taskId: runningTask.id,
    settledAt: '2026-12-03T12:06:00.000Z',
  };
  const skippedProposal: TaskProposal = {
    approvalId: 'apr-skip',
    title: '先不做的重构',
    runtime: 'codex',
    where: 'ginkolic/quokka',
    summary: '重构',
    goal: '重构',
    willAsk: [],
    state: 'skipped',
    settledAt: '2026-12-03T12:00:00.000Z',
  };
  const settledApproval: Approval = {
    id: 'apr-handoff',
    taskId: 'assistant',
    runtime: 'assistant',
    effect: 'local-write',
    what: `开始任务「${runningTask.title}」`,
    where: 'ginkolic/quokka',
    preview: runningTask.goal,
    reversible: true,
    confirmFloor: false,
    why: '执行器会在工作区改代码',
    answers: ['once', 'revise', 'deny'],
    state: 'approved',
    createdAt: '2026-12-03T12:05:00.000Z',
    proposal: startedProposal,
  };

  const messages: ChatMessage[] = [
    // 1. Live SSE settled handoff proposal (persisted msg still has waiting, settled map has started+taskId)
    {
      id: 10,
      at: '2026-12-03T12:05:00.000Z',
      role: 'assistant',
      text: '卡片已经出来了。',
      proposals: [waitingProposal],
    },
    {
      id: 11,
      at: '2026-12-03T12:06:00.000Z',
      role: 'notice',
      text: `已开始任务「${runningTask.title}」`,
      taskIds: [runningTask.id],
    },
    // 2. Skipped proposal + redundant skipped notice
    {
      id: 12,
      at: '2026-12-03T12:00:00.000Z',
      role: 'assistant',
      text: '已提出重构方案。',
      proposals: [skippedProposal],
    },
    {
      id: 13,
      at: '2026-12-03T12:00:10.000Z',
      role: 'notice',
      text: '没开任务：「先不做的重构」。你选了先不用，不再追问。',
    },
    // 3. Legacy task (no proposal) with started + stopped operational notices + ended TaskResultCard
    {
      id: 20,
      at: '2026-12-03T11:00:00.000Z',
      role: 'notice',
      text: '已开始任务「旧版无提案任务」',
      taskIds: [stoppedTask.id],
    },
    {
      id: 21,
      at: '2026-12-03T11:04:50.000Z',
      role: 'notice',
      text: '已停止任务「旧版无提案任务」',
      taskIds: [stoppedTask.id],
    },
    {
      id: 22,
      at: '2026-12-03T11:05:00.000Z',
      role: 'notice',
      text: '任务「旧版无提案任务」已停止',
      taskIds: [stoppedTask.id],
    },
    // 4. Inline readonly-compute task (no proposal, no TaskResultCard -> keeps its 1 link card)
    {
      id: 30,
      at: '2026-12-03T11:30:05.000Z',
      role: 'assistant',
      text: '已经算好了，共 42 行。',
      taskIds: [inlineTask.id],
    },
    // 5. Active watchdog alert for a running task (keeps direct jump link card while active)
    {
      id: 40,
      at: '2026-12-03T11:55:00.000Z',
      role: 'notice',
      text: '任务「长耗时分析」可能异常：超过 10 分钟无进展',
      taskIds: [watchdogTask.id],
    },
  ];

  const grouped = groupConversation(messages, false);
  const resolved = resolveConversationTaskCards({
    entries: grouped.entries,
    messages,
    tasks: [runningTask, stoppedTask, inlineTask, watchdogTask],
    approvals: {},
    settled: { [settledApproval.id]: settledApproval },
  });

  // Redundant started & skipped proposal notices are omitted completely.
  assert.equal(resolved.omittedMessageIds.has(11), true);
  assert.equal(resolved.omittedMessageIds.has(13), true);

  // Legacy operational notices stay as quiet text (not omitted), but render NO duplicate task card
  // because msg 22 renders the TaskResultCard.
  assert.equal(resolved.omittedMessageIds.has(20), false);
  assert.equal(resolved.omittedMessageIds.has(21), false);
  assert.equal(resolved.taskLinkIdsByEntryId.has(20), false);
  assert.equal(resolved.taskLinkIdsByEntryId.has(21), false);
  assert.equal(resolved.cardsByMessageId.get(22)?.task.id, stoppedTask.id);

  // Inline readonly-compute task keeps its single link card.
  assert.deepEqual(resolved.taskLinkIdsByEntryId.get(30), [inlineTask.id]);

  // Active watchdog alert keeps its link card while active.
  assert.deepEqual(resolved.taskLinkIdsByEntryId.get(40), [watchdogTask.id]);

  // Streaming live prefix task ids filter out tasks already represented by handoff or result cards.
  assert.deepEqual(resolved.filterLiveTaskIds([runningTask.id, stoppedTask.id, inlineTask.id]), [
    inlineTask.id,
  ]);

  // resultCardTaskIds exposes ended tasks represented by a TaskResultCard (not running/inline).
  assert.equal(resolved.resultCardTaskIds.has(stoppedTask.id), true);
  assert.equal(resolved.resultCardTaskIds.has(runningTask.id), false);
  assert.equal(resolved.resultCardTaskIds.has(inlineTask.id), false);
});

test('formatTaskStartedAt formats local clock start time and handles missing/invalid stamps', () => {
  const iso = new Date(2026, 11, 4, 2, 25).toISOString();
  assert.equal(formatTaskStartedAt(iso), t('task.startedAt', { time: '02:25' }));
  assert.equal(formatTaskStartedAt(undefined), undefined);
  assert.equal(formatTaskStartedAt(''), undefined);
  assert.equal(formatTaskStartedAt('not-a-date'), undefined);
});

test('resolveComposerAction switches single send/stop button across idle, replying, draft, and optimistic stop', () => {
  // Idle + empty: paper plane send button, disabled.
  assert.deepEqual(
    resolveComposerAction({ replying: false, stopRequested: false, hasContent: false }),
    { mode: 'send', icon: 'plane', label: t('assistant.send'), disabled: true },
  );

  // Idle + content: paper plane send button, enabled.
  assert.deepEqual(
    resolveComposerAction({ replying: false, stopRequested: false, hasContent: true }),
    { mode: 'send', icon: 'plane', label: t('assistant.send'), disabled: false },
  );

  // Generating + empty: solid square stop button, enabled.
  assert.deepEqual(
    resolveComposerAction({ replying: true, stopRequested: false, hasContent: false }),
    { mode: 'stop', icon: 'square', label: t('assistant.stopGenerate'), disabled: false },
  );
  // Generating + typed draft: paper plane send button, enabled so the user can queue a follow-up.
  assert.deepEqual(
    resolveComposerAction({ replying: true, stopRequested: false, hasContent: true }),
    { mode: 'send', icon: 'plane', label: t('assistant.send'), disabled: false },
  );

  // Optimistic stop click (before server settles): immediately reverts to send mode.
  assert.deepEqual(
    resolveComposerAction({ replying: true, stopRequested: true, hasContent: false }),
    { mode: 'send', icon: 'plane', label: t('assistant.send'), disabled: true },
  );
  assert.deepEqual(
    resolveComposerAction({ replying: true, stopRequested: true, hasContent: true }),
    { mode: 'send', icon: 'plane', label: t('assistant.send'), disabled: false },
  );
});

test('requestStopReply reports success, failure, and timeout with AbortSignal', async () => {
  const ok = await requestStopReply(async () => ({ ok: true }));
  assert.deepEqual(ok, { ok: true });

  const netErr = await requestStopReply(async () => ({ ok: false, status: 0 }));
  assert.deepEqual(netErr, {
    ok: false,
    reason: 'failed',
    message: t('assistant.stopFailed'),
  });

  const apiErr = await requestStopReply(async () => ({
    ok: false,
    status: 500,
    message: '后端忙',
  }));
  assert.deepEqual(apiErr, { ok: false, reason: 'failed', message: '后端忙' });

  let aborted = false;
  const timedOut = await requestStopReply(
    ({ signal }) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          resolve({ ok: false, status: 0 });
        });
      }),
    20,
  );
  assert.equal(aborted, true);
  assert.deepEqual(timedOut, {
    ok: false,
    reason: 'timeout',
    message: t('assistant.stopTimeout'),
  });
});

test('resolveConversationActivities omits both routine and failed tool steps for settled replies', () => {
  const waitingDetail = t('assistant.activity.waitingDetail');
  const waitingApproval: Approval = {
    id: 'apr-push-1',
    taskId: 'assistant',
    runtime: 'assistant',
    effect: 'external-write',
    what: '推送分支',
    where: 'owner/repo',
    preview: 'git push',
    reversible: false,
    confirmFloor: true,
    why: '公开发布',
    answers: ['once', 'deny'],
    state: 'waiting',
    createdAt: '2026-12-03T12:00:00Z',
  };
  const proposal: TaskProposal = {
    approvalId: 'apr-task-1',
    title: '修复对话卡片',
    runtime: 'agy',
    where: 'owner/repo',
    summary: '统一对话任务卡片',
    goal: '统一对话任务卡片',
    willAsk: ['推送分支'],
    state: 'started',
    taskId: 't-1',
  };

  // Routine completed, waiting, or running steps are omitted from settled conversation entries.
  const settledRoutine = resolveConversationActivities(
    [
      { tool: 'read_task', label: '读取了任务「旧任务」', status: 'done' },
      {
        tool: 'start_task',
        label: '请求开始任务「修复对话卡片」',
        status: 'waiting',
        approvalId: 'apr-task-1',
        detail: waitingDetail,
      },
      {
        tool: 'push_task',
        label: '请求推送任务「修复对话卡片」的分支',
        status: 'waiting',
        approvalId: waitingApproval.id,
        detail: waitingDetail,
      },
    ],
    {
      proposals: [proposal],
      taskIds: ['t-1'],
      approvals: { [waitingApproval.id]: waitingApproval },
    },
  );
  assert.deepEqual(settledRoutine, []);

  // Failed tool steps are also omitted so transient errors do not clutter settled replies.
  const mixed = resolveConversationActivities(
    [
      { tool: 'list_tasks', label: '查看了任务列表', status: 'done' },
      {
        tool: 'start_task',
        label: '请求开始任务「失败任务」',
        status: 'failed',
        detail: 'no repo',
      },
    ],
    { taskIds: ['t-other'], approvals: {} },
  );
  assert.deepEqual(mixed, []);
});

test('resolveLiveReplyPhase maps active tool execution to calm tool-agnostic phases', () => {
  const idle = resolveLiveReplyPhase(undefined);
  assert.equal(idle.kind, 'thinking');
  assert.equal(idle.label, t('assistant.livePhase.thinking'));
  assert.equal(idle.hasRunningTool, false);
  assert.equal(idle.startedAt, undefined);

  const onlyDone = resolveLiveReplyPhase([
    { tool: 'list_tasks', label: '查看了任务列表', status: 'done' },
  ]);
  assert.equal(onlyDone.kind, 'thinking');
  assert.equal(onlyDone.hasRunningTool, false);

  const searching = resolveLiveReplyPhase([
    { tool: 'list_tasks', label: '查看了任务列表', status: 'done' },
    {
      tool: 'web_search',
      label: '正在搜索资料',
      status: 'running',
      startedAt: '2026-12-03T12:00:05Z',
    },
  ]);
  assert.equal(searching.kind, 'searching');
  assert.equal(searching.label, t('assistant.livePhase.searching'));
  assert.equal(searching.hasRunningTool, true);
  assert.equal(searching.startedAt, '2026-12-03T12:00:05Z');

  const githubLookup = resolveLiveReplyPhase([
    { tool: 'github_get_issue', label: '正在查看 issue', status: 'running' },
  ]);
  assert.equal(githubLookup.kind, 'searching');

  const computing = resolveLiveReplyPhase([
    { tool: 'start_task', label: '正在运行计算任务', status: 'running' },
  ]);
  assert.equal(computing.kind, 'computing');
  assert.equal(computing.label, t('assistant.livePhase.computing'));
  assert.equal(computing.hasRunningTool, true);

  const working = resolveLiveReplyPhase([
    { tool: 'create_routine', label: '正在创建定时任务', status: 'running' },
  ]);
  assert.equal(working.kind, 'working');
  assert.equal(working.label, t('assistant.livePhase.working'));
  assert.equal(working.hasRunningTool, true);
});

test('taskTurnView scopes per-turn steps and task detail helpers handle watchdog, mandate, and file folding', () => {
  const task: Task = {
    id: 't-detail-vm',
    title: '多轮重构',
    goal: '第一轮目标',
    status: 'done',
    runtime: 'codex',
    turnCount: 2,
    createdAt: '2026-12-03T10:00:00Z',
    updatedAt: '2026-12-03T10:10:00Z',
  };
  const turns: TaskTurn[] = [
    {
      num: 1,
      at: '2026-12-03T10:00:00Z',
      finishedAt: '2026-12-03T10:04:00Z',
      prompt: '第一轮目标',
      reply: '第一轮完成',
    },
    {
      num: 2,
      at: '2026-12-03T10:06:00Z',
      finishedAt: '2026-12-03T10:10:00Z',
      prompt: '第二轮补充',
      reply: '第二轮完成',
    },
  ];
  const steps: TaskStep[] = [
    {
      id: 1,
      taskId: task.id,
      at: '2026-12-03T10:01:00Z',
      kind: 'tool',
      title: '遗留无轮次步骤',
      status: 'done',
    },
    {
      id: 2,
      taskId: task.id,
      at: '2026-12-03T10:02:00Z',
      kind: 'tool',
      title: '第一轮步骤',
      status: 'done',
      turn: 1,
    },
    {
      id: 3,
      taskId: task.id,
      at: '2026-12-03T10:07:00Z',
      kind: 'tool',
      title: '第二轮步骤',
      status: 'done',
      turn: 2,
    },
  ];

  const view = taskTurnView(task, turns, steps);
  assert.equal(view.turnEntries.length, 2);
  assert.deepEqual(
    view.turnEntries[0]?.toolSteps.map((s) => s.id),
    [1, 2],
  );
  assert.deepEqual(
    view.turnEntries[1]?.toolSteps.map((s) => s.id),
    [3],
  );
  assert.equal(view.turnEntries[0]?.isLatest, false);
  assert.equal(view.turnEntries[1]?.isLatest, true);

  // Watchdog alert only surfaces for active running/queued tasks.
  const watchdogItem: NeedsYouItem = {
    id: 'watchdog:t-detail-vm',
    kind: 'event',
    title: '任务长时间没有进展',
    why: '已超过 10 分钟没有新进展',
    createdAt: '2026-12-03T10:20:00Z',
    taskId: task.id,
    source: 'watchdog',
  };
  assert.equal(selectTaskWatchdogAlert(task, [watchdogItem]), undefined);
  assert.equal(
    selectTaskWatchdogAlert({ id: task.id, status: 'running' }, [watchdogItem])?.id,
    watchdogItem.id,
  );
  assert.equal(
    selectTaskWatchdogAlert({ id: task.id, status: 'waiting' }, [watchdogItem])?.id,
    watchdogItem.id,
  );
  assert.equal(
    selectTaskWatchdogAlert(
      {
        id: task.id,
        status: 'waiting',
        closure: {
          stage: 'pending-next',
          headline: 'h',
          nextActions: [],
          updatedAt: '2026-12-03T10:20:00Z',
        },
      },
      [watchdogItem],
    ),
    undefined,
  );

  // Repository vs standalone boundary messages.
  assert.equal(taskBoundaryMessage({ repository: 'acme/web' }), t('task.p4.boundaryRepo'));
  assert.equal(taskBoundaryMessage({}), t('task.p4.boundaryStandalone'));

  // Workspace file folding (>5 files folds to 4 visible).
  assert.deepEqual(selectWorkspaceFilesWindow(5), {
    visibleCount: 5,
    hiddenCount: 0,
    foldable: false,
  });
  assert.deepEqual(selectWorkspaceFilesWindow(7), {
    visibleCount: 4,
    hiddenCount: 3,
    foldable: true,
  });

  // Shared selectVisibleTaskSteps folds long active runs and collapses ended runs.
  const collapsed = selectVisibleTaskSteps({
    toolSteps: steps,
    running: false,
    defaultCollapsed: true,
    expandedAll: false,
  });
  assert.equal(collapsed.totalCount, 3);
  assert.equal(collapsed.visibleSteps.length, 0);
  assert.equal(collapsed.hiddenCount, 3);
});

test('classifyTaskFilePreview separates markdown, image, text and binary files', () => {
  assert.equal(classifyTaskFilePreview('docs/report.md'), 'markdown');
  assert.equal(classifyTaskFilePreview('README.MDX'), 'markdown');
  assert.equal(classifyTaskFilePreview('shots/screen.png'), 'image');
  assert.equal(classifyTaskFilePreview('assets/photo.webp'), 'image');
  assert.equal(classifyTaskFilePreview('src/index.ts'), 'text');
  assert.equal(classifyTaskFilePreview('Dockerfile'), 'text');
  assert.equal(classifyTaskFilePreview('notes.txt'), 'text');
  assert.equal(classifyTaskFilePreview('dist/archive.zip'), 'binary');
  assert.equal(classifyTaskFilePreview('export/report.pdf'), 'binary');
  assert.equal(classifyTaskFilePreview('app/Quokka.dmg'), 'binary');
});

test('buildTaskCardSummary prefers structured resultSummary, degrades gracefully, and avoids empty shells', () => {
  const base: Task = {
    id: 't-summary',
    title: '修复聊天滚到底部',
    goal: '修复滚动位置',
    status: 'done',
    runtime: 'pi',
    durationMs: 95_000,
    branch: 'fix/176',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:01:35.000Z',
  };

  // Structured resultSummary wins over raw body prose, and exposes outputs + PR + duration.
  const structured = buildTaskCardSummary({
    ...base,
    summary: '# 很长的过程说明\n\n这里有很多细节不应该被直接截断显示在结果卡片里。',
    prUrl: 'https://github.com/ginkolic/quokka/pull/180',
    resultSummary: {
      conclusion: '已修复消息贴底与卡片精简，web/mobile 测试全部通过。',
      changedFilesCount: 4,
      outputFilesCount: 1,
      outputs: ['apps/web/src/pages/chat.tsx'],
    },
  });
  assert.equal(structured.conclusion, '已修复消息贴底与卡片精简，web/mobile 测试全部通过。');
  assert.equal(structured.hasConclusion, true);
  assert.equal(structured.structured?.changedFilesCount, 4);
  assert.equal(structured.structured?.outputFilesCount, 1);
  assert.equal(structured.outputText, t('task.result.outputFiles', { count: 1 }));
  assert.equal(structured.prUrl, 'https://github.com/ginkolic/quokka/pull/180');
  assert.equal(structured.prLabel, 'PR #180');
  assert.ok(structured.durationText);
  assert.equal(structured.branch, 'fix/176');

  const changedOnly = buildTaskCardSummary({
    ...base,
    resultSummary: {
      conclusion: '已修复滚动锚点逻辑。',
      changedFilesCount: 4,
    },
  });
  assert.equal(changedOnly.outputText, t('task.result.changedFiles', { count: 4 }));

  // Historical task without resultSummary: extracts explicit structured conclusion marker when present.
  const legacyWithMarker = buildTaskCardSummary({
    ...base,
    summary: '先排查了滚动锚点。\n结论：移除了首屏占位高度，切换会话自动贴底。\n补充细节。',
  });
  assert.equal(legacyWithMarker.conclusion, '移除了首屏占位高度，切换会话自动贴底。');

  // Historical task with multi-section unstructured prose (no resultSummary, no conclusion heading):
  // never truncates raw prose into a conclusion, falls back to status/outputs/branch cleanly.
  const legacyUnstructured = buildTaskCardSummary({
    ...base,
    summary:
      '## 排查过程\n我先看了 apps/web/src/pages/chat.tsx，然后又看了一下 mobile。\n\n## 改动列表\n修改了若干细节，这些长文不应该被前端截断塞进结果卡片里。',
  });
  assert.equal(legacyUnstructured.conclusion, undefined);
  assert.equal(legacyUnstructured.hasConclusion, false);
  assert.equal(legacyUnstructured.statusLabel, t('task.status.done'));
  assert.equal(legacyUnstructured.branch, 'fix/176');

  // Historical task whose entire reply is already a short 1-sentence conclusion degrades gracefully.
  const legacyShortReply = buildTaskCardSummary({
    ...base,
    summary: '已把超时阈值调整为 30 秒，相关单测通过。',
  });
  assert.equal(legacyShortReply.conclusion, '已把超时阈值调整为 30 秒，相关单测通过。');

  // Overly short or blank conclusion is rejected (no empty shell).
  const tooShort = buildTaskCardSummary({
    ...base,
    resultSummary: { conclusion: 'OK', outputFilesCount: 2 },
  });
  assert.equal(tooShort.conclusion, undefined);
  assert.equal(tooShort.hasConclusion, false);
  assert.equal(tooShort.outputText, t('task.result.outputFiles', { count: 2 }));

  // Failed task exposes concise error as conclusion when structured conclusion is absent.
  const failed = buildTaskCardSummary({
    ...base,
    status: 'failed',
    error: '测试在 mobile 套件失败',
  });
  assert.equal(failed.conclusion, '测试在 mobile 套件失败');
});

test('resolveConversationTaskCards keeps a single in-place card across multi-turn continuations, concurrent tasks, and reconnect replay', () => {
  const title = '修复时间线重复任务卡片';
  const taskRunningTurn3: Task = {
    id: '5959268d',
    title,
    goal: '修复重复任务卡片与通知',
    status: 'running',
    runtime: 'agy',
    repository: 'ginkolic/quokka',
    branch: 'fix/timeline-single-task-card',
    prUrl: 'https://github.com/ginkolic/quokka/pull/205',
    currentStep: '执行 · git push origin fix/timeline-single-task-card',
    turnCount: 3,
    createdAt: '2026-12-05T07:10:00.000Z',
    startedAt: '2026-12-05T07:19:00.000Z',
    updatedAt: '2026-12-05T07:19:10.000Z',
  };
  const concurrentTask: Task = {
    id: 'other-task-2',
    title: '另一个并发任务',
    goal: '独立排查日志',
    status: 'done',
    runtime: 'codex',
    branch: 'fix/other-branch',
    prUrl: 'https://github.com/ginkolic/quokka/pull/206',
    summary: '已完成独立排查。',
    turnCount: 1,
    createdAt: '2026-12-05T07:12:00.000Z',
    updatedAt: '2026-12-05T07:16:00.000Z',
  };

  // 1. Proposal-started task with 2 prior ended notices (07:14 & 07:15) + 3rd turn running (07:19):
  //    stays anchored in-place on its TaskHandoffCard; ALL ended/started/instructed notices omit.
  const startedProposal: TaskProposal = {
    approvalId: 'apr-5959268d',
    title,
    runtime: 'agy',
    repository: 'ginkolic/quokka',
    branch: 'fix/timeline-single-task-card',
    where: 'ginkolic/quokka',
    summary: '修复重复任务卡片',
    goal: '修复重复任务卡片与通知',
    willAsk: ['推送分支'],
    state: 'started',
    taskId: taskRunningTurn3.id,
    settledAt: '2026-12-05T07:10:00.000Z',
  };
  const proposalMessages: ChatMessage[] = [
    {
      id: 100,
      at: '2026-12-05T07:10:00.000Z',
      role: 'assistant',
      text: '已交给执行器处理。',
      proposals: [startedProposal],
    },
    {
      id: 101,
      at: '2026-12-05T07:10:01.000Z',
      role: 'notice',
      text: `已开始任务「${title}」`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 102,
      at: '2026-12-05T07:14:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：我没有 push，已提交到本地分支。`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 103,
      at: '2026-12-05T07:14:30.000Z',
      role: 'notice',
      text: `已继续任务「${title}」`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 104,
      at: '2026-12-05T07:15:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：已修正测试，仍未 push。`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 105,
      at: '2026-12-05T07:19:00.000Z',
      role: 'notice',
      text: `已继续任务「${title}」`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 106,
      at: '2026-12-05T07:16:00.000Z',
      role: 'notice',
      text: `任务「${concurrentTask.title}」已完成：已完成独立排查。`,
      taskIds: [concurrentTask.id],
    },
  ];
  const proposalGrouped = groupConversation(proposalMessages, false);
  const proposalResolved = resolveConversationTaskCards({
    entries: proposalGrouped.entries,
    messages: proposalMessages,
    tasks: [taskRunningTurn3, concurrentTask],
  });

  // All 5 redundant notices for 5959268d (started, turn1 done, instructed, turn2 done, instructed)
  // are omitted so neither stale "我没有 push" text nor duplicate cards appear.
  for (const id of [101, 102, 103, 104, 105]) {
    assert.equal(
      proposalResolved.omittedMessageIds.has(id),
      true,
      `notice ${id} should be omitted`,
    );
  }
  assert.equal(proposalResolved.taskLinkIdsByEntryId.size, 0);
  // Concurrent task keeps its own independent card without being merged.
  assert.equal(proposalResolved.cardsByMessageId.size, 1);
  assert.equal(proposalResolved.cardsByMessageId.get(106)?.task.id, concurrentTask.id);
  assert.equal(proposalResolved.omittedMessageIds.has(106), false);

  // 2. Direct assistant-started task (no proposal): stays pinned to its originating assistant turn
  //    even after later assistant replies and turn-ended / instructed notices.
  const directMessages: ChatMessage[] = [
    {
      id: 200,
      at: '2026-12-05T07:10:00.000Z',
      role: 'assistant',
      text: '已直接开始任务。',
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 201,
      at: '2026-12-05T07:14:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：我没有 push。`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 202,
      at: '2026-12-05T07:15:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：第二轮结束。`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 203,
      at: '2026-12-05T07:19:00.000Z',
      role: 'assistant',
      text: '已让它继续执行 push。',
      taskIds: [taskRunningTurn3.id],
    },
  ];
  const directResolved = resolveConversationTaskCards({
    entries: groupConversation(directMessages, false).entries,
    messages: directMessages,
    tasks: [taskRunningTurn3],
  });
  assert.deepEqual(directResolved.taskLinkIdsByEntryId.get(200), [taskRunningTurn3.id]);
  assert.equal(directResolved.taskLinkIdsByEntryId.has(203), false);
  assert.equal(directResolved.omittedMessageIds.has(201), true);
  assert.equal(directResolved.omittedMessageIds.has(202), true);
  assert.equal(directResolved.cardsByMessageId.size, 0);

  // 3. External-origin task (no proposal, no assistant start) with 2 prior ended notices + active
  //    Turn 3 + reconnect duplicate message ids -> exactly ONE card anchor (in-place live state)
  //    and zero leaked stale notices.
  const externalMessages = dedupeMessages([
    {
      id: 300,
      at: '2026-12-05T07:14:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：我没有 push。`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 301,
      at: '2026-12-05T07:15:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：第二轮结束。`,
      taskIds: [taskRunningTurn3.id],
    },
    // Replayed duplicate id from SSE reconnect
    {
      id: 301,
      at: '2026-12-05T07:15:00.000Z',
      role: 'notice',
      text: `任务「${title}」已完成：第二轮结束。`,
      taskIds: [taskRunningTurn3.id],
    },
    {
      id: 302,
      at: '2026-12-05T07:19:00.000Z',
      role: 'notice',
      text: `已继续任务「${title}」`,
      taskIds: [taskRunningTurn3.id],
    },
  ]);
  const externalResolved = resolveConversationTaskCards({
    entries: groupConversation(externalMessages, false).entries,
    messages: externalMessages,
    tasks: [taskRunningTurn3],
  });
  assert.equal(externalResolved.cardsByMessageId.size, 1);
  // The card stays at the task's first result instead of jumping to each later one.
  assert.equal(externalResolved.cardsByMessageId.get(300)?.task.status, 'running');
  assert.equal(externalResolved.cardsByMessageId.get(300)?.task.turnCount, 3);
  assert.equal(externalResolved.omittedMessageIds.has(301), true);
  assert.equal(externalResolved.omittedMessageIds.has(302), true);
  assert.equal(externalResolved.taskLinkIdsByEntryId.size, 0);
});

test('a result that lands after the conversation moved on gets one line where it landed', () => {
  const at = '2026-12-12T21:00:00.000Z';
  const task = (over: Partial<Task> = {}): Task => ({
    id: 't1',
    title: '记账工具',
    goal: 'g',
    status: 'done',
    runtime: 'pi',
    createdAt: at,
    updatedAt: at,
    ...over,
  });
  const say = (id: number, role: ChatMessage['role'], text: string, over = {}): ChatMessage => ({
    id,
    at,
    role,
    text,
    ...over,
  });
  const started = say(1, 'assistant', '开始做了', { taskIds: ['t1'] });
  const done = (id: number, text = '任务「记账工具」已完成：好了') =>
    say(id, 'notice', text, { taskIds: ['t1'] });
  const lines = (messages: ChatMessage[], tasks: Task[] = [task()]) => {
    const cards = resolveConversationTaskCards({
      entries: groupConversation(messages, false).entries,
      messages,
      tasks,
    });
    for (const id of cards.finishedLinesByMessageId.keys())
      assert.equal(cards.omittedMessageIds.has(id), false);
    // The card itself never moves.
    assert.deepEqual([...cards.taskLinkIdsByEntryId.keys()], [1]);
    return [...cards.finishedLinesByMessageId.keys()];
  };
  const talk = [say(2, 'user', '另一件事'), say(3, 'assistant', '好')];

  assert.deepEqual(lines([started, done(4)]), [], 'the card is right above');
  assert.deepEqual(lines([started, ...talk, done(4)]), [4]);
  assert.deepEqual(lines([started, ...talk, done(4), say(5, 'user', '嗯'), done(6)]), [6]);
  assert.deepEqual(lines([started, done(4), ...talk]), [], 'it was seen before the talk went on');
  assert.deepEqual(
    lines([started, ...talk, done(4)], [task({ status: 'running' })]),
    [],
    'working again',
  );
  assert.deepEqual(lines([started, ...talk, done(4)], [task({ status: 'failed' })]), [4]);
  assert.deepEqual(
    lines([started, ...talk, done(4, '任务「记账工具」已停止')], [task({ status: 'stopped' })]),
    [],
    'the person stopped it',
  );

  // A task started from a proposal stands on its handoff card in the same way.
  const proposal: TaskProposal = {
    approvalId: 'a1',
    title: '记账工具',
    runtime: 'pi',
    where: '独立工作区',
    summary: 's',
    goal: 'g',
    willAsk: [],
    state: 'started',
    taskId: 't1',
  };
  const messages = [say(1, 'assistant', '要开始吗', { proposals: [proposal] }), ...talk, done(4)];
  const cards = resolveConversationTaskCards({
    entries: groupConversation(messages, false).entries,
    messages,
    tasks: [task()],
  });
  assert.deepEqual([...cards.finishedLinesByMessageId.keys()], [4]);
  assert.equal(cards.taskLinkIdsByEntryId.size, 0);
});

test('a task started outside the conversation keeps its card and gets a line for a later result', () => {
  const at = '2026-12-12T21:00:00.000Z';
  const task: Task = {
    id: 't1',
    title: '修 CI',
    goal: 'g',
    status: 'done',
    runtime: 'pi',
    createdAt: at,
    updatedAt: at,
  };
  const done = (id: number): ChatMessage => ({
    id,
    at,
    role: 'notice',
    text: '任务「修 CI」已完成：好了',
    taskIds: ['t1'],
  });
  const resolve = (messages: ChatMessage[]) => {
    const cards = resolveConversationTaskCards({
      entries: groupConversation(messages, false).entries,
      messages,
      tasks: [task],
    });
    return {
      card: [...cards.cardsByMessageId.keys()],
      line: [...cards.finishedLinesByMessageId.keys()],
      omitted: [...cards.omittedMessageIds],
    };
  };
  assert.deepEqual(resolve([done(1), done(2)]), { card: [1], line: [], omitted: [2] });
  assert.deepEqual(
    resolve([done(1), { id: 2, at, role: 'user', text: '另一件事' }, done(3), done(4)]),
    { card: [1], line: [4], omitted: [3] },
  );
});

test('the conversation shows what a task waits for, else its conclusion, and makes nothing up', () => {
  const base = { status: 'done' as const, resultSummary: { conclusion: '选方案 A 最省事' } };
  assert.equal(taskConversationConclusion(base), '选方案 A 最省事');
  assert.equal(
    taskConversationConclusion({
      ...base,
      status: 'waiting',
      closure: {
        stage: 'pending-next',
        headline: '改动已提交，尚未推送',
        nextActions: [],
        updatedAt: '2026-12-12T21:00:00.000Z',
      },
    }),
    '改动已提交，尚未推送',
  );
  assert.equal(
    taskConversationConclusion({ status: 'done', summary: t('task.noSummary') }),
    undefined,
  );
  assert.equal(
    taskConversationConclusion({ status: 'failed', error: '额度用完了，没有执行' }),
    '额度用完了，没有执行',
  );
});

test('an approval the main assistant raised names 助手, not the engine it runs on', () => {
  assert.equal(
    approvalRuntimeLabel({ taskId: 'assistant', runtime: 'pi' }),
    t('today.approvalAssistant'),
  );
  assert.equal(approvalRuntimeLabel({ taskId: 'task-1', runtime: 'pi' }), 'pi');
});

test('only a GitHub item calls its task a fix; a stalled task is just opened', () => {
  assert.equal(viewTaskLabel({ source: 'github' }), t('needsYou.viewFix'));
  assert.equal(viewTaskLabel({ source: 'watchdog' }), t('needsYou.viewTask'));
});

test('routine internal task proposals are never treated as conversation orphans and anchor completed results at their notice', () => {
  const at = '2026-12-23T08:00:00.000Z';
  const routineTask: Task = {
    id: 'task-routine-1',
    title: '巡检自动修复 CI',
    goal: '修复 CI 失败',
    status: 'done',
    runtime: 'codex',
    summary: '已修复构建脚本并验证通过。',
    createdAt: at,
    updatedAt: '2026-12-23T08:05:00.000Z',
  };
  const waitingProposal: TaskProposal = {
    approvalId: 'apr-routine-1',
    title: routineTask.title,
    runtime: 'codex',
    where: 'acme/web',
    summary: '修复 CI 失败',
    goal: '修复 CI 失败',
    willAsk: ['推送分支'],
    state: 'waiting',
    reasonCode: 'proposal_unwatched',
  };
  const startedProposal: TaskProposal = {
    ...waitingProposal,
    state: 'started',
    taskId: routineTask.id,
    settledAt: '2026-12-23T08:01:00.000Z',
  };
  const waitingRoutineApproval: Approval = {
    id: waitingProposal.approvalId,
    taskId: 'assistant',
    runtime: 'pi',
    effect: 'local-write',
    what: `开始任务「${routineTask.title}」`,
    where: 'acme/web',
    preview: routineTask.goal,
    why: '无人值守时发起的任务需要你确认',
    reasonCode: 'proposal_unwatched',
    reversible: true,
    confirmFloor: false,
    answers: ['once', 'revise', 'deny'],
    state: 'waiting',
    createdAt: at,
    expiresAt: '2026-12-23T08:15:00.000Z',
    proposal: waitingProposal,
  };
  const settledRoutineApproval: Approval = {
    ...waitingRoutineApproval,
    state: 'approved',
    answer: 'once',
    decidedBy: 'user',
    decidedAt: '2026-12-23T08:01:00.000Z',
    proposal: startedProposal,
  };
  const expiredRoutineApproval: Approval = {
    ...waitingRoutineApproval,
    id: 'apr-routine-expired',
    state: 'expired',
    proposal: { ...waitingProposal, approvalId: 'apr-routine-expired', state: 'expired' },
  };
  const { proposal: _omittedProposal, ...withoutProposal } = waitingRoutineApproval;
  const routineNonProposalApproval: Approval = {
    ...withoutProposal,
    id: 'apr-routine-comment',
    what: '发表评论',
    reasonCode: 'confirm_floor_public',
    confirmFloor: true,
    answers: ['once', 'deny'],
  };
  const { expiresAt: _omittedExpires, ...withoutExpires } = waitingRoutineApproval;
  const watchedMainApproval: Approval = {
    ...withoutExpires,
    id: 'apr-main-1',
    reasonCode: 'ask_mode',
    proposal: { ...waitingProposal, approvalId: 'apr-main-1', reasonCode: 'ask_mode' },
  };

  // Unwatched / routine approvals do not belong to the main conversation; watched ones do.
  assert.equal(isConversationApproval(waitingRoutineApproval), false);
  assert.equal(isConversationApproval(settledRoutineApproval), false);
  assert.equal(isConversationApproval(expiredRoutineApproval), false);
  assert.equal(isConversationApproval(routineNonProposalApproval), false);
  assert.equal(isConversationApproval(watchedMainApproval), true);

  // Main conversation messages never contain the routine's internal message/proposal; only the
  // task's completion notice and subsequent user/assistant chat turns appear.
  const messages: ChatMessage[] = [
    {
      id: 10,
      at: '2026-12-23T08:05:00.000Z',
      role: 'notice',
      text: `任务「${routineTask.title}」已完成：已修复构建脚本并验证通过。`,
      taskIds: [routineTask.id],
    },
    { id: 11, at: '2026-12-23T08:06:00.000Z', role: 'user', text: '后面聊点别的' },
    { id: 12, at: '2026-12-23T08:06:05.000Z', role: 'assistant', text: '好的，说吧。' },
  ];
  const renderedIds = new Set(messages.map((m) => m.id));

  // Neither waiting, started, nor expired routine proposals appear as orphan proposals at the tail.
  assert.deepEqual(
    collectOrphanProposals(
      messages,
      { [waitingRoutineApproval.id]: waitingRoutineApproval },
      {
        [settledRoutineApproval.id]: settledRoutineApproval,
        [expiredRoutineApproval.id]: expiredRoutineApproval,
      },
      renderedIds,
    ),
    [],
  );

  // Completed task stays anchored in-place on its completion notice (msg 10), not omitted or moved to tail.
  const grouped = groupConversation(messages, false);
  const resolved = resolveConversationTaskCards({
    entries: grouped.entries,
    messages,
    tasks: [routineTask],
    approvals: {},
    settled: { [settledRoutineApproval.id]: settledRoutineApproval },
  });
  assert.equal(resolved.cardsByMessageId.get(10)?.task.id, routineTask.id);
  assert.equal(resolved.resultCardTaskIds.has(routineTask.id), true);
  assert.equal(resolved.omittedMessageIds.has(10), false);

  // Even for an unattached settled proposal without expiresAt/proposal_unwatched, completion notice
  // still anchors the result card in chronological order and filterVisibleProposals hides the orphan.
  const unattachedLegacySettled: Approval = {
    ...watchedMainApproval,
    id: 'apr-unattached-legacy',
    state: 'approved',
    answer: 'once',
    proposal: {
      ...startedProposal,
      approvalId: 'apr-unattached-legacy',
      reasonCode: 'ask_mode',
    },
  };
  const legacyResolved = resolveConversationTaskCards({
    entries: grouped.entries,
    messages,
    tasks: [routineTask],
    approvals: {},
    settled: { [unattachedLegacySettled.id]: unattachedLegacySettled },
  });
  assert.equal(legacyResolved.cardsByMessageId.get(10)?.task.id, routineTask.id);
  assert.equal(legacyResolved.resultCardTaskIds.has(routineTask.id), true);
  assert.equal(legacyResolved.omittedMessageIds.has(10), false);
  const orphans = collectOrphanProposals(
    messages,
    {},
    { [unattachedLegacySettled.id]: unattachedLegacySettled },
    renderedIds,
  );
  assert.deepEqual(
    filterVisibleProposals(orphans, {
      settled: { [unattachedLegacySettled.id]: unattachedLegacySettled },
      resultCardTaskIds: legacyResolved.resultCardTaskIds,
    }),
    [],
  );

  // Explicit `routineId` marks an approval as non-conversation even without expiresAt/proposal_unwatched.
  const explicitRoutineApproval: Approval = {
    ...watchedMainApproval,
    id: 'apr-routine-explicit',
    routineId: 'rt-daily',
    routineTitle: '每日巡检',
    proposal: { ...waitingProposal, approvalId: 'apr-routine-explicit', reasonCode: 'ask_mode' },
  };
  assert.equal(isConversationApproval(explicitRoutineApproval), false);
  assert.equal(
    approvalSourceLabel(explicitRoutineApproval),
    t('approval.fromRoutine', { title: '每日巡检' }),
  );
  assert.equal(approvalSourceLabel(waitingRoutineApproval), t('approval.fromRoutineBare'));
  assert.equal(approvalSourceLabel(watchedMainApproval), t('assistant.cardFrom'));

  // Long conversation reconnect (`recent(200)` truncation): a settled main-chat proposal older
  // than the oldest visible message never resurrects as an orphan, while a waiting one stays visible.
  const oldSettledProposal: Approval = {
    ...watchedMainApproval,
    id: 'apr-old-skipped',
    createdAt: '2026-12-23T07:00:00.000Z',
    state: 'denied',
    answer: 'deny',
    proposal: {
      ...waitingProposal,
      approvalId: 'apr-old-skipped',
      state: 'skipped',
      reasonCode: 'ask_mode',
    },
  };
  const oldStillWaitingProposal: Approval = {
    ...watchedMainApproval,
    id: 'apr-old-waiting',
    createdAt: '2026-12-23T07:00:00.000Z',
    state: 'waiting',
    proposal: {
      ...waitingProposal,
      approvalId: 'apr-old-waiting',
      state: 'waiting',
      reasonCode: 'ask_mode',
    },
  };
  assert.deepEqual(
    collectOrphanProposals(
      messages,
      { [oldStillWaitingProposal.id]: oldStillWaitingProposal },
      { [oldSettledProposal.id]: oldSettledProposal },
      renderedIds,
    ).map((p) => p.approvalId),
    ['apr-old-waiting'],
  );

  // Turn 2 continuation on a notice-anchored task: `cardAnchoredTaskIds` still includes the task
  // while active so `filterVisibleProposals` suppresses any duplicate orphan live card at the tail.
  const runningTurn2Task: Task = {
    ...routineTask,
    status: 'running',
    turnCount: 2,
    updatedAt: '2026-12-23T08:07:00.000Z',
  };
  const turn2Resolved = resolveConversationTaskCards({
    entries: grouped.entries,
    messages,
    tasks: [runningTurn2Task],
    approvals: {},
    settled: { [unattachedLegacySettled.id]: unattachedLegacySettled },
  });
  assert.equal(turn2Resolved.cardsByMessageId.get(10)?.task.id, runningTurn2Task.id);
  assert.equal(turn2Resolved.resultCardTaskIds.has(runningTurn2Task.id), false);
  assert.equal(turn2Resolved.cardAnchoredTaskIds.has(runningTurn2Task.id), true);
  assert.deepEqual(
    filterVisibleProposals(orphans, {
      settled: { [unattachedLegacySettled.id]: unattachedLegacySettled },
      resultCardTaskIds: turn2Resolved.resultCardTaskIds,
      anchoredTaskIds: turn2Resolved.cardAnchoredTaskIds,
    }),
    [],
  );

  // Outside-conversation Needs you dock selector skips inline main-chat proposals and picks
  // routine/worker approvals or event items waiting outside Conversation.
  const mainProposalItem: NeedsYouItem = {
    id: `approval:${watchedMainApproval.id}`,
    kind: 'approval',
    title: watchedMainApproval.what,
    why: watchedMainApproval.why,
    approvalId: watchedMainApproval.id,
    taskId: 'assistant',
    createdAt: at,
  };
  const routineApprovalItem: NeedsYouItem = {
    id: `approval:${explicitRoutineApproval.id}`,
    kind: 'approval',
    title: explicitRoutineApproval.what,
    why: explicitRoutineApproval.why,
    approvalId: explicitRoutineApproval.id,
    taskId: 'assistant',
    createdAt: at,
  };
  assert.equal(
    selectOutsideConversationNeedsYouItem([mainProposalItem], {
      [watchedMainApproval.id]: watchedMainApproval,
    }),
    undefined,
  );
  assert.equal(
    selectOutsideConversationNeedsYouItem([mainProposalItem, routineApprovalItem], {
      [watchedMainApproval.id]: watchedMainApproval,
      [explicitRoutineApproval.id]: explicitRoutineApproval,
    })?.id,
    routineApprovalItem.id,
  );
});

test('ApprovalEditState preserves user edits after clicking done and supports cancel (P0-1)', () => {
  const original = '谢谢反馈，这个问题已在 v2.3 修复。';
  let state = INITIAL_APPROVAL_EDIT;
  assert.equal(approvalDisplayPreview(state, original), original);
  assert.equal(isApprovalEdited(state, original), false);
  assert.deepEqual(approvalSubmitContent(state, original), { empty: false });

  // Open editor and modify text.
  state = beginApprovalEdit(state, original);
  state = updateApprovalEdit(state, '谢谢反馈，已在 v2.3.1 修复。');
  // Clicking "改好了" commits the edit and exits editing mode without reverting.
  const finished = finishApprovalEdit(state, original);
  assert.equal(finished.ok, true);
  state = finished.state;
  assert.equal(state.editing, false);
  assert.equal(isApprovalEdited(state, original), true);
  assert.equal(approvalDisplayPreview(state, original), '谢谢反馈，已在 v2.3.1 修复。');
  assert.deepEqual(approvalSubmitContent(state, original), {
    empty: false,
    content: '谢谢反馈，已在 v2.3.1 修复。',
  });

  // Re-opening editor and cancelling keeps previously confirmed edit intact.
  state = beginApprovalEdit(state, original);
  assert.equal(state.input, '谢谢反馈，已在 v2.3.1 修复。');
  state = updateApprovalEdit(state, '误删一半');
  state = cancelApprovalEdit(state);
  assert.equal(state.editing, false);
  assert.equal(approvalDisplayPreview(state, original), '谢谢反馈，已在 v2.3.1 修复。');

  // Empty edit is rejected by finishApprovalEdit and approvalSubmitContent.
  state = beginApprovalEdit(state, original);
  state = updateApprovalEdit(state, '   ');
  assert.equal(finishApprovalEdit(state, original).ok, false);
  assert.deepEqual(approvalSubmitContent(state, original), { empty: true });
});

test('selectVisibleAssistantSegments hides superseded pre-tool narration once settled (P0-2)', () => {
  const a1: ChatActivity = { tool: 'start_task', label: '创建任务', status: 'failed' };
  const segments = [
    { id: 10, text: '我已经创建任务，执行器启动前会先请你确认。', activity: [a1] },
    { id: 12, text: '当前未能创建任务：本机还没有可用的执行器。', activity: [] },
  ];
  // While still streaming, intermediate narration stays visible.
  assert.equal(selectVisibleAssistantSegments(segments, { settled: false }).length, 2);
  // Once settled with a trailing conclusion, superseded pre-tool narration leaves the stream.
  const settled = selectVisibleAssistantSegments(segments, { settled: true });
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.id, 12);

  // If no trailing reply exists after the tool call, never drop the only text.
  const toolOnly = [segments[0]!];
  assert.equal(selectVisibleAssistantSegments(toolOnly, { settled: true }).length, 1);
});

test('selectPhoneNeedsPreview hides showViewAll for lone self-contained question items (P1-5)', () => {
  const briefConfirm: NeedsYouItem = {
    id: 'brief-confirm',
    kind: 'question',
    source: 'routine',
    title: '早报会在工作日 09:00 送到',
    why: '确认这个时间',
    createdAt: '2026-12-25T09:00:00Z',
  };
  const one = selectPhoneNeedsPreview([], [briefConfirm]);
  assert.equal(one.previewEvents.length, 1);
  assert.equal(one.showViewAll, false);

  const githubEvent: NeedsYouItem = {
    ...briefConfirm,
    id: 'github:issue:1',
    kind: 'event',
    source: 'github',
  };
  const withEvent = selectPhoneNeedsPreview([], [githubEvent]);
  assert.equal(withEvent.showViewAll, true);

  const fourQuestions = Array.from({ length: 4 }, (_, i) => ({
    ...briefConfirm,
    id: `q-${i}`,
  }));
  const many = selectPhoneNeedsPreview([], fourQuestions);
  assert.equal(many.previewEvents.length, 3);
  assert.equal(many.showViewAll, true);
});

test('createWatcher heartbeat watchdog resyncs a silent EventSource unless ping resets it (P1-3)', async () => {
  let syncCalls = 0;
  let openSources = 0;
  const listenersBySource: Map<string, Set<(ev: { data: string }) => void>>[] = [];
  class SilentEventSource implements EventSourceLike {
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    private map = new Map<string, Set<(ev: { data: string }) => void>>();
    constructor(_url: string) {
      openSources++;
      listenersBySource.push(this.map);
      queueMicrotask(() => this.onopen?.());
    }
    addEventListener(type: string, listener: (event: { data: string }) => void) {
      let set = this.map.get(type);
      if (!set) {
        set = new Set();
        this.map.set(type, set);
      }
      set.add(listener);
    }
    close() {
      this.readyState = 2;
    }
  }
  const fakeFetch = async (url: string) => {
    if (url.endsWith('/needs-you')) syncCalls++;
    const body = url.endsWith('/assistant')
      ? { messages: [], replying: false }
      : url.endsWith('/settings')
        ? {}
        : [];
    return {
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k === 'Event-Seq' ? '1' : null) },
      json: async () => body,
    };
  };
  const watcher = createWatcher({
    fetch: fakeFetch,
    EventSource: SilentEventSource,
    heartbeatTimeoutMs: 40,
    retryMs: 20,
    onChange: () => {},
  });
  try {
    await new Promise((r) => setTimeout(r, 95));
    assert.ok(
      syncCalls >= 2,
      `expected watchdog to resync silent stream, got syncCalls=${syncCalls}`,
    );
    assert.ok(
      openSources >= 2,
      `expected watchdog to reopen stream, got openSources=${openSources}`,
    );
  } finally {
    watcher.stop();
  }
});

test('routinePreview strips Markdown table rules and cell pipes cleanly (P2)', () => {
  const md = ['## 检查结果', '| 仓库 | 状态 |', '|---|---|', '| acme/web | 通过 |'].join('\n');
  const preview = routinePreview(md);
  assert.ok(preview);
  assert.doesNotMatch(preview, /\|---/);
  assert.doesNotMatch(preview, /^##/);
  assert.match(preview, /检查结果/);
  assert.match(preview, /acme\/web · 通过/);
});
