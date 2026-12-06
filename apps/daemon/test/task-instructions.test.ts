import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Task } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { tempDir } from './helpers.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

type Turn = (turn: {
  signal: AbortSignal;
}) => Promise<{ stopReason: 'end_turn' | 'cancelled'; text: string }>;

/** A daemon whose worker runs the scripted turns in order, and a repository without a remote. */
async function setup(t: TestContext, turns: Turn[]) {
  const base = tempDir(t);
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const prompts: string[] = [];
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    runTurn: async (_runtime, turn) => {
      prompts.push(turn.prompt);
      const next = turns.shift();
      if (!next) throw new Error('no more turns');
      return next(turn);
    },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const instruct = (id: string, body: unknown) =>
    fetch(`${running.url}/api/tasks/${id}/instruct`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  return { running, repo, prompts, instruct, token, headers };
}

const finish =
  (text: string): Turn =>
  async () => ({ stopReason: 'end_turn', text });

/** A turn that works until it is stopped. */
const busy: Turn = (turn) =>
  new Promise((resolve) =>
    turn.signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', text: '' }), {
      once: true,
    }),
  );

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('a new instruction while a task works queues by default and runs after the turn, or interrupts when requested', async (t) => {
  const { running, repo, prompts } = await setup(t, [busy, finish('改好了，也更新了文档。')]);
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix the bug.',
    repository: repo,
    runtime: 'agy',
  });
  await until(() => prompts.length === 1, 'the first turn');
  assert.throws(() => running.tasks.instruct(task.id, '   '), /先写下/);

  // Queue by default: stays queued without interrupting the running turn.
  const queued = running.tasks.instruct(task.id, '先排队一条');
  assert.equal(queued.queued?.length, 1);
  assert.equal(prompts.length, 1);
  // Can cancel a queued instruction before it runs.
  const cancelled = running.tasks.cancelQueued(task.id, queued.queued![0]!.id);
  assert.equal(cancelled.queued, undefined);

  // Explicit interrupt mode aborts the current turn and runs immediately in the same workspace.
  running.tasks.instruct(task.id, '顺便更新 README', 'interrupt');
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.summary, '改好了，也更新了文档。');
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0]!, /顺便更新 README/);
  assert.match(prompts[1]!, /the user told you this[^]*- 顺便更新 README/);
  assert.match(prompts[1]!, /You worked on this task before/);
  const turns = running.ledger.tasks.turns(task.id);
  assert.equal(turns.length, 2);
  assert.equal(turns[1]!.interruptedPrev, true);
  assert.equal(turns[1]!.prompt, '顺便更新 README');
  assert.equal(turns[1]!.reply, '改好了，也更新了文档。');
  const steps = running.ledger.tasks.steps(task.id);
  assert.deepEqual(
    steps.map((s) => [s.kind, s.title, s.detail]),
    [
      ['message', '你的新指示', '顺便更新 README'],
      ['message', '执行器的总结', '改好了，也更新了文档。'],
    ],
  );
  assert.match(running.ledger.tasks.get(task.id)!.intent!, /顺便更新 README$/);
});

test('queued instructions run automatically in order once the current turn finishes', async (t) => {
  let releaseFirst!: () => void;
  const firstTurn: Turn = () =>
    new Promise((resolve) => {
      releaseFirst = () => resolve({ stopReason: 'end_turn', text: '第一轮完成' });
    });
  const { running, repo, prompts } = await setup(t, [firstTurn, finish('第二轮完成')]);
  const task = running.tasks.start({
    title: 'Multi',
    goal: 'Initial goal.',
    repository: repo,
    runtime: 'agy',
  });
  await until(() => prompts.length === 1, 'turn 1');
  running.tasks.instruct(task.id, '接着补单测');
  assert.equal(running.ledger.tasks.queued(task.id).length, 1);
  releaseFirst();
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.summary, '第二轮完成');
  assert.equal(done.turnCount, 2);
  const turns = running.ledger.tasks.turns(task.id);
  assert.deepEqual(
    turns.map((u) => [u.num, u.reply]),
    [
      [1, '第一轮完成'],
      [2, '第二轮完成'],
    ],
  );
});

test('an ended task runs again in its workspace, with an instruction or as it was', async (t) => {
  const { running, repo, prompts, instruct } = await setup(t, [
    finish('第一次'),
    finish('第二次'),
    finish('第三次'),
  ]);
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix the bug.',
    repository: repo,
    runtime: 'agy',
  });
  const first = (await running.tasks.settled(task.id))!;
  assert.equal(first.status, 'done');

  const response = await instruct(task.id, { text: '再检查一遍测试' });
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as Task).status, 'queued');
  const second = (await running.tasks.settled(task.id))!;
  assert.equal(second.status, 'done', second.error);
  assert.equal(second.summary, '第二次');
  assert.equal(second.workspace, first.workspace, 'the same workspace');
  assert.match(prompts[1]!, /- 再检查一遍测试/);

  // Without an instruction: try again as it was.
  assert.equal((await instruct(task.id, {})).status, 200);
  const third = (await running.tasks.settled(task.id))!;
  assert.equal(third.summary, '第三次');
  assert.equal(prompts.length, 3);
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});

test('a task that failed before it had a repository cannot run again, and says so', async (t) => {
  const { running, instruct } = await setup(t, []);
  const task = running.ledger.tasks.create({
    title: 'Fix CI',
    goal: 'Fix it.',
    runtime: 'agy',
    repository: '',
  });
  running.ledger.tasks.update(task.id, { status: 'failed', error: 'clone failed' });
  const response = await instruct(task.id, {});
  assert.equal(response.status, 409);
  assert.match(((await response.json()) as { message: string }).message, /重新派一个任务/);
  assert.equal((await instruct('missing', {})).status, 404);
});

test('a repository task that fails to prepare a workspace cannot run again and gives a plain branch error', async (t) => {
  const { running, repo, instruct } = await setup(t, []);
  const started = running.tasks.start({
    title: 'Fix CI',
    goal: 'Fix it.',
    repository: repo,
    base: 'origin/deleted-branch',
    runtime: 'agy',
  });
  const failed = (await running.tasks.settled(started.id))!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /远端仓库里找不到分支 deleted-branch（可能已合并或删除）/);
  assert.equal(failed.canRunAgain, false);
  const response = await instruct(started.id, {});
  assert.equal(response.status, 409);
  assert.match(((await response.json()) as { message: string }).message, /重新派一个任务/);
});

test('an unexpected failure reads as plain words, and its cause stays in the record', async (t) => {
  const { running, repo } = await setup(t, [
    async () => {
      throw new Error('ACP: connection reset by peer (ECONNRESET)');
    },
  ]);
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix it.',
    repository: repo,
    runtime: 'agy',
  });
  const failed = (await running.tasks.settled(task.id))!;
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(failed.error!, /ECONNRESET/);
  assert.match(failed.error!, /再运行一次/);
  const [step] = running.ledger.tasks.steps(task.id);
  assert.equal(step!.status, 'failed');
  assert.match(step!.detail!, /ECONNRESET/);
});

test('queued promotion, turns endpoint, standalone workspace files, and manual cleanup work via HTTP', async (t) => {
  const { running, prompts, headers } = await setup(t, [busy, finish('已按插队指令完成')]);
  // Standalone task (no repository): gets its own scratch workspace directory.
  const task = running.tasks.start({
    title: 'Research',
    goal: 'Write a report.',
    runtime: 'agy',
  });
  await until(() => prompts.length === 1, 'turn 1 running');

  // Queue an instruction via HTTP, then promote it immediately via HTTP.
  const qRes = await fetch(`${running.url}/api/tasks/${task.id}/instruct`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: '改为输出 Markdown 表格' }),
  });
  assert.equal(qRes.status, 200);
  const qTask = (await qRes.json()) as Task;
  assert.equal(qTask.queued?.length, 1);
  const qid = qTask.queued![0]!.id;

  const promoteRes = await fetch(`${running.url}/api/tasks/${task.id}/queue/${qid}/promote`, {
    method: 'POST',
    headers,
  });
  assert.equal(promoteRes.status, 200);

  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.summary, '已按插队指令完成');

  // Turns endpoint returns both turns chronologically.
  const turnsRes = await fetch(`${running.url}/api/tasks/${task.id}/turns`, { headers });
  assert.equal(turnsRes.status, 200);
  const turns = (await turnsRes.json()) as {
    num: number;
    prompt: string;
    interruptedPrev?: boolean;
  }[];
  assert.equal(turns.length, 2);
  assert.equal(turns[1]!.interruptedPrev, true);

  // Write a file into the standalone workspace and read it via /files and /file.
  const ws = running.ledger.tasks.get(task.id)!.workspace!;
  writeFileSync(join(ws, 'report.md'), '# Report\n\nAll good.\n');

  const filesRes = await fetch(`${running.url}/api/tasks/${task.id}/files`, { headers });
  assert.equal(filesRes.status, 200);
  const files = (await filesRes.json()) as { path: string; size: number }[];
  assert.ok(files.some((f) => f.path === 'report.md'));

  const fileRes = await fetch(`${running.url}/api/tasks/${task.id}/file?path=report.md`, {
    headers,
  });
  assert.equal(fileRes.status, 200);
  const content = (await fileRes.json()) as { path: string; content: string };
  assert.match(content.content, /All good/);

  // Path traversal is refused.
  const escapeRes = await fetch(
    `${running.url}/api/tasks/${task.id}/file?path=${encodeURIComponent('../escape.txt')}`,
    { headers },
  );
  assert.equal(escapeRes.status, 400);

  // Manual workspace cleanup marks workspaceState = cleaned.
  const cleanRes = await fetch(`${running.url}/api/tasks/${task.id}/clean`, {
    method: 'POST',
    headers,
  });
  assert.equal(cleanRes.status, 200);
  const cleaned = (await cleanRes.json()) as Task;
  assert.equal(cleaned.workspaceState, 'cleaned');

  // A standalone task has no repository to start over from, and the reason it gives is the cleanup.
  assert.equal(cleaned.canRunAgain, false);
  const again = await fetch(`${running.url}/api/tasks/${task.id}/instruct`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: '继续' }),
  });
  assert.equal(again.ok, false);
  assert.match(((await again.json()) as { message: string }).message, /工作区已清理/);
});

test('POST /tasks/:id/instruct stages uploaded attachmentIds into the workspace and rejects unknown ids', async (t) => {
  const { running, prompts, headers } = await setup(t, [
    finish('第一轮完成'),
    finish('已处理附件'),
  ]);
  const task = running.tasks.start({
    title: 'Attachment follow-up',
    goal: 'Inspect data.',
    runtime: 'agy',
  });
  const firstDone = (await running.tasks.settled(task.id))!;
  assert.equal(firstDone.status, 'done', firstDone.error);

  // Unknown attachment id is rejected with 400.
  const badRes = await fetch(`${running.url}/api/tasks/${task.id}/instruct`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: '看看这个', attachmentIds: ['missing-id'] }),
  });
  assert.equal(badRes.status, 400);

  // Upload a safe text attachment via /api/assistant/attachments.
  const uploadRes = await fetch(
    `${running.url}/api/assistant/attachments?filename=${encodeURIComponent('notes.txt')}`,
    {
      method: 'POST',
      headers: {
        authorization: headers.authorization,
        'content-type': 'text/plain',
      },
      body: 'hello from follow-up attachment\n',
    },
  );
  assert.equal(uploadRes.status, 200);
  const uploaded = (await uploadRes.json()) as { id: string; filename?: string };
  assert.ok(uploaded.id);

  // Send attachment-only follow-up instruction (no text).
  const instructRes = await fetch(`${running.url}/api/tasks/${task.id}/instruct`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ attachmentIds: [uploaded.id] }),
  });
  assert.equal(instructRes.status, 200);

  const secondDone = (await running.tasks.settled(task.id))!;
  assert.equal(secondDone.status, 'done', secondDone.error);
  assert.equal(secondDone.summary, '已处理附件');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /notes\.txt/);
});
