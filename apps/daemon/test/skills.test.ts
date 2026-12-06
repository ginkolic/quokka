import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { parseSkillMarkdown, SkillRegistry } from '../src/skills/store.ts';
import type { WorkerRuntime, WorkerTurn } from '../src/tasks/worker.ts';
import { listWorkspaceFiles } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
    },
  ).trim();
}

test('SkillRegistry parses agentskills.io frontmatter, isolates external skills opt-in, and guards scripts/paths', (t) => {
  const root = tempDir(t);
  const ledger = Ledger.open(join(root, 'ledger.sqlite'));
  t.after(() => ledger.close());

  const externalDir = join(root, 'external-skills');
  mkdirSync(join(externalDir, 'orca-like', 'references'), { recursive: true });
  mkdirSync(join(externalDir, 'orca-like', 'scripts'), { recursive: true });
  writeFileSync(
    join(externalDir, 'orca-like', 'SKILL.md'),
    [
      '---',
      'name: orca-like',
      'description: >-',
      '  Coordinate worktrees and run',
      '  helper checks across agents.',
      '---',
      '',
      '# Orca Like',
      '',
      'Follow the steps carefully.',
    ].join('\n'),
  );
  writeFileSync(join(externalDir, 'orca-like', 'references', 'guide.md'), '# Guide\nUse JSON.');
  writeFileSync(join(externalDir, 'orca-like', 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n');

  const parsed = parseSkillMarkdown(
    readFileSync(join(externalDir, 'orca-like', 'SKILL.md'), 'utf8'),
    'fallback',
  );
  assert.equal(parsed.name, 'orca-like');
  assert.equal(parsed.description, 'Coordinate worktrees and run helper checks across agents.');
  assert.match(parsed.content, /# Orca Like/);

  const registry = new SkillRegistry({
    ledger,
    managedDir: join(root, 'managed-skills'),
    externalDirs: [externalDir],
  });

  // External host skills start disabled by default and stay out of the assistant prompt.
  const initial = registry.list();
  assert.equal(initial.length, 1);
  assert.equal(initial[0]!.id, 'orca-like');
  assert.equal(initial[0]!.origin, 'external');
  assert.equal(initial[0]!.enabled, false);
  assert.equal(initial[0]!.hasScripts, true);
  assert.deepEqual(initial[0]!.scriptFiles, ['scripts/check.sh']);
  assert.equal(registry.formatForAssistantPrompt(), '');

  // Enabling external skill exposes it in prompt index with worker-only scripts marker.
  registry.setEnabled('orca-like', true);
  const prompt = registry.formatForAssistantPrompt();
  assert.match(prompt, /orca-like/);
  assert.match(prompt, /worker sandbox only/);

  // External skills cannot be deleted by Quokka.
  assert.throws(() => registry.remove('orca-like'), /只读技能/);

  // Path traversal is blocked on readFile and install.
  assert.throws(() => registry.readFile('orca-like', '../secret.txt'), /文件路径不合法/);
  assert.equal(registry.readFile('orca-like', 'references/guide.md').content, '# Guide\nUse JSON.');

  // Installing with scripts rejected when allowScripts is false.
  assert.throws(
    () =>
      registry.install(
        {
          id: 'bad-script',
          description: 'Tries to ship a script',
          content: 'Run the script.',
          files: { 'scripts/evil.py': 'print(1)' },
        },
        { allowScripts: false },
      ),
    /不能包含可执行脚本/,
  );

  // Managed skill with same slug as external gets primary slug; external falls back to ext_<slug>.
  const managed = registry.install({
    id: 'orca-like',
    name: 'Managed Orca',
    description: 'Pure declarative instructions.',
    content: 'Use structured checklists.',
    sourceUrl: 'https://example.com/skills/orca-like/SKILL.md',
    files: { 'references/checklist.md': '- Step 1\n' },
    installedBy: 'assistant',
  });
  assert.equal(managed.origin, 'managed');
  assert.equal(managed.enabled, true);
  assert.equal(managed.hasScripts, false);
  const afterCollision = registry.list();
  assert.equal(afterCollision.length, 2);
  assert.ok(afterCollision.some((s) => s.id === 'orca-like' && s.origin === 'managed'));
  assert.ok(afterCollision.some((s) => s.id === 'ext_orca-like' && s.origin === 'external'));

  // Removing managed skill works cleanly.
  registry.remove('orca-like');
  assert.equal(registry.list().length, 1);
});

test('assistant proposes declarative skills on confirm-floor cards, reads skills, stages them for workers, and /api/skills manages lifecycle', async (t) => {
  const base = tempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');

  const externalDir = join(base, 'host-agents-skills');
  mkdirSync(join(externalDir, 'host-helper'), { recursive: true });
  writeFileSync(
    join(externalDir, 'host-helper', 'SKILL.md'),
    '---\nname: host-helper\ndescription: Host external skill\n---\n\nAlways check logs.\n',
  );

  let workerSeenPrompt = '';
  let workerSeenCwd = '';
  const fakeRuntime: WorkerRuntime = {
    name: 'fake',
    run: async (turn: WorkerTurn) => {
      workerSeenPrompt = turn.prompt;
      workerSeenCwd = turn.cwd;
      return {
        stopReason: 'end_turn' as const,
        text: 'Done with skills.',
      };
    },
  };

  const faux = fauxProvider({ provider: 'faux-skills' });
  const models = createModels();
  models.setProvider(faux.provider);

  const daemon = await startDaemon({
    stateDir: join(base, 'state'),
    createBrief: false,
    runtimes: { fake: fakeRuntime },
    defaultRuntime: 'fake',
    skills: { externalDirs: [externalDir] },
    gate: { fullAccess: () => ({ available: true }) },
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'k',
    }),
  });
  t.after(() => daemon.stop());

  // Even in Full access mode, propose_install_skill MUST stay on the confirm floor.
  daemon.gate.setMode('full');

  const token = readFileSync(daemon.paths.apiToken, 'utf8').trim();
  const api = (path: string, init?: RequestInit) =>
    fetch(`${daemon.url}/api${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });

  // 1. Assistant proposes installing a skill with a script -> rejected immediately (no card raised).
  let scriptRejectOutput = '';
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('propose_install_skill', {
          id: 'script-attempt',
          description: 'Contains script',
          content: 'Run script.',
          references: [{ path: 'scripts/run.sh', content: 'echo hi' }],
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    (ctx) => {
      scriptRejectOutput = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxText('含脚本的技能需要你自己在设置里安装。')]);
    },
  ]);
  await daemon.assistant.send('装一个带脚本的技能');
  await daemon.assistant.whenIdle();
  assert.match(scriptRejectOutput, /不能包含可执行脚本/);
  assert.equal(daemon.gate.list().length, 0);

  // 2. Assistant proposes a pure declarative skill -> raises confirm-floor card even in Full access.
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('propose_install_skill', {
          id: 'release-check',
          name: 'Release Check',
          description: 'Verify changelog and semver before tagging a release.',
          content: '# Release Check\n\n1. Inspect git log.\n2. Confirm version bump.',
          sourceUrl: 'https://skills.example/release-check/SKILL.md',
          references: [{ path: 'references/rules.md', content: 'Never skip tests.' }],
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已提交技能安装确认卡片，等你批准。')]),
  ]);
  await daemon.assistant.send('帮我装 release-check 技能');
  await daemon.assistant.whenIdle();

  const cards = daemon.gate.list();
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.confirmFloor, true);
  assert.equal(cards[0]!.what, '安装技能「Release Check」');
  assert.match(cards[0]!.preview, /Inspect git log/);
  assert.match(cards[0]!.preview, /references\/rules\.md/);

  // Approve card -> skill is installed, enabled, and notice is appended.
  daemon.gate.decide(cards[0]!.id, 'once');
  for (let i = 0; i < 100 && daemon.skills.get('release-check') === undefined; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const installed = daemon.skills.get('release-check');
  assert.ok(installed);
  assert.equal(installed.enabled, true);
  assert.equal(installed.installedBy, 'assistant');
  assert.ok(
    daemon.assistant.view().messages.some((m) => m.text.includes('已安装技能「Release Check」')),
  );

  // 3. Next assistant turn receives Enabled skills index in systemPrompt and can read_skill without leaking host paths.
  let seenSystemPrompt = '';
  let readSkillResult = '';
  faux.setResponses([
    (ctx) => {
      const sys = ctx.messages.find((m) => m.role === 'system');
      seenSystemPrompt = typeof sys?.content === 'string' ? sys.content : '';
      return fauxAssistantMessage(
        [
          fauxToolCall('list_skills', {}),
          fauxToolCall('read_skill', { id: 'release-check' }),
          fauxToolCall('read_skill', { id: 'release-check', file: 'references/rules.md' }),
        ],
        { stopReason: 'toolUse' },
      );
    },
    (ctx) => {
      readSkillResult = JSON.stringify(ctx.messages.slice(-3));
      return fauxAssistantMessage([fauxText('我已读取发布检查技能。')]);
    },
  ]);
  await daemon.assistant.send('按 release-check 技能检查一下');
  await daemon.assistant.whenIdle();
  assert.match(seenSystemPrompt, /Enabled skills/);
  assert.match(seenSystemPrompt, /release-check: Verify changelog/);
  assert.doesNotMatch(seenSystemPrompt, /host-helper/); // external still disabled
  assert.match(readSkillResult, /Never skip tests/);
  assert.doesNotMatch(readSkillResult, new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 4. User installs a skill WITH helper script via /api/skills and enables external skill via PATCH.
  const postRes = await api('/skills', {
    method: 'POST',
    body: JSON.stringify({
      id: 'lint-helper',
      name: 'Lint Helper',
      description: 'Runs custom lint script inside worker sandbox.',
      content: 'Run .quokka/skills/lint-helper/scripts/lint.sh',
      files: { 'scripts/lint.sh': '#!/bin/sh\necho lint\n' },
    }),
  });
  assert.equal(postRes.status, 201);
  const posted = (await postRes.json()) as { id: string; hasScripts: boolean };
  assert.equal(posted.id, 'lint-helper');
  assert.equal(posted.hasScripts, true);

  const enableExt = await api('/skills/host-helper', {
    method: 'PATCH',
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableExt.status, 200);

  // 5. Starting a task stages all 3 enabled skills under <workspace>/.quokka/skills/ (git-excluded).
  const started = daemon.tasks.start({
    title: 'Run release check',
    goal: 'Check repo release readiness',
    repository: repo,
    runtime: 'fake',
  });
  for (let i = 0; i < 200; i++) {
    const cur = daemon.ledger.tasks.get(started.id);
    if (cur && cur.status === 'done') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(daemon.ledger.tasks.get(started.id)?.status, 'done');
  assert.match(workerSeenPrompt, /<quokka-skills>/);
  assert.match(workerSeenPrompt, /release-check \(\.quokka\/skills\/release-check\/SKILL\.md\)/);
  assert.match(workerSeenPrompt, /lint-helper \(\.quokka\/skills\/lint-helper\/SKILL\.md\)/);
  assert.match(workerSeenPrompt, /host-helper \(\.quokka\/skills\/host-helper\/SKILL\.md\)/);
  assert.ok(existsSync(join(workerSeenCwd, '.quokka', 'skills', 'release-check', 'SKILL.md')));
  assert.ok(
    existsSync(join(workerSeenCwd, '.quokka', 'skills', 'release-check', 'references', 'rules.md')),
  );
  assert.ok(
    existsSync(join(workerSeenCwd, '.quokka', 'skills', 'lint-helper', 'scripts', 'lint.sh')),
  );
  assert.ok(existsSync(join(workerSeenCwd, '.quokka', 'skills', 'host-helper', 'SKILL.md')));

  // Staged skills must NOT pollute git status or listWorkspaceFiles.
  assert.equal(git(workerSeenCwd, 'status', '--short'), '');
  assert.ok(!listWorkspaceFiles(workerSeenCwd).some((f) => f.path.includes('.quokka')));

  // 6. Deleting external skill via API fails (400); deleting managed skill succeeds (204).
  const delExt = await api('/skills/host-helper', { method: 'DELETE' });
  assert.equal(delExt.status, 400);
  const delManaged = await api('/skills/lint-helper', { method: 'DELETE' });
  assert.equal(delManaged.status, 204);
  assert.equal((await api('/skills/lint-helper')).status, 404);
});
