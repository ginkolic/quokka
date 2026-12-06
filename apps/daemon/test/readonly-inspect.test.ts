import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { Task, TaskDiff, TaskFile } from '@quokka/protocol';
import { t as str } from '@quokka/strings';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { LEDGER_SCHEMA, Ledger } from '../src/platform/ledger.ts';
import { renderTaskBrief } from '../src/tasks/brief.ts';
import { cleanReadonlyCaches, READONLY_CACHE_KEEP_MS } from '../src/tasks/cleanup.ts';
import { resolveCodexNativeMode } from '../src/tasks/codex-worker.ts';
import {
  PI_GATE_EXTENSION_SOURCE,
  PI_READONLY_INSPECT_ENV,
} from '../src/tasks/pi-gate-extension.ts';
import { hasWorkspaceChanges, prepareReadonlyWorkspace } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function makeRepoWithOrigin(t: TestContext) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const seed = join(base, 'seed');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), '# quokka\ninitial\n');
  writeFileSync(join(seed, 'src.txt'), 'v1\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'initial');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  return { base, origin, seed };
}

test('ledger migration 38 expands task.mandate to readonly-inspect and adds task_proposal.mandate', (t) => {
  const base = tempDir(t);
  const dbPath = join(base, 'ledger.sqlite');

  // Seed a v37 database with an existing task (plus child step) and task_proposal row.
  const seeded = Ledger.open(dbPath);
  const oldTask = seeded.tasks.create({
    title: 'legacy task',
    goal: 'do work',
    runtime: 'codex',
    repository: '',
    mandate: 'workspace-write',
  });
  seeded.tasks.startTurn(oldTask.id, 'do work');
  seeded.close();

  const raw = new DatabaseSync(dbPath);
  // Downgrade task_proposal to pre-38 (drop mandate column via rebuild) and reset schema version to 37.
  raw.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE task_proposal_v37 (
      approval_id   TEXT PRIMARY KEY,
      title         TEXT NOT NULL,
      runtime       TEXT NOT NULL,
      model         TEXT,
      thinking      TEXT,
      repository    TEXT,
      branch        TEXT,
      where_label   TEXT NOT NULL,
      summary       TEXT NOT NULL,
      goal          TEXT NOT NULL,
      will_ask      TEXT NOT NULL,
      context_items TEXT NOT NULL DEFAULT '[]',
      state         TEXT NOT NULL,
      task_id       TEXT,
      feedback      TEXT,
      settled_at    INTEGER,
      reason_code   TEXT,
      reason        TEXT,
      approval_mode TEXT
    );
    INSERT INTO task_proposal_v37 (
      approval_id, title, runtime, where_label, summary, goal, will_ask, state
    ) VALUES (
      'ap-legacy', 'Old Proposal', 'pi', '独立工作区', 'summary', 'goal', '[]', 'waiting'
    );
    DROP TABLE task_proposal;
    ALTER TABLE task_proposal_v37 RENAME TO task_proposal;
    PRAGMA user_version = 37;
    PRAGMA foreign_keys = ON;
  `);
  raw.close();

  // Reopen via Ledger.open -> runs migration 38.
  const migrated = Ledger.open(dbPath);
  t.after(() => migrated.close());

  const versionRow = migrated.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, LEDGER_SCHEMA);
  assert.equal(migrated.tasks.get(oldTask.id)?.title, 'legacy task');

  const inspectTask = migrated.tasks.create({
    title: 'Readonly inspect',
    goal: 'Inspect repo without branch',
    runtime: 'agy',
    repository: 'ginkolic/quokka',
    mandate: 'readonly-inspect',
  });
  assert.equal(inspectTask.mandate, 'readonly-inspect');
  assert.equal(inspectTask.branch, undefined);

  // Proposal table accepts the new mandate column.
  migrated.db
    .prepare(
      `INSERT INTO task_proposal (
        approval_id, title, runtime, repository, mandate, where_label, summary, goal, will_ask, state
      ) VALUES ('ap-inspect', 'Inspect', 'agy', 'ginkolic/quokka', 'readonly-inspect', 'ginkolic/quokka', 'sum', 'goal', '[]', 'waiting')`,
    )
    .run();
  const row = migrated.db
    .prepare('SELECT mandate FROM task_proposal WHERE approval_id = ?')
    .get('ap-inspect') as { mandate: string | null };
  assert.equal(row.mandate, 'readonly-inspect');
});

test('prepareReadonlyWorkspace creates a detached worktree with no branch and detects dirty edits', async (t) => {
  const { base, seed } = makeRepoWithOrigin(t);
  const branchesBefore = git(seed, 'branch', '--format=%(refname:short)').split('\n');
  const target = join(base, 'ro-ws');

  const ws = await prepareReadonlyWorkspace(seed, target);
  assert.equal(ws.branch, undefined);
  assert.ok(ws.baseCommit);
  assert.ok(existsSync(join(target, 'README.md')));

  const branchesAfter = git(seed, 'branch', '--format=%(refname:short)').split('\n');
  assert.deepEqual(branchesAfter, branchesBefore, 'no new git branch is created');
  assert.throws(
    () => git(target, 'symbolic-ref', '-q', 'HEAD'),
    'detached HEAD has no symbolic branch ref',
  );

  // Internal .quokka/ files are excluded and do not count as workspace changes.
  mkdirSync(join(target, '.quokka'), { recursive: true });
  writeFileSync(join(target, '.quokka', 'research.json'), '{}');
  assert.equal(await hasWorkspaceChanges(target, ws.baseCommit), false);

  // An unexpected worker write IS detected.
  writeFileSync(join(target, 'REPORT.md'), '# accidental report\n');
  assert.equal(await hasWorkspaceChanges(target, ws.baseCommit), true);
});

test('worker write guards: Codex tightens to readOnly on repo inspect; Pi extension blocks write/edit', () => {
  const repoFullAccess = resolveCodexNativeMode({
    workerApprovalMode: 'full-access',
    cwd: '/tmp/ws',
    mandate: 'readonly-inspect',
    repoInspection: true,
  });
  assert.equal(repoFullAccess.sandbox, 'read-only');
  assert.deepEqual(repoFullAccess.sandboxPolicy, { type: 'readOnly' });
  assert.equal(repoFullAccess.approvalPolicy, 'never', 'preserves configured approvalPolicy');

  const repoDefault = resolveCodexNativeMode({
    workerApprovalMode: 'on-request',
    cwd: '/tmp/ws',
    mandate: 'readonly-inspect',
    repoInspection: true,
  });
  assert.equal(repoDefault.sandbox, 'read-only');
  assert.equal(repoDefault.approvalPolicy, 'on-request');

  // Standalone readonly-inspect stays writable (no repo to protect; may export files if asked).
  const standalone = resolveCodexNativeMode({
    workerApprovalMode: 'on-request',
    cwd: '/tmp/ws',
    mandate: 'readonly-inspect',
    repoInspection: false,
  });
  assert.equal(standalone.sandbox, 'workspace-write');

  // Pi gate extension carries the readonly-inspect tool_call blocker.
  assert.ok(PI_GATE_EXTENSION_SOURCE.includes(PI_READONLY_INSPECT_ENV));
  assert.ok(PI_GATE_EXTENSION_SOURCE.includes("const blockedTools = new Set(['write', 'edit'])"));

  // TaskBrief for git-readonly skips .quokka/research.json and forbids edits/report files.
  const prompt = renderTaskBrief({
    goal: '评估仓库架构',
    references: [],
    referencedTasks: [],
    images: [],
    files: [],
    skills: [],
    mandate: 'readonly-inspect',
    workspace: { kind: 'git-readonly', repoName: 'ginkolic/quokka' },
  });
  assert.match(prompt, /isolated copy of ginkolic\/quokka \(no branch\)/);
  assert.match(prompt, /Do not edit repository files/);
  assert.equal(prompt.includes('.quokka/research.json'), false);
});

test('start_task(mandate="readonly-inspect") creates no branch, hides tracked files from /files, and flags dirty writes', async (t) => {
  const { base, origin } = makeRepoWithOrigin(t);
  let shouldWriteAccident = false;
  let capturedTurn: { mandate?: string; repoInspection?: boolean; branch?: string } | undefined;

  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const assistantRuntime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    gate: { fullAccess: () => ({ available: true }) },
    assistantRuntime: async () => assistantRuntime,
    runtimes: {
      agy: {
        name: 'agy',
        writeGuard: 'detect',
        async run(turn) {
          capturedTurn = {
            ...(turn.mandate ? { mandate: turn.mandate } : {}),
            ...(turn.repoInspection !== undefined ? { repoInspection: turn.repoInspection } : {}),
            ...(turn.branch ? { branch: turn.branch } : {}),
          };
          if (shouldWriteAccident) {
            writeFileSync(join(turn.cwd, 'notes.md'), '# Accidental file\n');
          }
          return { stopReason: 'end_turn', text: '## 评估结论\n\n无需修改代码。' };
        },
      },
    },
    defaultRuntime: 'agy',
    pluginsOn: ['github'],
    github: {
      run: async () => '[]',
      clone: async (_repository, path) => {
        execFileSync('git', ['clone', '-q', origin, path]);
      },
    },
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${running.url}/api${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  const idle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(running.assistant.view().replying, false);
  };
  const waitDone = async (taskId: string) => {
    for (let i = 0; i < 400; i++) {
      const task = running.ledger.tasks.get(taskId);
      if (task && (task.status === 'done' || task.status === 'failed')) return task;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('task timed out');
  };

  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('start_task', {
          title: '调研 Quokka 架构',
          summary: '只读梳理工具边界',
          goal: '查看 tools.ts 与 gate.ts，直接输出分析结论。',
          repository: 'ginkolic/quokka',
          mandate: 'readonly-inspect',
          runtime: 'agy',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('{"fits": false, "reason": "请确认后再开始"}')]),
    fauxAssistantMessage([fauxText('确认后就开始只读调研。')]),
  ]);

  await api('/assistant/messages', {
    method: 'POST',
    body: JSON.stringify({ text: '帮我调研一下 ginkolic/quokka 的架构' }),
  });
  await idle();

  const [card] = running.gate.list();
  assert.ok(card);
  assert.equal(card.proposal?.mandate, 'readonly-inspect');
  assert.equal(card.proposal?.branch, undefined);
  assert.equal(card.proposal?.willAsk.includes(str('taskProposal.willAsk.pushBranch')), false);
  assert.ok(
    card.preview?.includes(str('handoff.inspectCopy', { repo: 'ginkolic/quokka' })),
    'proposal preview names detached copy with no branch',
  );

  // Approve and run cleanly.
  const startRes = await api(`/approvals/${card.id}/decision`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'once' }),
  });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as { proposal?: { taskId?: string } };
  const taskId = started.proposal?.taskId;
  assert.ok(taskId);

  const done = await waitDone(taskId);
  assert.equal(done.status, 'done');
  assert.equal(done.mandate, 'readonly-inspect');
  assert.equal(done.branch, undefined);
  assert.equal(done.workspaceState, 'active');
  assert.deepEqual(capturedTurn, { mandate: 'readonly-inspect', repoInspection: true });

  // Clean detached repo worktree must NOT expose all tracked repo files via GET /files.
  const filesRes = await api(`/tasks/${taskId}/files`);
  assert.equal(filesRes.status, 200);
  const cleanFiles = (await filesRes.json()) as TaskFile[];
  assert.deepEqual(cleanFiles, []);

  // Follow-up that accidentally writes a file marks the copy kept-dirty and exposes it in diff/files.
  shouldWriteAccident = true;
  const followRes = await api(`/tasks/${taskId}/instruct`, {
    method: 'POST',
    body: JSON.stringify({ text: '再检查一下' }),
  });
  assert.equal(followRes.status, 200);
  // Wait for turn 2 to finish.
  for (let i = 0; i < 400; i++) {
    const task = running.ledger.tasks.get(taskId);
    if (task && task.turnCount === 2 && task.status === 'done') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const dirty = running.ledger.tasks.get(taskId)!;
  assert.equal(dirty.workspaceState, 'kept-dirty');

  const diffRes = await api(`/tasks/${taskId}/diff`);
  assert.equal(diffRes.status, 200);
  const diff = (await diffRes.json()) as TaskDiff;
  assert.ok(diff.patch.includes('notes.md'), 'dirty readonly-inspect copy exposes diff');

  const dirtyFilesRes = await api(`/tasks/${taskId}/files`);
  assert.equal(dirtyFilesRes.status, 200);
  const dirtyFiles = (await dirtyFilesRes.json()) as TaskFile[];
  assert.deepEqual(
    dirtyFiles.map((f) => f.path),
    ['notes.md'],
  );
});

test('cleanReadonlyCaches silently reclaims clean 7d caches, spares dirty/exported, and follow-up re-fetches latest', async (t) => {
  const { base, origin, seed } = makeRepoWithOrigin(t);
  let seenSrcContent = '';

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    runtimes: {
      agy: {
        name: 'agy',
        writeGuard: 'detect',
        async run(turn) {
          seenSrcContent = readFileSync(join(turn.cwd, 'src.txt'), 'utf8').trim();
          return { stopReason: 'end_turn', text: `读到 ${seenSrcContent}` };
        },
      },
    },
    defaultRuntime: 'agy',
    pluginsOn: ['github'],
    github: {
      run: async () => '[]',
      clone: async (_repository, path) => {
        execFileSync('git', ['clone', '-q', origin, path]);
      },
    },
  });
  t.after(() => running.stop());

  const waitDone = async (taskId: string, expectedTurns = 1) => {
    for (let i = 0; i < 400; i++) {
      const task = running.ledger.tasks.get(taskId);
      if (task && task.status === 'done' && (task.turnCount ?? 1) >= expectedTurns) return task;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('task timed out');
  };

  // Clone origin into a local repo path so runner can create & re-fetch detached worktrees.
  const localRepo = join(base, 'local-clone');
  execFileSync('git', ['clone', '-q', origin, localRepo]);

  // Start a clean readonly-inspect repo task.
  const task = running.tasks.start({
    title: 'Inspect src',
    goal: 'Read src.txt',
    repository: localRepo,
    repoName: 'ginkolic/quokka',
    runtime: 'agy',
    mandate: 'readonly-inspect',
  });
  const done1 = await waitDone(task.id, 1);
  assert.equal(seenSrcContent, 'v1');
  const oldWsPath = done1.workspace!;
  assert.ok(existsSync(oldWsPath));

  // Create a second standalone readonly-inspect task with an exported file -> must NOT be reclaimed.
  const exported = running.ledger.tasks.create(
    {
      title: 'Standalone export',
      goal: 'Export csv',
      runtime: 'agy',
      repository: '',
      mandate: 'readonly-inspect',
    },
    Date.now() - READONLY_CACHE_KEEP_MS - 60_000,
  );
  const exportedDir = join(running.paths.workspaces, exported.id);
  mkdirSync(exportedDir, { recursive: true });
  writeFileSync(join(exportedDir, 'result.csv'), 'a,b\n1,2\n');
  running.ledger.tasks.update(
    exported.id,
    { status: 'done', workspace: exportedDir, workspaceState: 'active' },
    Date.now() - READONLY_CACHE_KEEP_MS - 60_000,
  );

  // Age the clean repo task past 7 days and run silent cache reclamation.
  const aged = Date.now() - READONLY_CACHE_KEEP_MS - 60_000;
  running.ledger.db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(aged, task.id);

  const reclaimed = await cleanReadonlyCaches(running.ledger, { now: Date.now() });
  assert.deepEqual(reclaimed.removed, [task.id]);
  assert.equal(existsSync(oldWsPath), false);
  assert.equal(existsSync(exportedDir), true, 'standalone dir with exported file is kept');

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const taskAfter = (await (
    await fetch(`${running.url}/api/tasks/${task.id}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as Task;
  assert.equal(taskAfter.workspaceState, 'cleaned');
  assert.equal(taskAfter.canRunAgain, true, 'reclaimed readonly-inspect task stays continuable');

  // Push a new commit to origin, then send a follow-up -> runner creates fresh detached copy at v2!
  writeFileSync(join(seed, 'src.txt'), 'v2\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'update to v2');
  git(seed, 'push', '-q', 'origin', 'main');

  const instructRes = await fetch(`${running.url}/api/tasks/${task.id}/instruct`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ text: '再读一次最新代码' }),
  });
  assert.equal(instructRes.status, 200);
  const done2 = await waitDone(task.id, 2);
  assert.equal(done2.workspaceState, 'active');
  assert.equal(seenSrcContent, 'v2', 'follow-up after cache reclaim reads latest origin/HEAD');
});
