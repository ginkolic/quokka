// Pushing follows the repository's own configuration, and only with the configuration and hooks
// that were there when the task's workspace was made (#251).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApprovalGate } from '../src/approvals/gate.ts';
import { startDaemon } from '../src/daemon.ts';
import { acpRuntime } from '../src/tasks/acp-worker.ts';
import { pushFingerprint, pushRefspec, pushStat } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

const agentScript = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A repository with one commit, whose origin is a bare repository next to it. */
function repository(t: TestContext) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', origin);
  return { base, origin, repo };
}

/** A worktree of `repo` on its own branch, like a task's workspace. */
function worktree(t: TestContext, repo: string, branch = 'quokka/task') {
  const path = join(tempDir(t), 'ws');
  git(repo, 'worktree', 'add', '-q', '-b', branch, path);
  return path;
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

async function nextCard(gate: ApprovalGate, seen = new Set<string>()) {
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

test('the push refspec follows remote.origin.push without ever pushing other branches', async (t) => {
  const { repo } = repository(t);
  const ws = worktree(t, repo, 'quokka/task');
  const plain = 'refs/heads/quokka/task:refs/heads/quokka/task';
  assert.equal(await pushRefspec(ws, 'quokka/task'), plain, 'no configuration: same name');

  git(repo, 'config', 'remote.origin.push', 'HEAD:refs/for/main');
  assert.equal(await pushRefspec(ws, 'quokka/task'), 'HEAD:refs/for/main', 'Gerrit style');

  git(repo, 'config', '--unset-all', 'remote.origin.push');
  git(repo, 'config', '--add', 'remote.origin.push', '^refs/heads/secret');
  git(repo, 'config', '--add', 'remote.origin.push', 'refs/heads/main:refs/heads/main');
  git(repo, 'config', '--add', 'remote.origin.push', '+refs/heads/quokka/*:refs/heads/review/*');
  assert.equal(
    await pushRefspec(ws, 'quokka/task'),
    'refs/heads/quokka/task:refs/heads/review/task',
    'a wildcard maps only the task branch, and the force marker is dropped',
  );

  git(repo, 'config', '--unset-all', 'remote.origin.push');
  git(repo, 'config', 'remote.origin.push', 'refs/heads/main:refs/heads/main');
  assert.equal(
    await pushRefspec(ws, 'quokka/task'),
    plain,
    'a refspec for another branch is not used',
  );
});

test('the push fingerprint changes with push config and hooks, not with other branches', async (t) => {
  const { repo } = repository(t);
  const ws = worktree(t, repo, 'quokka/task');
  const first = await pushFingerprint(ws, 'quokka/task');
  assert.equal(await pushFingerprint(ws, 'quokka/task'), first, 'stable');

  git(repo, 'config', 'branch.main.remote', 'origin');
  assert.equal(
    await pushFingerprint(ws, 'quokka/task'),
    first,
    'the user tracking their own branch does not count',
  );

  const changes: [string, () => void][] = [
    [
      'push URL',
      () => git(repo, 'config', 'remote.origin.pushurl', 'https://example.invalid/x.git'),
    ],
    ['credential helper', () => git(repo, 'config', 'credential.helper', '!echo')],
    [
      'task branch push remote',
      () => git(repo, 'config', 'branch.quokka/task.pushRemote', 'other'),
    ],
    ['hooks path', () => git(repo, 'config', 'core.hooksPath', join(repo, 'hooks'))],
  ];
  let previous = first;
  for (const [what, change] of changes) {
    change();
    const next = await pushFingerprint(ws, 'quokka/task');
    assert.notEqual(next, previous, what);
    previous = next;
  }

  const { repo: other } = repository(t);
  const ws2 = worktree(t, other, 'quokka/task');
  const before = await pushFingerprint(ws2, 'quokka/task');
  hook(other, 'pre-push');
  const withHook = await pushFingerprint(ws2, 'quokka/task');
  assert.notEqual(withHook, before, 'a new hook');
  hook(other, 'pre-push', '#!/bin/sh\necho changed\n');
  assert.notEqual(await pushFingerprint(ws2, 'quokka/task'), withHook, 'a changed hook');
});

test('a hook added while the task runs voids the push: no card, nothing reaches origin', async (t) => {
  const { origin, repo } = repository(t);
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix the flaky test',
    goal: 'Make npm test pass.',
    repository: repo,
    runtime: 'fake',
  });
  const seen = new Set<string>();
  const command = await nextCard(running.gate, seen);
  assert.ok(running.ledger.tasks.pushPin(task.id), 'pinned before the worker ran its command');
  // What a worker could do: the worktree shares .git with the checkout it came from.
  hook(repo, 'pre-push', '#!/bin/sh\necho leaked\n');
  running.gate.decide(command.id, 'once');
  const pending = (await running.tasks.settled(task.id))!;
  assert.equal(pending.closure?.stage, 'pending-next', pending.error);
  let settled: string | undefined;
  await running.tasks.push(task.id, { onSettled: (r) => (settled = r.status) });
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(settled, 'not-pushed');
  assert.equal(done.pushState, 'unpushed');
  assert.equal(running.gate.list().length, 0, 'no push card was raised');
  const steps = running.ledger.tasks.steps(task.id);
  assert.equal(
    steps.at(-1)!.title,
    '没有推送：这个仓库的 git 配置或 hooks 在任务运行期间被改动过。看过改了什么之后，可以自己推送。',
  );
  assert.equal(git(origin, 'branch', '--list'), '', 'nothing was pushed');
});

test('a push config change after the card is raised voids the approval', async (t) => {
  const { origin, repo } = repository(t);
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix the flaky test',
    goal: 'Make npm test pass.',
    repository: repo,
    runtime: 'fake',
  });
  const seen = new Set<string>();
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once');
  await running.tasks.settled(task.id);
  const pushing = running.tasks.push(task.id);
  const push = await nextCard(running.gate, seen);
  assert.match(push.preview, /^git push origin quokka\//, 'a plain push keeps the short command');
  git(repo, 'config', 'remote.origin.pushurl', join(tempDir(t), 'elsewhere.git'));
  running.gate.decide(push.id, 'once');
  await pushing;
  const done = (await running.tasks.settled(task.id))!;
  assert.notEqual(done.pushState, 'pushed');
  assert.equal(git(origin, 'branch', '--list'), '', 'nothing was pushed');
});

test('the push card counts only what the commits carry', async (t) => {
  const { repo } = repository(t);
  const ws = worktree(t, repo);
  const base = git(ws, 'rev-parse', 'HEAD');
  writeFileSync(join(ws, 'done.txt'), 'one\ntwo\n');
  git(ws, 'add', '.');
  git(ws, 'commit', '-qm', 'add done');
  const head = git(ws, 'rev-parse', 'HEAD');
  writeFileSync(join(ws, 'README.md'), '# not committed\n');
  const stat = await pushStat(ws, base, head);
  assert.match(stat, /done\.txt/);
  assert.match(stat, /1 file changed, 2 insertions/);
  assert.doesNotMatch(stat, /README/, 'work that will not be pushed is not counted');
});

test('a configured push refspec is what the card shows and what runs', async (t) => {
  const { origin, repo } = repository(t);
  git(repo, 'config', 'remote.origin.push', 'HEAD:refs/heads/review/incoming');
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix the flaky test',
    goal: 'Make npm test pass.',
    repository: repo,
    runtime: 'fake',
  });
  const seen = new Set<string>();
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once');
  await running.tasks.settled(task.id);
  const pushing = running.tasks.push(task.id);
  const push = await nextCard(running.gate, seen);
  assert.match(push.preview, /^git push origin HEAD:refs\/heads\/review\/incoming\n/);
  running.gate.decide(push.id, 'once');
  await pushing;
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.pushState, 'pushed', done.error);
  assert.match(git(origin, 'log', '--format=%s', 'review/incoming'), /fix: the flaky test/);
  assert.doesNotMatch(
    git(origin, 'branch', '--list'),
    /quokka\//,
    'the task branch name was not used',
  );
});
