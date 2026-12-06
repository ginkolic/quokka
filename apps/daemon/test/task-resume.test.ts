import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Task } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { cleanWorkspaces } from '../src/tasks/cleanup.ts';
import type { WorkerRuntime, WorkerTurn } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

interface RecordedTurn {
  cwd: string;
  sessionId?: string;
  followUpPrompt?: string;
  prompt: string;
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function setup(
  t: TestContext,
  handlers: ((
    turn: WorkerTurn,
  ) => Promise<{ stopReason: 'end_turn' | 'cancelled'; text: string }>)[],
) {
  const base = tempDir(t);
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');

  const recorded: RecordedTurn[] = [];
  const runtime: WorkerRuntime = {
    name: 'codex',
    unavailable: () => undefined,
    async run(turn) {
      recorded.push({
        cwd: turn.cwd,
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
        ...(turn.followUpPrompt ? { followUpPrompt: turn.followUpPrompt } : {}),
        prompt: turn.prompt,
      });
      const next = handlers.shift();
      if (!next) throw new Error('unexpected worker turn');
      return next(turn);
    },
  };

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    runtimes: { codex: runtime },
    defaultRuntime: 'codex',
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${running.url}/api${path}`, { ...init, headers });

  return { running, repo, recorded, call };
}

test('stopping a task keeps its workspace and session, resists immediate cleanup, and POST /resume continues in place', async (t) => {
  const { running, recorded, call } = await setup(t, [
    async (turn) => {
      turn.onSessionId?.('sess-research-1');
      writeFileSync(join(turn.cwd, 'notes.md'), 'LanceDB: embedded columnar store\n');
      return new Promise((resolve) =>
        turn.signal.addEventListener(
          'abort',
          () => resolve({ stopReason: 'cancelled', text: '' }),
          { once: true },
        ),
      );
    },
    async (turn) => {
      assert.equal(turn.sessionId, 'sess-research-1');
      assert.ok(turn.followUpPrompt && turn.followUpPrompt.length > 0);
      assert.equal(
        readFileSync(join(turn.cwd, 'notes.md'), 'utf8'),
        'LanceDB: embedded columnar store\n',
      );
      writeFileSync(join(turn.cwd, 'report.md'), '# Vector DB Comparison\n');
      return { stopReason: 'end_turn', text: '已接着完成剩余数据库的调研并输出报告。' };
    },
  ]);

  const started = running.tasks.start({
    title: '调研三种本地向量数据库',
    goal: '对比 sqlite-vec、LanceDB、Chroma',
    runtime: 'codex',
  });
  await until(() => recorded.length === 1, 'turn 1 started');

  // Cannot resume while still running.
  const whileRunning = await call(`/tasks/${started.id}/resume`, { method: 'POST' });
  assert.equal(whileRunning.status, 409);

  // Stop the task.
  const stopRes = await call(`/tasks/${started.id}/stop`, { method: 'POST' });
  assert.equal(stopRes.status, 200);
  const stopped = (await running.tasks.settled(started.id))!;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.workspaceState, 'active');
  assert.equal(stopped.sessionKept, true);
  assert.equal(stopped.sessionId, 'sess-research-1');
  assert.equal(stopped.canResume, true);
  assert.ok(stopped.workspace && existsSync(stopped.workspace));

  // Public API exposes canResume = true and sessionKept = true.
  const publicStopped = (await (await call(`/tasks/${started.id}`)).json()) as Task;
  assert.equal(publicStopped.canResume, true);
  assert.equal(publicStopped.sessionKept, true);
  assert.equal(publicStopped.workspaceState, 'active');

  // Cleanup does not immediately remove a newly stopped task's workspace.
  const cleanup = await cleanWorkspaces(running.ledger);
  assert.deepEqual(cleanup, { removed: [], kept: [] });
  assert.ok(existsSync(stopped.workspace));

  // Resume via POST /tasks/{id}/resume.
  const resumeRes = await call(`/tasks/${started.id}/resume`, { method: 'POST' });
  assert.equal(resumeRes.status, 200);
  const resumedTask = (await resumeRes.json()) as Task;
  assert.equal(resumedTask.status, 'queued');
  assert.equal(resumedTask.canResume, false);

  const done = (await running.tasks.settled(started.id))!;
  assert.equal(done.status, 'waiting', done.error ?? 'expected pending-next');
  assert.equal(done.closure?.stage, 'pending-next');
  assert.equal(done.summary, '已接着完成剩余数据库的调研并输出报告。');
  assert.equal(done.canResume, false);
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1]!.cwd, recorded[0]!.cwd, 'reuses the exact same workspace');
  assert.equal(recorded[1]!.sessionId, 'sess-research-1', 'reuses the preserved session');
  assert.ok(
    recorded[1]!.followUpPrompt,
    'passes a continuation follow-up prompt so runtimes resume',
  );
  assert.match(recorded[1]!.prompt, /without starting over/i);
  assert.equal(existsSync(join(stopped.workspace, 'report.md')), true);
});

test('a dirty stopped repo workspace survives cleanup and POST /resume continues in place with the same session', async (t) => {
  const { running, repo, recorded, call } = await setup(t, [
    async (turn) => {
      turn.onSessionId?.('sess-repo-1');
      writeFileSync(join(turn.cwd, 'partial.ts'), 'export const wip = true;\n');
      return new Promise((resolve) =>
        turn.signal.addEventListener(
          'abort',
          () => resolve({ stopReason: 'cancelled', text: '' }),
          { once: true },
        ),
      );
    },
    async (turn) => {
      assert.equal(turn.sessionId, 'sess-repo-1');
      assert.ok(turn.followUpPrompt);
      assert.equal(existsSync(join(turn.cwd, 'partial.ts')), true);
      return { stopReason: 'end_turn', text: '继续完成了剩余修改。' };
    },
  ]);

  const started = running.tasks.start({
    title: '修复登录按钮错位',
    goal: '修好窄屏下的按钮布局',
    repository: repo,
    runtime: 'codex',
  });
  await until(() => recorded.length === 1, 'turn 1 started');

  running.tasks.stop(started.id);
  const stopped = (await running.tasks.settled(started.id))!;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.canResume, true);

  // Even past the cleanup retention window, a dirty stopped repo workspace is preserved.
  const farFuture = Date.now() + 30 * 24 * 60 * 60_000;
  const cleanup = await cleanWorkspaces(running.ledger, { now: farFuture });
  assert.deepEqual(cleanup, { removed: [], kept: [started.id] });
  assert.equal(running.ledger.tasks.get(started.id)!.workspaceState, 'kept-dirty');
  assert.equal(running.ledger.tasks.get(started.id)!.canResume, true);

  // Resume via POST /tasks/{id}/resume.
  const res = await call(`/tasks/${started.id}/resume`, {
    method: 'POST',
  });
  assert.equal(res.status, 200);
  const done = (await running.tasks.settled(started.id))!;
  assert.equal(done.status, 'waiting', done.error ?? 'expected pending-next');
  assert.equal(done.closure?.stage, 'pending-next');
  assert.equal(recorded[1]!.cwd, recorded[0]!.cwd);
  assert.equal(recorded[1]!.sessionId, 'sess-repo-1');
});

test('a stopped repo task whose workspace was cleaned refuses /resume with 409, while empty /instruct still rebuilds and reruns', async (t) => {
  const { running, repo, recorded, call } = await setup(t, [
    async (turn) => {
      turn.onSessionId?.('sess-clean-1');
      return new Promise((resolve) =>
        turn.signal.addEventListener(
          'abort',
          () => resolve({ stopReason: 'cancelled', text: '' }),
          { once: true },
        ),
      );
    },
    async (turn) => {
      assert.equal(turn.sessionId, undefined);
      assert.equal(turn.followUpPrompt, undefined);
      assert.equal(existsSync(join(turn.cwd, 'README.md')), true);
      return { stopReason: 'end_turn', text: '重建工作区后重新完成了任务。' };
    },
  ]);

  const started = running.tasks.start({
    title: '重构路由',
    goal: '重构路由表',
    repository: repo,
    runtime: 'codex',
  });
  await until(() => recorded.length === 1, 'turn 1 started');
  running.tasks.stop(started.id);
  const stopped = (await running.tasks.settled(started.id))!;
  assert.equal(stopped.canResume, true);

  // Clean the workspace explicitly.
  const cleanRes = await call(`/tasks/${started.id}/clean`, { method: 'POST' });
  assert.equal(cleanRes.status, 200);
  const cleaned = (await cleanRes.json()) as Task;
  assert.equal(cleaned.workspaceState, 'cleaned');
  assert.equal(cleaned.sessionKept, undefined);
  assert.equal(cleaned.canResume, false);

  // POST /resume refuses with 409 and clear guidance.
  const resumeRes = await call(`/tasks/${started.id}/resume`, { method: 'POST' });
  assert.equal(resumeRes.status, 409);
  const resumeBody = (await resumeRes.json()) as { message: string };
  assert.match(resumeBody.message, /工作区已被清理/);
  assert.match(resumeBody.message, /重新派一个任务/);

  // POST /instruct with empty text preserves existing rerun semantics: rebuilds repo workspace and runs again.
  const instructRes = await call(`/tasks/${started.id}/instruct`, {
    method: 'POST',
    body: JSON.stringify({ text: '' }),
  });
  assert.equal(instructRes.status, 200);
  const rerun = (await running.tasks.settled(started.id))!;
  assert.equal(rerun.status, 'done', rerun.error);
  assert.equal(rerun.summary, '重建工作区后重新完成了任务。');
  assert.equal(recorded.length, 2);
});

test('a stopped task whose workspace folder disappeared on disk cannot be resumed and updates state', async (t) => {
  const { running, recorded, call } = await setup(t, [
    async (turn) => {
      turn.onSessionId?.('sess-gone-1');
      return new Promise((resolve) =>
        turn.signal.addEventListener(
          'abort',
          () => resolve({ stopReason: 'cancelled', text: '' }),
          { once: true },
        ),
      );
    },
  ]);

  const started = running.tasks.start({
    title: '批量转 WebP',
    goal: '把 PNG 转成 WebP',
    runtime: 'codex',
  });
  await until(() => recorded.length === 1, 'turn 1 started');
  running.tasks.stop(started.id);
  const stopped = (await running.tasks.settled(started.id))!;
  assert.ok(stopped.workspace);

  // Simulate manual deletion of the workspace folder on disk.
  rmSync(stopped.workspace, { recursive: true, force: true });

  const resumeRes = await call(`/tasks/${started.id}/resume`, { method: 'POST' });
  assert.equal(resumeRes.status, 409);
  const body = (await resumeRes.json()) as { message: string };
  assert.match(body.message, /找不到这个任务的工作区/);
  assert.match(body.message, /重新派一个任务/);

  const after = (await (await call(`/tasks/${started.id}`)).json()) as Task;
  assert.equal(after.workspaceState, 'cleaned');
  assert.equal(after.canResume, false);
});
