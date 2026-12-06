import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isReadOnlyGhApiCommand } from '../src/approvals/command-classify.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { toOperation } from '../src/tasks/permissions.ts';

function openTempLedger(t: TestContext): Ledger {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-batch1-'));
  const ledger = Ledger.open(join(dir, 'ledger.db'));
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return ledger;
}

test('isReadOnlyGhApiCommand allows pure GET/HEAD gh api and fails closed on writes/chaining (#216)', () => {
  assert.equal(isReadOnlyGhApiCommand('gh api repos/ginkolic/quokka/actions/runs/123/jobs'), true);
  assert.equal(
    isReadOnlyGhApiCommand('gh api -X GET repos/ginkolic/quokka/pulls/1 --jq ".state"'),
    true,
  );
  assert.equal(
    isReadOnlyGhApiCommand('gh api --method=HEAD repos/ginkolic/quokka/issues --paginate'),
    true,
  );
  // Fail closed on write methods, body flags, graphql, and shell chaining
  assert.equal(
    isReadOnlyGhApiCommand('gh api -X POST repos/ginkolic/quokka/issues/1/comments'),
    false,
  );
  assert.equal(isReadOnlyGhApiCommand('gh api repos/ginkolic/quokka/issues -f title=hi'), false);
  assert.equal(
    isReadOnlyGhApiCommand('gh api repos/ginkolic/quokka/issues --input secret.json'),
    false,
  );
  assert.equal(isReadOnlyGhApiCommand('gh api graphql -f query="{ viewer { login } }"'), false);
  assert.equal(isReadOnlyGhApiCommand('gh api repos/ginkolic/quokka/pulls && rm -rf /'), false);
  assert.equal(isReadOnlyGhApiCommand('gh api repos/ginkolic/quokka/pulls | cat'), false);
  assert.equal(isReadOnlyGhApiCommand('gh pr merge 123'), false);
});

test('toOperation classifies read-only gh api execute calls as read-only and reversible (#216)', () => {
  const op = toOperation(
    {
      sessionId: 's1',
      toolCall: {
        toolCallId: 'c1',
        kind: 'execute',
        title: 'gh api repos/ginkolic/quokka/actions/runs/123/jobs',
        rawInput: {
          CommandLine: 'gh api repos/ginkolic/quokka/actions/runs/123/jobs',
          BypassSandbox: true,
        },
      },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
    { taskId: 't1', runtime: 'agy', workspace: process.cwd(), branch: 'fix-ci' },
  );
  assert.equal(op.effect, 'read-only');
  assert.equal(op.reversible, true);
  assert.equal(op.boundary, undefined);
});

test('TaskStore.stopTurn and hasCompletedTurn track stopped follow-up turns (#192)', (t) => {
  const ledger = openTempLedger(t);

  const task = ledger.tasks.create({
    title: 'Test task',
    goal: 'Goal',
    runtime: 'agy',
    repository: '',
  });
  const t1 = ledger.tasks.startTurn(task.id, 'Goal');
  ledger.tasks.finishTurn(task.id, t1.num, 'Done turn 1');

  const t2 = ledger.tasks.startTurn(task.id, 'Follow up');
  ledger.tasks.stopTurn(task.id, t2.num);

  assert.equal(ledger.tasks.hasCompletedTurn(task.id, t1.num), false);
  assert.equal(ledger.tasks.hasCompletedTurn(task.id, t2.num), true);

  const turns = ledger.tasks.turns(task.id);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.stopped, undefined);
  assert.equal(turns[1]?.stopped, true);
});

test('UsageStore.summary merges null-model rows with known runtime defaultModels (#210)', (t) => {
  const ledger = openTempLedger(t);

  const now = Date.now();
  ledger.usage.record({
    at: now,
    source: 'task',
    runtime: 'agy',
    reported: true,
    input: 1000,
    output: 500,
    total: 1500,
    calls: 1,
  });
  ledger.usage.record({
    at: now,
    source: 'task',
    runtime: 'agy',
    model: 'gemini-4-neon',
    reported: true,
    input: 2000,
    output: 1000,
    total: 3000,
    calls: 2,
  });

  const summary = ledger.usage.summary({
    range: '7d',
    now,
    defaultModels: { agy: 'gemini-4-neon' },
  });
  assert.equal(summary.byModel.length, 1);
  assert.equal(summary.byModel[0]?.model, 'gemini-4-neon');
  assert.equal(summary.byModel[0]?.usage.total, 4500);
  assert.equal(summary.byModel[0]?.usage.calls, 3);
});
