// Removing a task's worktree finishes on a second try after a first one stopped half way (#214),
// and a cleanup that cannot finish says why in words the task page shows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Task } from '@quokka/protocol';
import { t as str } from '@quokka/strings';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { cleanWorkspaces, removeTaskWorkspace } from '../src/tasks/cleanup.ts';
import { prepareWorkspace } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

const DAY = 24 * 60 * 60_000;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function makeRepo(base: string): string {
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  return repo;
}

function setup(t: TestContext) {
  const base = tempDir(t);
  const repo = makeRepo(base);
  const workspaces = join(base, 'workspaces');
  const ledger = Ledger.open(join(base, 'ledger.sqlite'));
  t.after(() => ledger.close());
  /** An ended task with a worktree at `<base>/<under>/<id>`. */
  const task = async (under = 'workspaces', daysAgo = 8) => {
    const at = Date.now() - daysAgo * DAY;
    const created = ledger.tasks.create(
      { title: 'task', goal: 'g', runtime: 'pi', repository: repo },
      at,
    );
    const ws = await prepareWorkspace(repo, join(base, under, created.id), created.id);
    ledger.tasks.update(
      created.id,
      { status: 'done', workspace: ws.path, branch: ws.branch, baseCommit: ws.baseCommit },
      at,
    );
    return { id: created.id, ...ws };
  };
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n');
  const worktrees = () => git(repo, 'worktree', 'list', '--porcelain');
  return { base, repo, workspaces, ledger, task, branches, worktrees };
}

/** What a removal that stopped half way leaves: no `.git`, some files still there. */
function halfRemove(path: string): void {
  rmSync(join(path, '.git'), { force: true });
  rmSync(join(path, 'README.md'), { force: true });
  mkdirSync(join(path, 'node_modules', 'left'), { recursive: true });
  writeFileSync(join(path, 'node_modules', 'left', 'index.js'), '');
}

test('a workspace with paths longer than 260 characters is removed with its branch', async (t) => {
  const { ledger, workspaces, task, branches, worktrees } = setup(t);
  const ws = await task();
  // pnpm nests packages deeply; together with the state directory this passes MAX_PATH on Windows.
  let deep = join(ws.path, 'node_modules', '.pnpm');
  while (deep.length < 300) deep = join(deep, 'some-rather-long-package-name@1.2.3');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'index.js'), 'module.exports = 1;\n');
  assert.ok(join(deep, 'index.js').length > 260);

  await removeTaskWorkspace(ledger, ledger.tasks.get(ws.id)!, workspaces);
  assert.equal(existsSync(ws.path), false);
  assert.ok(!branches().includes(ws.branch));
  assert.ok(!worktrees().includes(ws.id));
  assert.equal(ledger.tasks.get(ws.id)!.workspaceState, 'cleaned');
});

test('a retry after a removal that stopped half way finishes it', async (t) => {
  const { repo, ledger, workspaces, task, branches, worktrees } = setup(t);
  const ws = await task();
  halfRemove(ws.path);
  // This is what made every later try fail before: git no longer calls it a working tree.
  assert.throws(() => git(repo, 'worktree', 'remove', '--force', ws.path));

  await removeTaskWorkspace(ledger, ledger.tasks.get(ws.id)!, workspaces);
  assert.equal(existsSync(ws.path), false);
  assert.ok(!branches().includes(ws.branch));
  assert.ok(!worktrees().includes(ws.id));
  assert.equal(ledger.tasks.get(ws.id)!.workspaceState, 'cleaned');
});

test('automatic cleanup also finishes a half removed workspace', async (t) => {
  const { ledger, task, branches } = setup(t);
  const ws = await task();
  halfRemove(ws.path);
  assert.deepEqual(await cleanWorkspaces(ledger), { removed: [ws.id], kept: [] });
  assert.equal(existsSync(ws.path), false);
  assert.ok(!branches().includes(ws.branch));
});

test('a directory outside the workspaces folder is never removed by the fallback', async (t) => {
  const { ledger, workspaces, task } = setup(t);
  const ws = await task('elsewhere');
  halfRemove(ws.path);
  await assert.rejects(removeTaskWorkspace(ledger, ledger.tasks.get(ws.id)!, workspaces));
  assert.ok(existsSync(join(ws.path, 'node_modules', 'left', 'index.js')));
  assert.notEqual(ledger.tasks.get(ws.id)!.workspaceState, 'cleaned');

  // A folder that is merely named "workspaces" elsewhere is not the state directory's.
  const named = await task(join('other', 'workspaces'));
  halfRemove(named.path);
  await assert.rejects(removeTaskWorkspace(ledger, ledger.tasks.get(named.id)!, workspaces));
  assert.ok(existsSync(named.path));
});

test('a cleanup that cannot finish answers with a message the task page can show', async (t) => {
  const base = tempDir(t);
  const repo = makeRepo(base);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    runTurn: async () => ({ stopReason: 'end_turn', text: '好了。' }),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix it.',
    repository: repo,
    runtime: 'agy',
  });
  for (let i = 0; i < 400 && running.ledger.tasks.get(task.id)!.status !== 'done'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(running.ledger.tasks.get(task.id)!.status, 'done');

  // Point the task at a half removed worktree outside the state directory: it must stay.
  const outside = join(base, 'outside', task.id);
  git(repo, 'worktree', 'add', '-q', '-b', `outside-${task.id}`, outside);
  halfRemove(outside);
  running.ledger.tasks.update(task.id, { workspace: outside });

  const res = await fetch(`${running.url}/api/tasks/${task.id}/clean`, {
    method: 'POST',
    headers,
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { message?: string };
  assert.equal(body.message, str('task.workspaceCleanFailed'));
  assert.ok(existsSync(outside));
  const after = (await (
    await fetch(`${running.url}/api/tasks/${task.id}`, { headers })
  ).json()) as Task;
  assert.notEqual(after.workspaceState, 'cleaned');
});
