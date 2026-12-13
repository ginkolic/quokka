// A new task on the user's own checkout starts from the remote's newest commit when the checkout is
// simply behind, and says so when it cannot.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { startDaemon } from '../src/daemon.ts';

const identity = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...identity },
  }).trim();

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'quokka-fresh-base-'));
  const origin = join(base, 'origin.git');
  const repo = join(base, 'repo');
  const peer = join(base, 'peer');
  mkdirSync(origin);
  git(origin, 'init', '--bare', '-b', 'main');
  git(base, 'clone', origin, repo);
  const first = commit(repo, 'first.txt');
  git(repo, 'push', '-u', 'origin', 'main');
  git(base, 'clone', origin, peer);
  commit(peer, 'second.txt');
  const newest = commit(peer, 'third.txt');
  git(peer, 'push');

  const seen: { head: string; prompt: string }[] = [];
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    judge: null,
    runtimes: {
      mock: {
        name: 'mock',
        async run(turn) {
          seen.push({ head: git(turn.cwd, 'rev-parse', 'HEAD'), prompt: turn.prompt });
          return { stopReason: 'end_turn', text: '看完了。' };
        },
      },
    },
    defaultRuntime: 'mock',
  });
  t.after(async () => {
    await running.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const start = async (branch?: string) => {
    const { id } = running.tasks.start({
      title: '看看代码',
      goal: '看看代码',
      repository: repo,
      runtime: 'mock',
      ...(branch ? { branch } : {}),
    });
    for (let i = 0; i < 600; i++) {
      const task = running.ledger.tasks.get(id)!;
      if (['done', 'failed'].includes(task.status)) {
        assert.equal(task.error, undefined);
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return {
      ...seen.at(-1)!,
      task: running.ledger.tasks.get(id)!,
      steps: running.ledger.tasks.steps(id).map((step) => step.title),
    };
  };
  return { origin, repo, first, newest, start, running };
}

test('a checkout that fell behind starts from the remote, and the user’s own branch stays put', async (t) => {
  const { repo, first, newest, start, running } = await setup(t);
  for (const branch of [undefined, 'fix/from-newest']) {
    const { head, steps, task, prompt } = await start(branch);
    assert.equal(head, newest);
    assert.equal(task.baseCommit, newest);
    assert.ok(steps.includes('本地比 origin/main 少 2 个提交，已从远端最新版本开始'));
    assert.ok(!prompt.includes('may not be the newest'));
  }
  assert.equal(git(repo, 'rev-parse', 'main'), first);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.ok(
    running.ledger.audit.list({ limit: 20 }).some((entry) => entry.tool === 'git.fetch'),
    'reading the remote is in the audit trail',
  );
});

test('a checkout with commits of its own starts from them and says what it lacks', async (t) => {
  const { repo, start } = await setup(t);
  const own = commit(repo, 'own.txt');
  const { head, steps, prompt } = await start();
  assert.equal(head, own);
  assert.ok(steps.some((title) => title.startsWith('origin/main 比本地多 2 个提交')));
  assert.match(prompt, /origin\/main has 2 commits this code does not have/);
});

test('when the remote cannot be read the task still starts, and the worker is told', async (t) => {
  const { origin, first, start } = await setup(t);
  rmSync(origin, { recursive: true, force: true });
  const { head, steps, prompt } = await start();
  assert.equal(head, first);
  assert.ok(steps.some((title) => title.startsWith('没能读取 origin/main 的最新提交')));
  assert.match(prompt, /may not be the newest/);
});

test('an up-to-date checkout and one without a remote start as they are, without a word', async (t) => {
  const { repo, newest, start } = await setup(t);
  git(repo, 'pull', '-q');
  const current = await start();
  assert.equal(current.head, newest);
  assert.ok(!current.steps.some((title) => title.includes('origin/main')));
  git(repo, 'remote', 'remove', 'origin');
  assert.equal((await start()).head, newest);
  assert.equal(readFileSync(join(repo, 'third.txt'), 'utf8').trim(), 'third.txt');
});
