import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Task } from '@quokka/protocol';
import type { ApprovalGate } from '../src/approvals/gate.ts';
import { startDaemon } from '../src/daemon.ts';
import { acpRuntime } from '../src/tasks/acp-worker.ts';
import { fixGoal, latestFailedRun, type RunGh } from '@quokka/plugin-github';
import { redact } from '../src/shared/redact.ts';
import { tempDir } from './helpers.ts';

const agentScript = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

const failedRun = {
  databaseId: 42,
  workflowName: 'CI',
  displayTitle: 'Bump the parser',
  headBranch: 'main',
  headSha: 'abc123',
  url: 'https://github.com/owner/repo/actions/runs/42',
};

/** A fake `gh` that knows one failed run. */
function fakeGh(
  log = 'test/parser.test.ts: expected 2, got 3\nError: Process completed with exit code 1.',
): {
  run: RunGh;
  asked: string[][];
} {
  const asked: string[][] = [];
  return {
    asked,
    run: async (args) => {
      asked.push(args);
      if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([failedRun]);
      if (args[0] === 'run' && args[1] === 'view') return log;
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
  };
}

test('the latest failed run comes with the end of its log, credentials taken out', async () => {
  const long = 'x'.repeat(20_000) + '\npassword=hunter2 failed here';
  const { run, asked } = fakeGh(long);
  const failed = await latestFailedRun(run, 'owner/repo', redact);
  assert.deepEqual(asked[0]!.slice(0, 6), [
    'run',
    'list',
    '--repo',
    'owner/repo',
    '--status',
    'failure',
  ]);
  assert.equal(failed.branch, 'main');
  assert.ok(failed.log.length <= 12_100, 'the end of the log, about 12,000 characters');
  assert.match(failed.log, /failed here$/);
  assert.equal(failed.log.includes('hunter2'), false);
  const goal = fixGoal('owner/repo', failed);
  assert.match(goal, /仓库 owner\/repo 的 main 分支上/);
  assert.match(goal, /actions\/runs\/42/);
  await assert.rejects(
    latestFailedRun(async () => '[]', 'owner/repo', redact),
    /没找到 owner\/repo 最近失败的 CI 运行/,
  );
  const noLog = await latestFailedRun(
    async (args) => {
      if (args[1] === 'view') throw new Error('log expired');
      return JSON.stringify([failedRun]);
    },
    'owner/repo',
    redact,
  );
  assert.equal(noLog.log, '');
  assert.match(fixGoal('owner/repo', noLog), /没有保留失败日志/);
});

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

async function setup(t: TestContext) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const seed = join(base, 'seed');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), '# repo\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'first');
  git(seed, 'push', '-q', origin, 'main');
  const cloned: string[] = [];
  const gh = fakeGh();
  const running = await startDaemon({
    stateDir: join(base, 'state'),
    runtimes: {
      fake: acpRuntime({
        name: 'fake',
        command: process.execPath,
        args: [agentScript],
        mode: 'default',
      }),
    },
    pluginsOn: ['github'],
    github: {
      run: gh.run,
      clone: async (repository, path) => {
        cloned.push(repository);
        execFileSync('git', ['clone', '-q', origin, path]);
      },
    },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const act = (id: string) =>
    fetch(`${running.url}/api/needs-you/${encodeURIComponent(id)}/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
  running.ledger.needsYou.put({
    id: 'github:7',
    kind: 'event',
    rank: 20,
    title: 'CI workflow run failed for main branch',
    why: 'owner/repo 的 CI 有失败',
    createdAt: new Date().toISOString(),
    source: 'github',
    repository: 'owner/repo',
    action: 'fix-ci',
  });
  return { running, origin, cloned, act };
}

test('"fix this CI" clones the repository, hands the failed log to a worker from the failed branch, and pushes once approved', async (t) => {
  const { running, origin, cloned, act } = await setup(t);
  const response = await act('github:7');
  assert.equal(response.status, 200);
  const task = (await response.json()) as Task;
  assert.equal(task.title, '修复 owner/repo 的 CI');
  assert.equal(running.ledger.needsYou.get('github:7')!.taskId, task.id, 'the item names its task');
  const again = (await (await act('github:7')).json()) as Task;
  assert.equal(again.id, task.id, 'a second press opens the same task');

  const seen = new Set<string>();
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once'); // npm test
  const pending = (await running.tasks.settled(task.id))!;
  assert.equal(pending.status, 'waiting', pending.error);
  assert.equal(pending.closure?.stage, 'pending-next');
  const pushPromise = running.tasks.push(task.id);
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once'); // the push
  await pushPromise;
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.pushState, 'pushed', done.error ?? 'expected pushed');
  assert.equal(done.status, 'waiting');
  assert.equal(done.closure?.stage, 'pending-next');
  assert.ok(done.closure?.nextActions.some((a) => a.toolRef === 'task.create_pr'));
  assert.deepEqual(cloned, ['owner/repo']);
  assert.match(done.goal, /expected 2, got 3/, 'the worker was given the failed log');
  assert.match(git(origin, 'log', '--format=%s', done.branch!), /fix: the flaky test/);
  const tools = running.ledger.audit.list({ taskId: task.id }).map((a) => [a.tool, a.decision]);
  assert.deepEqual(tools.at(-1), ['git.clone', 'allowed'], 'the clone is audited first');

  // Once the previous task is settled, a later failure fetches the same copy instead of cloning again.
  await running.tasks.advanceNext(task.id, { kind: 'settle' });
  const next = (await (await act('github:7')).json()) as Task;
  assert.notEqual(next.id, task.id);
  running.tasks.stop(next.id);
  await running.tasks.settled(next.id);
  assert.deepEqual(cloned, ['owner/repo']);
  assert.ok(running.ledger.audit.list({ taskId: next.id }).some((a) => a.tool === 'git.fetch'));
});

test('an item without its own action, or one that does not exist, is refused', async (t) => {
  const { running, act } = await setup(t);
  running.ledger.needsYou.put({
    id: 'github:8',
    kind: 'event',
    rank: 30,
    title: 'Question',
    why: 'why',
    createdAt: new Date().toISOString(),
    repository: 'owner/repo',
  });
  assert.equal((await act('github:8')).status, 409);
  assert.equal((await act('github:missing')).status, 404);
});

test('a poll from the source keeps the task an item names', async (t) => {
  const { running } = await setup(t);
  running.ledger.needsYou.setTask('github:7', 'task-1');
  const item = running.ledger.needsYou.get('github:7')!;
  const { taskId: _, ...fromSource } = item;
  running.ledger.needsYou.reconcile('github', [fromSource]);
  assert.equal(running.ledger.needsYou.get('github:7')!.taskId, 'task-1');
});

async function setupWithCustomGh(
  t: TestContext,
  options: {
    run: RunGh;
    seedExtra?: (seed: string, origin: string) => void;
    branchTitle?: string;
  },
) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const seed = join(base, 'seed');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), '# repo\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'first');
  git(seed, 'push', '-q', origin, 'main');
  options.seedExtra?.(seed, origin);
  const running = await startDaemon({
    stateDir: join(base, 'state'),
    runtimes: {
      fake: acpRuntime({
        name: 'fake',
        command: process.execPath,
        args: [agentScript],
        mode: 'default',
      }),
    },
    pluginsOn: ['github'],
    github: {
      run: options.run,
      clone: async (_repository, path) => {
        execFileSync('git', ['clone', '-q', origin, path]);
      },
    },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const act = (id: string) =>
    fetch(`${running.url}/api/needs-you/${encodeURIComponent(id)}/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
  running.ledger.needsYou.put({
    id: 'github:99',
    kind: 'event',
    rank: 20,
    title: options.branchTitle ?? 'lumpy-insect 的 CI 失败',
    why: 'Check',
    createdAt: new Date().toISOString(),
    source: 'github',
    repository: 'owner/repo',
    action: 'fix-ci',
  });
  return { running, origin, act };
}

test('fix-ci explains merged, closed, and deleted branches cleanly and disables retry', async (t) => {
  for (const scenario of [
    {
      name: 'merged PR',
      branch: 'lumpy-insect',
      prs: [
        {
          number: 153,
          state: 'MERGED',
          headRefName: 'lumpy-insect',
          headRefOid: 'deadbeef',
          isCrossRepository: false,
          url: 'https://github.com/owner/repo/pull/153',
        },
      ],
      expectError: /分支 lumpy-insect 已在远端删除（PR #153 已合并）/,
    },
    {
      name: 'closed PR',
      branch: 'old-try',
      prs: [
        {
          number: 88,
          state: 'CLOSED',
          headRefName: 'old-try',
          headRefOid: 'deadbeef',
          isCrossRepository: false,
          url: 'https://github.com/owner/repo/pull/88',
        },
      ],
      expectError: /分支 old-try 已在远端删除（PR #88 已关闭）/,
    },
    {
      name: 'deleted branch without PR',
      branch: 'gone-branch',
      prs: [],
      expectError: /远端仓库里找不到分支 gone-branch（可能已合并或删除）/,
    },
  ]) {
    await t.test(scenario.name, async (st) => {
      const { running, act } = await setupWithCustomGh(st, {
        run: async (args) => {
          if (args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([
              {
                ...failedRun,
                headBranch: scenario.branch,
                headSha: 'deadbeef',
              },
            ]);
          }
          if (args[0] === 'run' && args[1] === 'view') return 'exit code 1';
          if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(scenario.prs);
          throw new Error(`unexpected gh ${args.join(' ')}`);
        },
      });
      const res = await act('github:99');
      assert.equal(res.status, 200);
      const started = (await res.json()) as Task;
      const done = (await running.tasks.settled(started.id))!;
      assert.equal(done.status, 'failed');
      assert.match(done.error ?? '', scenario.expectError);
      assert.equal(done.canRunAgain, false);
      assert.throws(() => running.tasks.instruct(done.id), /重新派一个任务/);
    });
  }
});

test('fix-ci fetches refs/pull/<n>/head for an open fork PR whose branch is not on origin', async (t) => {
  let prHeadSha = '';
  const { running, origin, act } = await setupWithCustomGh(t, {
    seedExtra: (seed, bareOrigin) => {
      git(seed, 'checkout', '-qb', 'fork-feature');
      writeFileSync(join(seed, 'fork.txt'), 'from fork\n');
      git(seed, 'add', '.');
      git(seed, 'commit', '-qm', 'fork commit');
      prHeadSha = git(seed, 'rev-parse', 'HEAD');
      git(seed, 'push', '-q', bareOrigin, 'HEAD:refs/pull/42/head');
    },
    run: async (args) => {
      if (args[0] === 'run' && args[1] === 'list') {
        return JSON.stringify([
          {
            ...failedRun,
            headBranch: 'fork-feature',
            headSha: prHeadSha,
          },
        ]);
      }
      if (args[0] === 'run' && args[1] === 'view') return 'fork test failed';
      if (args[0] === 'pr' && args[1] === 'list') {
        return JSON.stringify([
          {
            number: 42,
            state: 'OPEN',
            headRefName: 'fork-feature',
            headRefOid: prHeadSha,
            isCrossRepository: true,
            url: 'https://github.com/owner/repo/pull/42',
          },
        ]);
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
  });

  const res = await act('github:99');
  assert.equal(res.status, 200);
  const task = (await res.json()) as Task;
  const seen = new Set<string>();
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once'); // npm test
  const pending = (await running.tasks.settled(task.id))!;
  assert.equal(pending.status, 'waiting', pending.error);
  assert.equal(pending.closure?.stage, 'pending-next');
  const pushPromise = running.tasks.push(task.id);
  running.gate.decide((await nextCard(running.gate, seen)).id, 'once'); // push
  await pushPromise;
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.pushState, 'pushed', done.error ?? 'expected pushed');
  assert.equal(done.status, 'waiting');
  assert.equal(done.closure?.stage, 'pending-next');
  assert.equal(done.baseCommit, prHeadSha);
  assert.match(done.goal, /关联 PR：#42/);
  assert.match(git(origin, 'log', '--format=%s', done.branch!), /fix: the flaky test/);
  assert.match(git(origin, 'show', `${done.branch!}:fork.txt`), /from fork/);
});
