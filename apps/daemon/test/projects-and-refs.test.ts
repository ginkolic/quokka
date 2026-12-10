// Projects (1+ local folders, Git + ordinary folder mix) and explicit composer references (@ / /).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from '@earendil-works/pi-ai';
import type { ChatMessage, Settings } from '@quokka/protocol';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { acpRuntime } from '../src/tasks/acp-worker.ts';
import { cleanWorkspaces } from '../src/tasks/cleanup.ts';
import { resolveRepoSet } from '../src/tasks/repo-set.ts';
import { mountTempDir, tempDir } from './helpers.ts';

const agentScript = fileURLToPath(new URL('./fixtures/fake-acp-agent.ts', import.meta.url));

function initGitRepo(t: TestContext, name: string): string {
  const dir = join(mountTempDir(t), name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '.'], {
    cwd: dir,
  });
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'],
    { cwd: dir },
  );
  return dir;
}

function makeApi(running: Daemon) {
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  return (path: string, init: RequestInit = {}) =>
    fetch(`${running.url}/api${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
}

test('settings projects create, update, and clean up multi-folder local projects by host path', async (t) => {
  const gitDir = initGitRepo(t, 'shop-web');
  const docsDir = join(mountTempDir(t), 'design-specs');
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(join(docsDir, 'spec.md'), '# Specs\n');

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    skills: { externalDirs: [] },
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
  const api = makeApi(running);

  // 1. Add a single-folder project directly by host path (auto-detects Git).
  const createRes = await api('/settings/projects', {
    method: 'POST',
    body: JSON.stringify({
      name: '电商前后端',
      repositories: [{ source: 'local', path: gitDir }],
    }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as Settings;
  assert.equal(created.projects?.length, 1);
  const proj = created.projects![0]!;
  assert.equal(proj.name, '电商前后端');
  assert.equal(proj.repositories.length, 1);
  assert.equal(proj.repositories[0]!.mode, 'git-worktree');
  assert.equal(proj.repositories[0]!.available, true);
  assert.ok(proj.repositories[0]!.path);

  // 2. Update the project to include an ordinary folder alongside the Git repo (ordinary folders are always read-write).
  const updateRes = await api(`/settings/projects/${encodeURIComponent(proj.id)}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: '电商前后端',
      repositories: [
        { source: 'local', ref: proj.repositories[0]!.ref, readonly: false },
        { source: 'local', path: docsDir, readonly: true },
      ],
    }),
  });
  assert.equal(updateRes.status, 200);
  const updated = (await updateRes.json()) as Settings;
  const proj2 = updated.projects!.find((p) => p.id === proj.id)!;
  assert.equal(proj2.repositories.length, 2);
  assert.equal(proj2.repositories[1]!.mode, 'read-write');
  assert.equal(proj2.repositories[1]!.readonly, false);

  // 3. resolveRepoSet resolves both the git repo and the ordinary folder (always writable).
  const resolved = resolveRepoSet(running.ledger, '电商前后端', undefined)!;
  assert.equal(resolved.project, '电商前后端');
  assert.equal(resolved.repos.length, 2);
  assert.equal(resolved.repos[0]!.access, 'write');
  assert.equal(resolved.repos[1]!.access, 'write');
  assert.equal(resolved.hasInPlaceWrite, true);

  // 4. Removing the project prunes its orphaned mounts cleanly.
  const removeRes = await api(`/settings/projects/${encodeURIComponent(proj.id)}`, {
    method: 'DELETE',
  });
  assert.equal(removeRes.status, 200);
  const afterRemove = (await removeRes.json()) as Settings;
  assert.equal(afterRemove.projects?.length, 0);
  assert.equal(afterRemove.mounts?.length, 0);
});

test('multi-folder project with ordinary folder links safely and cleanup never deletes user files', async (t) => {
  const gitDir = initGitRepo(t, 'api-repo');
  const plainDir = join(tempDir(t), 'notes-folder');
  mkdirSync(plainDir, { recursive: true });
  const sentinel = join(plainDir, 'important.txt');
  writeFileSync(sentinel, 'do-not-delete');

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    skills: { externalDirs: [] },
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

  const task = running.tasks.start({
    title: 'Inspect mixed project',
    goal: 'Read both folders without editing.',
    runtime: 'fake',
    project: '混合项目',
    repos: [
      { name: 'api-repo', source: 'local', access: 'write', repository: gitDir },
      { name: 'notes-folder', source: 'local', access: 'readonly', repository: plainDir },
    ],
  });
  // Deny the fake agent's shell command so the task finishes cleanly without modifying files.
  for (let i = 0; i < 200; i++) {
    const card = running.gate.list()[0];
    if (card) {
      running.gate.decide(card.id, 'deny');
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const done = await running.tasks.settled(task.id);
  assert.ok(done?.workspace);
  const agentsMd = readFileSync(join(done!.workspace!, 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /local folder \(read-only reference\)/);

  // Clean up the workspace and verify user's original file is completely untouched!
  const cleaned = await cleanWorkspaces(running.ledger, {
    now: Date.now() + 30 * 24 * 60 * 60_000,
    keepMs: 1000,
    workspacesRoot: join(running.paths.root, 'workspaces'),
  });
  assert.ok(cleaned.removed.includes(task.id));
  assert.equal(
    existsSync(sentinel),
    true,
    'user-owned ordinary folder files must never be deleted',
  );
  assert.equal(readFileSync(sentinel, 'utf8'), 'do-not-delete');
});

test('explicit composer refs persist on ChatMessage, inject [refs] into prompt, and validate errors', async (t) => {
  const dir = tempDir(t);
  const folder = join(mountTempDir(t), 'my-proj');
  mkdirSync(folder, { recursive: true });

  const capturedContexts: { systemPrompt?: string; userText: string }[] = [];
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    (context) => {
      const sys = context.messages.find((m) => m.role === 'system');
      const userMsg = context.messages.findLast((m) => m.role === 'user');
      const systemPrompt = typeof sys?.content === 'string' ? sys.content : '';
      capturedContexts.push({
        ...(systemPrompt ? { systemPrompt } : {}),
        userText:
          typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content),
      });
      return fauxAssistantMessage([fauxText('收到。')]);
    },
  ]);

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(dir, 'state'),
    skills: { externalDirs: [] },
    assistantRuntime: async () => ({
      model: faux.getModel(),
      apiKey: 'test-key',
      thinking: 'off',
      label: 'pi · faux',
      models,
    }),
  });
  t.after(() => running.stop());

  running.skills.install({
    id: 'code-review',
    name: 'code-review',
    description: 'Review code carefully',
    content: '# Code review\nCheck edge cases.',
    enabled: true,
  });
  running.skills.install({
    id: 'off-skill',
    name: 'off-skill',
    description: 'Disabled skill',
    content: '# Off',
    enabled: false,
  });

  const api = makeApi(running);
  const projRes = await api('/settings/projects', {
    method: 'POST',
    body: JSON.stringify({
      name: '核心项目',
      repositories: [{ source: 'local', path: folder }],
    }),
  });
  assert.equal(projRes.status, 200);
  const settings = (await projRes.json()) as Settings;
  const savedProject = settings.projects![0]!;

  // Reject disabled skill and unknown project via HTTP API.
  const badSkill = await api('/assistant/messages', {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', refs: { skillIds: ['off-skill'] } }),
  });
  assert.equal(badSkill.status, 400);
  assert.match(await badSkill.text(), /未启用或不存在/);

  const badProj = await api('/assistant/messages', {
    method: 'POST',
    body: JSON.stringify({ text: 'hi', refs: { projectId: 'no-such-id' } }),
  });
  assert.equal(badProj.status, 400);
  assert.match(await badProj.text(), /已不存在/);

  // Send with valid project + enabled skill refs.
  const sendRes = await api('/assistant/messages', {
    method: 'POST',
    body: JSON.stringify({
      text: '帮我检查一下',
      refs: {
        projectId: savedProject.id,
        skillIds: ['code-review'],
      },
    }),
  });
  assert.equal(sendRes.status, 200);
  const sent = (await sendRes.json()) as ChatMessage;
  for (let i = 0; i < 400 && running.assistant.view().replying; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.deepEqual(sent.refs, {
    project: { kind: 'project', id: savedProject.id, name: '核心项目' },
    skills: [{ id: 'code-review', name: 'code-review' }],
  });
  // Persisted on reload from SQLite.
  const fetched = running.ledger.chat.get(sent.id);
  assert.deepEqual(fetched?.refs, sent.refs);

  // Model received [refs] + Configured projects index in systemPrompt, without host path!
  assert.equal(capturedContexts.length, 1);
  assert.match(capturedContexts[0]!.systemPrompt ?? '', /Configured projects.*"核心项目"/);
  assert.doesNotMatch(
    capturedContexts[0]!.systemPrompt ?? '',
    new RegExp(folder.replace(/\\/g, '\\\\')),
  );
  assert.match(capturedContexts[0]!.userText, /\[refs\]/);
  assert.match(capturedContexts[0]!.userText, /Selected project: "核心项目"/);
  assert.match(capturedContexts[0]!.userText, /Selected skills: code-review/);
});

test('migration v45 promotes standalone local mounts into single-folder projects', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'ledger.sqlite');
  const folderA = join(dir, 'standalone-docs');
  const folderB = join(dir, 'already-in-project');
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });

  // Open a fresh ledger, rewind it to v44 with standalone + referenced local mounts, then reopen.
  const seeded = Ledger.open(dbPath);
  seeded.mounts.add('standalone-docs', folderA, 'read-write');
  seeded.mounts.add('already-in-project', folderB, 'read-write');
  seeded.projects.save({
    name: '已有项目',
    repositories: [{ source: 'local', ref: 'already-in-project', readonly: false }],
  });
  seeded.db.exec('PRAGMA user_version = 44');
  seeded.close();

  const migrated = Ledger.open(dbPath);
  t.after(() => migrated.close());
  const projects = migrated.projects.list();
  assert.equal(projects.length, 2);
  const promoted = projects.find((p) => p.name === 'standalone-docs');
  assert.ok(promoted, 'standalone mount should be promoted into a single-folder project');
  assert.equal(promoted.repositories.length, 1);
  assert.equal(promoted.repositories[0]!.ref, 'standalone-docs');
  assert.equal(promoted.repositories[0]!.readonly, false);
  assert.equal(promoted.repositories[0]!.mode, 'read-write');
});
