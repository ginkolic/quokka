import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Housekeeping } from '../src/platform/housekeeping.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { cleanWorkspaces } from '../src/tasks/cleanup.ts';
import {
  REPOS_AGENTS_FILE,
  prepareStandaloneWorkspace,
  prepareWorkspace,
  pushBranch,
  saveWorkspaceContextTaskIds,
} from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

const DAY = 24 * 60 * 60_000;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function setup(t: TestContext) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', origin);
  const ledger = Ledger.open(join(base, 'ledger.sqlite'));
  t.after(() => ledger.close());
  /** A task that ended `daysAgo` days ago with a workspace; `commit` makes one commit in it. */
  const task = async (
    daysAgo: number,
    options: { commit?: boolean; status?: 'done' | 'running' } = {},
  ) => {
    const at = Date.now() - daysAgo * DAY;
    const created = ledger.tasks.create(
      { title: `task ${daysAgo}`, goal: 'g', runtime: 'pi', repository: repo },
      at,
    );
    const ws = await prepareWorkspace(repo, join(base, 'workspaces', created.id), created.id);
    if (options.commit) {
      writeFileSync(join(ws.path, 'change.txt'), 'x');
      git(ws.path, 'add', '.');
      git(ws.path, 'commit', '-qm', 'change');
    }
    ledger.tasks.update(
      created.id,
      {
        status: options.status ?? 'done',
        workspace: ws.path,
        branch: ws.branch,
        baseCommit: ws.baseCommit,
      },
      at,
    );
    return { id: created.id, ...ws };
  };
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n');
  return { ledger, repo, task, branches };
}

test('an old workspace with nothing to lose goes, with its branch; the task keeps when it ended', async (t) => {
  const { ledger, task, branches } = setup(t);
  const old = await task(8);
  const ended = ledger.tasks.get(old.id)!.updatedAt;
  const result = await cleanWorkspaces(ledger);
  assert.deepEqual(result, { removed: [old.id], kept: [] });
  assert.equal(existsSync(old.path), false);
  assert.ok(!branches().includes(old.branch));
  const after = ledger.tasks.get(old.id)!;
  assert.equal(after.workspace, undefined);
  assert.equal(after.updatedAt, ended);
  const audit = ledger.audit.list({ taskId: old.id })[0]!;
  assert.equal(audit.tool, 'workspace.remove');
  assert.equal(audit.outcome, 'done');
  assert.deepEqual(await cleanWorkspaces(ledger), { removed: [], kept: [] }, 'done once');
});

test('unpushed commits keep the workspace and say so once; pushed ones do not', async (t) => {
  const { ledger, task } = setup(t);
  const unpushed = await task(8, { commit: true });
  const pushed = await task(9, { commit: true });
  await pushBranch(pushed.path, pushed.branch);
  const first = await cleanWorkspaces(ledger);
  assert.deepEqual(first, { removed: [pushed.id], kept: [unpushed.id] });
  assert.ok(existsSync(unpushed.path));
  await cleanWorkspaces(ledger);
  const notes = ledger.tasks.steps(unpushed.id).filter((s) => s.title.startsWith('工作区还留着'));
  assert.equal(notes.length, 1);

  // Dirty (uncommitted) files also keep the workspace safe from cleanup.
  const dirty = await task(8);
  writeFileSync(join(dirty.path, 'uncommitted.txt'), 'wip');
  const second = await cleanWorkspaces(ledger);
  assert.deepEqual(second, { removed: [], kept: [unpushed.id, dirty.id] });
  assert.ok(existsSync(dirty.path));
  assert.ok(ledger.tasks.steps(dirty.id).some((s) => s.title.includes('未提交的改动')));
});

test('recent and unfinished tasks keep their workspaces; one removed by hand is forgotten', async (t) => {
  const { ledger, task, branches } = setup(t);
  const recent = await task(2);
  const running = await task(30, { status: 'running' });
  const gone = await task(10);
  rmSync(gone.path, { recursive: true, force: true });
  assert.deepEqual(await cleanWorkspaces(ledger), { removed: [gone.id], kept: [] });
  assert.ok(existsSync(recent.path));
  assert.ok(existsSync(running.path));
  assert.ok(!branches().includes(gone.branch));
});

test('old events are pruned, always keeping the newest', (t) => {
  const { ledger } = setup(t);
  const old = Date.now() - 40 * DAY;
  for (let i = 0; i < 5; i++) ledger.events.append({ type: 'settings.changed' }, old);
  ledger.events.append({ type: 'settings.changed' });
  assert.equal(ledger.events.prune(Date.now() - 30 * DAY, 2), 4);
  assert.equal(ledger.events.after(0).length, 2);
  assert.equal(ledger.events.prune(Date.now() - 30 * DAY, 2), 0);
});

test('housekeeping leaves workspaces alone until cleanup is on, then removes old ones', async (t) => {
  const { ledger, task } = setup(t);
  const old = await task(8);
  const events = Date.now() - 40 * DAY;
  ledger.atomic(() => {
    for (let i = 0; i < 1005; i++) ledger.events.append({ type: 'settings.changed' }, events);
  });
  let days: number | undefined;
  const keeper = new Housekeeping({ ledger, workspaceDays: () => days, intervalMs: 60_000 });
  await keeper.run();
  assert.ok(ledger.tasks.get(old.id)!.workspace, 'off by default: nothing removed');
  assert.equal(ledger.events.after(0).length, 1000, 'events are pruned either way');
  days = 10;
  await keeper.run();
  assert.ok(ledger.tasks.get(old.id)!.workspace, 'ended 8 days ago, kept for 10');
  days = 7;
  await keeper.run();
  assert.equal(ledger.tasks.get(old.id)!.workspace, undefined);
  await keeper.stop();
});

test('housekeeping runs a round on its own and stops cleanly', async (t) => {
  const { ledger, task } = setup(t);
  const old = await task(8);
  const keeper = new Housekeeping({
    ledger,
    workspaceDays: () => 7,
    firstMs: 10,
    intervalMs: 60_000,
  });
  keeper.start();
  for (let i = 0; i < 200 && ledger.tasks.get(old.id)!.workspace; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await keeper.stop();
  assert.equal(ledger.tasks.get(old.id)!.workspace, undefined);
});

/** A task without a repository that ended `daysAgo` days ago, in the folder Quokka made for it. */
function standalone(ledger: Ledger, base: string, daysAgo = 8) {
  const at = Date.now() - daysAgo * DAY;
  const created = ledger.tasks.create(
    { title: '调研报告', goal: '写报告', runtime: 'pi', repository: '' },
    at,
  );
  const ws = prepareStandaloneWorkspace(join(base, 'workspaces', created.id));
  ledger.tasks.update(created.id, { status: 'done', workspace: ws.path }, at);
  return { id: created.id, path: ws.path };
}

test('old standalone workspaces with nothing a task made are removed and audited', async (t) => {
  const { ledger } = setup(t);
  const old = standalone(ledger, tempDir(t));
  // Quokka's own records and installed packages are not results.
  for (const dir of ['.quokka', 'node_modules/left-pad', 'src']) {
    mkdirSync(join(old.path, dir), { recursive: true });
    if (dir !== 'src') writeFileSync(join(old.path, dir, 'index.js'), '');
  }

  const result = await cleanWorkspaces(ledger);
  assert.deepEqual(result, { removed: [old.id], kept: [] });
  assert.equal(existsSync(old.path), false);
  assert.equal(ledger.tasks.get(old.id)!.workspace, undefined);
  const audit = ledger.audit.list({ taskId: old.id })[0]!;
  assert.equal(audit.tool, 'workspace.remove');
  assert.equal(audit.what, '清理任务「调研报告」的工作区');
  assert.equal(audit.outcome, 'done');
});

test('cleanup never removes files that exist only in a standalone workspace', async (t) => {
  const { ledger } = setup(t);
  const base = tempDir(t);
  // Wherever they are: at the top, in a build folder the files card leaves out, or deep down.
  for (const file of ['report.md', 'dist/app.js', 'a/b/c/d/e/f/g/deep.txt']) {
    const old = standalone(ledger, base);
    mkdirSync(join(old.path, file, '..'), { recursive: true });
    writeFileSync(join(old.path, file), 'the only copy');

    const result = await cleanWorkspaces(ledger);
    assert.ok(result.kept.includes(old.id), file);
    assert.deepEqual(result.removed, [], file);
    assert.ok(existsSync(join(old.path, file)), file);
    const task = ledger.tasks.get(old.id)!;
    assert.equal(task.workspace, old.path);
    assert.equal(task.workspaceState, 'kept-dirty');
    await cleanWorkspaces(ledger);
    const notes = ledger.tasks.steps(old.id).filter((s) => s.title.includes('产出文件'));
    assert.equal(notes.length, 1, 'says so once');
  }
});

test('cleanup keeps files left beside the repositories of a task on several', async (t) => {
  const { ledger, repo } = setup(t);
  const base = tempDir(t);
  const at = Date.now() - 8 * DAY;
  const make = async (report: boolean) => {
    const member = { source: 'local', access: 'write', repository: repo } as const;
    const created = ledger.tasks.create(
      {
        title: '两个仓库',
        goal: 'g',
        runtime: 'pi',
        repository: '',
        repos: [
          { ...member, name: 'one' },
          { ...member, name: 'two' },
        ],
      },
      at,
    );
    const folder = join(base, 'workspaces', created.id);
    mkdirSync(folder, { recursive: true });
    for (const { dir } of created.repos!)
      await prepareWorkspace(repo, join(folder, dir), randomUUID());
    writeFileSync(join(folder, REPOS_AGENTS_FILE), 'layout');
    if (report) writeFileSync(join(folder, 'compare.md'), 'the only copy');
    ledger.tasks.update(created.id, { status: 'done', workspace: folder }, at);
    return { id: created.id, folder };
  };
  const plain = await make(false);
  const withReport = await make(true);
  assert.deepEqual(await cleanWorkspaces(ledger), { removed: [plain.id], kept: [withReport.id] });
  assert.equal(existsSync(plain.folder), false);
  assert.ok(existsSync(join(withReport.folder, 'compare.md')));
  assert.ok(existsSync(join(withReport.folder, 'one', 'README.md')));
});

test('saveWorkspaceContextTaskIds keeps git worktree clean, and cleanup removes pi session dir + resets sessionKept', async (t) => {
  const { ledger, task } = setup(t);
  const old = await task(8);
  await saveWorkspaceContextTaskIds(old, ['prior-task-1']);
  assert.equal(
    git(old.path, 'status', '--porcelain'),
    '',
    '.quokka/context-tasks.json must be git-excluded in worktrees',
  );

  const sessionDir = join(old.path, '..', '..', 'sessions', 'pi', old.id);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'session.jsonl'), '{}\n');
  ledger.tasks.update(old.id, { sessionId: 'sess-1', sessionKept: true }, Date.now() - 8 * DAY);

  const result = await cleanWorkspaces(ledger);
  assert.deepEqual(result, { removed: [old.id], kept: [] });
  assert.equal(existsSync(sessionDir), false, 'pi session directory removed alongside workspace');
  const after = ledger.tasks.get(old.id)!;
  assert.equal(after.sessionKept, undefined);
  assert.equal(after.sessionId, undefined);
});
