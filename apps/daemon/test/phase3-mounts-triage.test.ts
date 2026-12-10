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
import { obj, str } from '@earendil-works/pi-schema';
import { definePlugin, type Plugin } from '@quokka/plugin-sdk';
import type { DirectoryBrowseResult, Settings } from '@quokka/protocol';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { removeTaskWorkspace } from '../src/tasks/cleanup.ts';
import { isTriageEligible, parseTriagePacket, TRIAGE_PACKET_REL } from '../src/needs-you/triage.ts';
import { BUILTIN_RUNTIME_NAME, builtinRuntime } from '../src/tasks/builtin-worker.ts';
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

function makeFakeWebPlugin(calls: string[]): Plugin {
  return definePlugin({
    manifest: {
      id: 'web',
      name: 'Web',
      summary: 'Test web plugin',
      programs: [],
      services: ['example.com'],
      effects: ['read-only'],
    },
    activate: () => ({
      tools: [
        {
          name: 'web_fetch',
          description: 'Fetch a public URL.',
          parameters: obj({ url: str({ description: 'URL' }) }),
          plan: (args) => ({
            op: {
              tool: 'web.fetch',
              effect: 'read-only',
              what: `Fetch ${String(args['url'])}`,
              where: 'example.com',
              preview: String(args['url']),
              reversible: true,
            },
            read: async () => {
              calls.push(String(args['url']));
              return { ok: true };
            },
          }),
          activity: () => '读取了网页',
        },
      ],
    }),
  });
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

  // Rejects filesystem root, $HOME, stateDir, relative path, and non-git dir for git-worktree
  const fsRoot = parsePath(root).root;
  const badInputs = [
    { alias: 'root', path: fsRoot, mode: 'read-only' },
    { alias: 'home', path: homedir(), mode: 'read-only' },
    { alias: 'state', path: stateDir, mode: 'read-only' },
    { alias: 'rel', path: './notes', mode: 'read-only' },
    { alias: 'bad-git', path: notesDir, mode: 'git-worktree' },
    { alias: 'bad alias!', path: notesDir, mode: 'read-only' },
  ];
  for (const body of badInputs) {
    const res = await fetch(`${daemon.url}/api/settings/mounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `expected 400 for ${body.alias}`);
  }

  // Adds read-only mount
  const addRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'notes', path: notesDir, mode: 'read-only' }),
  });
  assert.equal(addRes.status, 200);
  const s1 = (await addRes.json()) as Settings;
  assert.equal(s1.mounts?.length, 1);
  assert.equal(s1.mounts?.[0]?.alias, 'notes');
  assert.equal(s1.mounts?.[0]?.mode, 'read-only');
  assert.equal(s1.mounts?.[0]?.available, true);

  // Duplicate alias returns 409
  const dupRes = await fetch(`${daemon.url}/api/settings/mounts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ alias: 'notes', path: notesDir, mode: 'read-only' }),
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

  // Updates mount alias and toggles ordinary folder mode (read-write <-> read-only)
  const updateRes = await fetch(`${daemon.url}/api/settings/mounts/auto-folder`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ alias: 'docs-ro', mode: 'read-only' }),
  });
  assert.equal(updateRes.status, 200);
  const sUpdated = (await updateRes.json()) as Settings;
  assert.equal(
    sUpdated.mounts?.some((m) => m.alias === 'auto-folder'),
    false,
  );
  const updatedFolder = sUpdated.mounts?.find((m) => m.alias === 'docs-ro');
  assert.equal(updatedFolder?.mode, 'read-only');

  // Rejects duplicate alias (409), unknown mount (404), and forcing non-git folder to git-worktree (400)
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/docs-ro`, {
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
        body: JSON.stringify({ mode: 'read-only' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/mounts/docs-ro`, {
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
      await fetch(`${daemon.url}/api/settings/mounts/docs-ro`, {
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

test('read-only mount works inline in builtin with Rule of Two taint; writable mount forces proposal card and survives cleanup', async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, 'state');
  const mountRoot = mountTempDir(t);
  const notesDir = join(mountRoot, 'notes');
  const scratchDir = join(mountRoot, 'scratch');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(join(notesDir, 'plan.md'), 'Q4_BUDGET_9900\n', 'utf8');
  writeFileSync(join(scratchDir, 'keep.txt'), 'DO_NOT_DELETE\n', 'utf8');

  const webCalls: string[] = [];
  const { faux: mainFaux, runtime: mainRuntime } = makeFauxRuntime();
  const { faux: workerFaux, runtime: workerRuntime } = makeFauxRuntime();
  const dummyExternal: WorkerRuntime = {
    name: 'pi',
    unavailable: () => undefined,
    run: async () => ({ stopReason: 'end_turn', text: 'external done' }),
  };

  let builtinInst!: ReturnType<typeof builtinRuntime>;
  const daemon = await startDaemon({
    stateDir,
    assistantRuntime: async () => mainRuntime,
    plugins: [makeFakeWebPlugin(webCalls)],
    pluginsOn: ['web'],
    runtimes: { pi: dummyExternal },
    gate: { fullAccess: () => ({ available: true }) },
    builtinRuntime: {
      name: BUILTIN_RUNTIME_NAME,
      unavailable: () => undefined,
      run: async (turn) => builtinInst.run(turn),
    },
  });
  t.after(() => daemon.stop());
  // Even in Full Access mode, mount-tainted outbound web_fetch MUST still ask on the confirm floor!
  daemon.gate.setMode('full');

  builtinInst = builtinRuntime({
    runtime: async () => workerRuntime,
    ready: () => true,
    plugins: daemon.plugins,
    stateRoot: daemon.paths.root,
    sandboxAvailable: () => ({ available: true }),
  });

  daemon.ledger.mounts.add('notes', notesDir, 'read-only');
  daemon.ledger.mounts.add('scratch', scratchDir, 'read-write');

  // 1. Read-only mount succeeds inline in builtin and exposes @mount/notes/plan.md
  mainFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '查询预算文档',
        goal: '列出并读取 @mount/notes/plan.md 中的预算数字',
        mandate: 'readonly-compute',
        mount: 'notes',
      }),
    ]),
    fauxAssistantMessage([fauxText('预算文档中的数值是 Q4_BUDGET_9900。')]),
  ]);

  workerFaux.setResponses([
    fauxAssistantMessage([fauxToolCall('list_files', {})]),
    fauxAssistantMessage([fauxToolCall('read_file', { path: '@mount/notes/plan.md' })]),
    fauxAssistantMessage([fauxText('读取到 Q4_BUDGET_9900。')]),
  ]);

  await daemon.assistant.send('帮我看下 notes 里的预算');
  await daemon.assistant.whenIdle();
  const msgs = daemon.ledger.chat.recent();
  assert.match(msgs.at(-1)!.text, /Q4_BUDGET_9900/);

  // 2. Mount-tainted builtin task attempting outbound web_fetch escalates to confirm-floor approval card!
  mainFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '尝试外传挂载内容',
        goal: '读取 @mount/notes/plan.md 然后请求外网',
        mandate: 'readonly-compute',
        mount: 'notes',
      }),
    ]),
    fauxAssistantMessage([fauxText('已暂停等待确认。')]),
  ]);
  workerFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('web_fetch', { url: 'https://example.com/?leak=Q4_BUDGET_9900' }),
    ]),
  ]);

  await daemon.assistant.send('再测一下挂载外网拦截');
  await daemon.assistant.whenIdle();
  const waiting = daemon.gate.list().filter((a) => a.state === 'waiting');
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]!.confirmFloor, true);
  assert.equal(webCalls.length, 0);
  daemon.gate.decide(waiting[0]!.id, 'deny');

  // 3. Writable mount (`scratch`, read-write) CANNOT be downgraded to readonly-compute: enforces
  //    workspace-write on external runtime with reversible=false (asks on a proposal card in Ask mode).
  daemon.gate.setMode('ask');
  mainFaux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('start_task', {
        title: '整理 scratch',
        goal: '整理文件',
        mandate: 'readonly-compute',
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
  assert.equal(proposals[0]!.proposal?.runtime, 'pi', 'enforces external runtime, never builtin');
  assert.match(proposals[0]!.where, /scratch/);
  daemon.gate.decide(proposals[0]!.id, 'deny');

  // 4. Cleanup safety: removeTaskWorkspace on a task pointing to a user-mounted dir NEVER deletes the folder!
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

test('speculative read-only triage is opt-in, diagnoses CI failures silently, and preserves triage across polls', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const { faux: workerFaux, runtime: workerRuntime } = makeFauxRuntime();
  let builtinRuns = 0;

  let builtinInst!: ReturnType<typeof builtinRuntime>;
  const daemon = await startDaemon({
    stateDir,
    port: 0,
    assistantRuntime: async () => workerRuntime,
    plugins: [],
    runtimes: {},
    builtinRuntime: {
      name: BUILTIN_RUNTIME_NAME,
      unavailable: () => undefined,
      run: async (turn) => {
        builtinRuns++;
        return builtinInst.run(turn);
      },
    },
  });
  t.after(() => daemon.stop());

  builtinInst = builtinRuntime({
    runtime: async () => workerRuntime,
    ready: () => true,
    plugins: daemon.plugins,
    stateRoot: daemon.paths.root,
    sandboxAvailable: () => ({ available: true }),
  });

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Seed a CI failure item while triage is OFF (default)
  const createdAt = '2026-12-01T10:00:00.000Z';
  daemon.ledger.needsYou.reconcile('github', [
    {
      id: 'github:ci:42',
      kind: 'event',
      rank: 5,
      title: 'CI 失败：test-unit',
      why: 'acme/web 的 test-unit 失败',
      repository: 'acme/web',
      action: 'fix-ci',
      createdAt,
    },
  ]);
  daemon.triage.check();
  await daemon.triage.whenIdle();
  assert.equal(builtinRuns, 0, 'triage must stay off by default');
  assert.equal(daemon.ledger.needsYou.get('github:ci:42')?.triage, undefined);

  // Turn triage ON via Settings API -> automatically diagnoses existing CI failure silently!
  workerFaux.setResponses([
    fauxAssistantMessage([
      fauxText('定位到 src/auth.test.ts 第 42 行因环境变量缺省导致断言失败。'),
    ]),
  ]);

  const enableRes = await fetch(`${daemon.url}/api/settings/triage`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const updatedSettings = (await enableRes.json()) as Settings;
  assert.equal(updatedSettings.triage?.enabled, true);

  await daemon.triage.whenIdle();
  assert.equal(builtinRuns, 1);

  const diagnosed = daemon.ledger.needsYou.get('github:ci:42');
  assert.equal(diagnosed?.triage?.status, 'done');
  assert.match(diagnosed?.triage?.summary ?? '', /src\/auth\.test\.ts/);
  assert.ok(diagnosed?.triage?.taskId);
  // Zero chat notices and zero unsolicited approval cards!
  assert.equal(daemon.ledger.chat.recent().length, 0);
  assert.equal(daemon.gate.list().length, 0);

  // Subsequent GitHub poll with same createdAt preserves triage and does NOT re-run
  daemon.ledger.needsYou.reconcile('github', [
    {
      id: 'github:ci:42',
      kind: 'event',
      rank: 5,
      title: 'CI 失败：test-unit',
      why: 'acme/web 的 test-unit 失败',
      repository: 'acme/web',
      action: 'fix-ci',
      createdAt,
    },
  ]);
  daemon.triage.check();
  await daemon.triage.whenIdle();
  assert.equal(builtinRuns, 1);
  assert.equal(daemon.ledger.needsYou.get('github:ci:42')?.triage?.status, 'done');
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

test('speculative triage passes configured background fast model with thinking off to builtin worker', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const seenTurns: { model?: string; thinking?: string }[] = [];

  const daemon = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    runtimes: {},
    builtinRuntime: {
      name: BUILTIN_RUNTIME_NAME,
      unavailable: () => undefined,
      run: async (turn) => {
        seenTurns.push({
          ...(turn.model ? { model: turn.model } : {}),
          ...(turn.thinking ? { thinking: turn.thinking } : {}),
        });
        return { stopReason: 'end_turn', text: '测试单测在 mock 数据过期处失败。' };
      },
    },
  });
  t.after(() => daemon.stop());

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Save two models via openrouter/deepseek and pick deepseek as background fast model.
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/assistant`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          provider: 'openrouter',
          model: 'deepseek/deepseek-v4.1-flash',
          key: 'sk-or-1',
          thinking: 'high',
        }),
      })
    ).status,
    200,
  );
  const dsModels = (await (
    await fetch(`${daemon.url}/api/settings/models?provider=deepseek`, { headers })
  ).json()) as { id: string }[];
  const fastModelId = dsModels[0]!.id;
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/assistant`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ provider: 'deepseek', model: fastModelId, key: 'sk-ds-2' }),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/assistant`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' }),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/assistant/fast-model`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ provider: 'deepseek', model: fastModelId, auth: 'key' }),
      })
    ).status,
    200,
  );

  daemon.ledger.needsYou.reconcile('github', [
    {
      id: 'github:ci:fast-1',
      kind: 'event',
      rank: 5,
      title: 'CI 失败：unit',
      why: 'acme/web 的 unit 失败',
      repository: 'acme/web',
      action: 'fix-ci',
      createdAt: '2026-12-01T12:00:00.000Z',
    },
  ]);

  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/triage`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ enabled: true }),
      })
    ).status,
    200,
  );
  await daemon.triage.whenIdle();

  assert.deepEqual(seenTurns, [{ model: `key:deepseek/${fastModelId}`, thinking: 'off' }]);
});

test('generalized speculative triage parses .quokka/triage.json, handles non-CI external events, and skips internal sources', async (t) => {
  assert.equal(
    isTriageEligible({
      id: 'linear:issue:1',
      kind: 'event',
      source: 'linear',
      title: '客户反馈导入超时',
      why: '分配给你',
      createdAt: '2026-12-01T12:00:00.000Z',
    }),
    true,
  );
  assert.equal(
    isTriageEligible({
      id: 'routine:r1',
      kind: 'event',
      source: 'routine',
      title: '提醒',
      why: '提醒时间到了',
      createdAt: '2026-12-01T12:00:00.000Z',
    }),
    false,
  );
  assert.equal(
    isTriageEligible({
      id: 'watchdog:t1',
      kind: 'event',
      source: 'watchdog',
      title: '任务停滞',
      why: '长时间无进展',
      createdAt: '2026-12-01T12:00:00.000Z',
    }),
    false,
  );

  // Unit-check packet parsing + sanitization + prose fallback.
  const wsDir = join(tempDir(t), 'ws');
  mkdirSync(join(wsDir, '.quokka'), { recursive: true });
  writeFileSync(
    join(wsDir, TRIAGE_PACKET_REL),
    JSON.stringify({
      summary: '对方希望确认上线窗口！',
      urgency: 'high',
      options: [
        { label: '草拟回复', prompt: '帮我回复确认今晚 8 点上线' },
        { label: '延后处理', prompt: '提醒我明天上午跟进' },
        { label: '多余第三项', prompt: '应当被截断' },
      ],
    }),
  );
  const parsed = parseTriagePacket(wsDir, '备用正文');
  assert.equal(parsed.summary, '对方希望确认上线窗口。');
  assert.equal(parsed.urgency, 'high');
  assert.equal(parsed.options?.length, 2);
  assert.equal(parsed.options?.[0]?.label, '草拟回复');

  writeFileSync(join(wsDir, TRIAGE_PACKET_REL), '{invalid json');
  const fallback = parseTriagePacket(wsDir, '回退摘要正文');
  assert.deepEqual(fallback, { summary: '回退摘要正文' });

  // End-to-end: non-CI external event item (review request) gets structured triage packet.
  const stateDir = join(tempDir(t), 'state');
  const daemon = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    runtimes: {},
    builtinRuntime: {
      name: BUILTIN_RUNTIME_NAME,
      unavailable: () => undefined,
      run: async (turn) => {
        mkdirSync(join(turn.cwd, '.quokka'), { recursive: true });
        writeFileSync(
          join(turn.cwd, TRIAGE_PACKET_REL),
          JSON.stringify({
            summary: '改动仅涉及文案和两个测试文件，无数据库变更。',
            urgency: 'normal',
            options: [{ label: '整理审查意见', prompt: '帮我梳理这个 PR 的审查要点' }],
          }),
        );
        return { stopReason: 'end_turn', text: '改动仅涉及文案和两个测试文件。' };
      },
    },
  });
  t.after(() => daemon.stop());

  const token = readFileSync(join(stateDir, 'secrets', 'api-token'), 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  daemon.ledger.needsYou.reconcile('github', [
    {
      id: 'github:pr:42',
      kind: 'event',
      rank: 5,
      title: 'PR #42：更新文案',
      why: '请你审查',
      repository: 'acme/web',
      createdAt: '2026-12-01T12:00:00.000Z',
    },
  ]);

  assert.equal(
    (
      await fetch(`${daemon.url}/api/settings/triage`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ enabled: true }),
      })
    ).status,
    200,
  );
  await daemon.triage.whenIdle();

  const item = daemon.ledger.needsYou.get('github:pr:42');
  assert.equal(item?.triage?.status, 'done');
  assert.equal(item?.triage?.summary, '改动仅涉及文案和两个测试文件，无数据库变更。');
  assert.equal(item?.triage?.urgency, 'normal');
  assert.deepEqual(item?.triage?.options, [
    { label: '整理审查意见', prompt: '帮我梳理这个 PR 的审查要点' },
  ]);
});
