// Issue #147 regression tests:
// 1. Multi-paragraph / multi-segment assistant messages render Copy/Reply actions once at the end,
//    and never mount prematurely while streaming.
// 2. Task result cards deduplicate by stable (taskId, resultId) across event/history/reconnect
//    without comparing content or merging distinct turns of the same task.
// 3. Task detail folds running tool steps into a compact summary + recent steps, and defaults
//    process steps collapsed once a task ends.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  clockTime,
  formatTaskStartedAt,
  groupConversation,
  taskResultKey,
  type NeedsYouState,
} from '@quokka/client-core';
import type { Approval, ChatMessage, Task, TaskProposal, TaskStep } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import { buildChatOutline, stableConversationEntryKey } from '../src/lib/chat-helpers.ts';

type ChatModule = typeof import('../src/pages/chat.tsx');
type TaskModule = typeof import('../src/pages/task.tsx');
type TaskPartsModule = typeof import('../src/components/task-parts.tsx');
type ShellContextModule = typeof import('../src/lib/shell-context.ts');

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return count;
    count++;
    pos = idx + needle.length;
  }
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal for ${id}`,
    status: 'done',
    runtime: 'codex',
    repository: 'ginkolic/quokka',
    branch: 'fix-147',
    createdAt: '2026-12-03T10:00:00Z',
    updatedAt: '2026-12-03T10:05:00Z',
    startedAt: '2026-12-03T10:00:00Z',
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
      approvals: { mode: 'auto', auto: true },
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

describe('Issue #147: message actions, task result card dedupe, and folded task steps', () => {
  let chatMod: ChatModule;
  let taskMod: TaskModule;
  let taskPartsMod: TaskPartsModule;
  let shellCtxMod: ShellContextModule;

  before(async () => {
    chatMod = await loadWebModule<ChatModule>('/src/pages/chat.tsx');
    taskMod = await loadWebModule<TaskModule>('/src/pages/task.tsx');
    taskPartsMod = await loadWebModule<TaskPartsModule>('/src/components/task-parts.tsx');
    shellCtxMod = await loadWebModule<ShellContextModule>('/src/lib/shell-context.ts');
  });

  test('Issue 1: multi-paragraph and multi-segment assistant replies render Copy/Reply once at the end and stay hidden while streaming', () => {
    const at = '2026-12-03T10:00:00.000Z';
    const messages: ChatMessage[] = [
      { id: 1, at, role: 'user', text: '请帮我排查三个页面问题' },
      {
        id: 2,
        at,
        role: 'assistant',
        text: '第一段：先检查聊天消息渲染组件。',
        activity: [{ tool: 'read_task', label: '读取了聊天组件', status: 'done' }],
      },
      {
        id: 3,
        at,
        role: 'assistant',
        text: '第二段：再检查任务结果卡片逻辑。',
        activity: [{ tool: 'list_tasks', label: '查看了任务列表', status: 'done' }],
      },
      {
        id: 4,
        at,
        role: 'assistant',
        text: '第三段：全部排查完毕。\n\n第四段：这里是最终总结。',
      },
    ];

    const settledHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages,
          },
        }),
      }),
    );

    assert.equal(
      countOccurrences(settledHtml, 'qk-message-actions'),
      1,
      'multi-segment assistant reply must render exactly one action bar',
    );
    assert.equal(countOccurrences(settledHtml, `aria-label="${t('assistant.copyFull')}"`), 1);
    assert.equal(countOccurrences(settledHtml, `aria-label="${t('assistant.reply')}"`), 1);
    const p1Idx = settledHtml.indexOf('第一段：先检查聊天消息渲染组件。');
    const p3Idx = settledHtml.indexOf('第三段：全部排查完毕。');
    const p4Idx = settledHtml.indexOf('第四段：这里是最终总结。');
    const actionsIdx = settledHtml.indexOf('qk-message-actions');
    assert.equal(p1Idx, -1, 'superseded pre-tool narration leaves settled conversation stream');
    assert.ok(
      p3Idx > 0 && p4Idx > p3Idx && actionsIdx > p4Idx,
      'final concluding reply and single action bar must appear at the end',
    );

    // While streaming: earlier persisted segment stays visible live and must NOT mount Copy/Reply prematurely.
    const streamingHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: true,
            draft: '正在继续输出下一段...',
            messages: messages.slice(0, 3),
          },
        }),
      }),
    );
    assert.ok(
      streamingHtml.includes('第一段：先检查聊天消息渲染组件。'),
      'in-progress streaming assistant reply keeps intermediate narration visible until settled',
    );
    assert.equal(
      countOccurrences(streamingHtml, 'qk-message-actions'),
      0,
      'in-progress streaming assistant reply must not mount Copy/Reply prematurely',
    );
    assert.match(
      streamingHtml,
      /data-answer="live" class="flex min-w-0 flex-col gap-4 -mt-4"/,
      'continuing live reply after a committed assistant segment tightens gap-8 to 16px',
    );

    // Mid-reply thinking between tool turn and next draft text keeps tight 16px continuation gap.
    const thinkingContinuationHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: true,
            draft: '',
            messages: messages.slice(0, 2),
          },
        }),
      }),
    );
    assert.match(
      thinkingContinuationHtml,
      /data-answer="live" class="flex min-w-0 flex-col gap-4 -mt-4"/,
      'thinking indicator directly after pre-tool assistant text must tighten gap-8 to 16px',
    );
    assert.doesNotMatch(
      thinkingContinuationHtml,
      /max-w-\(--qk-reading-width\) flex-1 flex-col gap-12/,
      'outer conversation column uses gap-8 (32px) rather than gap-12 (48px)',
    );

    // Live reply right after a user message keeps the full 32px turn gap (no -mt-4).
    const afterUserHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: true,
            draft: '',
            messages: [messages[0]!],
          },
        }),
      }),
    );
    assert.match(
      afterUserHtml,
      /data-answer="live" class="flex min-w-0 flex-col gap-4"/,
      'live reply right after a user message keeps the standard 32px turn gap',
    );

    // Delivered indicator right after a settled user message offsets gap-8 by -mt-6 (8px net).
    const deliveredHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages: [messages[0]!],
          },
        }),
      }),
    );
    assert.match(
      deliveredHtml,
      new RegExp(
        `class="-mt-6 text-right text-caption text-text-muted">${t('assistant.delivered')}`,
      ),
      'delivered indicator matches gap-8 with -mt-6 for an 8px offset',
    );
  });

  test('Issue 2: task result cards keep only the latest result card per task in the main conversation', () => {
    const singleTask = makeTask('t-single', {
      title: '修复 CI',
      summary: '已修复日期测试。',
      turnCount: 1,
    });
    const multiTask = makeTask('t-multi', {
      title: '复测任务',
      summary: '全部测试通过',
      turnCount: 2,
    });

    const messages: ChatMessage[] = [
      {
        id: 1,
        at: '2026-12-03T10:00:00Z',
        role: 'notice',
        text: '已开始任务「修复 CI」',
        taskIds: ['t-single'],
      },
      // Duplicate result notices for single-turn task (event + history/backfill)
      {
        id: 2,
        at: '2026-12-03T10:05:00Z',
        role: 'notice',
        text: '任务已完成',
        taskIds: ['t-single'],
      },
      {
        id: 3,
        at: '2026-12-03T10:05:01Z',
        role: 'notice',
        text: '任务「修复 CI」已完成：已修复日期测试。',
        taskIds: ['t-single'],
      },
      // Two completions of a multi-turn task -> only the latest result card stays in conversation
      {
        id: 4,
        at: '2026-12-03T10:10:00Z',
        role: 'notice',
        text: '任务「复测任务」已完成：全部测试通过',
        taskIds: ['t-multi'],
      },
      {
        id: 5,
        at: '2026-12-03T10:15:00Z',
        role: 'notice',
        text: '任务「复测任务」已完成：全部测试通过',
        taskIds: ['t-multi'],
      },
    ];

    const tasks = [singleTask, multiTask];
    const html = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks,
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages,
          },
        }),
      }),
    );

    assert.equal(
      countOccurrences(html, `data-task-result-key="${taskResultKey('t-single', 'turn:1')}"`),
      1,
      'single-turn task must render only one result card',
    );
    assert.equal(
      countOccurrences(html, `data-task-result-key="${taskResultKey('t-multi', 'turn:2')}"`),
      1,
      'multi-turn task must render only its latest result card',
    );
    assert.equal(countOccurrences(html, 'data-task-result-key="'), 2);
    // Multi-turn result card shows turn count so follow-up progress stays visible in place.
    assert.equal(html.includes('2 轮'), true, 'multi-turn task result card shows turn count');

    // Conversation outline omits older/duplicate task result notices.
    const grouped = groupConversation(messages, false);
    const outline = buildChatOutline(
      grouped.entries,
      Date.parse('2026-12-03T11:00:00Z'),
      undefined,
      tasks,
    );
    assert.deepEqual(
      outline.map((g) => g.id),
      ['q-3', 'q-5'],
    );
  });

  test('Issue 2b: started TaskHandoffCard suppresses redundant 已开始任务 notice and duplicate task card', () => {
    const title = '修正放行步数统计并给移动端加图片附件';
    const runningTask = makeTask('t-live', {
      title,
      status: 'running',
      runtime: 'agy',
      currentStep: '读取 · packages/strings/src/zh-CN.ts',
    });
    const waitingProposal: TaskProposal = {
      approvalId: 'apr-live-1',
      title,
      runtime: 'agy',
      repository: 'ginkolic/quokka',
      branch: 'fix/approval-count-and-mobile-attachments',
      where: 'ginkolic/quokka',
      summary: '修正放行步数统计并补图片附件',
      goal: '修正放行步数统计并补图片附件',
      willAsk: ['推送分支'],
      state: 'waiting',
    };
    const startedProposal: TaskProposal = {
      ...waitingProposal,
      state: 'started',
      taskId: runningTask.id,
      settledAt: '2026-12-03T12:06:00Z',
    };
    const settledApproval: Approval = {
      id: waitingProposal.approvalId,
      taskId: 'assistant',
      runtime: 'assistant',
      effect: 'local-write',
      what: `开始任务「${title}」`,
      where: 'ginkolic/quokka',
      preview: waitingProposal.goal,
      reversible: true,
      confirmFloor: false,
      why: '执行器会在工作区改代码',
      answers: ['once', 'revise', 'deny'],
      state: 'approved',
      createdAt: '2026-12-03T12:05:00Z',
      proposal: startedProposal,
    };

    const messages: ChatMessage[] = [
      {
        id: 10,
        at: '2026-12-03T12:05:30Z',
        role: 'assistant',
        text: '卡片已经出来了。',
        activity: [
          {
            tool: 'start_task',
            label: `请求开始任务「${title}」`,
            status: 'waiting',
            approvalId: waitingProposal.approvalId,
            detail: '已发出确认卡，等你确认后执行。',
          },
        ],
        proposals: [waitingProposal],
      },
      {
        id: 11,
        at: '2026-12-03T12:06:00Z',
        role: 'notice',
        text: `已开始任务「${title}」`,
        taskIds: [runningTask.id],
      },
    ];

    const html = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks: [runningTask],
          settled: { [settledApproval.id]: settledApproval },
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages,
          },
        }),
      }),
    );

    // Only the unified live TaskHandoffCard renders — never a stale start_task orange dot,
    // a second TaskLink card, or a redundant 已开始任务 notice.
    assert.equal(
      countOccurrences(html, `href="/tasks/${runningTask.id}"`),
      1,
      'started task must render only one task card link in conversation',
    );
    assert.ok(html.includes(`aria-label="${t('task.card.openAria', { title })}"`));
    assert.equal(html.includes('>查看<'), false, 'must not render redundant 查看 text');
    assert.ok(html.includes('qk-working-ring'));
    assert.equal(
      html.includes(`请求开始任务「${title}」`),
      false,
      'redundant start_task activity row must not render alongside TaskHandoffCard',
    );
    assert.equal(
      html.includes('bg-status-needs-you'),
      false,
      'settled start_task must never leave a stale orange needs-you dot',
    );
    assert.equal(
      html.includes(`已开始任务「${title}」`),
      false,
      'redundant 已开始任务 notice must be omitted when TaskHandoffCard already shows started state',
    );
    assert.equal(
      html.includes('开了任务'),
      false,
      'no standalone 开了任务 status line while running',
    );
    assert.ok(html.includes('agy'), 'running task card must show runtime');
    assert.ok(
      html.includes(formatTaskStartedAt(runningTask.createdAt)!),
      'running task card must show start time',
    );
  });

  test('Issue 2c: ended conversation task drops standalone status line, renders exactly one card with runtime + start time, handles SSE gap and reconnect dedupe, and keeps unrelated notices', () => {
    const title = '优化对话时间线任务卡片';
    const createdAt = new Date(2026, 11, 4, 2, 25).toISOString();
    const expectedStart = t('task.startedAt', { time: clockTime(createdAt) });
    const startedProposal: TaskProposal = {
      approvalId: 'apr-stop-1',
      title,
      runtime: 'agy',
      repository: 'ginkolic/quokka',
      branch: 'fix/drop-inline-task-status-line',
      where: 'ginkolic/quokka',
      summary: '去掉重复状态行并补执行器与开始时间',
      goal: '去掉重复状态行并补执行器与开始时间',
      willAsk: ['推送分支'],
      state: 'started',
      taskId: 't-stop-1',
      settledAt: createdAt,
    };
    const stoppedTask = makeTask('t-stop-1', {
      title,
      status: 'stopped',
      runtime: 'agy',
      createdAt,
      updatedAt: new Date(Date.parse(createdAt) + 180_000).toISOString(),
      durationMs: 180_000,
      turnCount: 2,
      prUrl: 'https://github.com/ginkolic/quokka/pull/188',
    });
    const failedTask = makeTask('t-fail-1', {
      title: '失败任务保留提示',
      status: 'failed',
      runtime: 'codex',
      createdAt,
      updatedAt: new Date(Date.parse(createdAt) + 60_000).toISOString(),
      durationMs: 60_000,
      error: '构建失败，请检查依赖版本',
    });
    const stuckTask = makeTask('t-watchdog-1', {
      title: '卡住的任务',
      status: 'running',
      runtime: 'pi',
      createdAt,
    });
    const waitingApproval: Approval = {
      id: 'apr-push-keep',
      taskId: 'assistant',
      runtime: 'assistant',
      effect: 'external-write',
      what: '推送分支到远端',
      where: 'ginkolic/quokka',
      preview: 'git push origin fix/drop-inline-task-status-line',
      reversible: false,
      confirmFloor: true,
      why: '公开发布',
      answers: ['once', 'deny'],
      state: 'waiting',
      createdAt,
    };

    // (1) SSE transition gap: task ended BEFORE the ended notice message arrives — card swaps
    //     in-place to ended TaskResultCard so there is never an empty gap or status line.
    const gapHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks: [stoppedTask],
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages: [
              {
                id: 10,
                at: createdAt,
                role: 'assistant',
                text: '任务已经发起。',
                proposals: [startedProposal],
              },
            ],
          },
        }),
      }),
    );
    assert.equal(
      countOccurrences(gapHtml, `href="/tasks/${stoppedTask.id}"`),
      1,
      'ended task without notice yet must still render one card in-place',
    );
    assert.equal(gapHtml.includes('开了任务'), false, 'must never render standalone 开了任务 line');
    assert.ok(gapHtml.includes('agy'), 'ended fallback card must show runtime');
    assert.ok(gapHtml.includes(expectedStart), 'ended fallback card must show start time');
    assert.ok(gapHtml.includes(`aria-label="${t('task.card.openAria', { title })}"`));
    assert.equal(gapHtml.includes('查看详情'), false, 'must not render redundant 查看详情 button');

    // (2) Steady state (and reconnect/history replay with duplicate ended notices):
    //     only ONE TaskResultCard renders, ZERO standalone status lines, and unrelated notices stay.
    const fullHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks: [stoppedTask, failedTask, stuckTask],
          approvals: { [waitingApproval.id]: waitingApproval },
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages: [
              {
                id: 10,
                at: createdAt,
                role: 'assistant',
                text: '任务已经发起。',
                proposals: [startedProposal],
              },
              {
                id: 11,
                at: createdAt,
                role: 'notice',
                text: `已开始任务「${title}」`,
                taskIds: [stoppedTask.id],
              },
              {
                id: 12,
                at: new Date(Date.parse(createdAt) + 170_000).toISOString(),
                role: 'notice',
                text: `任务「${title}」已停止`,
                taskIds: [stoppedTask.id],
              },
              {
                id: 13,
                at: new Date(Date.parse(createdAt) + 180_000).toISOString(),
                role: 'notice',
                text: `任务「${title}」已停止`,
                taskIds: [stoppedTask.id],
              },
              {
                id: 14,
                at: new Date(Date.parse(createdAt) + 185_000).toISOString(),
                role: 'notice',
                text: '任务「失败任务保留提示」失败：构建失败，请检查依赖版本',
                taskIds: [failedTask.id],
              },
              {
                id: 15,
                at: new Date(Date.parse(createdAt) + 190_000).toISOString(),
                role: 'notice',
                text: '任务「卡住的任务」可能异常：已超过 10 分钟没有新进展',
                taskIds: [stuckTask.id],
              },
            ],
          },
        }),
      }),
    );
    assert.equal(
      countOccurrences(fullHtml, `href="/tasks/${stoppedTask.id}"`),
      1,
      'ended task must render exactly one task card even with proposal + duplicate notices',
    );
    assert.equal(
      countOccurrences(
        fullHtml,
        `data-task-result-key="${taskResultKey(stoppedTask.id, 'turn:2')}"`,
      ),
      1,
    );
    assert.equal(fullHtml.includes('开了任务'), false, 'must not render 开了任务 status line');
    assert.equal(
      fullHtml.includes(`已开始任务「${title}」`),
      false,
      'must not render redundant 已开始任务 notice',
    );
    assert.ok(fullHtml.includes('agy'), 'ended TaskResultCard must show runtime');
    assert.ok(fullHtml.includes(expectedStart), 'ended TaskResultCard must show start time');
    assert.ok(fullHtml.includes('PR #188'), 'ended TaskResultCard keeps PR highlight');
    assert.equal(
      fullHtml.includes('2 轮'),
      true,
      'ended multi-turn TaskResultCard shows turn count in place',
    );
    assert.ok(
      fullHtml.includes(`aria-label="${t('task.card.openAria', { title })}"`),
      'whole-card link must announce 打开任务详情',
    );
    assert.ok(fullHtml.includes('after:inset-0'), 'whole-card click uses stretched semantic link');
    assert.ok(
      fullHtml.includes('focus-visible:after:outline-accent'),
      'whole-card link shows clear keyboard focus outline',
    );
    assert.equal(
      fullHtml.includes('查看详情'),
      false,
      'must not render redundant 查看详情 button alongside whole-card link',
    );
    // Sibling 继续指示 button is never nested inside the <a> element.
    assert.match(
      fullHtml,
      /<button[^>]*class="[^"]*relative z-10[^"]*"[^>]*>[\s\S]*?继续指示[\s\S]*?<\/button>/,
    );
    // Unrelated actionable notices and cards remain intact.
    assert.ok(fullHtml.includes('推送分支到远端'), 'waiting approval card must stay visible');
    assert.ok(
      fullHtml.includes('构建失败，请检查依赖版本'),
      'failed task card keeps failure details',
    );
    assert.ok(fullHtml.includes('已超过 10 分钟没有新进展'), 'watchdog alert notice stays visible');
  });

  test('Issue 2d: multi-turn task re-run updates one card in place without stale completion notices or key churn', () => {
    const title = '修复时间线重复卡片';
    const createdAt = '2026-12-05T07:10:00+08:00';
    const startedProposal: TaskProposal = {
      approvalId: 'apr-5959268d',
      title,
      runtime: 'agy',
      repository: 'ginkolic/quokka',
      branch: 'fix/timeline-single-task-card',
      where: 'ginkolic/quokka',
      summary: '合并同一任务的时间线卡片',
      goal: '合并同一任务的时间线卡片',
      willAsk: ['推送分支'],
      state: 'started',
      taskId: '5959268d',
      settledAt: createdAt,
    };
    const messages: ChatMessage[] = [
      {
        id: 10,
        at: createdAt,
        role: 'assistant',
        text: '已经交给执行器处理。',
        proposals: [startedProposal],
      },
      {
        id: 11,
        at: '2026-12-05T07:14:00+08:00',
        role: 'notice',
        text: `任务「${title}」已完成：我没有 push，已提交到本地。`,
        taskIds: ['5959268d'],
      },
      {
        id: 12,
        at: '2026-12-05T07:15:00+08:00',
        role: 'notice',
        text: `任务「${title}」已完成：已补齐单测。`,
        taskIds: ['5959268d'],
      },
      {
        id: 13,
        at: '2026-12-05T07:19:00+08:00',
        role: 'notice',
        text: `已继续任务「${title}」`,
        taskIds: ['5959268d'],
      },
    ];

    const runningTurn3 = makeTask('5959268d', {
      title,
      status: 'running',
      runtime: 'agy',
      branch: 'fix/timeline-single-task-card',
      prUrl: 'https://github.com/ginkolic/quokka/pull/205',
      currentStep: '推送分支到远端',
      turnCount: 3,
      createdAt,
      startedAt: '2026-12-05T07:19:00+08:00',
      updatedAt: '2026-12-05T07:19:15+08:00',
    });

    const runningHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks: [runningTurn3],
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages,
          },
        }),
      }),
    );

    assert.equal(
      countOccurrences(runningHtml, 'href="/tasks/5959268d"'),
      1,
      'multi-turn running task must render exactly one card',
    );
    assert.equal(
      runningHtml.includes('我没有 push'),
      false,
      'stale Turn 1 completion notice must never leak while Turn 3 is running',
    );
    assert.equal(
      runningHtml.includes(`已继续任务「${title}」`),
      false,
      'follow-up continuation notice must not add a separate status line',
    );
    assert.ok(runningHtml.includes('第 3 轮'), 'live card shows current turn number');
    assert.ok(runningHtml.includes('PR #205'), 'live card reflects updated PR link');

    // Once Turn 3 ends, the same single card updates in-place with final status, turns, duration, PR.
    const doneTurn3 = makeTask('5959268d', {
      title,
      status: 'done',
      runtime: 'agy',
      branch: 'fix/timeline-single-task-card',
      prUrl: 'https://github.com/ginkolic/quokka/pull/205',
      summary: '已推送分支并创建 PR #205。',
      turnCount: 3,
      durationMs: 240_000,
      createdAt,
      updatedAt: '2026-12-05T07:22:00+08:00',
    });
    const doneHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          tasks: [doneTurn3],
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: false,
            draft: '',
            messages,
          },
        }),
      }),
    );
    assert.equal(countOccurrences(doneHtml, 'href="/tasks/5959268d"'), 1);
    assert.equal(doneHtml.includes('我没有 push'), false);
    assert.ok(doneHtml.includes('3 轮'));
    assert.ok(doneHtml.includes('PR #205'));
    assert.ok(doneHtml.includes('运行 4 分钟'));

    // Notice-anchored card key stays stable by task.id across turn transitions (no remount jump).
    const noticeEntry = {
      kind: 'message' as const,
      message: messages[1]!,
    };
    assert.equal(
      stableConversationEntryKey(noticeEntry, {
        task: runningTurn3,
        resultId: 'turn:3',
        resultKey: taskResultKey('5959268d', 'turn:3'),
      }),
      stableConversationEntryKey(noticeEntry, {
        task: doneTurn3,
        resultId: 'turn:3',
        resultKey: taskResultKey('5959268d', 'turn:3'),
      }),
    );
  });

  test('Unified composer send/stop button: single button in-place, icon & aria-label switch, empty disabled, draft preserved, optimistic stop return', () => {
    const noopSettle = {
      moved: () => {},
      settling: () => false,
      guard: <Args extends unknown[]>(fn: (...args: Args) => void) => fn,
    };

    // 1. Full ChatPage while replying: exactly ONE composer action button (stop), no separate Stop bar button.
    const replyingPageHtml = renderToStaticMarkup(
      createElement(chatMod.ChatPage, {
        state: makeState({
          assistant: {
            runtime: 'pi · claude-sonnet',
            replying: true,
            draft: '正在整理方案…',
            messages: [
              { id: 1, at: '2026-12-04T02:25:00Z', role: 'user', text: '帮我分析这个问题' },
            ],
          },
        }),
      }),
    );
    assert.equal(
      countOccurrences(replyingPageHtml, 'data-composer-action='),
      1,
      'must render exactly one composer send/stop button while generating',
    );
    assert.ok(replyingPageHtml.includes('data-composer-action="stop"'));
    assert.ok(replyingPageHtml.includes('data-composer-icon="square"'));
    assert.ok(replyingPageHtml.includes(`aria-label="${t('assistant.stopGenerate')}"`));
    assert.equal(
      replyingPageHtml.includes(`>${t('assistant.stop')}<`),
      false,
      'must not render a second Stop button above the composer',
    );
    assert.equal(
      replyingPageHtml.includes('data-composer-action="send"'),
      false,
      'must not show send button alongside stop button',
    );

    // 2. Idle + empty input: send button with paper plane icon, aria-label="发送", disabled.
    const idleEmptyHtml = renderToStaticMarkup(
      createElement(chatMod.Composer, {
        offline: false,
        replying: false,
        stopRequested: false,
        vision: true,
        about: undefined,
        instructTarget: undefined,
        focusSignal: 0,
        fill: undefined,
        onAboutChange: () => {},
        onClearInstruct: () => {},
        onSend: async () => true,
        onStop: () => {},
        onInstruct: async () => true,
        onError: () => {},
        onPreview: () => {},
        settle: noopSettle,
      }),
    );
    assert.match(
      idleEmptyHtml,
      new RegExp(
        `<button[^>]*type="submit"[^>]*disabled=""[^>]*data-composer-action="send"[^>]*data-composer-icon="plane"[^>]*aria-label="${t('assistant.send')}"`,
      ),
    );

    // 3. Idle + non-empty draft: send button enabled with paper plane icon.
    const idleDraftHtml = renderToStaticMarkup(
      createElement(chatMod.Composer, {
        offline: false,
        replying: false,
        stopRequested: false,
        vision: true,
        initialText: '继续跟进',
        about: undefined,
        instructTarget: undefined,
        focusSignal: 0,
        fill: undefined,
        onAboutChange: () => {},
        onClearInstruct: () => {},
        onSend: async () => true,
        onStop: () => {},
        onInstruct: async () => true,
        onError: () => {},
        onPreview: () => {},
        settle: noopSettle,
      }),
    );
    assert.ok(idleDraftHtml.includes('data-composer-action="send"'));
    assert.ok(idleDraftHtml.includes('data-composer-icon="plane"'));
    assert.ok(idleDraftHtml.includes(`aria-label="${t('assistant.send')}"`));
    assert.doesNotMatch(
      idleDraftHtml,
      /<button[^>]*disabled=""[^>]*data-composer-action="send"/,
      'send button must be enabled when input has content',
    );

    // 4. Generating + draft text: draft is preserved and button switches to enabled Send so the user can queue a follow-up.
    const replyingDraftHtml = renderToStaticMarkup(
      createElement(chatMod.Composer, {
        offline: false,
        replying: true,
        stopRequested: false,
        vision: true,
        initialText: '草稿先留着',
        about: undefined,
        instructTarget: undefined,
        focusSignal: 0,
        fill: undefined,
        onAboutChange: () => {},
        onClearInstruct: () => {},
        onSend: async () => true,
        onStop: () => {},
        onInstruct: async () => true,
        onError: () => {},
        onPreview: () => {},
        settle: noopSettle,
      }),
    );
    assert.ok(
      replyingDraftHtml.includes('草稿先留着'),
      'draft text must be preserved while replying',
    );
    assert.ok(replyingDraftHtml.includes('data-composer-action="send"'));
    assert.ok(replyingDraftHtml.includes('data-composer-icon="plane"'));
    assert.ok(replyingDraftHtml.includes(`aria-label="${t('assistant.send')}"`));
    assert.doesNotMatch(
      replyingDraftHtml,
      /<button[^>]*disabled=""[^>]*data-composer-action="send"/,
      'send button must be enabled while generating with typed content so messages can be queued',
    );

    // 5. Immediately after clicking Stop (replying still true, stopRequested = true): reverts to Send immediately.
    const optimisticStopHtml = renderToStaticMarkup(
      createElement(chatMod.Composer, {
        offline: false,
        replying: true,
        stopRequested: true,
        vision: true,
        about: undefined,
        instructTarget: undefined,
        focusSignal: 0,
        fill: undefined,
        onAboutChange: () => {},
        onClearInstruct: () => {},
        onSend: async () => true,
        onStop: () => {},
        onInstruct: async () => true,
        onError: () => {},
        onPreview: () => {},
        settle: noopSettle,
      }),
    );
    assert.ok(optimisticStopHtml.includes('data-composer-action="send"'));
    assert.ok(optimisticStopHtml.includes('data-composer-icon="plane"'));
    assert.ok(optimisticStopHtml.includes(`aria-label="${t('assistant.send')}"`));
    assert.match(
      optimisticStopHtml,
      /<button[^>]*disabled=""[^>]*data-composer-action="send"/,
      'empty input after optimistic stop immediately shows disabled send button',
    );
  });

  test('Desktop chat collapses inline outline column into top drawer trigger when right task panel is open', () => {
    const state = makeState({
      assistant: {
        runtime: 'pi · claude-sonnet',
        replying: false,
        draft: '',
        messages: [
          { id: 1, at: '2026-12-04T02:25:00Z', role: 'user', text: '优化任务面板与目录栏布局' },
          { id: 2, at: '2026-12-04T02:25:10Z', role: 'assistant', text: '好的，已经整理好方案。' },
        ],
      },
    });
    const baseShell = {
      scrollRef: { current: null },
      openTaskPanel: () => {},
      closeTaskPanel: () => {},
      openReport: () => {},
      askAbout: () => {},
    };

    // 1. Task panel closed: inline sticky desktop outline renders; compact bar stays hidden on desktop.
    const closedHtml = renderToStaticMarkup(
      createElement(
        shellCtxMod.ShellContext.Provider,
        { value: { ...baseShell, panelTaskId: undefined, taskPanelOpen: false } },
        createElement(chatMod.ChatPage, { state }),
      ),
    );
    assert.ok(
      closedHtml.includes('data-desktop-outline=""'),
      'inline desktop outline column should render when task panel is closed',
    );
    assert.match(
      closedHtml,
      /data-outline-bar=""[^>]*desktop:hidden/,
      'compact outline bar stays desktop:hidden when inline column is shown',
    );

    // 2. Task panel open: inline outline column collapses away (no 3-column squeeze), and the
    //    compact outline bar stays desktop:hidden (no stacked second bar under QuokkaTopBar on
    //    desktop; the desktop outline drawer opens from QuokkaTopBar's right slot instead).
    const openHtml = renderToStaticMarkup(
      createElement(
        shellCtxMod.ShellContext.Provider,
        { value: { ...baseShell, panelTaskId: 't-1', taskPanelOpen: true } },
        createElement(chatMod.ChatPage, { state }),
      ),
    );
    assert.equal(
      openHtml.includes('data-desktop-outline=""'),
      false,
      'inline desktop outline column must collapse when task panel is open',
    );
    assert.ok(
      openHtml.includes('data-outline-bar=""'),
      'compact outline bar remains available on phone/tablet widths',
    );
    assert.match(
      openHtml,
      /data-outline-bar=""[^>]*desktop:hidden/,
      'compact outline bar must stay hidden on desktop so it never stacks below QuokkaTopBar',
    );
    assert.ok(
      openHtml.includes('优化任务面板与目录栏布局'),
      'compact outline bar keeps current topic title for phone/tablet',
    );
  });

  test('Issue 3: running task steps fold to summary + recent lines, and ended tasks collapse steps by default', () => {
    const makeSteps = (taskId: string, count: number, lastStatus: TaskStep['status']): TaskStep[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: idx + 1,
        taskId,
        at: `2026-12-03T10:0${Math.min(idx, 9)}:00Z`,
        kind: 'tool' as const,
        title: `工具步骤 ${idx + 1}`,
        status: idx === count - 1 ? lastStatus : 'done',
        ...(idx === count - 1 && lastStatus === 'failed' ? { detail: 'command failed' } : {}),
      }));

    // Pure view-model checks
    const eightSteps = makeSteps('t-run', 8, 'running');
    const foldedActive = taskPartsMod.selectVisibleTaskSteps({
      toolSteps: eightSteps,
      running: true,
      defaultCollapsed: false,
      expandedAll: false,
    });
    assert.equal(foldedActive.totalCount, 8);
    assert.equal(foldedActive.hiddenCount, 5);
    assert.equal(foldedActive.canToggle, true);
    assert.deepEqual(
      foldedActive.visibleSteps.map((s) => s.id),
      [6, 7, 8],
    );

    const expandedActive = taskPartsMod.selectVisibleTaskSteps({
      toolSteps: eightSteps,
      running: true,
      defaultCollapsed: false,
      expandedAll: true,
    });
    assert.equal(expandedActive.hiddenCount, 0);
    assert.equal(expandedActive.visibleSteps.length, 8);

    const foldedEnded = taskPartsMod.selectVisibleTaskSteps({
      toolSteps: eightSteps,
      running: false,
      defaultCollapsed: true,
      expandedAll: false,
    });
    assert.equal(foldedEnded.totalCount, 8);
    assert.equal(foldedEnded.hiddenCount, 8);
    assert.equal(foldedEnded.visibleSteps.length, 0);
    assert.equal(foldedEnded.canToggle, true);

    // 1. Running TaskPage: hides routine read steps from the stream, shows QuokkaEatingMark + calm phase,
    //    and exposes the full step count in the inspector's Task Info row (DESIGN 4, 11).
    const runningTask = makeTask('t-run', {
      status: 'running',
      currentStep: '读取 · src/file-8.ts',
    });
    const exploratorySteps: TaskStep[] = Array.from({ length: 8 }, (_, idx) => ({
      id: idx + 1,
      taskId: runningTask.id,
      at: `2026-12-03T10:0${Math.min(idx, 9)}:00Z`,
      kind: 'tool',
      category: 'read',
      title: `读取 · src/file-${idx + 1}.ts`,
      status: idx === 7 ? 'running' : 'done',
    }));
    const runningHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: runningTask.id,
        from: 'today',
        state: makeState({ tasks: [runningTask] }),
        initialSteps: exploratorySteps,
      }),
    );
    assert.ok(runningHtml.includes('qk-eating-head'));
    assert.ok(runningHtml.includes(t('assistant.livePhase.searching')));
    assert.ok(runningHtml.includes(t('task.session.stepsCount', { count: 8 })));
    assert.ok(!runningHtml.includes('src/file-1.ts'), 'routine steps stay out of main stream');
    assert.ok(!runningHtml.includes('src/file-7.ts'), 'finished steps stay out of main stream');
    assert.ok(
      runningHtml.includes('src/file-8.ts'),
      'only the current step shows, under the phase',
    );

    // 2. Done TaskPage: conclusion shown prominently; routine steps stay out of stream and move to Task Info.
    const doneTask = makeTask('t-done', {
      status: 'done',
      summary: '已完成全部修复并通过验证。',
    });
    const doneExploratorySteps: TaskStep[] = exploratorySteps.map((s) => ({
      ...s,
      taskId: doneTask.id,
      status: 'done',
    }));
    const doneHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: doneTask.id,
        from: 'today',
        state: makeState({ tasks: [doneTask] }),
        initialSteps: doneExploratorySteps,
      }),
    );
    assert.ok(doneHtml.includes('已完成全部修复并通过验证。'));
    assert.ok(doneHtml.includes(t('task.session.stepsCount', { count: 8 })));
    assert.ok(!doneHtml.includes('src/file-1.ts'), 'routine steps omitted from done stream');

    // 3. Failed TaskPage: error summary shown prominently; all tool steps (including failed ones) stay in Task Info Execution Steps.
    const failedTask = makeTask('t-fail', {
      status: 'failed',
      error: '测试超时',
    });
    const failedSteps: TaskStep[] = [
      ...exploratorySteps
        .slice(0, 7)
        .map((s) => ({ ...s, taskId: failedTask.id, status: 'done' as const })),
      {
        id: 8,
        taskId: failedTask.id,
        at: '2026-12-03T10:08:00Z',
        kind: 'tool',
        category: 'command',
        title: '运行 · pnpm test',
        status: 'failed',
        detail: 'command failed',
      },
    ];
    const failedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: failedTask.id,
        from: 'today',
        state: makeState({ tasks: [failedTask] }),
        initialSteps: failedSteps,
      }),
    );
    assert.ok(failedHtml.includes('测试超时'));
    assert.ok(
      !failedHtml.includes(t('assistant.activity.failedSingle', { label: '运行 · pnpm test' })),
    );
    assert.ok(failedHtml.includes(t('task.session.stepsCountFailed', { count: 8, failed: 1 })));
    assert.ok(!failedHtml.includes('src/file-1.ts'), 'routine steps stay hidden in stream');
    assert.ok(
      !failedHtml.includes('运行 · pnpm test'),
      'failed tool steps stay out of main stream',
    );

    // 4. Stopped TaskPage: stopped summary shown prominently; routine steps stay in Task Info.
    const stoppedTask = makeTask('t-stop', {
      status: 'stopped',
      summary: '已处理一半后手动停止。',
    });
    const stoppedHtml = renderToStaticMarkup(
      createElement(taskMod.TaskPage, {
        id: stoppedTask.id,
        from: 'today',
        state: makeState({ tasks: [stoppedTask] }),
        initialSteps: exploratorySteps.map((s) => ({
          ...s,
          taskId: stoppedTask.id,
          status: 'done' as const,
        })),
      }),
    );
    assert.ok(stoppedHtml.includes('已处理一半后手动停止。'));
    assert.ok(stoppedHtml.includes(t('task.session.stepsCount', { count: 8 })));
    assert.ok(!stoppedHtml.includes('src/file-1.ts'), 'routine steps omitted from stopped stream');
  });
});
