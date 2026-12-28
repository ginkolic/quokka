import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task, WorkerChoice } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { pickCrossReviewRuntime, workerPostureSummary } from '../src/index.ts';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: 'Fix login redirect',
    goal: 'Fix OAuth redirect edge case',
    status: 'done',
    runtime: 'codex',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:05:00.000Z',
    canRunAgain: true,
    ...overrides,
  };
}

const RUNTIMES: WorkerChoice[] = [
  {
    name: 'codex',
    isolation: 'workspace-sandbox',
    writeGuard: 'enforced',
    approvalModes: [{ id: 'on-request', label: 'Ask', description: 'Ask on risky actions' }],
  },
  {
    name: 'claude',
    isolation: 'host',
    writeGuard: 'detect',
    approvalModes: [
      { id: 'acceptEdits', label: 'Accept edits', description: 'Accept edits in workspace' },
    ],
  },
  {
    name: 'pi',
    isolation: 'host',
    writeGuard: 'detect',
  },
];

test('workerPostureSummary distinguishes workspace-sandbox, host approval, and caution no-approval runtimes', () => {
  const codex = workerPostureSummary(RUNTIMES[0]!);
  assert.equal(codex.tone, 'sandbox');
  assert.equal(codex.hasNativeApproval, true);
  assert.equal(codex.label, t('settings.workers.postureSandboxApproval'));

  const claude = workerPostureSummary(RUNTIMES[1]!);
  assert.equal(claude.tone, 'host');
  assert.equal(claude.hasNativeApproval, true);
  assert.equal(claude.label, t('settings.workers.postureHostApproval'));

  const pi = workerPostureSummary(RUNTIMES[2]!);
  assert.equal(pi.tone, 'caution');
  assert.equal(pi.hasNativeApproval, false);
  assert.equal(pi.label, t('settings.workers.postureHostNoApproval'));
});

test('pickCrossReviewRuntime prefers an unseen approval-capable secondary runtime', () => {
  assert.equal(pickCrossReviewRuntime(makeTask({ runtime: 'codex' }), RUNTIMES), 'claude');
  assert.equal(pickCrossReviewRuntime(makeTask({ runtime: 'claude' }), RUNTIMES), 'codex');
  // When codex is unavailable, falls back to remaining ready runtime (pi).
  const onlyClaudeAndPi = RUNTIMES.map((rt) =>
    rt.name === 'codex' ? { ...rt, unavailable: 'not installed' } : rt,
  );
  assert.equal(pickCrossReviewRuntime(makeTask({ runtime: 'claude' }), onlyClaudeAndPi), 'pi');
});

test('pickCrossReviewRuntime returns undefined for ineligible tasks or single-runtime setups', () => {
  assert.equal(pickCrossReviewRuntime(makeTask({ status: 'running' }), RUNTIMES), undefined);
  assert.equal(pickCrossReviewRuntime(makeTask({ status: 'failed' }), RUNTIMES), undefined);
  assert.equal(pickCrossReviewRuntime(makeTask({ canRunAgain: false }), RUNTIMES), undefined);
  assert.equal(
    pickCrossReviewRuntime(makeTask({ workspaceState: 'cleaned' }), RUNTIMES),
    undefined,
  );
  assert.equal(pickCrossReviewRuntime(makeTask(), [RUNTIMES[0]!]), undefined);

  // Eligible when paused in pending-next without an awaiting handover.
  const pendingClosure: NonNullable<Task['closure']> = {
    stage: 'pending-next',
    headline: 'Changes ready to review',
    nextActions: [],
    updatedAt: '2026-12-28T00:05:00.000Z',
  };
  const pendingNext = makeTask({
    status: 'waiting',
    closure: pendingClosure,
  });
  assert.equal(pickCrossReviewRuntime(pendingNext, RUNTIMES), 'claude');

  // Ineligible when already waiting for handover to a pending assignment.
  const waitingHandover = makeTask({
    status: 'waiting',
    closure: pendingClosure,
    assignments: [
      { title: 'Plan', instruction: 'Plan', runtime: 'codex', state: 'current' },
      { title: 'Impl', instruction: 'Impl', runtime: 'claude', state: 'pending' },
    ],
  });
  assert.equal(pickCrossReviewRuntime(waitingHandover, RUNTIMES), undefined);
});
