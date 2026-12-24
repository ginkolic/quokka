// Tests for the conversation task handoff card (#114, Today redesign §5.4, §4.4.2, §8):
// three outcomes (开始 / 改一下 / 先不用), replying-period revise disable & reason, live SSE
// proposal merging, 500ms double-click settle guard, and rendered web markup.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { Approval, ChatMessage, Task, TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import {
  collectOrphanProposals,
  collectProposalsForMessageIds,
  createHandoffController,
  filterVisibleProposals,
  formatHandoffContext,
  formatHandoffSettledText,
  formatHandoffWhyAsk,
  formatHandoffWillAsk,
  formatHandoffWorker,
  hasDistinctProposalGoal,
  resolveLiveProposal,
  submitProposalDecision,
} from '../src/lib/task-handoff.ts';
import { createSettleGuard, SETTLE_MS } from '../src/lib/ui-primitives.ts';

type CardModule = typeof import('../src/components/task-handoff-card.tsx');

function makeProposal(overrides: Partial<TaskProposal> = {}): TaskProposal {
  return {
    approvalId: 'apr-handoff-1',
    title: '修复窄屏下登录按钮错位（#140）',
    runtime: 'codex',
    repository: 'acme/web',
    branch: 'fix-140-login',
    where: 'acme/web',
    summary: '在 360 像素宽复现，修好按钮的位置，补一条窄屏截图测试',
    goal: '在 360 像素宽复现并修复按钮位置，补充窄屏截图测试。',
    willAsk: ['推送分支', '在 #140 发评论'],
    state: 'waiting',
    ...overrides,
  };
}

function makeApproval(proposal: TaskProposal, overrides: Partial<Approval> = {}): Approval {
  return {
    id: proposal.approvalId,
    taskId: 'assistant',
    runtime: 'assistant',
    effect: 'local-write',
    what: `开始任务「${proposal.title}」`,
    where: proposal.where,
    preview: proposal.goal,
    reversible: true,
    confirmFloor: false,
    why: '执行器会在独立工作区里改代码',
    answers: ['once', 'revise', 'deny'],
    state:
      proposal.state === 'waiting'
        ? 'waiting'
        : proposal.state === 'started'
          ? 'approved'
          : proposal.state === 'skipped'
            ? 'denied'
            : 'void',
    createdAt: '2026-12-01T00:11:00Z',
    proposal,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-140',
    title: '修复窄屏下登录按钮错位（#140）',
    goal: '在 360 像素宽复现并修复按钮位置',
    status: 'running',
    runtime: 'codex',
    createdAt: '2026-12-01T00:13:00Z',
    updatedAt: '2026-12-01T00:13:30Z',
    ...overrides,
  };
}

describe('web task handoff logic and outcomes', () => {
  test('formats worker, willAsk, and non-started settled copy, and filters proposals already shown as TaskResultCard', () => {
    const base = makeProposal({ model: 'gpt-5', thinking: 'high' });
    assert.equal(formatHandoffWorker(base), 'codex · gpt-5 · high');
    assert.equal(formatHandoffWillAsk(base), '推送分支、在 #140 发评论');
    assert.equal(formatHandoffWillAsk(makeProposal({ willAsk: [] })), t('handoff.willAskNone'));

    const settledAt = new Date(2026, 11, 1, 8, 13).toISOString();
    const started = makeProposal({ state: 'started', taskId: 'task-140', settledAt });
    const waiting = makeProposal({ approvalId: 'apr-waiting', state: 'waiting' });
    const skipped = makeProposal({ approvalId: 'apr-skipped', state: 'skipped' });

    // filterVisibleProposals hides started proposals whose task already has a TaskResultCard,
    // while preserving active tasks, waiting proposals, and non-started outcomes.
    assert.deepEqual(
      filterVisibleProposals([started, waiting, skipped], {
        resultCardTaskIds: new Set(['task-140']),
      }).map((p) => p.approvalId),
      ['apr-waiting', 'apr-skipped'],
    );
    assert.deepEqual(
      filterVisibleProposals([started, waiting], {
        resultCardTaskIds: new Set(['other-task']),
      }).map((p) => p.approvalId),
      ['apr-handoff-1', 'apr-waiting'],
    );
    // Live SSE settled approval with started+taskId is also suppressed once result card exists.
    assert.deepEqual(
      filterVisibleProposals([makeProposal({ approvalId: 'apr-live', state: 'waiting' })], {
        settled: {
          'apr-live': makeApproval(
            makeProposal({ approvalId: 'apr-live', state: 'started', taskId: 'task-140' }),
          ),
        },
        resultCardTaskIds: new Set(['task-140']),
      }),
      [],
    );

    assert.equal(
      formatHandoffSettledText(makeProposal({ state: 'skipped' })),
      '没开任务 · 你选了先不用。想修时说一声就行。',
    );
    assert.equal(
      formatHandoffSettledText(makeProposal({ state: 'revised', settledAt })),
      '08:13 已让助手按你的意见修改',
    );
    assert.equal(
      formatHandoffSettledText(makeProposal({ state: 'expired' })),
      t('handoff.expired'),
    );
    assert.equal(formatHandoffSettledText(makeProposal({ state: 'void' })), t('handoff.void'));
  });

  test('resolveLiveProposal prefers started+taskId and separates inline vs orphan proposals', () => {
    const waiting = makeProposal();
    const intermediateSettled = makeApproval(makeProposal({ state: 'waiting' }), {
      state: 'approved',
    });
    const localStarted = makeProposal({
      state: 'started',
      taskId: 'task-140',
      settledAt: '2026-12-01T00:13:00Z',
    });

    // Even when SSE #1 has approved+waiting, local HTTP 200 started+taskId wins.
    assert.equal(
      resolveLiveProposal(waiting, { settled: intermediateSettled, local: localStarted }).taskId,
      'task-140',
    );

    // Collecting attached vs orphan proposals avoids duplication while catching mid-stream ones.
    const msg1: ChatMessage = {
      id: 10,
      at: '2026-12-01T00:11:00Z',
      role: 'assistant',
      text: '',
      proposals: [waiting],
    };
    assert.equal(collectProposalsForMessageIds([10, 11], [msg1]).length, 1);

    const orphanProp = makeProposal({ approvalId: 'apr-orphan' });
    const approvals = {
      [waiting.approvalId]: makeApproval(waiting),
      [orphanProp.approvalId]: makeApproval(orphanProp),
    };
    const renderedIds = new Set([10]);
    assert.deepEqual(
      collectOrphanProposals([msg1], approvals, {}, renderedIds).map((p) => p.approvalId),
      ['apr-orphan'],
    );
    // While msg1 is still pending in livePrefixActivity (not yet in renderedIds), both show as orphans.
    assert.deepEqual(
      collectOrphanProposals([msg1], approvals, {}, new Set()).map((p) => p.approvalId),
      ['apr-handoff-1', 'apr-orphan'],
    );

    // Unwatched routine proposals (whose messages are internal and never in main chat) are never
    // treated as main-conversation orphan proposals, whether waiting or settled.
    const routineWaiting = makeProposal({
      approvalId: 'apr-routine-waiting',
      reasonCode: 'proposal_unwatched',
    });
    const routineStarted = makeProposal({
      approvalId: 'apr-routine-started',
      state: 'started',
      taskId: 'task-routine',
      reasonCode: 'proposal_unwatched',
    });
    assert.deepEqual(
      collectOrphanProposals(
        [msg1],
        {
          ...approvals,
          [routineWaiting.approvalId]: makeApproval(routineWaiting, {
            reasonCode: 'proposal_unwatched',
            expiresAt: '2026-12-01T00:26:00Z',
          }),
        },
        {
          [routineStarted.approvalId]: makeApproval(routineStarted, {
            reasonCode: 'proposal_unwatched',
            expiresAt: '2026-12-01T00:26:00Z',
          }),
        },
        renderedIds,
      ).map((p) => p.approvalId),
      ['apr-orphan'],
    );
  });

  test('handles all three outcomes: 开始, 改一下 (with replying guard + 409), and 先不用', async () => {
    // 1. 开始 -> started with taskId
    let clock = 10_000;
    const settleStart = createSettleGuard({ now: () => clock });
    const opened: string[] = [];
    const startCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: settleStart,
      isReplying: () => false,
      isOffline: () => false,
      submit: async (decision) => {
        assert.deepEqual(decision, { answer: 'once' });
        const next = makeProposal({
          state: 'started',
          taskId: 'task-140',
          settledAt: '2026-12-01T00:13:00Z',
        });
        return { ok: true, approval: makeApproval(next) };
      },
      onOpenTask: (id) => opened.push(id),
    });

    assert.equal(await startCtrl.start(), true);
    assert.equal(startCtrl.snapshot().proposal.state, 'started');
    assert.equal(startCtrl.snapshot().proposal.taskId, 'task-140');
    clock += SETTLE_MS;
    assert.equal(startCtrl.openTask(), true);
    assert.deepEqual(opened, ['task-140']);

    // 2. 改一下 -> disabled while assistant is replying, works once idle, handles 409
    let replying = true;
    const settleRevise = createSettleGuard({ now: () => clock });
    const payloads: unknown[] = [];
    const reviseCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: settleRevise,
      isReplying: () => replying,
      isOffline: () => false,
      submit: async (decision) => {
        payloads.push(decision);
        const next = makeProposal({
          state: 'revised',
          feedback: decision.answer === 'revise' ? decision.feedback : '',
          settledAt: '2026-12-01T00:14:00Z',
        });
        return { ok: true, approval: makeApproval(next) };
      },
    });

    assert.equal(reviseCtrl.canRevise(), false);
    assert.equal(reviseCtrl.openRevise(), false);
    assert.equal(await reviseCtrl.submitRevise('换用 pi'), false);
    assert.equal(reviseCtrl.snapshot().error, t('handoff.reviseDisabledReplying'));
    assert.equal(payloads.length, 0);

    replying = false;
    assert.equal(reviseCtrl.canRevise(), true);
    assert.equal(reviseCtrl.openRevise(), true);
    clock += SETTLE_MS;
    assert.equal(await reviseCtrl.submitRevise('换用 pi，顺便补单测'), true);
    assert.deepEqual(payloads, [{ answer: 'revise', feedback: '换用 pi，顺便补单测' }]);
    assert.equal(reviseCtrl.snapshot().proposal.state, 'revised');

    // 409 response surfaces daemon error without collapsing the card
    clock += SETTLE_MS;
    const conflictCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: createSettleGuard({ now: () => clock }),
      isReplying: () => false,
      isOffline: () => false,
      submit: async () => ({ ok: false, status: 409, message: t('assistant.busy') }),
    });
    assert.equal(await conflictCtrl.submitRevise('改分支名'), false);
    assert.equal(conflictCtrl.snapshot().proposal.state, 'waiting');
    assert.equal(conflictCtrl.snapshot().error, t('assistant.busy'));

    // 3. 先不用 -> skipped
    const skipCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: createSettleGuard({ now: () => clock }),
      isReplying: () => false,
      isOffline: () => false,
      submit: async (decision) => {
        assert.deepEqual(decision, { answer: 'deny' });
        const next = makeProposal({ state: 'skipped', settledAt: '2026-12-01T00:15:00Z' });
        return { ok: true, approval: makeApproval(next) };
      },
    });
    assert.equal(await skipCtrl.skip(), true);
    assert.equal(skipCtrl.snapshot().proposal.state, 'skipped');
    assert.equal(
      formatHandoffSettledText(skipCtrl.snapshot().proposal),
      '没开任务 · 你选了先不用。想修时说一声就行。',
    );
  });

  test('double-clicking 开始 or 先不用 hits nothing for 500ms after card collapse', async () => {
    // Case A: double-click on 开始 (and accidental click landing on 查看 result row within 500ms)
    let clock = 20_000;
    const settle = createSettleGuard({ now: () => clock });
    let submitCount = 0;
    let openedCount = 0;

    const ctrl = createHandoffController({
      proposal: makeProposal(),
      settle,
      isReplying: () => false,
      isOffline: () => false,
      submit: async () => {
        submitCount += 1;
        // Simulate 150ms round-trip before the card collapses into the result row.
        clock += 150;
        return {
          ok: true,
          approval: makeApproval(
            makeProposal({
              state: 'started',
              taskId: 'task-140',
              settledAt: '2026-12-01T00:13:00Z',
            }),
          ),
        };
      },
      onOpenTask: () => {
        openedCount += 1;
      },
    });

    const firstClick = ctrl.start();
    // Immediate second click at t=50ms hits nothing.
    clock += 50;
    assert.equal(await ctrl.start(), false);
    assert.equal(await ctrl.skip(), false);
    assert.equal(await firstClick, true);
    assert.equal(submitCount, 1);

    // Card collapsed at t = 20_200; clicks within 500ms after collapse hit nothing.
    clock += 200;
    assert.equal(ctrl.openTask(), false);
    clock += 299; // 499ms after collapse
    assert.equal(ctrl.openTask(), false);
    assert.equal(openedCount, 0);

    // At exactly 500ms after collapse, clicking 查看 works.
    clock += 1;
    assert.equal(ctrl.openTask(), true);
    assert.equal(openedCount, 1);

    // Case B: double-click on 先不用 blocks any neighboring guarded handler for 500ms after collapse
    let skipClock = 30_000;
    const skipSettle = createSettleGuard({ now: () => skipClock });
    let skipSubmits = 0;
    let underneathHits = 0;
    const underneathAction = skipSettle.guard(() => {
      underneathHits += 1;
    });

    const skipCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: skipSettle,
      isReplying: () => false,
      isOffline: () => false,
      submit: async () => {
        skipSubmits += 1;
        skipClock += 100;
        return {
          ok: true,
          approval: makeApproval(makeProposal({ state: 'skipped' })),
        };
      },
    });

    const firstSkip = skipCtrl.skip();
    assert.equal(await skipCtrl.skip(), false);
    assert.equal(await firstSkip, true);
    assert.equal(skipSubmits, 1);

    // Second click lands on whatever shifted up under the pointer within 500ms of collapse.
    skipClock += 499;
    underneathAction();
    assert.equal(underneathHits, 0);

    skipClock += 1;
    underneathAction();
    assert.equal(underneathHits, 1);
  });

  test('submitProposalDecision serializes once, deny, and revise+feedback payloads', async () => {
    const calls: { url: string; body: string }[] = [];
    const fakeFetch: typeof globalThis.fetch = (async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(JSON.stringify(makeApproval(makeProposal({ state: 'revised' }))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;

    const res = await submitProposalDecision(
      'apr-1',
      { answer: 'revise', feedback: '改用 pi' },
      { base: '/api', fetch: fakeFetch },
    );
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, '/api/approvals/apr-1/decision');
    assert.deepEqual(JSON.parse(calls[0]!.body), { answer: 'revise', feedback: '改用 pi' });
  });
});

describe('web TaskHandoffCard rendered markup', () => {
  let mod: CardModule;

  before(async () => {
    mod = await loadWebModule<CardModule>('/src/components/task-handoff-card.tsx');
  });

  test('renders waiting handoff card anatomy and disables 改一下 with reason while replying', () => {
    const proposal = makeProposal();
    const idleHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal,
        tasks: [],
        replying: false,
        offline: false,
      }),
    );

    assert.ok(idleHtml.includes(t('handoff.header')));
    assert.ok(idleHtml.includes(proposal.title));
    assert.ok(idleHtml.includes(t('handoff.field.worker')));
    assert.ok(idleHtml.includes(t('handoff.field.where')));
    assert.ok(idleHtml.includes(t('handoff.field.what')));
    assert.ok(idleHtml.includes(t('handoff.field.willAsk')));
    assert.ok(idleHtml.includes('acme/web'));
    assert.ok(idleHtml.includes(t('handoff.newBranch')));
    assert.ok(idleHtml.includes('fix-140-login'));
    assert.ok(idleHtml.includes('推送分支、在 #140 发评论'));
    assert.ok(idleHtml.includes(t('handoff.start')));
    assert.ok(idleHtml.includes(t('handoff.revise')));
    assert.ok(idleHtml.includes(t('handoff.skip')));
    assert.ok(!idleHtml.includes(t('handoff.reviseDisabledReplying')));

    const replyingHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal,
        tasks: [],
        replying: true,
        offline: false,
      }),
    );
    assert.ok(replyingHtml.includes(t('handoff.reviseDisabledReplying')));
    assert.match(
      replyingHtml,
      new RegExp(`<button[^>]*disabled=""[^>]*>${t('handoff.revise')}</button>`),
    );
  });

  test('renders unified live card while active with runtime and start time, swaps in-place when ended without result card, yields when result card exists, and preserves non-started lines', () => {
    const startedAt = new Date(2026, 11, 1, 8, 13).toISOString();
    const now = Date.parse(startedAt) + 120_000;

    // 1. Just created (task not yet in tasks list): still shows a visible live card (no empty gap).
    const creatingHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal({ state: 'started', taskId: 'task-140', settledAt: startedAt }),
        tasks: [],
        now,
        replying: false,
        offline: false,
      }),
    );
    assert.ok(creatingHtml.includes('修复窄屏下登录按钮错位（#140）'));
    assert.ok(creatingHtml.includes('codex'));
    assert.ok(creatingHtml.includes(t('task.startedAt', { time: '08:13' })));
    assert.ok(creatingHtml.includes(t('handoff.startedPreparing')));
    assert.equal(creatingHtml.includes('开了任务'), false);

    // 2. Running task: shows status, step, runtime, start time, and elapsed time.
    const startedHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal({ state: 'started', taskId: 'task-140', settledAt: startedAt }),
        tasks: [
          makeTask({
            status: 'running',
            currentStep: '正在复现',
            createdAt: startedAt,
            startedAt,
          }),
        ],
        now,
        replying: false,
        offline: false,
      }),
    );
    assert.match(startedHtml, /<a\b[^>]*href="\/tasks\/task-140"/);
    assert.ok(
      startedHtml.includes(
        `aria-label="${t('task.card.openAria', { title: '修复窄屏下登录按钮错位（#140）' })}"`,
      ),
    );
    assert.ok(startedHtml.includes('修复窄屏下登录按钮错位（#140）'));
    assert.ok(startedHtml.includes('正在复现'));
    assert.ok(startedHtml.includes('codex'));
    assert.ok(startedHtml.includes(t('task.startedAt', { time: '08:13' })));
    // The running time says it is at work, so the status word is for screen readers only.
    assert.ok(startedHtml.includes('<span class="sr-only">进行中</span>'));
    assert.equal(startedHtml.split('进行中').length - 1, 1);
    assert.ok(startedHtml.includes('qk-working-ring'));
    assert.ok(startedHtml.includes('focus-visible:outline-accent'));
    assert.equal(startedHtml.includes('>查看<'), false, 'must not render redundant 查看 label');
    assert.equal(startedHtml.includes('开了任务'), false);

    // 3. Ended task without a separate TaskResultCard in the conversation: swaps in-place to
    //    TaskResultCard (never renders the removed "开了任务" status line).
    const endedFallbackHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal({ state: 'started', taskId: 'task-140', settledAt: startedAt }),
        tasks: [
          makeTask({
            status: 'done',
            createdAt: startedAt,
            updatedAt: new Date(now).toISOString(),
            durationMs: 120_000,
          }),
        ],
        now,
        replying: false,
        offline: false,
      }),
    );
    assert.match(endedFallbackHtml, /<a\b[^>]*href="\/tasks\/task-140"/);
    assert.ok(
      endedFallbackHtml.includes(
        `aria-label="${t('task.card.openAria', { title: '修复窄屏下登录按钮错位（#140）' })}"`,
      ),
    );
    assert.ok(endedFallbackHtml.includes('codex'));
    assert.ok(endedFallbackHtml.includes(t('task.startedAt', { time: '08:13' })));
    assert.ok(endedFallbackHtml.includes(t('task.status.done')));
    assert.ok(endedFallbackHtml.includes('after:inset-0'));
    assert.equal(
      endedFallbackHtml.includes('查看详情'),
      false,
      'must not render redundant 查看详情 button',
    );
    assert.equal(
      endedFallbackHtml.includes('开了任务'),
      false,
      'ended proposal must never render standalone 开了任务 status line',
    );

    // 4. Ended task when conversation already has its TaskResultCard: yields silently (empty markup).
    const yieldedHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffList, {
        proposals: [makeProposal({ state: 'started', taskId: 'task-140', settledAt: startedAt })],
        tasks: [makeTask({ status: 'done', createdAt: startedAt })],
        resultCardTaskIds: new Set(['task-140']),
        now,
        replying: false,
        offline: false,
      }),
    );
    assert.equal(yieldedHtml, '', 'started proposal yields completely when TaskResultCard exists');

    const skippedHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal({ state: 'skipped', settledAt: startedAt }),
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(skippedHtml.includes('没开任务 · 你选了先不用。想修时说一声就行。'));

    const revisedHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal({ state: 'revised', feedback: '改用 pi', settledAt: startedAt }),
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(revisedHtml.includes('08:13 已让助手按你的意见修改'));
  });

  test('discloses attached context items, distinct goal controls, and supports inline goal editing', async () => {
    const withContext = makeProposal({
      contextItems: ['记忆：2 条', '图片：1 张', '含参考资料'],
    });
    assert.equal(formatHandoffContext(withContext), '记忆：2 条、图片：1 张、含参考资料');
    assert.equal(formatHandoffContext(makeProposal()), undefined);
    assert.equal(hasDistinctProposalGoal(withContext), true);
    assert.equal(
      hasDistinctProposalGoal(makeProposal({ summary: '同一句话', goal: '同一句话' })),
      false,
    );

    const html = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: withContext,
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(html.includes(t('handoff.field.context')));
    assert.ok(html.includes('记忆：2 条、图片：1 张、含参考资料'));
    assert.ok(html.includes(t('handoff.showGoal')));
    assert.ok(html.includes(t('handoff.editGoal')));

    // Controller start(editedGoal) rejects blank edits and sends `content` when changed.
    const sent: unknown[] = [];
    const ctrl = createHandoffController({
      proposal: withContext,
      settle: createSettleGuard({ now: () => 10_000 }),
      isReplying: () => false,
      isOffline: () => false,
      submit: async (decision) => {
        sent.push(decision);
        return {
          ok: true,
          approval: makeApproval(
            makeProposal({ state: 'started', taskId: 'task-edited', goal: '新的任务目标' }),
          ),
        };
      },
    });
    assert.equal(await ctrl.start('   '), false);
    assert.equal(ctrl.snapshot().error, t('handoff.editGoalEmpty'));
    assert.equal(await ctrl.start('新的任务目标'), true);
    assert.deepEqual(sent, [{ answer: 'once', content: '新的任务目标' }]);
  });

  test('renders expandable why-ask row by reasonCode and omits row cleanly for legacy proposals (#183)', () => {
    const whyView = formatHandoffWhyAsk(
      makeProposal({
        reasonCode: 'auto_high_risk',
        approvalMode: 'auto',
        reason: '涉及安装依赖与登录鉴权',
      }),
    );
    assert.ok(whyView);
    assert.equal(whyView.short, t('approval.reason.autoHighRisk.short'));
    assert.equal(whyView.detail, t('approval.reason.autoHighRisk.detail'));
    assert.equal(whyView.modeLabel, t('approval.mode.auto'));
    assert.equal(whyView.note, '涉及安装依赖与登录鉴权');

    // Legacy proposal with no reason fields returns undefined -> no empty row.
    assert.equal(formatHandoffWhyAsk(makeProposal()), undefined);

    const withReasonHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal({
          reasonCode: 'concurrent_repo_task',
          approvalMode: 'auto',
        }),
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(withReasonHtml.includes(t('handoff.field.whyAsk')));
    assert.ok(withReasonHtml.includes(t('approval.reason.concurrentRepoTask.short')));
    assert.ok(withReasonHtml.includes('aria-expanded="false"'));

    const legacyHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: makeProposal(),
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.equal(
      legacyHtml.includes(t('handoff.field.whyAsk')),
      false,
      'legacy proposal without reason fields does not render an empty why-ask row',
    );
  });

  test('renders detached repo copy, local branch, in-place write caution, and read-only context disclosure', () => {
    const { branch: _b1, ...detachedBase } = makeProposal();
    const detachedHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: detachedBase,
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(detachedHtml.includes(t('handoff.detachedCopy')));

    const { repository: _r1, branch: _b2, ...localBase } = makeProposal();
    const inPlaceHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: {
          ...localBase,
          where: 'Notes（local-notes）',
          inPlaceWrite: true,
          context: '### User (#10 · 09:00)\n不要改动历史归档目录。',
          contextItems: ['关联对话（1 轮）', '个人偏好'],
        },
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(inPlaceHtml.includes('Notes（local-notes）'));
    assert.ok(inPlaceHtml.includes(t('handoff.inPlaceWrite')));
    assert.ok(inPlaceHtml.includes(t('handoff.showContext')));

    const localGitHtml = renderToStaticMarkup(
      React.createElement(mod.TaskHandoffCard, {
        proposal: {
          ...localBase,
          where: 'WebApp（local-app）',
          branch: 'fix-local',
        },
        tasks: [],
        replying: false,
        offline: false,
      }),
    );
    assert.ok(localGitHtml.includes('WebApp（local-app）'));
    assert.ok(localGitHtml.includes(t('handoff.newBranch')));
    assert.ok(localGitHtml.includes('fix-local'));
  });
});
