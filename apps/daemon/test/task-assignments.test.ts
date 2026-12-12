// One task handed between several agents in turn (PRODUCT 3.2 "Several agents on one task").
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Task, TaskTurn } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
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
  return { running, ran, missing, start, post, turns, states };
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
