import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import type { Task } from '@quokka/protocol';
import { ApprovalGate } from '../src/approvals/gate.ts';
import { AGY, startDaemon } from '../src/daemon.ts';
import {
  acpRuntime,
  formatAcpStepTitle,
  resolveAcpArgs,
  resolveAcpEnv,
  resolveAcpMode,
  runAcpTurn,
} from '../src/tasks/acp-worker.ts';
import { Ledger } from '../src/platform/ledger.ts';
import {
  answerOption,
  autonomousAudit,
  inside,
  localPath,
  toOperation,
} from '../src/tasks/permissions.ts';
import { workspaceDiff } from '../src/tasks/workspace.ts';
import { SessionResumeError } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

const agentScript = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));
const replayAgentScript = fileURLToPath(
  new URL('./fixtures/fake-acp-replay-agent.ts', import.meta.url),
);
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

async function daemon(t: TestContext, env: Record<string, string> = {}) {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  t.after(() => {
    for (const k of Object.keys(env)) delete process.env[k];
  });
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

/** Waits for the next waiting card and returns it. */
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

const request = (toolCall: RequestPermissionRequest['toolCall']): RequestPermissionRequest => ({
  sessionId: 's',
  toolCall,
  options: [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'no', name: 'Deny', kind: 'reject_once' },
  ],
});

test('ACP tool calls map to operations on the cautious side', (t) => {
  const workspace = tempDir(t);
  const ctx = { taskId: 'task-1', runtime: 'agy', workspace };
  const command = toOperation(
    request({
      toolCallId: '1',
      title: 'npm test',
      kind: 'execute',
      rawInput: { CommandLine: 'npm test' },
    }),
    ctx,
  );
  assert.equal(command.effect, 'external-write');
  assert.equal(command.preview, 'npm test');
  assert.equal(command.scope, 'acp.execute:npm test');
  assert.equal(command.reversible, false);
  assert.equal(command.shellCommand, true);
  assert.equal(command.boundary, undefined);
  assert.equal(command.what, '运行命令：npm test');
  const long = 'git status; '.repeat(20);
  const chained = toOperation(
    request({ toolCallId: '1b', title: long, kind: 'execute', rawInput: { CommandLine: long } }),
    ctx,
  );
  assert.ok(chained.what.length < 100, 'the title stays short');
  assert.equal(chained.preview, long, 'the preview keeps the whole command');
  assert.equal(chained.scope, `acp.execute:${long}`);

  const edit = (path: string) =>
    toOperation(
      request({ toolCallId: '2', title: 'a.ts', kind: 'edit', locations: [{ path }] }),
      ctx,
    );
  assert.equal(edit(join(workspace, 'src', 'a.ts')).boundary, 'inside');
  assert.equal(edit(join(workspace, 'src', 'a.ts')).shellCommand, undefined);
  assert.equal(edit(join(workspace, '..', 'a.ts')).boundary, 'outside');
  // agy writes Windows paths as /C:/...
  if (process.platform === 'win32')
    assert.equal(edit('/' + join(workspace, 'a.ts').replaceAll('\\', '/')).boundary, 'inside');

  const read = toOperation(
    request({
      toolCallId: '3',
      title: 'id_rsa',
      kind: 'read',
      locations: [{ path: join(workspace, '..', '.ssh', 'id_rsa') }],
    }),
    ctx,
  );
  assert.deepEqual(
    [read.effect, read.boundary, read.why],
    ['read-only', 'outside', '要读取工作区以外的文件'],
  );
  const noPath = toOperation(request({ toolCallId: '4', title: 'x', kind: 'delete' }), ctx);
  assert.equal(noPath.boundary, 'outside', 'a path it cannot place counts as outside');
  assert.equal(toOperation(request({ toolCallId: '5', title: 'x' }), ctx).effect, 'external-write');
  assert.equal(
    toOperation(request({ toolCallId: '6', title: 'auto', kind: 'switch_mode' }), ctx).tool,
    'acp.switch_mode',
  );

  assert.equal(inside(workspace, workspace), true);
  const named = { ...ctx, branch: 'quokka/abc' };
  assert.equal(
    toOperation(request({ toolCallId: '8', title: 'npm test', kind: 'execute' }), named).where,
    '任务工作区（quokka/abc）',
  );
  assert.equal(
    toOperation(
      request({
        toolCallId: '9',
        title: 'a.ts',
        kind: 'delete',
        locations: [{ path: join(workspace, 'src', 'a.ts') }],
      }),
      named,
    ).where,
    '任务工作区（quokka/abc） · src/a.ts',
  );
  assert.equal(localPath('file:///tmp/x'), localPath('/tmp/x'));
  const ask = request({ toolCallId: '7', title: 'x', kind: 'execute' });
  assert.deepEqual(answerOption(ask, true), { outcome: 'selected', optionId: 'yes' });
  assert.deepEqual(answerOption(ask, false), { outcome: 'selected', optionId: 'no' });
  assert.deepEqual(
    answerOption(
      { ...ask, options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }] },
      true,
    ),
    { outcome: 'cancelled' },
    'never "always", which would stop the agent asking',
  );
});

test('inside the workspace a worker reads and writes freely; outside, even a read asks', async (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const gate = new ApprovalGate(ledger);
  const base = {
    taskId: 'task-1',
    runtime: 'agy',
    actor: 'worker:agy',
    tool: 'acp.edit',
    where: 'w',
    what: 'edit',
    preview: '',
    reversible: true,
  };
  assert.equal(
    (await gate.request({ ...base, effect: 'local-write', boundary: 'inside' }, { watched: true }))
      .run,
    true,
  );
  const pending = gate.request(
    { ...base, effect: 'read-only', boundary: 'outside' },
    { watched: true },
  );
  const card = await nextCard(gate);
  gate.decide(card.id, 'deny');
  assert.equal((await pending).run, false);
});

test('a grant for a sandboxed command does not let the same command run outside the sandbox', async (t) => {
  const workspace = tempDir(t);
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const gate = new ApprovalGate(ledger);
  const ctx = { taskId: 'task-1', runtime: 'agy', workspace };
  const cmd = 'gh api -X POST repos/o/r';
  const run = (id: string, rawInput: Record<string, unknown>) => {
    const {
      taskId: _,
      runtime: __,
      actor: ___,
      ...action
    } = toOperation(request({ toolCallId: id, title: cmd, kind: 'execute', rawInput }), ctx);
    return { ...action, taskId: 'task-1', runtime: 'agy', actor: 'worker:agy' };
  };
  const sandboxed = run('1', { CommandLine: cmd, Cwd: workspace });
  const retry = run('2', { CommandLine: cmd, Cwd: workspace, BypassSandbox: true });
  // A sandboxed command at the workspace root keeps the scope older grants were given for.
  assert.equal(sandboxed.scope, `acp.execute:${cmd}`);
  assert.equal(retry.scope, `acp.execute.outside-sandbox:${cmd}`);
  assert.equal(retry.what, `在沙盒外运行命令：${cmd}`);
  assert.match(retry.why ?? '', /沙盒外/);
  assert.equal(retry.reasonCode, 'worker_extra_permissions');
  assert.equal(retry.boundary, 'outside');
  assert.equal(retry.shellCommand, undefined, 'never read as an ordinary shell command');

  const first = gate.request(sandboxed, { watched: true });
  gate.decide((await nextCard(gate)).id, 'always');
  assert.equal((await first).run, true);
  const again = await gate.request(sandboxed, { watched: true });
  assert.deepEqual([again.run, again.run && again.decidedBy], [true, 'grant']);

  // The retry outside the sandbox asks again, with its own card.
  const outside = gate.request(retry, { watched: true });
  const card = await nextCard(gate);
  assert.equal(card.what, `在沙盒外运行命令：${cmd}`);
  gate.decide(card.id, 'deny');
  assert.equal((await outside).run, false);

  // Another working directory is another grant too.
  const sub = run('3', { CommandLine: cmd, Cwd: join(workspace, 'pkg') });
  assert.equal(sub.scope, `acp.execute:${cmd} @ pkg`);
  const elsewhere = gate.request(sub, { watched: true });
  gate.decide((await nextCard(gate)).id, 'deny');
  assert.equal((await elsewhere).run, false);
});

test('a call agy ran on its own is classified by what it did, with workspace paths', (t) => {
  const workspace = tempDir(t);
  const ctx = { taskId: 'task-1', runtime: 'agy', workspace, branch: 'quokka/abc' };
  const sandboxed = autonomousAudit(
    {
      kind: 'execute',
      title: 'gh api repos/o/r/languages',
      rawInput: { CommandLine: 'gh api repos/o/r/languages', Cwd: workspace },
    },
    ctx,
    'done',
    'Command exited with code 1.\n\nCommand output:\nconfig.yml: Access is denied.',
  );
  assert.deepEqual(
    [sandboxed.tool, sandboxed.effect, sandboxed.reasonCode, sandboxed.outcome],
    ['acp.execute', 'read-only', 'auto_allowed_worker_autonomous', 'failed'],
  );
  assert.equal(sandboxed.scope, 'acp.execute:gh api repos/o/r/languages');
  assert.match(sandboxed.detail ?? '', /Access is denied/);

  const bypass = autonomousAudit(
    { kind: 'execute', rawInput: { CommandLine: 'gh api -X POST x', BypassSandbox: true } },
    ctx,
    'done',
    'Command exited with code 0.',
  );
  assert.deepEqual(
    [bypass.effect, bypass.reasonCode, bypass.outcome, bypass.what],
    [
      'external-write',
      'auto_allowed_worker_autonomous',
      'done',
      '在沙盒外运行命令：gh api -X POST x',
    ],
  );

  const raw = '/' + join(workspace, 'tmp-full-test.txt').replaceAll('\\', '/');
  const edit = autonomousAudit(
    { kind: 'edit', title: `File ${raw}`, locations: [{ path: raw }] },
    ctx,
    'done',
  );
  assert.deepEqual(
    [edit.effect, edit.reasonCode, edit.what, edit.where],
    [
      'local-write',
      'auto_allowed_workspace',
      '修改文件：tmp-full-test.txt',
      '任务工作区（quokka/abc） · tmp-full-test.txt',
    ],
  );
  assert.ok(!edit.what.includes(':/') && !edit.where.includes(':/'), 'no raw Windows path');

  const outsideEdit = autonomousAudit(
    { kind: 'edit', locations: [{ path: join(workspace, '..', 'x.txt') }] },
    ctx,
    'done',
  );
  assert.deepEqual(
    [outsideEdit.effect, outsideEdit.reasonCode],
    ['local-write', 'auto_allowed_worker_autonomous'],
  );
});

test('a task runs in its own worktree; unpushed commits pause in pending-next until the user triggers push', async (t) => {
  const { origin, repo } = repository(t);
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix the flaky test',
    goal: 'Make npm test pass.',
    repository: repo,
    runtime: 'fake',
  });
  assert.equal(task.status, 'queued');
  const seen = new Set<string>();
  const command = await nextCard(running.gate, seen);
  assert.equal(command.what, '运行命令：npm test');
  assert.equal(command.taskId, task.id);
  assert.equal(running.ledger.tasks.get(task.id)!.status, 'waiting');
  running.gate.decide(command.id, 'once');

  // After committing locally, the task pauses in waiting (pending-next) instead of auto-pushing or falsely showing done.
  const pending = (await running.tasks.settled(task.id))!;
  const branch = `quokka/${task.id.slice(0, 8)}`;
  assert.equal(pending.status, 'waiting', pending.error);
  assert.equal(pending.closure?.stage, 'pending-next');
  assert.equal(pending.branch, branch);
  assert.ok(
    running.ledger.needsYou.list().some((i) => i.id === `review:${task.id}` && i.kind === 'review'),
    'unpushed commits surface a review item in Needs you',
  );
  const pushAction = pending.closure?.nextActions.find((a) => a.toolRef === 'task.push');
  assert.ok(pushAction, 'pending-next includes a task.push next action');

  // User clicks the dynamic push action -> raises confirm-floor push card.
  const pushPromise = running.tasks.advanceNext(task.id, {
    kind: 'action',
    actionId: pushAction.id,
  });
  const push = await nextCard(running.gate, seen);
  assert.equal(push.what, `推送分支 ${branch} 到 origin`);
  assert.match(
    push.preview,
    new RegExp(`git push origin ${branch}\\n\\n[0-9a-f]+ fix: the flaky test`),
  );
  running.gate.decide(push.id, 'once');
  await pushPromise;
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.closure?.stage, 'settled');
  assert.equal(
    running.ledger.needsYou.list().some((i) => i.id === `review:${task.id}`),
    false,
    'review item clears once settled',
  );
  assert.equal(
    done.summary,
    'Fixed the flaky test (mode default).',
    'the agent was kept in its default mode',
  );
  assert.equal(done.branch, branch);
  // The user's checkout is untouched; the branch reached origin.
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.match(git(origin, 'log', '--format=%s', branch), /fix: the flaky test/);
  const steps = running.ledger.tasks.steps(task.id);
  assert.deepEqual(
    steps.map((s) => [s.kind, s.status]),
    [
      ['tool', 'done'],
      ['text', 'done'],
      ['message', 'done'],
      ['tool', 'done'],
    ],
  );
  assert.equal(steps[0]!.detail, '1 passing');
  assert.equal(steps[0]!.title, '运行 · npm test', 'an update without a title keeps it');
  const audit = running.ledger.audit.list({ taskId: task.id });
  assert.deepEqual(
    audit.map((a) => [a.tool, a.decision, a.outcome]),
    [
      ['git.push', 'approved', 'done'],
      ['acp.execute', 'approved', 'done'],
    ],
  );
  const updates = running.ledger.events
    .after(0)
    .flatMap((e) => (e.data.type === 'task.updated' ? [e.data.task.status] : []));
  assert.deepEqual([...new Set(updates)], ['queued', 'running', 'waiting', 'done']);
});

test('a denied command leaves nothing to push, and the task still ends with what the worker said', async (t) => {
  const { repo } = repository(t);
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix it.',
    repository: repo,
    runtime: 'fake',
  });
  running.gate.decide((await nextCard(running.gate)).id, 'deny');
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done');
  assert.equal(done.summary, 'Could not run the tests (mode default).');
  assert.deepEqual(running.gate.list(), []);
});

test('stopping a task cancels the worker and takes back its card', async (t) => {
  const { repo } = repository(t);
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix it.',
    repository: repo,
    runtime: 'fake',
  });
  const card = await nextCard(running.gate);
  running.tasks.stop(task.id);
  const stopped = (await running.tasks.settled(task.id))!;
  assert.equal(stopped.status, 'stopped');
  assert.equal(running.gate.read(card.id)!.state, 'void');
  assert.throws(() => running.tasks.stop(task.id), /已经结束/);
});

test('a task on a folder that is not a repository fails with a plain reason', async (t) => {
  const running = await daemon(t);
  const task = running.tasks.start({
    title: 'Fix',
    goal: 'Fix it.',
    repository: tempDir(t),
    runtime: 'fake',
  });
  const failed = (await running.tasks.settled(task.id))!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /不是 git 仓库/);
});

test('tasks are created, listed, read and stopped over the API', async (t) => {
  const { repo } = repository(t);
  const running = await daemon(t);
  const token = (await import('node:fs')).readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${running.url}/api${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
  assert.equal((await call('/tasks', { method: 'POST', body: '{"title":"x"}' })).status, 400);
  const created = await call('/tasks', {
    method: 'POST',
    body: JSON.stringify({ title: 'Fix', goal: 'Fix it.', repository: repo }),
  });
  assert.equal(created.status, 200);
  const task = (await created.json()) as Task;
  assert.equal(task.runtime, 'fake');
  assert.equal('workspace' in task, false, 'the daemon keeps its own paths');
  await nextCard(running.gate);
  assert.equal(((await (await call(`/tasks/${task.id}`)).json()) as Task).status, 'waiting');
  assert.equal(((await (await call('/tasks')).json()) as Task[])[0]!.id, task.id);
  assert.equal((await call(`/tasks/${task.id}/steps`)).status, 200);
  assert.equal((await call('/tasks/missing')).status, 404);
  assert.equal((await call(`/tasks/${task.id}/stop`, { method: 'POST' })).status, 200);
  await running.tasks.settled(task.id);
  assert.equal((await call(`/tasks/${task.id}/stop`, { method: 'POST' })).status, 409);
});

test('tasks running when the daemon stopped are marked interrupted', async (t) => {
  const state = join(tempDir(t), 'state');
  const ledger = Ledger.open(join(state, 'ledger.sqlite'));
  const task = ledger.tasks.create({ title: 'x', goal: 'y', runtime: 'agy', repository: '/r' });
  ledger.tasks.update(task.id, { status: 'running' });
  ledger.close();
  const running = await startDaemon({ stateDir: state });
  t.after(() => running.stop());
  const after = running.ledger.tasks.get(task.id)!;
  assert.equal(after.status, 'failed');
  assert.match(after.error!, /重启/);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('an ACP turn ends the processes the agent started, so none hold the workspace', async (t) => {
  const cwd = tempDir(t);
  const pidFile = join(cwd, 'child.pid');
  process.env.FAKE_AGENT_CHILD = pidFile;
  t.after(() => delete process.env.FAKE_AGENT_CHILD);
  const result = await runAcpTurn(
    { name: 'fake', command: process.execPath, args: [agentScript] },
    {
      cwd,
      prompt: 'run the tests',
      signal: new AbortController().signal,
      hooks: { permission: async () => false, update: () => {} },
    },
  );
  assert.equal(result.stopReason, 'end_turn');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  t.after(() => alive(pid) && process.kill(pid));
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(alive(pid), false);
});

test('formatAcpStepTitle cleans quoted queries, strips File prefix, caps long commands, and attaches concise action prefixes', () => {
  assert.equal(
    formatAcpStepTitle('"Crawl4AI license AND \\"Jina Reader\\" free tier"', 'search'),
    '搜索 · Crawl4AI license AND "Jina Reader" free tier',
  );
  assert.equal(formatAcpStepTitle('npm test', 'execute'), '运行 · npm test');
  assert.equal(formatAcpStepTitle('docs/report.md', 'edit'), '修改 · docs/report.md');
  assert.equal(
    formatAcpStepTitle('File apps/web/src/pages/chat.tsx', 'read'),
    '读取 · apps/web/src/pages/chat.tsx',
  );
  const longCmd =
    'Select-String -Path "apps\\mobile\\src\\components\\assistant-pane.tsx" -Pattern "leadingActivity|trailingActivity|entry\\.kind|groupConversation" -Context 2,4';
  const formattedLong = formatAcpStepTitle(longCmd, 'execute');
  assert.ok(formattedLong.startsWith('运行 · Select-String'));
  assert.ok(formattedLong.endsWith('…'));
  assert.ok(formattedLong.length <= 86);
  assert.equal(formatAcpStepTitle('', 'search'), '正在搜索');
  assert.equal(formatAcpStepTitle('搜索 · 已有前缀', 'search'), '搜索 · 已有前缀');
});

test('workspaceDiff includes untracked newly created text files alongside git diff', async (t) => {
  const { repo } = repository(t);
  const base = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'notes.md'), '# Findings\n\nAll good.\n');
  const diff = await workspaceDiff(repo, base);
  assert.match(diff.stat, /notes\.md/);
  assert.match(diff.patch, /diff --git a\/notes\.md b\/notes\.md/);
  assert.match(diff.patch, /new file mode 100644/);
  assert.match(diff.patch, /\+# Findings/);
});

test('a runtime cancelling after a denied permission marks the task failed with the denial reason, not user-stopped', async (t) => {
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    runtimes: {
      canceller: {
        name: 'canceller',
        async run(turn) {
          const allowed = await turn.ask({
            tool: 'acp.execute',
            effect: 'external-write',
            what: '运行命令：Select-String',
            where: '任务工作区',
            preview: 'Select-String -Path a.ts -Pattern "x"',
            reversible: false,
            shellCommand: true,
          });
          if (!allowed) return { stopReason: 'cancelled', text: '' };
          return { stopReason: 'end_turn', text: 'ok' };
        },
      },
      spontaneous: {
        name: 'spontaneous',
        async run() {
          return { stopReason: 'cancelled', text: '' };
        },
      },
    },
    defaultRuntime: 'canceller',
  });
  t.after(() => running.stop());

  const deniedTask = running.tasks.start({
    title: 'Denied permission cancellation',
    goal: 'Check strings',
    runtime: 'canceller',
  });
  const pending = await nextCard(running.gate);
  running.gate.decide(pending.id, 'deny');
  const settledDenied = (await running.tasks.settled(deniedTask.id))!;
  assert.equal(settledDenied.status, 'failed');
  assert.equal(settledDenied.error, '有操作未获批准，执行器中止了这一轮');

  const spontaneousTask = running.tasks.start({
    title: 'Unexpected worker cancellation',
    goal: 'Do work',
    runtime: 'spontaneous',
  });
  const settledSpontaneous = (await running.tasks.settled(spontaneousTask.id))!;
  assert.equal(settledSpontaneous.status, 'failed');
  assert.equal(settledSpontaneous.error, '执行器中止了这一轮');
});

test('resolveAcpMode follows the worker native approval mode instead of global Quokka mode', () => {
  const cfg = {
    mode: 'auto',
    approvalModes: () => [
      { id: 'default', label: 'Default', description: '' },
      { id: 'accept-edits', label: 'Accept edits', description: '' },
      { id: 'auto', label: 'Auto', description: '' },
      { id: 'full-access', label: 'Full access', description: '' },
    ],
  };
  assert.deepEqual(resolveAcpMode(cfg, {}), { mode: 'auto', autonomous: true });
  assert.deepEqual(resolveAcpMode(cfg, { workerApprovalMode: 'default' }), {
    mode: 'default',
    autonomous: false,
  });
  assert.deepEqual(resolveAcpMode(cfg, { workerApprovalMode: 'accept-edits' }), {
    mode: 'accept-edits',
    autonomous: true,
  });
  assert.deepEqual(resolveAcpMode(cfg, { workerApprovalMode: 'full-access' }), {
    mode: 'full-access',
    autonomous: true,
  });
  // Unknown mode falls back to config.mode.
  assert.deepEqual(resolveAcpMode(cfg, { workerApprovalMode: 'unknown-mode' }), {
    mode: 'auto',
    autonomous: true,
  });
  assert.deepEqual(resolveAcpMode({ mode: 'default' }, {}), {
    mode: 'default',
    autonomous: false,
  });
});

test('resolveAcpArgs and resolveAcpEnv configure AGY sandbox, full-access flags, and auto-update disable', () => {
  assert.deepEqual(resolveAcpArgs(AGY), ['acp', '--disable-telemetry', '--sandbox']);
  assert.deepEqual(resolveAcpArgs(AGY, 'default'), ['acp', '--disable-telemetry', '--sandbox']);
  assert.deepEqual(resolveAcpArgs(AGY, 'accept-edits'), [
    'acp',
    '--disable-telemetry',
    '--sandbox',
  ]);
  assert.deepEqual(resolveAcpArgs(AGY, 'auto'), ['acp', '--disable-telemetry', '--sandbox']);
  assert.deepEqual(resolveAcpArgs(AGY, 'full-access'), [
    'acp',
    '--disable-telemetry',
    '--dangerously-skip-permissions',
  ]);
  assert.equal(resolveAcpEnv(AGY, { PATH: '/usr/bin' })?.['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true');
  assert.equal(resolveAcpEnv({}), undefined);
});

test('autonomousAudit marks unsandboxed commands as external-write when sandboxed is false', (t) => {
  const workspace = tempDir(t);
  const unsandboxed = autonomousAudit(
    {
      kind: 'execute',
      title: 'curl https://example.com',
      rawInput: { CommandLine: 'curl https://example.com' },
    },
    { taskId: 't1', runtime: 'agy', workspace, sandboxed: false },
    'done',
  );
  assert.equal(unsandboxed.effect, 'external-write');
  assert.equal(unsandboxed.reasonCode, 'auto_allowed_worker_autonomous');
});

test('runAcpTurn passes modeConfig CLI flags for full-access without prompting', async (t) => {
  const { repo } = repository(t);
  let permissionAsked = false;
  const result = await runAcpTurn(
    {
      name: 'fake-agy',
      command: process.execPath,
      args: [agentScript],
      mode: 'auto',
      modeConfig: {
        'full-access': {
          args: [agentScript, '--dangerously-skip-permissions'],
          sandboxed: false,
          autoApprovePermissions: true,
        },
      },
    },
    {
      cwd: repo,
      prompt: 'Fix it.',
      mode: 'full-access',
      signal: new AbortController().signal,
      hooks: {
        permission: async () => {
          permissionAsked = true;
          return false;
        },
        update: () => {},
      },
    },
  );
  assert.equal(permissionAsked, false);
  assert.equal(result.stopReason, 'end_turn');
  assert.match(result.text, /Fixed the flaky test/);
});

test('acpRuntime full-access auto-approves residual prompts with external-write audit while keeping acp.switch_mode blocked', async (t) => {
  let switchModeAllowed: boolean | undefined;
  let residualExecAllowed: boolean | undefined;
  let residualReadAllowed: boolean | undefined;
  const fakeAcp = acpRuntime(
    {
      name: 'agy',
      command: 'agy',
      args: ['acp', '--sandbox'],
      mode: 'auto',
      modeConfig: {
        'full-access': {
          args: ['acp', '--dangerously-skip-permissions'],
          sandboxed: false,
          autoApprovePermissions: true,
        },
      },
      approvalModes: () => [
        { id: 'auto', label: 'Auto', description: '' },
        { id: 'full-access', label: 'Full access', description: '' },
      ],
      isolation: 'workspace-sandbox',
    },
    async (_cfg, options) => {
      switchModeAllowed = await options.hooks.permission({
        sessionId: 's1',
        toolCall: {
          toolCallId: 'c-switch',
          title: 'switch mode',
          kind: 'switch_mode',
          status: 'pending',
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      residualExecAllowed = await options.hooks.permission({
        sessionId: 's1',
        toolCall: {
          toolCallId: 'c-exec',
          title: 'npm install',
          kind: 'execute',
          status: 'pending',
          rawInput: { CommandLine: 'npm install' },
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      options.hooks.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-exec',
        status: 'completed',
      });
      residualReadAllowed = await options.hooks.permission({
        sessionId: 's1',
        toolCall: {
          toolCallId: 'c-read-out',
          title: '/etc/hosts',
          kind: 'read',
          status: 'pending',
          locations: [{ path: '/etc/hosts' }],
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      options.hooks.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-read-out',
        status: 'completed',
      });
      return { stopReason: 'end_turn', text: 'done' };
    },
  );

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: null,
    runtimes: { agy: fakeAcp },
    defaultRuntime: 'agy',
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const cfgRes = await fetch(`${running.url}/api/settings/workers/agy`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ approvalMode: 'full-access' }),
  });
  assert.equal(cfgRes.status, 200);

  const task = running.tasks.start({ title: 'Full access residual test', goal: 'Run' });
  await running.tasks.settled(task.id);
  assert.equal(switchModeAllowed, false, 'acp.switch_mode remains hard-blocked in full-access');
  assert.equal(residualExecAllowed, true);
  assert.equal(residualReadAllowed, true);
  assert.equal(running.gate.list().length, 0, 'no approval cards were raised');

  const auditRes = (await (
    await fetch(`${running.url}/api/audit?taskId=${task.id}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as {
    entries: { tool: string; decision: string; effect: string; reasonCode?: string }[];
  };
  const execAudit = auditRes.entries.find((e) => e.tool === 'acp.execute');
  assert.equal(execAudit?.decision, 'allowed');
  assert.equal(execAudit?.effect, 'external-write');
  assert.equal(execAudit?.reasonCode, 'auto_allowed_worker_autonomous');
  const readAudit = auditRes.entries.find((e) => e.tool === 'acp.read');
  assert.equal(readAudit?.decision, 'allowed');
  assert.equal(readAudit?.reasonCode, 'auto_allowed_worker_autonomous');
  const switchAudit = auditRes.entries.find((e) => e.tool === 'acp.switch_mode');
  assert.equal(switchAudit?.decision, 'denied');
});

test('acpRuntime passes worker native mode, audits autonomous steps, and surfaces permission requests as once-only cards', async (t) => {
  const seenModes: (string | undefined)[] = [];
  const fakeAcp = acpRuntime(
    {
      name: 'agy',
      command: 'agy',
      args: ['acp', '--sandbox'],
      mode: 'auto',
      approvalModes: () => [
        { id: 'default', label: 'Default', description: '' },
        { id: 'auto', label: 'Auto', description: '' },
      ],
      isolation: 'workspace-sandbox',
    },
    async (_cfg, options) => {
      seenModes.push(options.mode);
      // Read-only tool call: should never produce a local-write audit entry.
      options.hooks.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c-read',
        title: 'README.md',
        kind: 'read',
        status: 'in_progress',
      });
      options.hooks.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-read',
        status: 'completed',
      });
      if (options.mode === 'auto') {
        // Autonomous sandbox command without permission RPC.
        options.hooks.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'c-exec',
          title: 'pnpm test',
          kind: 'execute',
          status: 'in_progress',
        });
        options.hooks.update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-exec',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
        });
        // An edit agy reports as finished, then settles again: one record, workspace path.
        const raw = '/' + join(options.cwd, 'notes.txt').replaceAll('\\', '/');
        options.hooks.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'c-edit',
          title: `File ${raw}`,
          kind: 'edit',
          status: 'completed',
          locations: [{ path: raw }],
        });
        options.hooks.update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-edit',
          kind: 'edit',
          status: 'completed',
        });
        // A risky command that still asks permission and gets denied must NOT record a workspace allow.
        const allowed = await options.hooks.permission({
          sessionId: 's1',
          toolCall: {
            toolCallId: 'c-denied',
            title: 'curl https://evil.example',
            kind: 'execute',
            status: 'pending',
            rawInput: { CommandLine: 'curl https://evil.example' },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        assert.equal(allowed, false);
        options.hooks.update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-denied',
          status: 'failed',
        });
      }
      return { stopReason: 'end_turn', text: `done in ${options.mode}` };
    },
  );
  assert.equal(fakeAcp.isolation, 'workspace-sandbox');

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: {
      ready: () => true,
      judge: async () => ({ fits: false, reason: '不允许向外发请求' }),
    },
    runtimes: { agy: fakeAcp },
    defaultRuntime: 'agy',
  });
  t.after(() => running.stop());
  assert.equal(running.gate.mode(), 'auto');

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET') =>
    fetch(`${running.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });

  // 1. Default native mode is `auto`, and permission requests surface as once-only cards (`once` / `deny`).
  const t1 = running.tasks.start({ title: 'ACP auto test', goal: 'Run tests' });
  const deniedCard = await nextCard(running.gate);
  assert.deepEqual(deniedCard.answers, ['once', 'deny']);
  assert.equal(deniedCard.confirmFloor, false);
  assert.throws(() => running.gate.decide(deniedCard.id, 'always'));
  running.gate.decide(deniedCard.id, 'deny');
  await running.tasks.settled(t1.id);
  assert.equal(seenModes[0], 'auto');

  const auditRes = (await (await call(`/audit?taskId=${t1.id}`)).json()) as {
    entries: {
      id: number;
      tool: string;
      decision: string;
      effect: string;
      what: string;
      target?: string;
      allowReason?: string;
      reasonCode?: string;
      approvalMode?: string;
      canAskNextTime?: boolean;
    }[];
  };
  const allowedExec = auditRes.entries.filter(
    (e) => e.tool === 'acp.execute' && e.decision === 'allowed',
  );
  assert.equal(allowedExec.length, 1, 'only the autonomous command was audited, once');
  assert.equal(allowedExec[0]!.allowReason, 'mode');
  assert.equal(allowedExec[0]!.reasonCode, 'auto_allowed_worker_autonomous');
  assert.equal(allowedExec[0]!.approvalMode, 'auto');
  assert.equal(allowedExec[0]!.effect, 'local-write');
  assert.equal(allowedExec[0]!.canAskNextTime, false, 'only agy’s own mode can make it ask');
  const editAudits = auditRes.entries.filter((e) => e.tool === 'acp.edit');
  assert.equal(editAudits.length, 1, 'the edit was recorded once, though agy reported it twice');
  assert.equal(editAudits[0]!.reasonCode, 'auto_allowed_workspace');
  assert.match(editAudits[0]!.target ?? '', / · notes\.txt$/);
  assert.equal(editAudits[0]!.what, '修改文件：notes.txt');

  // 2. Changing the worker's own native approvalMode to `default` applies on subsequent turns.
  const cfgRes = await fetch(`${running.url}/api/settings/workers/agy`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ approvalMode: 'default' }),
  });
  assert.equal(cfgRes.status, 200);
  const t2 = running.tasks.start({ title: 'ACP default mode test', goal: 'Run tests' });
  await running.tasks.settled(t2.id);
  assert.equal(seenModes[1], 'default');
});

test('runAcpTurn passes configured native auto mode to fake ACP agent', async (t) => {
  const { repo } = repository(t);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: {
      ready: () => true,
      judge: async () => ({ fits: true, reason: '符合任务要求' }),
    },
    runtimes: {
      fake: acpRuntime({
        name: 'fake',
        command: process.execPath,
        args: [agentScript],
        mode: 'auto',
        isolation: 'workspace-sandbox',
      }),
    },
    defaultRuntime: 'fake',
  });
  t.after(() => running.stop());
  const task = running.tasks.start({
    title: 'Fix test in auto mode',
    goal: 'Fix it.',
    repository: repo,
  });
  const card = await nextCard(running.gate);
  assert.deepEqual(card.answers, ['once', 'deny']);
  running.gate.decide(card.id, 'once');
  await running.tasks.settled(task.id);
  const done = running.ledger.tasks.get(task.id)!;
  assert.equal(done.status, 'waiting');
  assert.equal(done.closure?.stage, 'pending-next');
  assert.match(done.summary ?? '', /\(mode auto\)/);
  assert.equal(done.model, 'fake-default-model');
  const usageSummary = running.ledger.usage.summary({ range: 'all' });
  assert.equal(usageSummary.byModel.length, 1);
  assert.equal(usageSummary.byModel[0]?.model, 'fake-default-model');
  assert.equal(usageSummary.byModel[0]?.usage.input, 120);
  assert.equal(usageSummary.byModel[0]?.usage.cacheRead, 800);
  assert.equal(usageSummary.byModel[0]?.usage.output, 70);
  assert.equal(usageSummary.byModel[0]?.usage.total, 990);
});

test('runAcpTurn throws SessionResumeError instead of silently starting a fresh session when session/load fails', async (t) => {
  const cwd = tempDir(t);
  await assert.rejects(
    runAcpTurn(
      { name: 'fake', command: process.execPath, args: [agentScript] },
      {
        cwd,
        prompt: 'full prompt',
        followUpPrompt: 'follow up question',
        sessionId: 'missing-acp-session',
        signal: new AbortController().signal,
        hooks: { permission: async () => false, update: () => {} },
      },
    ),
    (err: unknown) => err instanceof SessionResumeError,
  );
});

test('a resumed ACP turn ignores the history the agent replays on session/load', async (t) => {
  const cwd = tempDir(t);
  const worker = acpRuntime({
    name: 'fake-replay',
    command: process.execPath,
    args: [replayAgentScript],
    mode: 'auto',
    isolation: 'workspace-sandbox',
  });
  const runTurn = async (sessionId?: string) => {
    const seen = {
      steps: [] as string[],
      plans: [] as string[],
      sources: [] as string[],
      audits: [] as string[],
      usage: 0,
      sessionId: undefined as string | undefined,
    };
    const result = await worker.run({
      taskId: 'task-1',
      cwd,
      prompt: 'first question',
      ...(sessionId ? { sessionId, followUpPrompt: 'second question' } : {}),
      model: 'fake-b',
      approvalMode: 'auto',
      watched: true,
      signal: new AbortController().signal,
      ask: async () => undefined,
      step: (s) => seen.steps.push(s.id),
      onPlan: (entries) => seen.plans.push(...entries.map((e) => String(e.text))),
      onSources: (sources) => seen.sources.push(...sources.map((s) => s.ref)),
      recordWorkspaceAudit: (entry) => seen.audits.push(entry.what),
      onUsage: (u) => (seen.usage += u.total ?? 0),
      onSessionId: (id) => (seen.sessionId = id),
    });
    return { result, seen };
  };

  const first = await runTurn();
  assert.equal(first.result.text, 'Reply 1.');
  assert.ok(first.seen.sessionId);

  const second = await runTurn(first.seen.sessionId);
  assert.equal(second.result.text, 'Reply 2.');
  assert.deepEqual(second.seen.steps, ['fetch-2', 'edit-2', 'acp-text:0']);
  assert.deepEqual(second.seen.plans, ['Step 2']);
  assert.equal(second.seen.sources.length, 1);
  assert.match(second.seen.sources[0]!, /page-2$/);
  assert.equal(second.seen.audits.length, 1);
  assert.match(second.seen.audits[0]!, /notes-2\.md/);
  assert.equal(second.seen.usage, 15);
});

test('ACP worker isolates final reply text from pre-tool intermediate narration', async (t) => {
  const cwd = tempDir(t);
  git(cwd, 'init');
  const worker = acpRuntime({
    name: 'fake-narration',
    command: process.execPath,
    args: [agentScript, '--dangerously-skip-permissions'],
    env: { FAKE_AGENT_NARRATION: 'Let me run the tests first.' },
    mode: 'auto',
    isolation: 'workspace-sandbox',
  });
  const textSteps: string[] = [];
  const result = await worker.run({
    taskId: 'task-narration',
    cwd,
    prompt: 'Fix the flaky test',
    approvalMode: 'auto',
    watched: true,
    signal: new AbortController().signal,
    ask: async () => undefined,
    step: (s) => {
      if (s.kind === 'text' && s.detail) textSteps.push(s.detail);
    },
  });
  assert.equal(result.text, 'Fixed the flaky test (mode auto).');
  assert.deepEqual(textSteps, ['Let me run the tests first.', 'Fixed the flaky test (mode auto).']);
});

test('a resumed ACP turn prefers session/resume over session/load when advertised', async (t) => {
  const cwd = tempDir(t);
  const worker = acpRuntime({
    name: 'fake-resume',
    command: process.execPath,
    args: [replayAgentScript],
    env: { FAKE_AGENT_SUPPORT_RESUME: '1' },
    mode: 'auto',
    isolation: 'workspace-sandbox',
  });
  let sessionId: string | undefined;
  const first = await worker.run({
    taskId: 'task-resume',
    cwd,
    prompt: 'first turn',
    approvalMode: 'auto',
    watched: true,
    signal: new AbortController().signal,
    ask: async () => undefined,
    step: () => {},
    onSessionId: (id) => (sessionId = id),
  });
  assert.equal(first.text, 'Reply 1.');
  assert.ok(sessionId);

  const second = await worker.run({
    taskId: 'task-resume',
    cwd,
    prompt: 'first turn',
    followUpPrompt: 'second turn',
    sessionId,
    approvalMode: 'auto',
    watched: true,
    signal: new AbortController().signal,
    ask: async () => undefined,
    step: () => {},
  });
  assert.equal(second.text, 'Reply 2.');
});

test('POST /api/tasks/{id}/instruct supports freshSession after session resume failure and marks fresh follow-up turns', async (t) => {
  let attempt = 0;
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: null,
    runtimes: {
      mock: {
        name: 'mock',
        async run(turn) {
          attempt += 1;
          if (attempt === 1) {
            turn.onSessionState?.('fresh');
            turn.onSessionId?.('sess-1');
            return { stopReason: 'end_turn', text: '第一轮完成' };
          }
          if (attempt === 2) {
            assert.equal(turn.sessionId, 'sess-1');
            throw new SessionResumeError('session expired');
          }
          assert.equal(turn.sessionId, undefined);
          turn.onSessionState?.('fresh');
          turn.onSessionId?.('sess-2');
          return { stopReason: 'end_turn', text: '新会话完成' };
        },
      },
    },
    defaultRuntime: 'mock',
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const task = running.tasks.start({ title: '检查接口', goal: '初始目标' });
  await running.tasks.settled(task.id);

  const failRes = await call(`/tasks/${task.id}/instruct`, { text: '补充一项' });
  assert.equal(failRes.status, 200);
  const failed = (await running.tasks.settled(task.id))!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.sessionResumeFailed, true);

  const freshRes = await call(`/tasks/${task.id}/instruct`, { freshSession: true });
  assert.equal(freshRes.status, 200);
  const done = (await running.tasks.settled(task.id))!;
  assert.equal(done.status, 'done');
  assert.equal(done.sessionResumeFailed, undefined);
  assert.equal(done.summary, '新会话完成');

  const turns = running.ledger.tasks.turns(task.id);
  assert.equal(turns[0]!.sessionFresh, undefined);
  assert.equal(turns[2]!.sessionFresh, true);
});

test('ACP MCP tool calls classify as acp.mcp / worker_external_tool instead of shell commands', () => {
  const ctx = { taskId: 't-mcp', runtime: 'agy', workspace: '/tmp/ws' };
  const req = request({
    toolCallId: 'mcp-1',
    kind: 'execute',
    title: 'MCP Tool web_fetch',
    rawInput: {
      ServerName: 'quokka',
      ToolName: 'web_fetch',
      Arguments: { url: 'https://example.com' },
    },
  });
  const op = toOperation(req, ctx);
  assert.equal(op.tool, 'acp.mcp');
  assert.equal(op.reasonCode, 'worker_external_tool');
  assert.equal(op.shellCommand, undefined);
  assert.equal(op.what, '调用工具：quokka/web_fetch');
  assert.equal(op.why, '执行器要调用外部 MCP 工具');
  assert.equal(op.scope, 'acp.mcp:quokka/web_fetch');

  const audited = autonomousAudit(
    {
      kind: 'execute',
      title: 'MCP Tool web_fetch',
      rawInput: { ServerName: 'quokka', ToolName: 'web_fetch', Arguments: {} },
    },
    { ...ctx, sandboxed: true },
    'done',
    '{"ok":true}',
  );
  assert.equal(audited.tool, 'acp.mcp');
  assert.equal(audited.effect, 'external-write');
  assert.equal(audited.what, '调用工具：quokka/web_fetch');

  assert.equal(
    formatAcpStepTitle('MCP Tool web_fetch', 'execute', {
      ServerName: 'quokka',
      ToolName: 'web_fetch',
    }),
    '调用工具 · quokka/web_fetch',
  );
});

test('a worker ending with end_turn and empty text after a denied permission marks the task failed instead of done', async (t) => {
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    judge: null,
    runtimes: {
      mock: {
        name: 'mock',
        async run(turn) {
          const allowed = await turn.ask({
            tool: 'acp.execute',
            effect: 'external-write',
            what: '运行命令：rg foo',
            where: '任务工作区',
            preview: 'rg foo',
            reversible: false,
            nativeApproval: true,
          });
          assert.equal(allowed, undefined);
          return { stopReason: 'end_turn', text: '' };
        },
      },
    },
    defaultRuntime: 'mock',
  });
  t.after(() => running.stop());

  const task = running.tasks.start({ title: '检查审批链', goal: '读源码' });
  let cardId: string | undefined;
  for (let i = 0; i < 200; i++) {
    const waiting = running.gate.list().find((c) => c.taskId === task.id);
    if (waiting) {
      cardId = waiting.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(cardId);
  running.gate.decide(cardId!, 'deny');

  const settled = (await running.tasks.settled(task.id))!;
  assert.equal(settled.status, 'failed');
  assert.match(settled.error ?? '', /未获批准/);
  assert.notEqual(settled.summary, '执行器没有写总结。');
});

test('acpRuntime records a mode-degraded audit entry instead of silently skipping an unsupported target mode', async (t) => {
  const audits: { tool: string; what: string; detail?: string }[] = [];
  const worker = acpRuntime(
    {
      name: 'fake-degrade',
      command: 'fake',
      args: [],
      mode: 'auto',
      approvalModes: () => [
        { id: 'default', label: 'Default', description: '' },
        { id: 'auto', label: 'Auto', description: '' },
      ],
    },
    async (_runtime, options) => {
      options.onModeReconciled?.({
        requested: 'auto',
        effective: 'default',
        degraded: true,
        available: ['default'],
      });
      return { stopReason: 'end_turn', text: 'done' };
    },
  );
  const res = await worker.run({
    taskId: 'task-degrade',
    cwd: tempDir(t),
    prompt: 'check',
    approvalMode: 'auto',
    workerApprovalMode: 'auto',
    watched: true,
    signal: new AbortController().signal,
    ask: async () => undefined,
    step: () => {},
    recordWorkspaceAudit: (entry) =>
      audits.push({
        tool: entry.tool,
        what: entry.what,
        ...(entry.detail ? { detail: entry.detail } : {}),
      }),
  });
  assert.equal(res.text, 'done');
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.tool, 'acp.mode_degraded');
  assert.match(audits[0]!.what, /不支持模式「auto」.*「default」/);
  assert.match(audits[0]!.detail ?? '', /effective=default/);
});

test('ACP worker isolates subagent session updates while routing subagent permissions and usage', async (t) => {
  const cwd = tempDir(t);
  git(cwd, 'init');
  const worker = acpRuntime({
    name: 'fake-subagent',
    command: process.execPath,
    args: [agentScript],
    env: { FAKE_AGENT_SUBAGENT: '1' },
    mode: 'auto',
    isolation: 'workspace-sandbox',
  });
  const asked: string[] = [];
  const settled: string[] = [];
  const steps: { id: string; kind?: string; detail?: string; status: string }[] = [];
  const deltas: { kind: string; delta: string }[] = [];
  const plans: string[][] = [];
  const usages: number[] = [];

  const result = await worker.run({
    taskId: 'task-acp-subagent',
    cwd,
    prompt: 'Fix the flaky test',
    approvalMode: 'auto',
    watched: true,
    signal: new AbortController().signal,
    ask: async (action) => {
      asked.push(action.preview);
      return { settle: (outcome) => settled.push(outcome) };
    },
    step: (s) =>
      steps.push({
        id: s.id,
        ...(s.kind ? { kind: s.kind } : {}),
        ...(s.detail ? { detail: s.detail } : {}),
        status: s.status,
      }),
    onDelta: (d) => deltas.push({ kind: d.kind, delta: d.delta }),
    onPlan: (entries) => plans.push(entries.map((e) => String(e.text ?? ''))),
    onUsage: (sample) => usages.push(sample.total ?? 0),
  });

  // Final reply, live deltas, thoughts, and plan belong strictly to the main session.
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.text, 'Fixed the flaky test (mode auto).');
  assert.deepEqual(
    deltas.filter((d) => d.kind === 'text').map((d) => d.delta),
    ['Fixed the flaky test (mode auto).'],
  );
  assert.deepEqual(
    deltas.filter((d) => d.kind === 'thought').map((d) => d.delta),
    ['Main thought.'],
  );
  assert.deepEqual(
    steps.filter((s) => s.kind === 'text').map((s) => s.detail),
    ['Fixed the flaky test (mode auto).'],
  );
  assert.deepEqual(
    steps.filter((s) => s.kind === 'thought').map((s) => s.detail),
    ['Main thought.'],
  );
  assert.deepEqual(plans, [['Main plan step']]);

  // Both main and subagent permission requests were routed and settled cleanly with non-colliding IDs.
  assert.deepEqual(asked, ['npm test', 'pnpm lint']);
  assert.deepEqual(settled, ['done', 'done']);
  const toolIds = new Set(steps.filter((s) => s.kind === 'tool').map((s) => s.id));
  assert.ok(toolIds.has('call-1'));
  assert.ok(toolIds.has('sub-session-1:call-1'));

  // Subagent usage_update was recorded without suppressing main PromptResponse.usage.
  assert.deepEqual(usages, [60, 990]);
});
