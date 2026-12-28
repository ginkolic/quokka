// Tasks on several repositories and projects (#251): one folder with a worktree per repository,
// one push card for the repositories with commits, each pushed on its own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApprovalGate, type Operation } from '../src/approvals/gate.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { validateProject } from '../src/platform/projects.ts';
import { acpRuntime } from '../src/tasks/acp-worker.ts';
import { resolveRepoSet } from '../src/tasks/repo-set.ts';
import { publicTask, repoDirs } from '../src/tasks/store.ts';
import { tempDir } from './helpers.ts';

const agentScript = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A repository with one commit, whose origin is a bare repository next to it. */
function repository(t: TestContext, name: string) {
  const base = tempDir(t);
  const origin = join(base, `${name}-origin.git`);
  const repo = join(base, name);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), `# ${name}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', origin);
  return { origin, repo };
}

async function daemon(t: TestContext) {
  const running = await startDaemon({
    stateDir: join(tempDir(t), 'state'),
    runtimes: {
      fake: acpRuntime({
        name: 'fake',
        command: process.execPath,
        args: [agentScript],
        mode: 'default',
      }),
    },
  });
  t.after(() => running.stop());
  return running;
}

async function nextCard(gate: ApprovalGate, seen: Set<string>) {
  for (let i = 0; i < 600; i++) {
    const card = gate.list().find((a) => !seen.has(a.id));
    if (card) {
      seen.add(card.id);
      return card;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no card');
}

const hook = (repo: string, name: string, body = '#!/bin/sh\nexit 0\n') => {
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(repo, '.git', 'hooks', name), body, { mode: 0o755 });
};

const branches = (origin: string) => git(origin, 'branch', '--list', '--format=%(refname:short)');

test('repository folders are named after the repository, never twice the same', () => {
  assert.deepEqual(repoDirs(['acme/api', 'web', 'other/api', 'ACME/Web', '..']), [
    'api',
    'web',
    'api-2',
    'Web-2',
    'repo',
  ]);
});

test('a project brings all its repositories; a task can leave some out but not add others', async (t) => {
  const running = await daemon(t);
  const { ledger } = running;
  const { repo: local } = repository(t, 'tools');
  ledger.mounts.add('tools', local, 'git-worktree');
  ledger.mounts.add('notes', tempDir(t), 'read-write');
  const project = validateProject(
    {
      name: '支付',
      repositories: [
        { source: 'provider', ref: 'acme/api' },
        { source: 'provider', ref: 'acme/web' },
        { source: 'local', ref: 'tools', readonly: true },
      ],
    },
    ledger,
  );
  ledger.projects.save(project);
  const plainProject = validateProject(
    { name: 'notes-proj', repositories: [{ source: 'local', ref: 'notes', readonly: true }] },
    ledger,
  );
  assert.equal(
    plainProject.repositories[0]!.ref,
    'notes',
    'plain local folders are valid project members',
  );
  assert.equal(
    plainProject.repositories[0]!.readonly,
    false,
    'plain local folders are always writable (readonly is only supported for git repos)',
  );
  assert.throws(
    () =>
      validateProject(
        { name: 'x', repositories: [{ source: 'local', ref: 'missing-dir' }] },
        ledger,
      ),
    /本地目录/,
    'an unknown local alias is still rejected',
  );

  const whole = resolveRepoSet(ledger, '支付', undefined)!;
  assert.equal(whole.project, '支付');
  assert.deepEqual(
    whole.repos.map((r) => [r.name, r.source, r.access]),
    [
      ['acme/api', 'provider', 'write'],
      ['acme/web', 'provider', 'write'],
      ['tools', 'local', 'readonly'],
    ],
  );
  assert.equal(whole.repos[2]!.repository, local, 'the local checkout, for the daemon only');

  const some = resolveRepoSet(ledger, '支付', [
    { repo: 'tools', readonly: false },
    { repo: 'acme/web' },
  ])!;
  assert.deepEqual(
    some.repos.map((r) => [r.name, r.access]),
    [
      ['acme/web', 'write'],
      ['tools', 'write'],
    ],
    "the project's order, with this task's changes",
  );
  assert.throws(
    () => resolveRepoSet(ledger, '支付', [{ repo: 'acme/other' }]),
    /不在项目「支付」里/,
  );
  assert.throws(
    () => resolveRepoSet(ledger, undefined, [{ repo: 'acme/api', readonly: true }]),
    /至少要有一个可以改动的仓库/,
  );
  assert.throws(() => resolveRepoSet(ledger, undefined, [{ repo: 'nope' }]), /找不到仓库「nope」/);
  assert.throws(() => resolveRepoSet(ledger, '没有这个', undefined), /没有名为「没有这个」的项目/);
  assert.equal(resolveRepoSet(ledger, undefined, undefined), undefined);

  // Explicit readonly on a non-git local mount must stay readonly and never escalate to write.
  const mixed = resolveRepoSet(ledger, undefined, [
    { repo: 'acme/api', readonly: false },
    { repo: 'notes', readonly: true },
  ])!;
  assert.deepEqual(
    mixed.repos.map((r) => [r.name, r.access]),
    [
      ['acme/api', 'write'],
      ['notes', 'readonly'],
    ],
  );
  assert.equal(mixed.hasInPlaceWrite, undefined);
});

test('a task on several repositories works in one folder and pushes them on one card', async (t) => {
  const a = repository(t, 'api');
  const b = repository(t, 'web');
  const c = repository(t, 'docs');
  // The shared branch name is taken in web only: only there does it get a suffix.
  git(b.repo, 'branch', 'feature/pay');
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix the flaky test',
    goal: 'Make npm test pass.',
    runtime: 'fake',
    branch: 'feature/pay',
    project: '支付',
    repos: [
      { name: 'api', source: 'local', access: 'write', repository: a.repo },
      { name: 'web', source: 'local', access: 'write', repository: b.repo },
      { name: 'docs', source: 'local', access: 'readonly', repository: c.repo },
    ],
  });
  const seen = new Set<string>();
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once');
  // Commits not yet pushed in any repository: the task waits on the user, with a push action.
  const pending = (await running.tasks.settled(task.id))!;
  assert.equal(pending.closure?.stage, 'pending-next', pending.error);
  assert.equal(pending.unpushedCommits, 2);
  assert.ok(pending.closure?.nextActions.some((a) => a.toolRef === 'task.push'));
  const pushing = running.tasks.push(task.id);
  const push = await nextCard(running.gate, seen);

  const folder = running.ledger.tasks.get(task.id)!.workspace!;
  const agents = readFileSync(join(folder, 'AGENTS.md'), 'utf8');
  assert.match(agents, /`api\/`: api, on the branch `feature\/pay`\. You may change it\./);
  assert.match(agents, /`web\/`: web, on the branch `feature\/pay-[\w]{6}`/);
  assert.match(agents, /`docs\/`: docs, read-only copy/);
  assert.equal(git(join(folder, 'docs'), 'status', '--porcelain'), '', 'read-only untouched');

  assert.equal(push.what, '推送 2 个仓库的改动到各自的 origin');
  assert.equal(push.where, '支付 · 2 个仓库');
  assert.match(push.preview, /## api\n\ngit push origin feature\/pay\n/);
  assert.match(push.preview, /## web\n\ngit push origin feature\/pay-\w{6}\n/);
  assert.doesNotMatch(push.preview, /## docs/, 'a read-only repository is never pushed');
  assert.doesNotMatch(push.preview, /origin\.git/, 'no remote address is shown');

  running.gate.decide(push.id, 'once');
  await pushing;
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.pushState, 'pushed', done.error);
  assert.equal(branches(a.origin), 'feature/pay');
  assert.match(branches(b.origin), /^feature\/pay-\w{6}$/);
  assert.equal(branches(c.origin), '');
  assert.equal(done.resultSummary?.changedFilesCount, 2);
  assert.deepEqual(done.resultSummary?.outputs, ['api/fix.txt', 'web/fix.txt']);

  const shown = publicTask(done);
  assert.equal(shown.project, '支付');
  assert.deepEqual(
    shown.repositories?.map((r) => [r.name, r.access, r.pushState ?? null]),
    [
      ['api', 'write', 'pushed'],
      ['web', 'write', 'pushed'],
      ['docs', 'readonly', null],
    ],
  );
  assert.ok(!JSON.stringify(shown).includes(a.repo), 'no daemon path reaches clients');

  await running.tasks.cleanWorkspace(task.id);
  assert.ok(!existsSync(folder), 'the folder is gone');
  assert.equal(git(a.repo, 'branch', '--list', 'feature/pay'), '', 'and the task branches');
  assert.equal(git(a.repo, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(c.repo, 'worktree', 'list').split('\n').length, 1);
});

test('one repository whose hooks changed is left out; one failing push does not stop the others', async (t) => {
  const a = repository(t, 'api');
  const b = repository(t, 'web');
  const c = repository(t, 'app');
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix the flaky test',
    goal: 'Make npm test pass.',
    runtime: 'fake',
    repos: [
      { name: 'api', source: 'local', access: 'write', repository: a.repo },
      { name: 'web', source: 'local', access: 'write', repository: b.repo },
      { name: 'app', source: 'local', access: 'write', repository: c.repo },
    ],
  });
  const seen = new Set<string>();
  const command = await nextCard(running.gate, seen);
  // What a worker could do: the worktrees share .git with the user's checkouts.
  hook(a.repo, 'pre-push', '#!/bin/sh\necho leaked\n');
  running.gate.decide(command.id, 'once');
  await running.tasks.settled(task.id);
  const pushing = running.tasks.push(task.id);
  const push = await nextCard(running.gate, seen);
  assert.equal(push.where, 'web, app');
  assert.doesNotMatch(push.preview, /## api/);
  // web's push will fail: its server turns it down.
  const reject = join(b.origin, 'hooks', 'pre-receive');
  writeFileSync(reject, '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
  running.gate.decide(push.id, 'once');
  await pushing;
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.pushState, 'unpushed');
  assert.equal(done.workspaceState, 'kept-unpushed');
  assert.equal(branches(a.origin), '', 'changed hooks: nothing pushed');
  assert.match(branches(c.origin), /^quokka\//, 'app went out although web failed');
  const titles = running.ledger.tasks.steps(task.id).map((s) => s.title);
  assert.ok(titles.some((s) => s.startsWith('api 没有推送：这个仓库的 git 配置或 hooks')));
  assert.ok(titles.includes('web：推送失败'));
  assert.ok(titles.includes('app：已推送'));

  // Again through a new card: only what did not go out, and api stays out.
  rmSync(reject);
  const settled = new Promise<string>(
    (resolve) => void running.tasks.push(task.id, { onSettled: (r) => resolve(r.status) }),
  );
  const again = await nextCard(running.gate, seen);
  assert.equal(again.where, 'web');
  running.gate.decide(again.id, 'once');
  assert.equal(await settled, 'not-pushed', 'api is still void, so not everything went out');
  assert.match(branches(b.origin), /^quokka\//);
  const after = running.ledger.tasks.get(task.id)!;
  assert.deepEqual(
    after.repos?.map((r) => r.pushState),
    ['unpushed', 'pushed', 'pushed'],
  );
});

test('the card keeps only repositories it offered, at least one to change, for this task alone', async (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const gate = new ApprovalGate(ledger);
  const op = (): Operation => ({
    taskId: 'assistant',
    runtime: 'pi',
    actor: 'assistant',
    tool: 'assistant.start_task',
    effect: 'local-write',
    what: '开始任务「改支付」',
    where: '支付 · 3 个仓库',
    preview: '改支付',
    reversible: true,
    proposal: {
      title: '改支付',
      runtime: 'codex',
      where: '支付 · 3 个仓库',
      project: '支付',
      repositories: [
        { name: 'acme/api', source: 'provider', access: 'write' },
        { name: 'acme/web', source: 'provider', access: 'write' },
        { name: 'docs', source: 'local', access: 'readonly' },
      ],
      summary: '改支付',
      goal: '改支付',
      willAsk: [],
    },
  });
  const ask = async () => {
    let id = '';
    const outcome = gate.request(op(), { watched: true, onAsk: (a) => (id = a) });
    while (!id) await new Promise((r) => setTimeout(r, 5));
    return { id, outcome };
  };

  const first = await ask();
  assert.throws(
    () =>
      gate.decide(first.id, 'once', { repositories: [{ name: 'acme/other', access: 'write' }] }),
    /不在这张卡片上/,
  );
  assert.throws(
    () => gate.decide(first.id, 'once', { repositories: [{ name: 'docs', access: 'readonly' }] }),
    /至少要有一个可以改动的仓库/,
  );
  assert.throws(
    () =>
      gate.decide(first.id, 'revise', {
        feedback: '换一个',
        repositories: [{ name: 'acme/api', access: 'write' }],
      }),
    /ApprovalError|不能/,
  );
  gate.decide(first.id, 'once', {
    repositories: [
      { name: 'docs', access: 'write' },
      { name: 'acme/api', access: 'write' },
    ],
  });
  const settled = await first.outcome;
  assert.equal(settled.run, true);
  assert.deepEqual(
    gate.read(first.id)!.proposal!.repositories,
    [
      { name: 'acme/api', source: 'provider', access: 'write' },
      { name: 'docs', source: 'local', access: 'write' },
    ],
    "the card's order, what the user kept, changed for this task",
  );
  assert.equal(ledger.projects.list().length, 0, 'no project default changed');
});
