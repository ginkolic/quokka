// One task handed between several agents in turn (PRODUCT 3.2 "Several agents on one task").
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Task, TaskAssignment, TaskTurn } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { leaveCopy } from '../src/tasks/copies.ts';
import type { WorkerTurn, TurnResult } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

type Script = (turn: WorkerTurn) => Promise<TurnResult> | TurnResult;
const reply = (text: string): TurnResult => ({ stopReason: 'end_turn', text });

/** A daemon with scripted agents, each turn logged with the agent that ran it. */
async function setup(
  t: TestContext,
  scripts: Record<string, Script[]>,
  hooks: { judging?: (taskId: string) => void } = {},
) {
  const base = tempDir(t);
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const ran: { runtime: string; turn: WorkerTurn }[] = [];
  const missing = new Set<string>();
  const worker = (name: string) => ({
    name,
    unavailable: () => (missing.has(name) ? `${name} is missing` : undefined),
    async run(turn: WorkerTurn) {
      ran.push({ runtime: name, turn });
      const next = scripts[name]?.shift();
      if (!next) throw new Error(`${name} has no more turns`);
      turn.onSessionId?.(`${name}-session`);
      return next(turn);
    },
  });
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    runtimes: { claude: worker('claude'), codex: worker('codex') },
    defaultRuntime: 'codex',
    ...(hooks.judging
      ? {
          judgeClosure: async ({ taskId }) => {
            hooks.judging!(taskId);
            return undefined;
          },
        }
      : {}),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = async (id: string, action: string, body: unknown = {}) => {
    const res = await fetch(`${running.url}/api/tasks/${id}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Task & { message?: string } };
  };
  const start = (pauseAfter = false) =>
    running.tasks.start({
      title: '登录',
      goal: '让 claude 起草方案并交给 codex 实现登录。',
      repository: repo,
      assignments: [
        { title: '起草方案', instruction: '写一份登录方案。', runtime: 'claude', pauseAfter },
        { title: '实现', instruction: '按方案实现登录。', runtime: 'codex' },
      ],
    });
  const turns = (id: string): TaskTurn[] => running.ledger.tasks.turns(id);
  const states = (task: Task) => task.assignments?.map((a) => `${a.runtime}:${a.state}`);
  return { running, ran, missing, start, post, turns, states, repo, worker };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('the next agent starts by itself, in the same workspace, with everything the first one wrote', async (t) => {
  const plan = `登录方案\n${'要点。'.repeat(2000)}\n最后一条：用短信验证码。`;
  const { running, ran, start, turns, states } = await setup(t, {
    claude: [() => reply(plan)],
    codex: [() => reply('登录做好了。')],
  });
  const task = start();
  assert.deepEqual(states(task), ['claude:current', 'codex:pending']);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.summary, '登录做好了。');
  assert.equal(done.runtime, 'codex');
  assert.deepEqual(states(done), ['claude:done', 'codex:done']);

  assert.deepEqual(
    ran.map((r) => r.runtime),
    ['claude', 'codex'],
  );
  const [first, second] = ran.map((r) => r.turn);
  assert.equal(first!.cwd, second!.cwd);
  assert.equal(second!.sessionId, undefined, 'another agent cannot read the first one’s session');
  assert.match(first!.prompt, /Do only this part:\n写一份登录方案。/);
  assert.match(first!.prompt, /Do not start on it:\n- codex: 实现/);
  // The whole plan, and as reference data rather than as what the user asked.
  assert.ok(second!.prompt.includes(plan));
  assert.ok(
    second!.prompt.indexOf('最后一条：用短信验证码。') > second!.prompt.indexOf('<reference-data'),
  );
  assert.ok(
    second!.prompt.indexOf('最后一条：用短信验证码。') <
      second!.prompt.indexOf('</reference-data>'),
  );
  assert.doesNotMatch(second!.prompt, /You worked on this task before/);

  assert.deepEqual(
    turns(task.id).map((turn) => [turn.num, turn.runtime, turn.assignment, turn.prompt]),
    [
      [1, 'claude', 0, '让 claude 起草方案并交给 codex 实现登录。'],
      [2, 'codex', 1, '按方案实现登录。'],
    ],
  );
});

test('a very long result is also kept whole in a file the next agent can read', async (t) => {
  const long = `开头\n${'很长的内容。'.repeat(20_000)}\n结尾`;
  const { running, ran, start } = await setup(t, {
    claude: [() => reply(long)],
    codex: [() => reply('好了。')],
  });
  const done = (await running.tasks.settled(start().id))!;
  assert.equal(done.status, 'done', done.error);
  const { turn } = ran[1]!;
  assert.match(turn.prompt, /Full content staged at: \.quokka\/context\/agent-1-output\.md/);
  assert.equal(
    readFileSync(join(turn.cwd, '.quokka/context/agent-1-output.md'), 'utf8').trim(),
    long,
  );
  assert.equal(git(turn.cwd, 'status', '--porcelain'), '', 'the file is not part of the work');
});

test('what the user says while an agent works runs with that agent before the next one starts', async (t) => {
  let release!: () => void;
  const { running, ran, start, turns } = await setup(t, {
    claude: [
      () =>
        new Promise((resolve) => {
          release = () => resolve(reply('方案一'));
        }),
      () => reply('方案二'),
    ],
    codex: [() => reply('做好了。')],
  });
  const task = start();
  await until(() => ran.length === 1, 'claude');
  running.tasks.instruct(task.id, '别用短信验证码');
  release();
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    turns(task.id).map((turn) => [turn.runtime, turn.reply]),
    [
      ['claude', '方案一'],
      ['claude', '方案二'],
      ['codex', '做好了。'],
    ],
  );
  const last = ran[2]!.turn.prompt;
  assert.match(last, /方案一[^]*The user then said: 别用短信验证码[^]*方案二/);
  assert.match(last, /the user told you this[^]*- 别用短信验证码/);
});

test('a result the user asked to see waits, and can be sent back, then handed over with a note', async (t) => {
  const { running, ran, start, post, states } = await setup(t, {
    claude: [() => reply('方案一'), () => reply('方案二')],
    codex: [() => reply('做好了。')],
  });
  const task = start(true);
  const waiting = (await running.tasks.settled(task.id))!;
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.closure?.headline, '起草方案做完了，等你看过');
  assert.deepEqual(states(waiting), ['claude:current', 'codex:pending']);
  assert.equal(ran.length, 1, 'codex has not started');
  assert.equal(running.ledger.needsYou.list().filter((i) => i.taskId === task.id).length, 1);
  await assert.rejects(running.tasks.push(task.id), /还有 agent 没做完/);

  // Plain text goes back to claude, in its own session, and it waits again.
  assert.equal((await post(task.id, 'instruct', { text: '别用短信' })).status, 200);
  const again = (await running.tasks.settled(task.id))!;
  assert.equal(again.status, 'waiting');
  assert.equal(ran[1]!.runtime, 'claude');
  assert.equal(ran[1]!.turn.sessionId, 'claude-session');

  const handed = await post(task.id, 'instruct', { handover: true, text: '先只做手机端' });
  assert.equal(handed.status, 200);
  assert.deepEqual(states(handed.body), ['claude:done', 'codex:current']);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(ran[2]!.runtime, 'codex');
  assert.match(ran[2]!.turn.prompt, /the user told you this[^]*- 先只做手机端/);
  assert.match(done.intent!, /先只做手机端$/);
  assert.equal(running.ledger.needsYou.list().filter((i) => i.taskId === task.id).length, 0);
  assert.equal((await post(task.id, 'instruct', { handover: true })).status, 409);
});

test('a task stopped while it waits keeps its work, and goes on with the next agent', async (t) => {
  const { running, ran, start, post } = await setup(t, {
    claude: [() => reply('方案')],
    codex: [() => reply('做好了。')],
  });
  const task = start(true);
  await running.tasks.settled(task.id);
  const stopped = await post(task.id, 'stop');
  assert.equal(stopped.body.status, 'stopped');
  assert.equal(stopped.body.canResume, true);
  assert.ok(existsSync(running.ledger.tasks.get(task.id)!.workspace!));
  assert.equal(running.ledger.needsYou.list().filter((i) => i.taskId === task.id).length, 0);

  assert.equal((await post(task.id, 'resume')).status, 200);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    ran.map((r) => r.runtime),
    ['claude', 'codex'],
  );
});

test('stopping the second agent does not make the task look finished', async (t) => {
  const { running, ran, start, post, states } = await setup(t, {
    claude: [() => reply('方案')],
    codex: [
      (turn) =>
        new Promise((resolve) =>
          turn.signal.addEventListener('abort', () => resolve(reply('')), { once: true }),
        ),
      () => reply('做好了。'),
    ],
  });
  const task = start();
  await until(() => ran.length === 2, 'codex');
  running.tasks.stop(task.id);
  const stopped = (await running.tasks.settled(task.id))!;
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(states(stopped), ['claude:done', 'codex:current']);
  assert.equal((await post(task.id, 'resume')).status, 200);
  assert.equal((await running.tasks.settled(task.id))!.status, 'done');
  assert.equal(ran[2]!.runtime, 'codex');
});

test('a failed part keeps earlier work, and another agent can take it over in the same task', async (t) => {
  const { running, ran, start, post, states } = await setup(t, {
    claude: [() => reply('方案'), () => reply('claude 做好了。')],
    codex: [
      () => {
        throw new Error('crashed');
      },
    ],
  });
  const task = start();
  const failed = (await running.tasks.settled(task.id))!;
  assert.equal(failed.status, 'failed');
  assert.deepEqual(states(failed), ['claude:done', 'codex:current']);

  assert.equal((await post(task.id, 'instruct', { runtime: 'nobody' })).status, 409);
  const changed = await post(task.id, 'instruct', { runtime: 'claude' });
  assert.equal(changed.status, 200);
  assert.deepEqual(states(changed.body), ['claude:done', 'claude:current']);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.summary, 'claude 做好了。');
  const { turn } = ran[2]!;
  assert.equal(turn.cwd, ran[0]!.turn.cwd);
  assert.equal(turn.sessionId, undefined);
  assert.match(turn.prompt, /Do only this part:\n按方案实现登录。/);
  assert.match(turn.prompt, /<source label="claude: 起草方案" trust="context">\n方案/);
});

test('a task with one agent can also go on with another one', async (t) => {
  const { running, ran, post } = await setup(t, {
    claude: [() => reply('做好了。')],
    codex: [
      () => {
        throw new Error('crashed');
      },
    ],
  });
  const task = running.tasks.start({ title: '查一下', goal: '查一下。' });
  assert.equal((await running.tasks.settled(task.id))!.status, 'failed');
  assert.equal((await post(task.id, 'instruct', { runtime: 'claude' })).status, 200);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.runtime, 'claude');
  assert.equal(done.assignments, undefined);
  assert.equal(ran[1]!.runtime, 'claude');
});

test('nothing starts when a later agent cannot be used, and a finished task drops what never ran', async (t) => {
  const { running, ran, missing, start, post, states } = await setup(t, {
    claude: [() => reply('方案')],
  });
  missing.add('codex');
  assert.throws(() => start(), /codex is missing/);
  assert.equal(running.ledger.tasks.list().length, 0);
  missing.clear();

  const task = start(true);
  await running.tasks.settled(task.id);
  const settled = await post(task.id, 'next', { kind: 'settle' });
  assert.equal(settled.body.status, 'done');
  assert.deepEqual(states(settled.body), ['claude:done']);
  assert.equal(ran.length, 1);
});

const review = { title: '审查', instruction: '审查现有改动。', runtime: 'codex' };

test('an agent added to a finished task goes on in the same task, with everything done before', async (t) => {
  const { running, ran, turns, states } = await setup(t, {
    claude: [() => reply('登录做好了。'), () => reply('按钮改大了。')],
    codex: [() => reply('没有问题。')],
  });
  const task = running.tasks.start({ title: '登录', goal: '做出登录。', runtime: 'claude' });
  await running.tasks.settled(task.id);
  running.tasks.instruct(task.id, '按钮大一点');
  assert.equal((await running.tasks.settled(task.id))!.status, 'done');

  const added = running.tasks.assign(task.id, [review]);
  assert.deepEqual(states(added), ['claude:done', 'codex:current']);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(states(done), ['claude:done', 'codex:done']);
  assert.deepEqual(
    turns(task.id).map((turn) => [turn.runtime, turn.assignment, turn.prompt]),
    [
      ['claude', 0, '做出登录。'],
      ['claude', 0, '按钮大一点'],
      ['codex', 1, '审查现有改动。'],
    ],
  );
  const { turn } = ran[2]!;
  assert.equal(turn.cwd, ran[0]!.turn.cwd);
  assert.equal(turn.sessionId, undefined);
  assert.match(turn.prompt, /Do only this part:\n审查现有改动。/);
  assert.match(turn.prompt, /登录做好了。[^]*The user then said: 按钮大一点[^]*按钮改大了。/);
  assert.match(done.intent!, /codex：审查。审查现有改动。$/);
});

test('an agent added while another works starts after it, and after what the user still had to say', async (t) => {
  let release!: () => void;
  const { running, ran, states, turns } = await setup(t, {
    claude: [
      () =>
        new Promise((resolve) => {
          release = () => resolve(reply('一'));
        }),
      () => reply('二'),
    ],
    codex: [() => reply('没有问题。')],
  });
  const task = running.tasks.start({ title: '登录', goal: '做出登录。', runtime: 'claude' });
  await until(() => ran.length === 1, 'claude');
  assert.deepEqual(states(running.tasks.assign(task.id, [review])), [
    'claude:current',
    'codex:pending',
  ]);
  running.tasks.instruct(task.id, '按钮大一点');
  assert.equal(ran.length, 1);
  release();
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    turns(task.id).map((turn) => [turn.runtime, turn.reply]),
    [
      ['claude', '一'],
      ['claude', '二'],
      ['codex', '没有问题。'],
    ],
  );
});

test('an agent added while the result is being judged is not left behind', async (t) => {
  const added: string[] = [];
  const { running, ran } = await setup(
    t,
    { claude: [() => reply('做好了。')], codex: [() => reply('没有问题。')] },
    {
      // The last thing awaited before a task settles.
      judging: (id) => {
        if (added.length === 0) {
          added.push(id);
          running.tasks.assign(id, [review]);
        }
      },
    },
  );
  const task = running.tasks.start({ title: '登录', goal: '做出登录。', runtime: 'claude' });
  const done = (await running.tasks.settled(task.id))!;
  assert.deepEqual(added, [task.id]);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    ran.map((r) => r.runtime),
    ['claude', 'codex'],
  );
});

test('the user can look first, whether the task still works or has finished', async (t) => {
  let release!: () => void;
  const { running, ran, post, states } = await setup(t, {
    claude: [
      () =>
        new Promise((resolve) => {
          release = () => resolve(reply('一'));
        }),
      () => reply('二'),
    ],
    codex: [() => reply('没有问题。')],
  });
  const working = running.tasks.start({ title: '甲', goal: '甲。', runtime: 'claude' });
  await until(() => ran.length === 1, 'claude');
  running.tasks.assign(working.id, [review], { pauseBefore: true });
  release();
  const waiting = (await running.tasks.settled(working.id))!;
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.closure?.headline, '甲做完了，等你看过');

  const finished = running.tasks.start({ title: '乙', goal: '乙。', runtime: 'claude' });
  await running.tasks.settled(finished.id);
  const paused = running.tasks.assign(finished.id, [review], { pauseBefore: true });
  assert.equal(paused.status, 'waiting');
  assert.deepEqual(states(paused), ['claude:current', 'codex:pending']);
  assert.equal(running.ledger.needsYou.list().filter((i) => i.taskId === finished.id).length, 1);
  assert.equal(ran.length, 2, 'codex has not started');

  // Another agent added while it waits only joins the end.
  const longer = running.tasks.assign(finished.id, [
    { title: '收尾', instruction: '改掉发现的问题。', runtime: 'claude' },
  ]);
  assert.equal(longer.status, 'waiting');
  assert.deepEqual(states(longer), ['claude:current', 'codex:pending', 'claude:pending']);

  assert.equal((await post(working.id, 'instruct', { handover: true })).status, 200);
  assert.equal((await running.tasks.settled(working.id))!.status, 'done');
});

test('agents are not added halfway through, past the limit, or when they cannot run', async (t) => {
  const { running, missing } = await setup(t, {
    claude: [() => reply('做好了。')],
    codex: [
      () => {
        throw new Error('crashed');
      },
    ],
  });
  const failed = running.tasks.start({ title: '甲', goal: '甲。' });
  await running.tasks.settled(failed.id);
  assert.throws(() => running.tasks.assign(failed.id, [review]), /停在半路/);

  const task = running.tasks.start({ title: '乙', goal: '乙。', runtime: 'claude' });
  await running.tasks.settled(task.id);
  assert.throws(() => running.tasks.assign(task.id, Array(5).fill(review)), /最多分给 5 个/);
  missing.add('codex');
  assert.throws(() => running.tasks.assign(task.id, [review]), /codex is missing/);
  const same = running.ledger.tasks.get(task.id)!;
  assert.equal(same.status, 'done');
  assert.equal(same.assignments, undefined);
  missing.clear();
  await running.tasks.cleanWorkspace(task.id);
  assert.throws(() => running.tasks.assign(task.id, [review]));
  assert.equal(running.ledger.tasks.get(task.id)!.assignments, undefined);
});

const both = (pauseAfter = false): TaskAssignment[] => [
  { title: '方案甲', instruction: '出一版方案。', runtime: 'claude' },
  { title: '方案乙', instruction: '也出一版方案。', runtime: 'codex', together: true, pauseAfter },
  { title: '实现', instruction: '综合两版来实现。', runtime: 'claude' },
];

test('two agents work at the same time in copies of their own, and the next one gets both results', async (t) => {
  const started: string[] = [];
  let bothStarted!: () => void;
  const meet = new Promise<void>((resolve) => (bothStarted = resolve));
  const planner =
    (name: string): Script =>
    async (turn) => {
      started.push(name);
      turn.onSessionId?.(`${name}-own`);
      // Same name for a step as the other one, as CLIs that count from one do.
      turn.step({
        id: 'text:1',
        kind: 'text',
        title: '',
        status: 'done',
        detail: `${name} 的方案`,
      });
      writeFileSync(join(turn.cwd, 'README.md'), `# ${name}\n`);
      if (started.length === 2) bothStarted();
      await meet;
      return reply(`${name} 的方案`);
    };
  const { running, ran, turns, states, repo } = await setup(t, {
    claude: [planner('claude'), () => reply('做好了。')],
    codex: [planner('codex')],
  });
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(),
  });
  assert.deepEqual(states(task), ['claude:current', 'codex:current', 'claude:pending']);
  // Two turns, but one round to the user, however the task is read.
  assert.deepEqual([task.turnCount, task.roundCount], [2, 1]);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual([done.turnCount, done.roundCount], [3, 2]);
  assert.equal(running.ledger.tasks.list().find((row) => row.id === task.id)!.roundCount, 2);
  assert.equal(done.summary, '做好了。');
  assert.deepEqual(states(done), ['claude:done', 'codex:done', 'claude:done']);

  const [a, b, last] = ran.map((r) => r.turn);
  assert.equal(new Set([a!.cwd, b!.cwd, last!.cwd]).size, 3);
  assert.equal(existsSync(a!.cwd), false, 'copies go away');
  assert.equal(last!.cwd, running.ledger.tasks.get(task.id)!.workspace);
  assert.equal(last!.sessionId, undefined);
  assert.match(a!.prompt, /Working at the same time as you[^]*- codex: 方案乙/);
  assert.match(a!.prompt, /Do not start on it:\n- claude: 实现/);
  assert.doesNotMatch(a!.prompt, /codex 的方案/);
  // Both results, and where each one's changes are. Nothing was merged.
  assert.match(last!.prompt, /claude 的方案/);
  assert.match(last!.prompt, /codex 的方案/);
  assert.match(last!.prompt, /agent-2\.patch/);
  // Git may check files out with Windows line ends.
  assert.equal(readFileSync(join(last!.cwd, 'README.md'), 'utf8').trim(), '# repo');
  const patch = readFileSync(join(last!.cwd, '.quokka/context/agent-2.patch'), 'utf8');
  assert.match(patch, /\+# codex/);
  git(last!.cwd, 'apply', '--check', '.quokka/context/agent-2.patch');

  assert.deepEqual(
    turns(task.id).map((turn) => [turn.num, turn.runtime, turn.assignment, turn.reply]),
    [
      [1, 'claude', 0, 'claude 的方案'],
      [2, 'codex', 1, 'codex 的方案'],
      [3, 'claude', 2, '做好了。'],
    ],
  );
  const texts = running.ledger.tasks.steps(task.id).filter((step) => step.kind === 'text');
  assert.deepEqual(
    texts.map((step) => [step.turn, step.detail]),
    [
      [1, 'claude 的方案'],
      [2, 'codex 的方案'],
    ],
  );
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 2);
});

test('a copy starts from uncommitted work, and standalone files end up in a folder per agent', async (t) => {
  const seen: string[] = [];
  const { running, repo, ran } = await setup(t, {
    claude: [
      (turn) => {
        writeFileSync(join(turn.cwd, 'draft.txt'), '草稿');
        return reply('写了草稿。');
      },
      (turn) => {
        seen.push(
          readFileSync(join(turn.cwd, 'draft.txt'), 'utf8'),
          git(turn.cwd, 'status', '--porcelain'),
        );
        return reply('甲');
      },
      (turn) => {
        writeFileSync(join(turn.cwd, 'report.md'), 'claude');
        return reply('见 [报告](report.md)。');
      },
    ],
    codex: [
      () => reply('乙'),
      (turn) => {
        writeFileSync(join(turn.cwd, 'report.md'), 'codex');
        return reply('见 [报告](./report.md)。');
      },
    ],
  });
  const onRepo = running.tasks.start({
    title: '甲',
    goal: '甲。',
    repository: repo,
    runtime: 'claude',
  });
  await running.tasks.settled(onRepo.id);
  running.tasks.assign(onRepo.id, both().slice(0, 2));
  const after = (await running.tasks.settled(onRepo.id))!;
  assert.notEqual(after.status, 'failed', after.error);
  assert.deepEqual(seen, ['草稿', '?? draft.txt']);

  const alone = running.tasks.start({ title: '乙', goal: '乙。', assignments: both().slice(0, 2) });
  const done = (await running.tasks.settled(alone.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.resultSummary?.conclusion, 'claude、codex 都做完了');
  assert.match(
    done.summary!,
    /## claude 方案甲[^]*\(claude\/report\.md\)[^]*## codex 方案乙[^]*\(codex\/report\.md\)/,
  );
  assert.equal(readFileSync(join(done.workspace!, 'codex/report.md'), 'utf8'), 'codex');
  assert.equal(ran.length, 5);
});

test('when one of them fails the other keeps its result, and only the failed part runs again', async (t) => {
  const { running, ran, states, post, repo } = await setup(t, {
    claude: [() => reply('甲'), () => reply('乙，换 claude 做'), () => reply('做好了。')],
    codex: [
      () => {
        throw new Error('crashed');
      },
    ],
  });
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(),
  });
  const failed = (await running.tasks.settled(task.id))!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /^codex 没有做完：/);
  assert.equal(failed.runtime, 'codex');
  assert.deepEqual(states(failed), ['claude:done', 'codex:current', 'claude:pending']);
  assert.equal((await post(task.id, 'instruct', { runtime: 'claude' })).status, 200);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    ran.map((r) => r.runtime),
    ['claude', 'codex', 'claude', 'claude'],
  );
  assert.match(ran[2]!.turn.prompt, /Do only this part:\n也出一版方案。/);
  assert.match(ran[3]!.turn.prompt, /甲[^]*乙，换 claude 做/);
});

test('stopping stops all of them, and going on runs only what was not done', async (t) => {
  const wait: Script = (turn) =>
    new Promise((resolve) =>
      turn.signal.addEventListener('abort', () => resolve(reply('')), { once: true }),
    );
  const { running, ran, states, turns, post, repo } = await setup(t, {
    claude: [() => reply('甲'), () => reply('做好了。')],
    codex: [wait, () => reply('乙')],
  });
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(),
  });
  await until(
    () => states(running.ledger.tasks.get(task.id)!)![0] === 'claude:done' && ran.length === 2,
    'claude',
  );
  // Clients read the turns again when this moves, so the first result shows while the other works.
  const half = running.ledger.tasks.get(task.id)!;
  assert.ok(half.updatedAt >= turns(task.id)[0]!.finishedAt!);
  running.tasks.stop(task.id);
  const stopped = (await running.tasks.settled(task.id))!;
  assert.equal(stopped.status, 'stopped');
  assert.equal(existsSync(ran[1]!.turn.cwd), false);
  assert.equal((await post(task.id, 'resume')).status, 200);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    ran.map((r) => r.runtime),
    ['claude', 'codex', 'codex', 'claude'],
  );
  assert.match(ran[3]!.turn.prompt, /甲[^]*乙/);
  // Both, the one that was stopped again, and the last.
  assert.deepEqual([done.turnCount, done.roundCount], [4, 3]);
});

test('what the user says meanwhile goes to the agent after them, or the last one when they look first', async (t) => {
  let release!: () => void;
  const gate = () => new Promise<void>((resolve) => (release = resolve));
  let open = gate();
  const held: Script = async () => {
    await open;
    return reply('甲');
  };
  const { running, ran, turns, repo, post } = await setup(t, {
    claude: [held, () => reply('做好了。'), held, () => reply('又做好了。')],
    codex: [() => reply('乙'), () => reply('乙'), () => reply('乙改')],
  });
  const first = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(),
  });
  await until(() => ran.length === 2, 'both');
  running.tasks.instruct(first.id, '别用短信', 'interrupt');
  release();
  const done = (await running.tasks.settled(first.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    turns(first.id).map((turn) => turn.prompt),
    ['做登录。', '也出一版方案。', '别用短信'],
  );
  assert.match(ran[2]!.turn.prompt, /综合两版来实现[^]*- 别用短信/);

  open = gate();
  const second = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(true),
  });
  await until(() => ran.length === 5, 'both again');
  running.tasks.instruct(second.id, '别用短信');
  release();
  const waiting = (await running.tasks.settled(second.id))!;
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.closure?.headline, '方案甲、方案乙做完了，等你看过');
  assert.equal(ran[5]!.runtime, 'codex');
  assert.equal(ran[5]!.turn.cwd, waiting.workspace);
  assert.match(ran[5]!.turn.prompt, /甲/);
  assert.equal((await post(second.id, 'instruct', { handover: true })).status, 200);
  assert.equal((await running.tasks.settled(second.id))!.status, 'done');
});

test('the task waits while any of them asks, and no agents share the user’s own folder', async (t) => {
  const answers: (() => void)[] = [];
  const asks: Script = async (turn) => {
    const ok = await turn.ask({
      tool: 'x.run',
      effect: 'external-write',
      what: '联网',
      where: 'example.com',
      preview: 'curl',
      reversible: false,
      nativeApproval: true,
    });
    ok?.settle('done');
    answers.push(() => {});
    return reply('好');
  };
  const { running, repo } = await setup(t, { claude: [asks], codex: [asks] });
  const task = running.tasks.start({
    title: '甲',
    goal: '甲。',
    repository: repo,
    assignments: both().slice(0, 2),
  });
  await until(() => running.gate.list().length === 2, 'both cards');
  const status = () => running.ledger.tasks.get(task.id)!.status;
  assert.equal(status(), 'waiting');
  const [one, two] = running.gate.list();
  running.gate.decide(one!.id, 'once');
  await until(() => answers.length === 1, 'the first');
  assert.equal(status(), 'waiting', 'the other still asks');
  running.gate.decide(two!.id, 'once');
  assert.equal((await running.tasks.settled(task.id))!.status, 'done');

  const folder = join(repo, '..', 'own');
  mkdirSync(folder);
  assert.throws(
    () =>
      running.tasks.start({
        title: '乙',
        goal: '乙。',
        mount: { alias: 'own', realPath: folder, mode: 'read-write' },
        assignments: both(),
      }),
    /各用一份工作区副本/,
  );
});

test('after the daemon stopped halfway, only the agent that was not done runs again', async (t) => {
  const { running, ran, repo, worker } = await setup(t, {
    claude: [
      () => {
        throw new Error('gone');
      },
      () => reply('甲'),
      () => reply('做好了。'),
    ],
    codex: [() => reply('乙')],
  });
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(),
  });
  await running.tasks.settled(task.id);
  // As a crash leaves it: still running, with a copy on disk that git knows about.
  running.ledger.tasks.update(task.id, { status: 'running', error: null, runtime: 'codex' });
  const workspace = running.ledger.tasks.get(task.id)!.workspace!;
  const copies = `${workspace}.copies`;
  git(workspace, 'worktree', 'add', '--detach', join(copies, '1'));
  const stateDir = running.paths.root;
  await running.stop();

  const again = await startDaemon({
    createBrief: false,
    stateDir,
    runtimes: { claude: worker('claude'), codex: worker('codex') },
    defaultRuntime: 'codex',
  });
  t.after(() => again.stop());
  assert.equal(existsSync(copies), false);
  const failed = again.ledger.tasks.get(task.id)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.runtime, 'claude');
  again.tasks.instruct(task.id, '');
  const done = (await again.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    ran.map((r) => r.runtime),
    ['claude', 'codex', 'claude', 'claude'],
  );
  assert.match(ran[3]!.turn.prompt, /甲[^]*乙/);
});

/** Call a Quokka tool the way a worker CLI does, over the gateway of its turn. */
async function callTool(turn: WorkerTurn, args: unknown, name = 'quokka_add_agents') {
  const res = await fetch(turn.mcpGateway!.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${turn.mcpGateway!.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const { result } = (await res.json()) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return { text: result.content[0]!.text, isError: result.isError === true };
}

const askReview = { agent: 'codex', title: '审查', instruction: '审查刚才的改动。' };
const fix = { agent: 'claude', title: '按意见改', instruction: '按审查意见修改。' };

test('a working agent brings in others, and they run after it and before what was planned', async (t) => {
  const answers: { text: string; isError: boolean }[] = [];
  const { running, ran, turns, states, repo } = await setup(t, {
    claude: [
      async (turn) => {
        answers.push(await callTool(turn, { agents: [askReview] }));
        answers.push(await callTool(turn, { agents: [fix] }));
        // Asking again does not add them twice.
        answers.push(await callTool(turn, { agents: [askReview] }));
        return reply('初稿做好了。');
      },
      () => reply('改好了。'),
    ],
    codex: [() => reply('有一处问题。'), () => reply('文档写好了。')],
  });
  running.gate.setMode('full');
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录，再写文档。',
    repository: repo,
    assignments: [
      { title: '实现', instruction: '实现登录。', runtime: 'claude' },
      { title: '文档', instruction: '写文档。', runtime: 'codex' },
    ],
  });
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    answers.map((answer) => [answer.isError, answer.text.split(/[:.]/)[0]]),
    [
      [false, 'Added'],
      [false, 'Added'],
      [false, 'Already planned'],
    ],
  );
  assert.deepEqual(
    done.assignments?.map((part) => part.title),
    ['实现', '审查', '按意见改', '文档'],
  );
  assert.deepEqual(states(done), ['claude:done', 'codex:done', 'claude:done', 'codex:done']);
  assert.deepEqual(
    turns(task.id).map((turn) => [turn.assignment, turn.reply]),
    [
      [0, '初稿做好了。'],
      [1, '有一处问题。'],
      [2, '改好了。'],
      [3, '文档写好了。'],
    ],
  );
  assert.match(ran[2]!.turn.prompt, /初稿做好了。[^]*有一处问题。/);
  // Nobody showed these words to the user, so they do not count as what the user asked for.
  assert.doesNotMatch(done.intent ?? '', /审查/);
  assert.ok(
    running.ledger.tasks
      .steps(task.id)
      .some((step) => step.title === '安排后面接着做：codex 审查' && step.turn === 1),
  );
});

test('the user is asked first, and the answer counts even when the agent was done before it came', async (t) => {
  const { running, repo, states } = await setup(t, {
    claude: [
      (turn) => {
        // The CLI gave up waiting for the tool, or never waited.
        void callTool(turn, { agents: [askReview] }).catch(() => {});
        return new Promise((resolve) => setTimeout(() => resolve(reply('做好了。')), 150));
      },
      async (turn) => reply((await callTool(turn, { agents: [askReview] })).text),
    ],
    codex: [() => reply('没问题。')],
  });
  running.gate.setMode('ask');
  const start = () =>
    running.tasks.start({ title: '登录', goal: '做登录。', repository: repo, runtime: 'claude' });
  const yes = start();
  await until(() => running.gate.list().length === 1, 'the card');
  const [card] = running.gate.list();
  assert.equal(card!.what, 'claude 想让 codex 接着做');
  assert.match(card!.preview, /^claude › codex\n\n1\. codex：审查。审查刚才的改动。$/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(running.ledger.tasks.get(yes.id)!.status, 'waiting');
  running.gate.decide(card!.id, 'once');
  const done = (await running.tasks.settled(yes.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(states(done), ['claude:done', 'codex:done']);
  assert.match(done.intent!, /审查刚才的改动/);

  // Refused: the agent carries on by itself and the task still ends well.
  const no = start();
  await until(() => running.gate.list().length === 1, 'the second card');
  running.gate.decide(running.gate.list()[0]!.id, 'deny');
  const alone = (await running.tasks.settled(no.id))!;
  assert.equal(alone.status, 'done', alone.error);
  assert.equal(alone.assignments, undefined);
  assert.match(alone.summary!, /^Not allowed \(denied\)/);
});

test('a card for more agents goes away when the user cuts in or the turn fails', async (t) => {
  const asks: Script = (turn) => {
    void callTool(turn, { agents: [askReview] }).catch(() => {});
    return new Promise((_resolve, reject) =>
      turn.signal.addEventListener('abort', () => reject(new Error('cut')), { once: true }),
    );
  };
  const { running, repo } = await setup(t, {
    claude: [
      asks,
      () => reply('改了方向。'),
      async (turn) => {
        void callTool(turn, { agents: [askReview] }).catch(() => {});
        await until(() => running.gate.list().length === 1, 'the card');
        throw new Error('crashed');
      },
    ],
  });
  running.gate.setMode('ask');
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    runtime: 'claude',
  });
  await until(() => running.gate.list().length === 1, 'the card');
  running.tasks.instruct(task.id, '换个方向', 'interrupt');
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(running.gate.list().length, 0);
  assert.equal(done.assignments, undefined);
  running.tasks.instruct(task.id, '再来');
  assert.equal((await running.tasks.settled(task.id))!.status, 'failed');
  assert.equal(running.gate.list().length, 0);
});

test('agents brought in by ones working at the same time come after all of them, within the limits', async (t) => {
  const told: string[] = [];
  const { running, repo, missing } = await setup(t, {
    claude: [
      async (turn) => {
        told.push((await callTool(turn, { agents: [{ ...askReview, together: true }] })).text);
        told.push((await callTool(turn, { agents: [{ ...askReview, agent: 'pi' }] })).text);
        told.push((await callTool(turn, { agents: 'codex' })).text);
        told.push((await callTool(turn, { agents: [askReview, fix, askReview] })).text);
        told.push((await callTool(turn, { agents: [askReview] })).text);
        return reply('甲');
      },
      () => reply('做好了。'),
      (turn) => {
        told.push(turn.mcpGateway!.tools.map((tool) => tool.name).join());
        return reply('一个人做。');
      },
    ],
    codex: [() => reply('乙'), () => reply('审查了。')],
  });
  running.gate.setMode('full');
  const task = running.tasks.start({
    title: '登录',
    goal: '做登录。',
    repository: repo,
    assignments: both(),
  });
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(
    done.assignments?.map((part) => part.title),
    ['方案甲', '方案乙', '审查', '实现'],
  );
  assert.match(told[0]!, /只能接在现在的后面/);
  assert.match(told[1]!, /没有这个 runtime：pi/);
  assert.match(told[3]!, /最多分给 5 个 agent/);

  // With nobody else to bring in, the agent is not offered the tool.
  missing.add('codex');
  const alone = running.tasks.start({ title: '甲', goal: '甲。', runtime: 'claude' });
  await running.tasks.settled(alone.id);
  assert.doesNotMatch(told.at(-1)!, /quokka_add_agents/);
});

test('what an agent says about its files still leads to them once its copy is gone', async (t) => {
  const says = (turn: WorkerTurn) =>
    [
      `写好了 [a.mjs](${pathToFileURL(join(turn.cwd, 'a.mjs'))})，测试在 \`${join(turn.cwd, 'src', 'a.test.mjs')}\`。`,
      `说明见 ${join(turn.cwd, 'my notes.md')}，原稿 ${join(turn.cwd, 'PLAN.md')}。`,
      `运行：cd ${turn.cwd} && node --test`,
    ].join('\n');
  const writes: Script = (turn) => {
    mkdirSync(join(turn.cwd, 'src'));
    for (const file of ['a.mjs', 'src/a.test.mjs', 'my notes.md'])
      writeFileSync(join(turn.cwd, file), file);
    turn.step({ id: 'text:1', kind: 'text', title: '', status: 'done', detail: says(turn) });
    return reply(says(turn));
  };
  const { running, repo, turns, ran } = await setup(t, {
    claude: [
      (turn) => {
        writeFileSync(join(turn.cwd, 'PLAN.md'), '方案');
        return reply('方案好了。');
      },
      writes,
      writes,
    ],
    codex: [() => reply('乙'), () => reply('乙')],
  });
  const [first, second] = both();
  const alone = running.tasks.start({
    title: '甲',
    goal: '甲。',
    assignments: [{ ...first!, title: '计划' }, first!, second!],
  });
  const done = (await running.tasks.settled(alone.id))!;
  assert.equal(done.status, 'done', done.error);
  const kept = [
    '写好了 [a.mjs](claude/a.mjs)，测试在 `claude/src/a.test.mjs`。',
    '说明见 claude/my notes.md，原稿 PLAN.md。',
    '运行：cd claude/ && node --test',
  ].join('\n');
  assert.equal(turns(alone.id)[1]!.reply, kept);
  const text = running.ledger.tasks.steps(alone.id).find((step) => step.kind === 'text');
  assert.equal(text!.detail, kept);
  assert.equal(existsSync(join(done.workspace!, 'claude/src/a.test.mjs')), true);

  // In a repository the changes are a patch, so files go by their place in it.
  const onRepo = running.tasks.start({
    title: '乙',
    goal: '乙。',
    repository: repo,
    assignments: both().slice(0, 2),
  });
  await running.tasks.settled(onRepo.id);
  assert.equal(
    turns(onRepo.id)[0]!.reply,
    [
      '写好了 [a.mjs](a.mjs)，测试在 `src/a.test.mjs`。',
      '说明见 my notes.md，原稿 PLAN.md。',
      '运行：cd . && node --test',
    ].join('\n'),
  );
  assert.equal(ran.length, 5);
});

test('a file is found again however its path is written in a link', (t) => {
  // Windows shortens long user names this way, and a link has `~` as %7E.
  const copy = join(tempDir(t), 'RUNNER~1 空间(a)', '2');
  mkdirSync(copy, { recursive: true });
  const kept = { files: 1, path: 'pi/', moved: new Map([['a b.mjs', 'pi/a b.mjs']]) };
  const url = pathToFileURL(join(copy, 'a b.mjs')).href;
  const lower = url.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase());
  for (const link of [url, lower, encodeURI(`file://${copy.replaceAll('\\', '/')}/a b.mjs`)])
    assert.equal(leaveCopy(`[看](${link})`, copy, kept), '[看](pi/a%20b.mjs)', link);
  assert.equal(leaveCopy(`在 ${join(copy, 'a b.mjs')}`, copy, kept), '在 pi/a b.mjs');
  // Another agent's copy is not this one's.
  assert.equal(leaveCopy(`${copy}0/x`, copy, kept), `${copy}0/x`);
});
