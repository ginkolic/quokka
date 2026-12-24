// Tests for the mobile conversation task handoff card (#114, Today redesign §5.4, §4.4.2, §8):
// three outcomes (开始 / 改一下 / 先不用), replying-period revise disable & reason, live SSE
// proposal merging, 500ms double-tap settle guard, and mobile component token/UI contracts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Approval, ChatMessage, Task, TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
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
    currentStep: '正在复现',
    createdAt: '2026-12-01T00:13:00Z',
    updatedAt: '2026-12-01T00:13:30Z',
    ...overrides,
  };
}

describe('mobile task handoff logic and outcomes', () => {
  test('formats fields, settled copy, and filters proposals already shown as MobileTaskResultCard', () => {
    const settledAt = new Date(2026, 11, 1, 8, 13).toISOString();
    assert.equal(formatHandoffWorker(makeProposal({ model: 'gpt-5' })), 'codex · gpt-5');
    assert.equal(formatHandoffWillAsk(makeProposal()), '推送分支、在 #140 发评论');
    assert.deepEqual(
      filterVisibleProposals(
        [
          makeProposal({
            approvalId: 'apr-started',
            state: 'started',
            taskId: 'task-140',
            settledAt,
          }),
          makeProposal({ approvalId: 'apr-waiting', state: 'waiting' }),
          makeProposal({ approvalId: 'apr-skipped', state: 'skipped' }),
        ],
        { resultCardTaskIds: new Set(['task-140']) },
      ).map((p) => p.approvalId),
      ['apr-waiting', 'apr-skipped'],
    );
    assert.equal(
      formatHandoffSettledText(makeProposal({ state: 'skipped' })),
      '没开任务 · 你选了先不用。想修时说一声就行。',
    );
    assert.equal(
      formatHandoffSettledText(makeProposal({ state: 'revised', settledAt })),
      '08:13 已让助手按你的意见修改',
    );
  });

  test('resolves live SSE proposals and separates inline vs orphan proposals', () => {
    const waiting = makeProposal();
    const settledStarted = makeApproval(
      makeProposal({ state: 'started', taskId: 'task-140', settledAt: '2026-12-01T00:13:00Z' }),
    );
    assert.equal(resolveLiveProposal(waiting, { settled: settledStarted }).state, 'started');

    const msg: ChatMessage = {
      id: 21,
      at: '2026-12-01T00:11:00Z',
      role: 'assistant',
      text: '点开始后动手。',
      proposals: [waiting],
    };
    assert.equal(collectProposalsForMessageIds([21], [msg]).length, 1);
    assert.equal(
      collectOrphanProposals(
        [msg],
        { [waiting.approvalId]: makeApproval(waiting) },
        {},
        new Set([21]),
      ).length,
      0,
    );

    // Unwatched routine proposals stay out of main conversation orphan proposals in all states.
    const routineStarted = makeProposal({
      approvalId: 'apr-routine-1',
      state: 'started',
      taskId: 'task-routine',
      reasonCode: 'proposal_unwatched',
    });
    const routineWaiting = makeProposal({
      approvalId: 'apr-routine-2',
      state: 'waiting',
      reasonCode: 'proposal_unwatched',
    });
    assert.deepEqual(
      collectOrphanProposals(
        [msg],
        {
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
        new Set([21]),
      ),
      [],
    );
  });

  test('handles 开始, 改一下 (disabled while replying + 409), and 先不用', async () => {
    let clock = 5_000;
    const settle = createSettleGuard({ now: () => clock });
    let openedId: string | undefined;

    const startCtrl = createHandoffController({
      proposal: makeProposal(),
      settle,
      isReplying: () => false,
      isOffline: () => false,
      submit: async (decision) => {
        assert.deepEqual(decision, { answer: 'once' });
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
      onOpenTask: (id) => {
        openedId = id;
      },
    });

    assert.equal(await startCtrl.start(), true);
    assert.equal(startCtrl.snapshot().proposal.state, 'started');
    clock += SETTLE_MS;
    assert.equal(startCtrl.openTask(), true);
    assert.equal(openedId, 'task-140');

    let replying = true;
    const reviseCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: createSettleGuard({ now: () => clock }),
      isReplying: () => replying,
      isOffline: () => false,
      submit: async (decision) => {
        assert.deepEqual(decision, { answer: 'revise', feedback: '改用 pi' });
        return {
          ok: true,
          approval: makeApproval(
            makeProposal({
              state: 'revised',
              feedback: '改用 pi',
              settledAt: '2026-12-01T00:14:00Z',
            }),
          ),
        };
      },
    });
    assert.equal(reviseCtrl.canRevise(), false);
    assert.equal(await reviseCtrl.submitRevise('改用 pi'), false);
    assert.equal(reviseCtrl.snapshot().error, t('handoff.reviseDisabledReplying'));

    replying = false;
    assert.equal(reviseCtrl.openRevise(), true);
    clock += SETTLE_MS;
    assert.equal(await reviseCtrl.submitRevise('改用 pi'), true);
    assert.equal(reviseCtrl.snapshot().proposal.state, 'revised');

    const skipCtrl = createHandoffController({
      proposal: makeProposal(),
      settle: createSettleGuard({ now: () => clock }),
      isReplying: () => false,
      isOffline: () => false,
      submit: async (decision) => {
        assert.deepEqual(decision, { answer: 'deny' });
        return { ok: true, approval: makeApproval(makeProposal({ state: 'skipped' })) };
      },
    });
    assert.equal(await skipCtrl.skip(), true);
    assert.equal(skipCtrl.snapshot().proposal.state, 'skipped');
  });

  test('double-tapping 开始 or 先不用 ignores taps for 500ms after collapse', async () => {
    let clock = 12_000;
    const settle = createSettleGuard({ now: () => clock });
    let submits = 0;
    let opens = 0;

    const ctrl = createHandoffController({
      proposal: makeProposal(),
      settle,
      isReplying: () => false,
      isOffline: () => false,
      submit: async () => {
        submits += 1;
        clock += 120;
        return {
          ok: true,
          approval: makeApproval(makeProposal({ state: 'started', taskId: 'task-140' })),
        };
      },
      onOpenTask: () => {
        opens += 1;
      },
    });

    const first = ctrl.start();
    clock += 40;
    assert.equal(await ctrl.start(), false);
    assert.equal(await first, true);
    assert.equal(submits, 1);

    clock += 499;
    assert.equal(ctrl.openTask(), false);
    assert.equal(opens, 0);

    clock += 1;
    assert.equal(ctrl.openTask(), true);
    assert.equal(opens, 1);
  });

  test('submitProposalDecision sends Bearer auth and revise feedback payload', async () => {
    let sentAuth = '';
    let sentBody = '';
    const fakeFetch: typeof globalThis.fetch = (async (_url, init) => {
      sentAuth = (init?.headers as Record<string, string>)?.authorization ?? '';
      sentBody = String(init?.body ?? '');
      return new Response(JSON.stringify(makeApproval(makeProposal({ state: 'revised' }))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;

    const res = await submitProposalDecision(
      'apr-mobile-1',
      { answer: 'revise', feedback: '加单测' },
      { base: 'https://desk.example/api', token: 'tok-123', fetch: fakeFetch },
    );
    assert.equal(res.ok, true);
    assert.equal(sentAuth, 'Bearer tok-123');
    assert.deepEqual(JSON.parse(sentBody), { answer: 'revise', feedback: '加单测' });
  });

  test('mobile task-handoff-card.tsx uses Phase 0 components, Phosphor icons, replying guard, runtime+start time, and omits inline started status line', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../src/components/task-handoff-card.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(source, /from 'phosphor-react-native'/);
    assert.match(source, /\bListChecks\b/);
    assert.match(source, /\bArrowBendUpLeft\b/);
    assert.match(source, /\bButton\b/);
    assert.match(source, /\bCard\b/);
    assert.match(source, /\bStatusMark\b/);
    assert.match(source, /\bMetaLine\b/);
    assert.match(source, /\buseSettle\b/);
    assert.match(source, /\bformatTaskStartedAt\b/);
    assert.match(source, /\bfilterVisibleProposals\b/);
    assert.match(source, /\bMobileTaskResultCard\b/);
    assert.match(source, /resultCardTaskIds\?\.has\(task\.id\)/);
    assert.doesNotMatch(source, /formatHandoffStartedMeta|handoff\.startedMeta/);
    assert.match(source, /t\('handoff\.header'\)/);
    assert.match(source, /t\('handoff\.field\.context'\)/);
    assert.match(source, /t\('handoff\.editGoal'\)/);
    assert.match(source, /t\('handoff\.reviseDisabledReplying'\)/);
    assert.match(source, /t\('handoff\.reviseQuote'/);
    assert.match(source, /pathname: '\/tasks\/\[id\]'/);

    const resultCardSource = readFileSync(
      fileURLToPath(new URL('../src/components/task-result-card.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(resultCardSource, /\bformatTaskStartedAt\b/);
    // The worker, or the lineup of a task with several.
    assert.match(resultCardSource, /<TaskLineup\b/);
    assert.match(resultCardSource, /\bbuildTaskCardSummary\b/);
    assert.match(resultCardSource, /accessibilityRole="link"/);
    assert.match(resultCardSource, /t\('task\.card\.openAria'/);
    assert.doesNotMatch(resultCardSource, /assistant\.taskCard\.openTask|handoff\.viewTask/);

    const paneSource = readFileSync(
      fileURLToPath(new URL('../src/components/assistant-pane.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(paneSource, /\bresolveConversationActivities\b/);
    assert.match(paneSource, /\bresolveConversationTaskCards\b/);
    assert.match(paneSource, /\bformatTaskStartedAt\b/);
    assert.match(paneSource, /\bfilterVisibleProposals\b/);
    assert.match(paneSource, /t\('task\.card\.openAria'/);
    assert.doesNotMatch(paneSource, /handoff\.viewTask/);
    assert.match(paneSource, /taskCards\.resultCardTaskIds/);
    assert.match(paneSource, /taskCards\.omittedMessageIds\.has/);
    assert.match(paneSource, /taskCards\.taskLinkIdsByEntryId\.get/);
    assert.match(paneSource, /taskCards\.filterLiveTaskIds/);
    assert.match(paneSource, /task-card-\$\{resolvedTaskResult\.task\.id\}/);
    assert.match(paneSource, /ended\(resolvedTaskResult\.task\)/);
  });

  test('formats context disclosure and sends inline edited goal via submitProposalDecision', async () => {
    const withContext = makeProposal({ contextItems: ['记忆：1 条', '技能：2 个'] });
    assert.equal(formatHandoffContext(withContext), '记忆：1 条、技能：2 个');
    assert.equal(hasDistinctProposalGoal(withContext), true);

    let sentBody = '';
    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify(makeApproval(makeProposal({ state: 'started', goal: '更新后的目标' }))),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof globalThis.fetch;

    const res = await submitProposalDecision(
      'apr-mobile-edit',
      { answer: 'once', content: '更新后的目标' },
      { base: 'https://desk.example/api', token: 'tok-123', fetch: fakeFetch },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(sentBody), { answer: 'once', content: '更新后的目标' });
  });

  test('formats localized why-ask view and omits it for legacy proposals without reason fields (#183)', () => {
    const view = formatHandoffWhyAsk(
      makeProposal({
        reasonCode: 'no_standing_grant',
        approvalMode: 'ask',
      }),
    );
    assert.ok(view);
    assert.equal(view.short, t('approval.reason.noStandingGrant.short'));
    assert.equal(view.detail, t('approval.reason.noStandingGrant.detail'));
    assert.equal(view.modeLabel, t('approval.mode.ask'));
    assert.equal(view.note, undefined);

    assert.equal(formatHandoffWhyAsk(makeProposal()), undefined);

    const source = readFileSync(
      fileURLToPath(new URL('../src/components/task-handoff-card.tsx', import.meta.url)),
      'utf8',
    );
    assert.match(source, /\bformatHandoffWhyAsk\b/);
    assert.match(source, /\bCaretDown\b/);
    assert.match(source, /t\('handoff\.field\.whyAsk'\)/);
    assert.match(source, /accessibilityState=\{\{ expanded: showWhy \}\}/);
  });
});
