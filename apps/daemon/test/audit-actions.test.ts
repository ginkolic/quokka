import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type {
  AuditAskNextTimeResult,
  AuditPage,
  AuditUndoResult,
  Settings,
} from '@quokka/protocol';
import type { BlockRule, Operation } from '../src/approvals/gate.ts';
import type { ApprovalJudge } from '../src/approvals/judge.ts';
import { startDaemon } from '../src/daemon.ts';
import { prepareWorkspace } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

const DAY = 24 * 60 * 60_000;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function initRepo(t: TestContext) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# original\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  return { base, origin, repo };
}

async function setup(
  t: TestContext,
  options: {
    judge?: ApprovalJudge | null;
    blockRules?: BlockRule[];
    github?: { run: (args: string[]) => Promise<string>; poll?: boolean };
  } = {},
) {
  const stateDir = join(tempDir(t), 'state');
  const running = await startDaemon({
    createBrief: false,
    stateDir,
    judge: options.judge === undefined ? null : options.judge,
    ...(options.github ? { github: options.github } : {}),
    gate: {
      fullAccess: () => ({ available: true }),
      ...(options.blockRules ? { blockRules: options.blockRules } : {}),
    },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { running, call };
}

async function waitForCard(gate: { list(): { id: string }[] }): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const first = gate.list()[0];
    if (first) return first.id;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for approval card');
}

test('GET /audit supports task grouping, failed/denied/auto filters, today range, total count, and allowReason', async (t) => {
  const { running, call } = await setup(t);
  const task = running.ledger.tasks.create({
    title: '修复 #123 的 CI 失败',
    goal: '修好 CI',
    runtime: 'codex',
    repository: 'acme/web',
    repoName: 'acme/web',
  });

  const now = Date.now();
  const yesterday = now - 2 * DAY;

  // Yesterday's auto-allowed step (should be excluded by range=today).
  running.ledger.audit.record(
    {
      taskId: task.id,
      actor: 'worker:codex',
      tool: 'pi.read',
      effect: 'read-only',
      what: '昨天读取文件',
      decision: 'allowed',
      decidedBy: 'mode',
      reason: 'workspace',
    },
    yesterday,
  );

  // Today: workspace auto-allowed.
  running.ledger.audit.record(
    {
      taskId: task.id,
      actor: 'worker:codex',
      tool: 'pi.write',
      effect: 'local-write',
      what: '修改 src/date.test.ts',
      target: 'acme/web',
      decision: 'allowed',
      decidedBy: 'mode',
      reason: 'workspace',
      reversible: true,
    },
    now - 4000,
  );

  // Today: approval-model auto-allowed.
  running.ledger.audit.record(
    {
      taskId: 'assistant',
      actor: 'assistant',
      tool: 'web.fetch',
      effect: 'read-only',
      what: '读取文档',
      target: 'qdrant.tech',
      decision: 'allowed',
      decidedBy: 'approval-model',
      reason: 'approval-model',
    },
    now - 3000,
  );

  // Today: failed action.
  const failedId = running.ledger.audit.record(
    {
      taskId: task.id,
      actor: 'worker:codex',
      tool: 'shell.exec',
      effect: 'external-write',
      what: '运行 pnpm test',
      decision: 'approved',
      decidedBy: 'user',
    },
    now - 2000,
  );
  running.ledger.audit.settle(failedId, 'failed', 'exit code 1');

  // Today: denied action.
  running.ledger.audit.record(
    {
      taskId: task.id,
      actor: 'worker:codex',
      tool: 'github.comment',
      effect: 'public',
      what: '发表评论',
      decision: 'denied',
      decidedBy: 'user',
      confirmFloor: true,
    },
    now - 1000,
  );

  const todayAuto = (await (
    await call('/audit?filter=auto&range=today&groupBy=task')
  ).json()) as AuditPage;
  assert.equal(todayAuto.total, 2);
  assert.equal(todayAuto.entries.length, 2);
  assert.equal(todayAuto.entries[0]!.allowReason, 'approval-model');
  assert.equal(todayAuto.entries[1]!.allowReason, 'workspace');
  assert.equal(todayAuto.entries[1]!.taskTitle, '修复 #123 的 CI 失败');
  assert.equal(todayAuto.groups?.length, 2);
  assert.equal(todayAuto.groups![0]!.key, 'assistant');
  assert.equal(todayAuto.groups![0]!.title, '助手对话');
  assert.equal(todayAuto.groups![1]!.key, task.id);
  assert.equal(todayAuto.groups![1]!.title, '修复 #123 的 CI 失败');
  assert.equal(todayAuto.groups![1]!.actor, 'codex');

  const failedOnly = (await (await call('/audit?filter=failed')).json()) as AuditPage;
  assert.deepEqual(
    failedOnly.entries.map((e) => e.what),
    ['运行 pnpm test'],
  );

  const deniedOnly = (await (await call('/audit?filter=denied')).json()) as AuditPage;
  assert.deepEqual(
    deniedOnly.entries.map((e) => e.what),
    ['发表评论'],
  );

  const byTask = (await (await call(`/audit?taskId=${task.id}`)).json()) as AuditPage;
  assert.equal(byTask.total, 4);
  assert.ok(byTask.entries.every((e) => e.taskId === task.id));
});

test('workspace file writes are not undoable and explain that changes stay in the task', async (t) => {
  const { base, repo } = initRepo(t);
  const { running, call } = await setup(t);
  running.gate.setMode('full');

  const task = running.ledger.tasks.create({
    title: '修改工作区文件',
    goal: '更新 README',
    runtime: 'codex',
    repository: repo,
    repoName: 'acme/web',
  });
  const ws = await prepareWorkspace(repo, join(base, 'workspaces', task.id), task.id);
  running.ledger.tasks.update(task.id, {
    status: 'running',
    workspace: ws.path,
    branch: ws.branch,
    baseCommit: ws.baseCommit,
    workspaceState: 'active',
  });

  const readmePath = join(ws.path, 'README.md');
  const editOutcome = await running.gate.request(
    {
      taskId: task.id,
      runtime: 'codex',
      actor: 'worker:codex',
      tool: 'pi.write',
      effect: 'local-write',
      boundary: 'inside',
      what: '修改 README.md',
      where: '任务工作区 · README.md',
      preview: '# modified',
      reversible: true,
      scope: `pi.write:${readmePath}`,
    },
    { watched: true },
  );
  assert.equal(editOutcome.run, true);
  writeFileSync(readmePath, '# modified\n');
  running.gate.settle(editOutcome.auditId, 'done');

  const page = (await (await call(`/audit?taskId=${task.id}`)).json()) as AuditPage;
  const editEntry = page.entries.find((e) => e.id === editOutcome.auditId)!;
  assert.equal(editEntry.allowReason, 'workspace');
  assert.equal(editEntry.canUndo, false);
  assert.equal(editEntry.undoUnavailableReason, '工作区里的改动留在任务里，可以让它改回去');

  const undoRes = await call(`/audit/${editOutcome.auditId}/undo`, 'POST');
  assert.equal(undoRes.status, 409);
  assert.equal(
    ((await undoRes.json()) as { message: string }).message,
    '工作区里的改动留在任务里，可以让它改回去',
  );
  assert.equal(
    readFileSync(readmePath, 'utf8').replaceAll('\r\n', '\n'),
    '# modified\n',
    'workspace file content is left untouched',
  );
});

test('undo succeeds for auto-allowed git.push that created a new remote branch, goes through gate, and prevents double undo', async (t) => {
  const { base, origin, repo } = initRepo(t);
  const { running, call } = await setup(t);
  running.gate.setMode('full');

  const task = running.ledger.tasks.create({
    title: '推送分支测试',
    goal: '提交并推送',
    runtime: 'codex',
    repository: repo,
    repoName: 'acme/web',
  });
  const ws = await prepareWorkspace(repo, join(base, 'workspaces', task.id), task.id);
  running.ledger.tasks.update(task.id, {
    status: 'done',
    workspace: ws.path,
    branch: ws.branch,
    baseCommit: ws.baseCommit,
    workspaceState: 'active',
  });

  writeFileSync(join(ws.path, 'fix.txt'), 'fixed\n');
  git(ws.path, 'add', '.');
  git(ws.path, 'commit', '-qm', 'fix: test');

  await running.tasks.push(task.id);
  assert.ok(git(origin, 'branch', '--format=%(refname:short)').includes(ws.branch));

  const page = (await (await call(`/audit?taskId=${task.id}`)).json()) as AuditPage;
  const pushEntry = page.entries.find((e) => e.tool === 'git.push')!;
  assert.equal(pushEntry.canUndo, true);

  const pushUndoRes = await call(`/audit/${pushEntry.id}/undo`, 'POST');
  assert.equal(pushUndoRes.status, 200);
  const pushUndoBody = (await pushUndoRes.json()) as AuditUndoResult;
  assert.equal(pushUndoBody.entry.undone, true);
  assert.equal(pushUndoBody.entry.canUndo, false);

  // Remote branch was deleted, task pushState reverted, and undo itself is in the audit trail.
  const remoteBranches = git(origin, 'branch', '--format=%(refname:short)');
  assert.ok(!remoteBranches.includes(ws.branch), 'remote branch removed by undo');
  assert.equal(running.ledger.tasks.get(task.id)!.pushState, 'unpushed');
  const undoAuditRow = running.ledger.audit.get(pushUndoBody.undoAuditId)!;
  assert.equal(undoAuditRow.tool, 'audit.undo');
  assert.equal(undoAuditRow.decision, 'allowed');
  assert.equal(undoAuditRow.decidedBy, 'user');
  assert.equal(undoAuditRow.outcome, 'done');

  // Double undo is rejected with 409.
  const again = await call(`/audit/${pushEntry.id}/undo`, 'POST');
  assert.equal(again.status, 409);
  assert.match(((await again.json()) as { message: string }).message, /已经撤回过/);
});

test('git.push undo refuses when remote branch already existed, when newer commits were pushed, or when a PR exists on the branch', async (t) => {
  const { base, origin, repo } = initRepo(t);
  let remotePrs: { url: string }[] = [];
  const ghCalls: string[][] = [];
  const { running, call } = await setup(t, {
    github: {
      poll: false,
      run: async (args) => {
        ghCalls.push(args);
        if (args[0] === 'pr' && args[1] === 'list') {
          return JSON.stringify(remotePrs);
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
    },
  });
  await running.plugins.turn('github', true);
  running.gate.setMode('full');

  // Case 1 & 2: First push creates the branch; second push updates an existing remote branch.
  const task1 = running.ledger.tasks.create({
    title: '二次推送与外部更新测试',
    goal: '提交两次并推送',
    runtime: 'codex',
    repository: repo,
    repoName: 'acme/web',
  });
  const ws1 = await prepareWorkspace(repo, join(base, 'workspaces', task1.id), task1.id);
  running.ledger.tasks.update(task1.id, {
    status: 'done',
    workspace: ws1.path,
    branch: ws1.branch,
    baseCommit: ws1.baseCommit,
    workspaceState: 'active',
  });

  writeFileSync(join(ws1.path, 'first.txt'), 'v1\n');
  git(ws1.path, 'add', '.');
  git(ws1.path, 'commit', '-qm', 'feat: first commit');
  await running.tasks.push(task1.id);

  // Second commit and second push to the already-existing remote branch.
  writeFileSync(join(ws1.path, 'second.txt'), 'v2\n');
  git(ws1.path, 'add', '.');
  git(ws1.path, 'commit', '-qm', 'feat: second commit');
  await running.tasks.push(task1.id);

  const task1Audit = (await (await call(`/audit?taskId=${task1.id}`)).json()) as AuditPage;
  const pushes = task1Audit.entries.filter((e) => e.tool === 'git.push');
  assert.equal(pushes.length, 2);
  const [secondPush, firstPush] = pushes as [AuditPage['entries'][0], AuditPage['entries'][0]];

  // 1) Pushing to a branch that already existed on origin cannot be undone.
  assert.equal(secondPush.canUndo, false);
  assert.match(secondPush.undoUnavailableReason ?? '', /已有这个分支/);
  const secondUndoRes = await call(`/audit/${secondPush.id}/undo`, 'POST');
  assert.equal(secondUndoRes.status, 409);
  assert.match(((await secondUndoRes.json()) as { message: string }).message, /已有这个分支/);
  assert.ok(git(origin, 'branch', '--format=%(refname:short)').includes(ws1.branch));

  // 2) Undoing the first push (which created the branch) is rejected because the remote branch now has newer commits.
  const firstUndoRes = await call(`/audit/${firstPush.id}/undo`, 'POST');
  assert.equal(firstUndoRes.status, 409);
  assert.match(((await firstUndoRes.json()) as { message: string }).message, /新的提交/);
  assert.ok(git(origin, 'branch', '--format=%(refname:short)').includes(ws1.branch));
  assert.equal(running.ledger.audit.isUndone(firstPush.id), false);

  // 2b) Even when another clone pushes to the remote branch without updating our local worktree,
  // live `git ls-remote` detects the moved remote HEAD and refuses undo.
  const taskExt = running.ledger.tasks.create({
    title: '他人追加提交测试',
    goal: '推送新分支后他人再推',
    runtime: 'codex',
    repository: repo,
    repoName: 'acme/web',
  });
  const wsExt = await prepareWorkspace(repo, join(base, 'workspaces', taskExt.id), taskExt.id);
  running.ledger.tasks.update(taskExt.id, {
    status: 'done',
    workspace: wsExt.path,
    branch: wsExt.branch,
    baseCommit: wsExt.baseCommit,
    workspaceState: 'active',
  });
  writeFileSync(join(wsExt.path, 'mine.txt'), 'mine\n');
  git(wsExt.path, 'add', '.');
  git(wsExt.path, 'commit', '-qm', 'feat: initial branch push');
  await running.tasks.push(taskExt.id);

  const peer = join(base, 'peer-clone');
  execFileSync('git', ['clone', '-q', origin, peer]);
  git(peer, 'checkout', '-q', wsExt.branch);
  writeFileSync(join(peer, 'theirs.txt'), 'collaborator commit\n');
  git(peer, 'add', '.');
  git(peer, 'commit', '-qm', 'feat: pushed by someone else');
  git(peer, 'push', '-q', 'origin', wsExt.branch);

  const extAudit = (await (await call(`/audit?taskId=${taskExt.id}`)).json()) as AuditPage;
  const extPush = extAudit.entries.find((e) => e.tool === 'git.push')!;
  const extUndoRes = await call(`/audit/${extPush.id}/undo`, 'POST');
  assert.equal(extUndoRes.status, 409);
  assert.match(((await extUndoRes.json()) as { message: string }).message, /新的提交/);
  assert.ok(git(origin, 'branch', '--format=%(refname:short)').includes(wsExt.branch));
  assert.equal(running.ledger.audit.isUndone(extPush.id), false);

  // Case 3: Branch already has a PR (checked both via GitHub forge lookup and via task.prUrl).
  const task2 = running.ledger.tasks.create({
    title: '已有 PR 的分支推送测试',
    goal: '推送新分支后挂 PR',
    runtime: 'codex',
    repository: repo,
    repoName: 'acme/web',
  });
  const ws2 = await prepareWorkspace(repo, join(base, 'workspaces', task2.id), task2.id);
  running.ledger.tasks.update(task2.id, {
    status: 'done',
    workspace: ws2.path,
    branch: ws2.branch,
    baseCommit: ws2.baseCommit,
    workspaceState: 'active',
  });

  writeFileSync(join(ws2.path, 'pr.txt'), 'pr content\n');
  git(ws2.path, 'add', '.');
  git(ws2.path, 'commit', '-qm', 'feat: ready for pr');
  await running.tasks.push(task2.id);

  const task2AuditBefore = (await (await call(`/audit?taskId=${task2.id}`)).json()) as AuditPage;
  const prPush = task2AuditBefore.entries.find((e) => e.tool === 'git.push')!;
  assert.equal(prPush.canUndo, true);

  // 3a) PR opened on GitHub outside Quokka (task.prUrl is still unset): rejected at undo time via gh pr list.
  remotePrs = [{ url: 'https://github.com/acme/web/pull/99' }];
  const forgePrUndoRes = await call(`/audit/${prPush.id}/undo`, 'POST');
  assert.equal(forgePrUndoRes.status, 409);
  assert.match(((await forgePrUndoRes.json()) as { message: string }).message, /已经有 PR/);
  assert.ok(
    ghCalls.some(
      (args) => args.includes('pr') && args.includes('list') && args.includes(ws2.branch),
    ),
    'queried GitHub for existing PR on the branch',
  );
  assert.ok(git(origin, 'branch', '--format=%(refname:short)').includes(ws2.branch));
  assert.equal(running.ledger.audit.isUndone(prPush.id), false);

  // 3b) PR recorded on task.prUrl: GET /audit already marks canUndo = false and POST /undo rejects with 409.
  remotePrs = [];
  running.ledger.tasks.update(task2.id, { prUrl: 'https://github.com/acme/web/pull/99' });
  const task2AuditWithPr = (await (await call(`/audit?taskId=${task2.id}`)).json()) as AuditPage;
  const prPushWithUrl = task2AuditWithPr.entries.find((e) => e.id === prPush.id)!;
  assert.equal(prPushWithUrl.canUndo, false);
  assert.match(prPushWithUrl.undoUnavailableReason ?? '', /已经有 PR/);
  const localPrUndoRes = await call(`/audit/${prPush.id}/undo`, 'POST');
  assert.equal(localPrUndoRes.status, 409);
  assert.match(((await localPrUndoRes.json()) as { message: string }).message, /已经有 PR/);
  assert.ok(git(origin, 'branch', '--format=%(refname:short)').includes(ws2.branch));
});

test('undo failure records failed audit entry and keeps original step not undone; block rules also block undo', async (t) => {
  const { base, origin, repo } = initRepo(t);
  let blockUndo = false;
  const { running, call } = await setup(t, {
    blockRules: [(op) => (blockUndo && op.tool === 'audit.undo' ? 'undo blocked' : undefined)],
  });
  running.gate.setMode('full');

  const task = running.ledger.tasks.create({
    title: '失败撤回测试',
    goal: '推送后远端失效',
    runtime: 'codex',
    repository: repo,
    repoName: 'acme/web',
  });
  const ws = await prepareWorkspace(repo, join(base, 'workspaces', task.id), task.id);
  running.ledger.tasks.update(task.id, {
    status: 'done',
    workspace: ws.path,
    branch: ws.branch,
    baseCommit: ws.baseCommit,
    workspaceState: 'active',
  });

  writeFileSync(join(ws.path, 'fail.txt'), 'will lose origin\n');
  git(ws.path, 'add', '.');
  git(ws.path, 'commit', '-qm', 'feat: fail undo');
  await running.tasks.push(task.id);

  const auditPage = (await (await call(`/audit?taskId=${task.id}`)).json()) as AuditPage;
  const pushAuditId = auditPage.entries.find((e) => e.tool === 'git.push')!.id;

  // Block rule blocks the undo through the approval gate.
  blockUndo = true;
  const blockedRes = await call(`/audit/${pushAuditId}/undo`, 'POST');
  assert.equal(blockedRes.status, 409);
  const blockedAudit = running.ledger.audit.list({ limit: 1 })[0]!;
  assert.equal(blockedAudit.tool, 'audit.undo');
  assert.equal(blockedAudit.decision, 'denied');
  assert.equal(blockedAudit.decidedBy, 'rule');
  blockUndo = false;

  // Remove the bare remote so checking/deleting remote branch fails.
  rmSync(origin, { recursive: true, force: true });
  assert.equal(existsSync(origin), false);
  const failedRes = await call(`/audit/${pushAuditId}/undo`, 'POST');
  assert.equal(failedRes.status, 409);
  assert.match(((await failedRes.json()) as { message: string }).message, /撤回失败/);

  const latestUndo = running.ledger.audit.list({ limit: 1 })[0]!;
  assert.equal(latestUndo.tool, 'audit.undo');
  assert.equal(latestUndo.outcome, 'failed');
  assert.equal(running.ledger.audit.isUndone(pushAuditId), false);
});

test('confirm-floor and non-reversible entries explicitly report cannot undo and reject POST /undo', async (t) => {
  const { running, call } = await setup(t);

  const floorCases: { effect: Operation['effect']; what: string; confirmFloor?: boolean }[] = [
    { effect: 'public', what: '在 #12 发表评论' },
    { effect: 'sends-as-user', what: '以你的名义发邮件' },
    { effect: 'money', what: '支付订单' },
    { effect: 'irreversible', what: '删除云端数据库' },
    { effect: 'local-write', what: '修改登录凭据', confirmFloor: true },
  ];

  const ids: number[] = [];
  for (const item of floorCases) {
    ids.push(
      running.ledger.audit.record({
        taskId: 'task-floor',
        actor: 'worker:codex',
        tool: 'external.op',
        effect: item.effect,
        what: item.what,
        decision: 'allowed',
        decidedBy: 'mode',
        reversible: true,
        ...(item.confirmFloor ? { confirmFloor: true } : {}),
      }),
    );
  }

  const readOnlyId = running.ledger.audit.record({
    taskId: 'task-floor',
    actor: 'worker:codex',
    tool: 'pi.read',
    effect: 'read-only',
    what: '读取 README.md',
    decision: 'allowed',
    decidedBy: 'mode',
    reason: 'workspace',
    reversible: true,
  });

  const page = (await (await call('/audit?taskId=task-floor')).json()) as AuditPage;
  for (const id of ids) {
    const entry = page.entries.find((e) => e.id === id)!;
    assert.equal(entry.canUndo, false);
    assert.match(entry.undoUnavailableReason ?? '', /确认底线/);
    const res = await call(`/audit/${id}/undo`, 'POST');
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { message: string }).message, /确认底线/);
  }

  const readOnlyEntry = page.entries.find((e) => e.id === readOnlyId)!;
  assert.equal(readOnlyEntry.canUndo, false);
  assert.match(readOnlyEntry.undoUnavailableReason ?? '', /只读/);
  assert.equal((await call(`/audit/${readOnlyId}/undo`, 'POST')).status, 409);
});

test('"ask me next time" creates a revocable rule for approval-model/mode steps and revokes grants for grant-allowed steps', async (t) => {
  const alwaysApproveJudge: ApprovalJudge = {
    ready: () => true,
    judge: async () => ({ fits: true, reason: '符合任务目标' }),
  };
  const { running, call } = await setup(t, { judge: alwaysApproveJudge });
  assert.equal(running.gate.mode(), 'auto');

  const task = running.ledger.tasks.create({
    title: '运行测试',
    goal: '跑完单元测试',
    runtime: 'codex',
    repository: 'acme/web',
  });

  const runCmd: Operation = {
    taskId: task.id,
    runtime: 'codex',
    actor: 'worker:codex',
    tool: 'codex.command',
    effect: 'external-write',
    what: '运行 pnpm test',
    where: 'acme/web',
    preview: 'pnpm test',
    reversible: false,
    scope: 'codex.command:pnpm test',
  };

  // 1. Auto-allowed by approval-model.
  const first = await running.gate.request(runCmd, { watched: true });
  assert.equal(first.run, true);
  assert.equal(first.decidedBy, 'approval-model');
  running.gate.settle(first.auditId, 'done');

  const beforePage = (await (await call(`/audit?taskId=${task.id}`)).json()) as AuditPage;
  const firstEntry = beforePage.entries.find((e) => e.id === first.auditId)!;
  assert.equal(firstEntry.allowReason, 'approval-model');
  assert.equal(firstEntry.canAskNextTime, true);

  // Click "下次先问我".
  const askRes = await call(`/audit/${first.auditId}/ask-next-time`, 'POST');
  assert.equal(askRes.status, 200);
  const askBody = (await askRes.json()) as AuditAskNextTimeResult;
  assert.ok(askBody.rule);
  assert.equal(askBody.rule!.tool, 'codex.command');
  assert.equal(askBody.entry.canAskNextTime, false);
  assert.equal(askBody.entry.askRuleId, askBody.rule!.id);

  // Settings lists the ask rule.
  const settingsWithRule = (await (await call('/settings')).json()) as Settings;
  assert.equal(settingsWithRule.askRules?.length, 1);
  assert.equal(settingsWithRule.askRules![0]!.id, askBody.rule!.id);

  // Next similar command (even a different argument of the same tool) now raises an approval card!
  const secondPending = running.gate.request(
    {
      ...runCmd,
      what: '运行 pnpm test date',
      preview: 'pnpm test date',
      scope: 'codex.command:pnpm test date',
    },
    { watched: true },
  );
  const cardId = await waitForCard(running.gate);
  const card = running.gate.read(cardId)!;
  assert.equal(card.state, 'waiting');
  assert.match(card.why, /以后先问你/);
  running.gate.decide(cardId, 'deny');
  assert.equal((await secondPending).run, false);

  // Revoke the ask rule in Settings -> auto-allow works again.
  const revokeRes = await call(`/settings/ask-rules/${askBody.rule!.id}`, 'DELETE');
  assert.equal(revokeRes.status, 200);
  assert.deepEqual(((await revokeRes.json()) as Settings).askRules, []);

  const third = await running.gate.request(runCmd, { watched: true });
  assert.equal(third.run, true);
  assert.equal(third.decidedBy, 'approval-model');

  // 2. Grant-allowed step in Ask mode: "下次先问我" revokes the standing grant so next action asks.
  running.gate.setMode('ask');
  const grantOp: Operation = {
    taskId: task.id,
    runtime: 'codex',
    actor: 'tool:git',
    tool: 'git.push',
    effect: 'external-write',
    what: '推送分支 fix-ci 到 origin',
    where: 'acme/web',
    preview: 'git push origin fix-ci',
    reversible: true,
    scope: 'git.push:origin:fix-ci',
  };
  const grantPending = running.gate.request(grantOp, { watched: true });
  running.gate.decide(await waitForCard(running.gate), 'always');
  assert.equal((await grantPending).run, true);

  const byGrant = await running.gate.request(grantOp, { watched: true });
  assert.equal(byGrant.run, true);
  assert.equal(byGrant.decidedBy, 'grant');

  const askGrantRes = await call(`/audit/${byGrant.auditId}/ask-next-time`, 'POST');
  assert.equal(askGrantRes.status, 200);
  const askGrantBody = (await askGrantRes.json()) as AuditAskNextTimeResult;
  assert.equal(askGrantBody.revokedGrantIds?.length, 1);

  const settingsAfterRevoke = (await (await call('/settings')).json()) as Settings;
  assert.deepEqual(settingsAfterRevoke.grants, []);

  // Next identical action asks again!
  const afterGrantRevoke = running.gate.request(grantOp, { watched: true });
  const nextCardId = await waitForCard(running.gate);
  running.gate.decide(nextCardId, 'deny');
  assert.equal((await afterGrantRevoke).run, false);
});

test('GET /audit counts a task over its whole record by effect, and filters to outside steps (#203, #196)', async (t) => {
  const { running, call } = await setup(t);
  const task = running.ledger.tasks.create({
    title: '修复 CI',
    goal: '修好 CI',
    runtime: 'agy',
    repository: 'acme/web',
  });
  const record = (effect: 'read-only' | 'local-write' | 'external-write', taskId = task.id) =>
    running.ledger.audit.record({
      taskId,
      actor: 'worker:agy',
      tool: 'acp.execute',
      effect,
      what: `step ${effect}`,
      decision: 'allowed',
      decidedBy: 'mode',
    });
  // More than one page of workspace steps, so a page-based count would be wrong.
  for (let i = 0; i < 230; i++) record('local-write');
  for (let i = 0; i < 5; i++) record('read-only');
  record('external-write');
  // Another task's steps never count.
  record('external-write', 'other-task');
  // A step the user asked about is not "auto".
  running.ledger.audit.record({
    taskId: task.id,
    actor: 'tool:git',
    tool: 'git.push',
    effect: 'external-write',
    what: 'push',
    decision: 'allowed',
    decidedBy: 'user',
  });

  const res = await call(`/audit?filter=auto&taskId=${task.id}&limit=1`);
  assert.equal(res.status, 200);
  const page = (await res.json()) as AuditPage;
  assert.deepEqual(page.effects, { readOnly: 5, workspace: 230, outside: 1 });

  const outside = (await (
    await call(`/audit?filter=outside&taskId=${task.id}`)
  ).json()) as AuditPage;
  assert.equal(outside.total, 1);
  assert.equal(outside.entries[0]!.effect, 'external-write');
});
