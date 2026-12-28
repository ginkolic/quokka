// What a task's end and its record claim: an empty turn is not "done", reading is not leaving the
// workspace, and a one-off whose time has passed cannot be switched back on (PRODUCT 3.2, 3.3).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { t as say } from '@quokka/strings';
import { isReadOnlyShellCommand } from '../src/approvals/command-classify.ts';
import { startDaemon } from '../src/daemon.ts';
import { acpRuntime } from '../src/tasks/acp-worker.ts';
import { autonomousAudit } from '../src/tasks/permissions.ts';
import { endedWithoutResult } from '../src/tasks/runner.ts';
import { tempDir } from './helpers.ts';

test('isReadOnlyShellCommand knows reading from writing, and takes anything unknown for writing', () => {
  for (const command of [
    'ls -la src',
    'rg -n "foo|bar" apps --glob "*.ts"',
    'cat a.txt | head -20 | sort -u',
    'cd apps/web && ls',
    'git status --short && git log --oneline -5',
    'git -C repo diff HEAD~1',
    "sed -n '1,80p' README.md",
    "sed -n '5p' README.md 2>/dev/null || true",
    'find . -name "*.md" -maxdepth 2',
    'grep -rn foo . 2>&1 | wc -l',
    'date +%F',
  ])
    assert.equal(isReadOnlyShellCommand(command), true, command);
  for (const command of [
    '',
    'npm install',
    'rm -rf dist',
    'echo hi > a.txt',
    'cat a >> b',
    'ls; rm a',
    'ls && curl https://example.com',
    'echo $(rm a)',
    'echo "`rm a`"',
    'cat <(rm a)',
    'ls & rm a',
    'find . -name x -delete',
    'find . -exec rm {} +',
    'sed -i s/a/b/ f',
    "sed -n 'w out' f",
    'sort -o out in',
    'rg --pre ./run foo',
    'tree -o out',
    'date 121200002026',
    'git push',
    'git branch -D main',
    'git -c core.pager=./x log',
    'git diff --output=x',
    'FOO=1 ls',
    './ls',
    'echo "unterminated',
  ])
    assert.equal(isReadOnlyShellCommand(command), false, command);
});

test('reading on its own is recorded as reading, even without a sandbox', (t) => {
  const ctx = {
    taskId: 'a',
    runtime: 'claude',
    workspace: tempDir(t),
    branch: 'b',
    sandboxed: false,
  };
  const effect = (CommandLine: string, rest: object = {}) =>
    autonomousAudit({ kind: 'execute', rawInput: { CommandLine, ...rest } }, ctx, 'done').effect;
  assert.equal(effect('rg foo'), 'read-only');
  assert.equal(effect('npm install'), 'external-write');
  assert.equal(effect('rg foo', { BypassSandbox: true }), 'external-write');
});

test('endedWithoutResult: silence after a failed or missing action is not a result', () => {
  const step = (kind: 'tool' | 'text', status: 'done' | 'failed', turn = 1) => ({
    kind,
    status,
    turn,
  });
  assert.equal(endedWithoutResult([], 1), true);
  assert.equal(endedWithoutResult([step('tool', 'failed')], 1), true);
  assert.equal(endedWithoutResult([step('tool', 'done'), step('tool', 'failed')], 1), true);
  assert.equal(endedWithoutResult([step('tool', 'failed'), step('tool', 'done')], 1), false);
  assert.equal(endedWithoutResult([step('text', 'done'), step('tool', 'failed')], 1), true);
  assert.equal(endedWithoutResult([step('tool', 'failed'), step('text', 'done')], 1), false);
  assert.equal(endedWithoutResult([step('tool', 'done', 1)], 2), true);
});

test('a task whose worker ends with nothing to show fails and can be run again', async (t) => {
  const silent = acpRuntime(
    { name: 'agy', command: 'agy', args: ['acp'], isolation: 'workspace-sandbox' },
    async () => ({ stopReason: 'end_turn', text: '' }),
  );
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: null,
    runtimes: { agy: silent },
    defaultRuntime: 'agy',
  });
  t.after(() => running.stop());
  const task = running.tasks.start({ title: 'Silent', goal: 'Say something' });
  await running.tasks.settled(task.id);
  const ended = running.ledger.tasks.get(task.id)!;
  assert.equal(ended.status, 'failed');
  assert.equal(ended.error, say('task.endedWithoutResult'));
  assert.equal(ended.canRunAgain, true);
});

test('a one-off whose time has passed cannot be resumed, but a new time brings it back', async (t) => {
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: null,
    runtimes: {},
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const change = (id: string, body: object) =>
    fetch(`${running.url}/api/routines/${id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const past = Date.now() - 60_000;
  const { routines } = running.ledger;
  const { id } = routines.create(
    {
      title: '喝水',
      kind: 'reminder',
      schedule: { type: 'once', at: new Date(past).toISOString() },
      text: '喝水',
    },
    past - 60_000,
  );
  routines.ran(id, { status: 'done', result: '已提醒' });
  assert.equal(routines.get(id)!.enabled, false);

  const refused = await change(id, { enabled: true });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), new RegExp(say('routine.resumeInThePast')));
  assert.equal(routines.get(id)!.enabled, false);

  const at = new Date(Date.now() + 3_600_000).toISOString();
  const moved = await change(id, { schedule: { type: 'once', at } });
  assert.equal(moved.status, 200);
  assert.equal(routines.get(id)!.enabled, true);
  assert.equal(routines.get(id)!.nextRunAt, at);
});
