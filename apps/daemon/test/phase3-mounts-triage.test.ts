import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse as parsePath } from 'node:path';
import { test } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { DirectoryBrowseResult, Settings } from '@quokka/protocol';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { removeTaskWorkspace } from '../src/tasks/cleanup.ts';
import type { WorkerRuntime } from '../src/tasks/worker.ts';
import { mountTempDir, tempDir } from './helpers.ts';

function makeFauxRuntime() {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off' as const,
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };
  return { faux, runtime };
}

test('Settings mounts API validates paths, blocks sensitive host dirs, supports git-worktree, and records audit', async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, 'state');
  const mountRoot = mountTempDir(t);
  const notesDir = join(mountRoot, 'notes');
  const repoDir = join(mountRoot, 'local-repo');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Local\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const daemon = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    runtimes: {},
  });
  t.after(() => daemon.stop());

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Rejects filesystem root, $HOME, stateDir, relative path, read-only mode, and non-git dir for git-worktree
  const fsRoot = parsePath(root).root;
  const badInputs = [
    { alias: 'root', path: fsRoot, mode: 'read-write' },
    { alias: 'home', path: homedir(), mode: 'read-write' },
    { alias: 'state', path: stateDir, mode: 'read-write' },
    { alias: 'rel', path: './notes', mode: 'read-write' },
    { alias: 'ro-ordinary', path: notesDir, mode: 'read-only' },
    { alias: 'bad-git', path: notesDir, mode: 'git-worktree' },
    { alias: 'bad alias!', path: notesDir, mode: 'read-write' },
  ];
  for (const body of badInputs) {
    const res = await fetch(`${daemon.url}/api/settings/mounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `expected 400 for ${body.alias}`);
  }

  // Adds read-write ordinary folder mount
  const addRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'notes', path: notesDir, mode: 'read-write' }),
  });
  assert.equal(addRes.status, 200);
  const s1 = (await addRes.json()) as Settings;
  assert.equal(s1.mounts?.length, 1);
  assert.equal(s1.mounts?.[0]?.alias, 'notes');
  assert.equal(s1.mounts?.[0]?.mode, 'read-write');
  assert.equal(s1.mounts?.[0]?.available, true);

  // Duplicate alias returns 409
  const dupRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'notes', path: notesDir, mode: 'read-write' }),
  });
  assert.equal(dupRes.status, 409);

  // Adds git-worktree mount explicitly
  const gitRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'local-app', path: repoDir, mode: 'git-worktree' }),
  });
  assert.equal(gitRes.status, 200);
  const s2 = (await gitRes.json()) as Settings;
  assert.equal(s2.mounts?.length, 2);

  // Omitting mode auto-detects: ordinary folder defaults to read-write, git subdir resolves to git-worktree at repo root
  const subDir = join(repoDir, 'src');
  mkdirSync(subDir, { recursive: true });
  const autoFolderRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'auto-folder', path: notesDir }),
  });
  assert.equal(autoFolderRes.status, 200);
  const sAuto1 = (await autoFolderRes.json()) as Settings;
  const autoFolder = sAuto1.mounts?.find((m) => m.alias === 'auto-folder');
  assert.equal(autoFolder?.mode, 'read-write');

  const autoGitRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'auto-repo', path: subDir }),
  });
  assert.equal(autoGitRes.status, 200);
  const sAuto2 = (await autoGitRes.json()) as Settings;
  const autoRepo = sAuto2.mounts?.find((m) => m.alias === 'auto-repo');
  assert.equal(autoRepo?.mode, 'git-worktree');
  assert.equal(autoRepo?.path, s2.mounts?.find((m) => m.alias === 'local-app')?.path);

  // Updates mount alias
  const updateRes = await fetch(`${daemon.url}/api/settings/mounts/auto-folder`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ alias: 'docs-rw', mode: 'read-write' }),
  });
  assert.equal(updateRes.status, 200);
  const sUpdated = (await updateRes.json()) as Settings;
  assert.equal(
    sUpdated.mounts?.some((m) => m.alias === 'auto-folder'),
    false,
  );
  const updatedFolder = sUpdated.mounts?.find((m) => m.alias === 'docs-rw');
  assert.equal(updatedFolder?.mode, 'read-write');

  // Rejects duplicate alias (409), unknown mount (404), read-only mode (400), and forcing non-git folder to git-worktree (400)
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/docs-rw`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ alias: 'local-app' }),
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/missing-one`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ mode: 'read-write' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/docs-rw`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ mode: 'read-only' }),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/docs-rw`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ mode: 'git-worktree' }),
      })
    ).status,
    400,
  );

  // Clean up auto-detected test mounts before testing delete below
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/docs-rw`, {
        method: 'DELETE',
        headers,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/auto-repo`, {
        method: 'DELETE',
        headers,
      })
    ).status,
    200,
  );

  // Removes mount
  const delRes = await fetch(`${daemon.url}/api/settings/mounts/notes`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delRes.status, 200);
  const s3 = (await delRes.json()) as Settings;
  assert.equal(s3.mounts?.length, 1);
  assert.equal(s3.mounts?.[0]?.alias, 'local-app');
});

test('writable mount forces irreversible proposal card on external runtime and survives workspace cleanup', async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, 'state');
  const mountRoot = mountTempDir(t);
  const scratchDir = join(mountRoot, 'scratch');
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(join(scratchDir, 'keep.txt'), 'DO_NOT_DELETE\n', 'utf8');

  const { faux: mainFaux, runtime: mainRuntime } = makeFauxRuntime();
  const dummyExternal: WorkerRuntime = {
    name: 'pi',
    unavailable: () => undefined,
    run: async () => ({ stopReason: 'end_turn', text: 'external done' }),
  };

  const daemon = await startDaemon({
    stateDir,
    assistantRuntime: async () => mainRuntime,
    plugins: [],
    runtimes: { pi: dummyExternal },
  });
  t.after(() => daemon.stop());

  daemon.ledger.mounts.add('scratch', scratchDir, 'read-write');

  // Writable mount (`scratch`, read-write) runs on external runtime with reversible=false (asks on a proposal card in Ask mode).
  daemon.gate.setMode('ask');
  mainFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '整理 scratch',
        goal: '整理文件',
        mount: 'scratch',
      }),
    ]),
    fauxAssistantMessage([fauxText('已发出任务提案卡片，等你确认。')]),
  ]);

  await daemon.assistant.send('帮我整理 scratch 目录');
  await daemon.assistant.whenIdle();
  const proposals = daemon.gate.list().filter((a) => a.state === 'waiting' && a.proposal);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0]!.reversible, false, 'read-write mount is marked irreversible');
  assert.equal(proposals[0]!.proposal?.runtime, 'pi');
  assert.match(proposals[0]!.where, /scratch/);
  daemon.gate.decide(proposals[0]!.id, 'deny');

  // Cleanup safety: removeTaskWorkspace on a task pointing to a user-mounted dir NEVER deletes the folder!
  const rwTask = daemon.ledger.tasks.create({
    title: '直挂目录任务',
    goal: '测试清理保护',
    runtime: 'pi',
    repository: '',
  });
  daemon.ledger.tasks.update(rwTask.id, { status: 'done', workspace: scratchDir });
  await removeTaskWorkspace(daemon.ledger, daemon.ledger.tasks.get(rwTask.id)!);
  assert.ok(
    existsSync(join(scratchDir, 'keep.txt')),
    'user-mounted directory must never be deleted',
  );
});

test('GET /api/settings/fs/browse lists immediate non-sensitive subdirs, detects git repos, and blocks sensitive roots', async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, 'state');
  const mountRoot = mountTempDir(t);
  const notesDir = join(mountRoot, 'Notes Dir');
  const repoDir = join(mountRoot, 'My-Repo');
  const repoSubDir = join(repoDir, 'packages', 'web');
  const hiddenDir = join(mountRoot, '.hidden-dir');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(repoSubDir, { recursive: true });
  mkdirSync(hiddenDir, { recursive: true });
  writeFileSync(join(mountRoot, 'ignore-me.txt'), 'file', 'utf8');

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const daemon = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    runtimes: {},
  });
  t.after(() => daemon.stop());

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}` };

  // Default browse starts at $HOME, marks it sensitive (cannot mount $HOME itself), and hides dotfiles.
  const homeRes = await fetch(`${daemon.url}/api/settings/fs/browse`, { headers });
  assert.equal(homeRes.status, 200);
  const homeBody = (await homeRes.json()) as DirectoryBrowseResult;
  assert.equal(homeBody.sensitive, true);
  assert.ok(homeBody.home.length > 0);
  assert.equal(
    homeBody.entries.some((e) => e.name.startsWith('.')),
    false,
    'hidden dotfiles must not appear in directory picker',
  );

  // Browsing mountRoot lists only visible subdirectories (no files, no dotfiles) and tags git repos.
  const rootRes = await fetch(
    `${daemon.url}/api/settings/fs/browse?path=${encodeURIComponent(mountRoot)}`,
    { headers },
  );
  assert.equal(rootRes.status, 200);
  const rootBody = (await rootRes.json()) as DirectoryBrowseResult;
  assert.equal(rootBody.sensitive, false);
  assert.equal(rootBody.isGitRepo, false);
  const names = rootBody.entries.map((e) => [e.name, e.isGitRepo]);
  assert.deepEqual(names, [
    ['My-Repo', true],
    ['Notes Dir', false],
  ]);

  // Browsing a subdirectory inside a git repo resolves gitRoot and suggests a valid alias.
  const subRes = await fetch(
    `${daemon.url}/api/settings/fs/browse?path=${encodeURIComponent(repoSubDir)}`,
    { headers },
  );
  assert.equal(subRes.status, 200);
  const subBody = (await subRes.json()) as DirectoryBrowseResult;
  assert.equal(subBody.isGitRepo, true);
  assert.ok(subBody.gitRoot?.toLowerCase().endsWith('my-repo'));
  assert.equal(subBody.suggestedAlias, 'my-repo');

  // Browsing an ordinary folder suggests a slugified alias and reports isGitRepo=false.
  const notesRes = await fetch(
    `${daemon.url}/api/settings/fs/browse?path=${encodeURIComponent(notesDir)}`,
    { headers },
  );
  assert.equal(notesRes.status, 200);
  const notesBody = (await notesRes.json()) as DirectoryBrowseResult;
  assert.equal(notesBody.isGitRepo, false);
  assert.equal(notesBody.suggestedAlias, 'notes-dir');

  // Browsing Quokka's state directory is forbidden.
  const stateRes = await fetch(
    `${daemon.url}/api/settings/fs/browse?path=${encodeURIComponent(stateDir)}`,
    { headers },
  );
  assert.equal(stateRes.status, 400);

  // Non-existent path returns 400.
  const missingRes = await fetch(
    `${daemon.url}/api/settings/fs/browse?path=${encodeURIComponent(join(mountRoot, 'nope'))}`,
    { headers },
  );
  assert.equal(missingRes.status, 400);
});
