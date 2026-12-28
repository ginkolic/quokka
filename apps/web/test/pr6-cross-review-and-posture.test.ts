import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { createElement } from 'react';
import type { Settings, Task, TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';

type TaskNextCardModule = typeof import('../src/components/task-next-card.tsx');
type TaskDetailPartsModule = typeof import('../src/components/task-detail-parts.tsx');
type TaskHandoffCardModule = typeof import('../src/components/task-handoff-card.tsx');
type SettingsPageModule = typeof import('../src/pages/settings.tsx');

let TaskNextCard: TaskNextCardModule['TaskNextCard'];
let TaskRecoveryCard: TaskDetailPartsModule['TaskRecoveryCard'];
let TaskHandoffCard: TaskHandoffCardModule['TaskHandoffCard'];
let SafetyPostureSummary: SettingsPageModule['SafetyPostureSummary'];

before(async () => {
  const [nextMod, detailMod, handoffMod, settingsMod] = await Promise.all([
    loadWebModule<TaskNextCardModule>('/src/components/task-next-card.tsx'),
    loadWebModule<TaskDetailPartsModule>('/src/components/task-detail-parts.tsx'),
    loadWebModule<TaskHandoffCardModule>('/src/components/task-handoff-card.tsx'),
    loadWebModule<SettingsPageModule>('/src/pages/settings.tsx'),
  ]);
  TaskNextCard = nextMod.TaskNextCard;
  TaskRecoveryCard = detailMod.TaskRecoveryCard;
  TaskHandoffCard = handoffMod.TaskHandoffCard;
  SafetyPostureSummary = settingsMod.SafetyPostureSummary;
});

function makeSettleGuard() {
  return {
    settling: () => false,
    guard:
      <Args extends unknown[]>(fn: (...args: Args) => void) =>
      (...args: Args) =>
        fn(...args),
    moved: () => {},
  };
}

test('TaskNextCard renders cross-review as a quiet secondary row while preserving strictly one primary action', () => {
  const task: Task = {
    id: 'task-pr6-next',
    title: 'Refine API retry logic',
    goal: 'Add bounded backoff on transient 503 responses',
    status: 'waiting',
    runtime: 'codex',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:02:00.000Z',
    canRunAgain: true,
    closure: {
      stage: 'pending-next',
      headline: '已提交本地改动，尚未推送',
      nextActions: [
        {
          id: 'push',
          label: '推送分支',
          summary: '推送分支到远端仓库',
          executor: 'tool',
          instruction: 'push',
          crossesBoundary: true,
          primary: true,
        },
      ],
      updatedAt: '2026-12-28T00:02:00.000Z',
    },
  };

  const html = renderToStaticMarkup(
    createElement(TaskNextCard, { task, crossReviewRuntime: 'claude' }),
  );
  assert.ok(html.includes(t('task.crossReview.button', { runtime: 'claude' })));
  assert.ok(html.includes(t('task.crossReview.summary', { runtime: 'claude' })));
  // Primary button styling (`bg-accent`) appears strictly once (for the primary dynamic action).
  const primaryMatches = html.match(/bg-accent\b/g) ?? [];
  assert.equal(primaryMatches.length, 1);
});

test('TaskRecoveryCard surfaces Resume as primary action for crash-interrupted failed tasks', () => {
  const task: Task = {
    id: 'task-pr6-crash',
    title: 'Long refactor',
    goal: 'Split monolithic router',
    status: 'failed',
    runtime: 'claude',
    error: t('task.interrupted'),
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:02:00.000Z',
    canRunAgain: true,
    canResume: true,
  };
  const settle = makeSettleGuard();
  const html = renderToStaticMarkup(
    createElement(TaskRecoveryCard, {
      task,
      hasFileChanges: false,
      toolStepCount: 3,
      failedDetail: undefined,
      otherWorker: undefined,
      showAsk: false,
      offline: false,
      rawLogOpen: false,
      onToggleRawLog: () => {},
      canCleanWorkspace: false,
      isStandaloneDirty: false,
      confirmClean: false,
      actionBusy: undefined,
      actionSettle: settle,
      cleanSettle: settle,
      onRetry: () => {},
      onTryOtherWorker: () => {},
      onResume: () => {},
      onAskClean: () => {},
      onCancelClean: () => {},
      onConfirmClean: () => {},
    }),
  );
  assert.ok(html.includes(t('task.p4.resumeTask')));
  assert.ok(html.includes(t('task.p4.retry')));
  const primaryMatches = html.match(/bg-accent\b/g) ?? [];
  assert.equal(primaryMatches.length, 1);
});

test('TaskHandoffCard discloses reportBack synthesize behavior on waiting start cards', () => {
  const proposal: TaskProposal = {
    approvalId: 'apr-pr6-synth',
    title: 'Audit three PRs',
    runtime: 'claude',
    where: 'org/repo',
    summary: 'Review three open PRs and synthesize key risks',
    goal: 'Review three open PRs and synthesize key risks',
    willAsk: ['推送代码前会先问你'],
    state: 'waiting',
    reportBack: 'synthesize',
  };
  const html = renderToStaticMarkup(
    createElement(TaskHandoffCard, {
      proposal,
      tasks: [],
      replying: false,
      offline: false,
    }),
  );
  assert.ok(html.includes(t('task.reportBack.synthesizeTag')));
});

test('SafetyPostureSummary renders Quokka mode, Confirm Floor note, truthful worker posture, and single-home Workers link', () => {
  const approvals: Settings['approvals'] = { mode: 'auto', auto: true };
  const workersSandbox: Settings['workers'] = {
    runtime: 'codex',
    runtimes: [
      {
        name: 'codex',
        isolation: 'workspace-sandbox',
        writeGuard: 'enforced',
        approvalModes: [{ id: 'on-request', label: 'Ask', description: 'Ask on risky actions' }],
      },
    ],
  };
  const sandboxHtml = renderToStaticMarkup(
    createElement(SafetyPostureSummary, { approvals, workers: workersSandbox }),
  );
  assert.ok(sandboxHtml.includes(t('settings.approvals.postureQuokka')));
  assert.ok(sandboxHtml.includes(t('settings.approvals.postureFloorNote')));
  assert.ok(sandboxHtml.includes(t('settings.workers.postureSandboxApproval')));
  assert.ok(sandboxHtml.includes('/settings/workers'));

  const workersPi: Settings['workers'] = {
    runtime: 'pi',
    runtimes: [{ name: 'pi', isolation: 'host', writeGuard: 'detect' }],
  };
  const piHtml = renderToStaticMarkup(
    createElement(SafetyPostureSummary, { approvals, workers: workersPi }),
  );
  assert.ok(piHtml.includes(t('settings.workers.postureHostNoApproval')));
  assert.ok(piHtml.includes('text-status-needs-you'));
});
