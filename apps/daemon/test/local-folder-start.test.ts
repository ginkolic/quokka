// How a task starts on the user's own folders: an ordinary folder is worked on in place and never
// taken for a git repository, and a repository git cannot open says why.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { Task } from '@quokka/protocol';
import { startDaemon, type DaemonOptions } from '../src/daemon.ts';
import { cleanWorkspaces } from '../src/tasks/cleanup.ts';
import { toOperation } from '../src/tasks/permissions.ts';
import type { WorkerTurn } from '../src/tasks/worker.ts';
import { mountTempDir, tempDir } from './helpers.ts';

function gitRepo(t: TestContext, name: string): string {
  const dir = join(mountTempDir(t), name);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
    });
  mkdirSync(dir, { recursive: true });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}

function plainFolder(t: TestContext, name: string): string {
  const dir = join(mountTempDir(t), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'todo.md'), '- item\n');
  return dir;
}

async function setup(
  t: TestContext,
  work?: (turn: WorkerTurn) => Promise<void>,
  options: Partial<DaemonOptions> = {},
) {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const cwds: string[] = [];
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    skills: { externalDirs: [] },
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'test-key',
    }),
    runtimes: {
      codex: {
        name: 'codex',
        async run(turn) {
          cwds.push(turn.cwd);
          await work?.(turn);
          return { stopReason: 'end_turn', text: 'Done.' };
        },
      },
    },
    defaultRuntime: 'codex',
    ...options,
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const api = (path: string, body: unknown, method = 'POST') =>
    fetch(`${running.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { running, faux, api, cwds };
}

test('keeping only the ordinary folder on the card works in that folder', async (t) => {
  const { running, faux, api, cwds } = await setup(t);
  const { ledger, gate, assistant, tasks } = running;
  gate.setMode('ask');
  const notes = plainFolder(t, 'notes');
  ledger.mounts.add('app', gitRepo(t, 'app'), 'git-worktree');
  ledger.mounts.add('notes', notes, 'read-write');
  ledger.projects.save({
    name: 'Mixed',
    repositories: [
      { source: 'local', ref: 'app', readonly: false },
      { source: 'local', ref: 'notes', readonly: false },
    ],
  });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall('start_task', { title: 'Tidy', goal: 'Tidy the notes.', project: 'Mixed' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('Proposed.')]),
  ]);
  await api('/assistant/messages', { text: 'Tidy the notes' });
  for (let i = 0; i < 400 && assistant.view().replying; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const card = gate.list().find((c) => c.proposal?.title === 'Tidy');
  assert.ok(card);
  const decided = await api(`/approvals/${card.id}/decision`, {
    answer: 'once',
    repositories: [{ name: 'notes', access: 'write' }],
  });
  assert.equal(decided.status, 200);
  const started = ledger.tasks.list().find((task) => task.title === 'Tidy');
  assert.ok(started);
  const done = (await tasks.settled(started.id))!;
  assert.equal(done.error, undefined);
  assert.equal(done.project, 'Mixed');
  assert.deepEqual(
    cwds.map((cwd) => realpathSync(cwd)),
    [realpathSync(notes)],
  );
});

test('a task started directly on an ordinary folder by its alias works in that folder', async (t) => {
  const { running, api, cwds } = await setup(t);
  const notes = plainFolder(t, 'notes');
  running.ledger.mounts.add('notes', notes, 'read-write');
  const res = await api('/tasks', { title: 'Tidy', goal: 'Tidy the notes.', repository: 'notes' });
  assert.ok(res.ok);
  const done = (await running.tasks.settled(((await res.json()) as Task).id))!;
  assert.equal(done.error, undefined);
  assert.deepEqual(
    cwds.map((cwd) => realpathSync(cwd)),
    [realpathSync(notes)],
  );
});

/**
 * Run `work` while git says every repository belongs to another user, as on an external disk. The
 * computer's own git settings are left out: some (GitHub's runners) trust every folder.
 */
async function asOtherOwner<T>(t: TestContext, work: () => Promise<T>): Promise<T> {
  const noConfig = join(tempDir(t), 'gitconfig');
  writeFileSync(noConfig, '');
  const env = {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: noConfig,
  };
  const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  try {
    return await work();
  } finally {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

/** A worktree or submodule copied from elsewhere: `.git` names a directory that is not there. */
function copiedWorktree(t: TestContext): string {
  const dir = plainFolder(t, 'copied');
  writeFileSync(join(dir, '.git'), 'gitdir: /nowhere/quokka-test\n');
  return dir;
}

test('a repository git cannot open is refused with the reason, never added as an ordinary folder', async (t) => {
  const { running, api } = await setup(t);
  const add = async (path: string) => {
    const res = await api('/settings/projects', {
      name: 'P',
      repositories: [{ source: 'local', path }],
    });
    return { ok: res.ok, text: await res.text() };
  };
  const repo = gitRepo(t, 'app');
  const other = await asOtherOwner(t, () => add(repo));
  assert.equal(other.ok, false);
  assert.match(other.text, /另一个用户.*safe\.directory/);

  const path = process.env['PATH'];
  process.env['PATH'] = tempDir(t);
  const missing = await add(repo).finally(() => (process.env['PATH'] = path));
  assert.equal(missing.ok, false);
  assert.match(missing.text, /没有找到 git/);

  const copied = await add(copiedWorktree(t));
  assert.equal(copied.ok, false);
  // In git's own words, which differ between versions.
  assert.match(copied.text, /git 打不开.*fatal: .*(quokka-test|copied)/);
  assert.deepEqual(running.ledger.mounts.list(), []);

  // Once git can open it, it is added as the repository it is.
  assert.ok((await add(repo)).ok);
  const mount = running.ledger.mounts.list()[0]!;
  assert.equal(mount.mode, 'git-worktree');

  // Changing a project does not check the folders it already has again.
  const project = running.ledger.projects.byName('P')!;
  const repositories = [{ source: 'local', ref: mount.alias, path: mount.path }];
  const renamed = await asOtherOwner(t, () =>
    api(`/settings/projects/${project.id}`, { name: 'Renamed', repositories }, 'PUT'),
  );
  assert.ok(renamed.ok);
  assert.equal(running.ledger.projects.get(project.id)!.name, 'Renamed');
});

test('a folder set to be changed in place is linked even when it holds a .git git cannot open', async (t) => {
  const { running, api } = await setup(t);
  const { ledger } = running;
  // As versions before this one kept such a folder.
  const copied = copiedWorktree(t);
  ledger.mounts.add('app', gitRepo(t, 'app'), 'git-worktree');
  ledger.mounts.add('copied', copied, 'read-write');
  ledger.projects.save({
    name: 'Mixed',
    repositories: [
      { source: 'local', ref: 'app', readonly: false },
      { source: 'local', ref: 'copied', readonly: false },
    ],
  });
  const res = await api('/tasks', { title: 'Look', goal: 'Look around.', project: 'Mixed' });
  assert.ok(res.ok);
  const done = (await running.tasks.settled(((await res.json()) as Task).id))!;
  assert.equal(done.error, undefined);
  assert.equal(realpathSync(join(done.workspace!, 'copied')), realpathSync(copied));

  // The user's own folder never holds back the cleanup, and is never deleted by it.
  const cleaned = await cleanWorkspaces(running.ledger, {
    now: Date.now() + 30 * 24 * 60 * 60_000,
    keepMs: 1000,
    workspacesRoot: join(running.paths.root, 'workspaces'),
  });
  assert.ok(cleaned.removed.includes(done.id));
  assert.ok(existsSync(join(copied, 'todo.md')));
});

test('a repository git cannot open says why instead of "not a git repository"', async (t) => {
  const { running } = await setup(t);
  const start = async (repository: string) => {
    const task = running.tasks.start({ title: 'Fix', goal: 'Fix it.', repository });
    return (await running.tasks.settled(task.id))!.error!;
  };
  const repo = gitRepo(t, 'app');
  const error = await asOtherOwner(t, () => start(repo));
  assert.match(error, /另一个用户/);
  assert.doesNotMatch(error, /不是 git 仓库/);
  rmSync(repo, { recursive: true });
  assert.match(await start(repo), /不存在/);
  assert.match(await start(plainFolder(t, 'plain')), /不是 git 仓库/);
});

async function until<T>(find: () => T | undefined): Promise<T> {
  for (let i = 0; i < 800; i++) {
    const found = find();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

test('a card about work in a folder changed in place never says it can be undone', async (t) => {
  // The worker asks before it edits each of these, as an external CLI does in its own ask mode.
  let edits: string[] = [];
  const { running, faux, api } = await setup(t, async (turn) => {
    for (const file of edits) {
      const { taskId, runtime, actor, ...action } = toOperation(
        {
          sessionId: '',
          options: [],
          toolCall: {
            toolCallId: file,
            title: file,
            kind: 'edit',
            locations: [{ path: join(turn.cwd, file) }],
          },
        },
        { taskId: turn.taskId, runtime: 'codex', workspace: turn.cwd },
      );
      (await turn.ask({ ...action, nativeApproval: true }))?.settle('done');
    }
  });
  const { ledger, gate, tasks, assistant } = running;
  gate.setMode('ask');
  ledger.mounts.add('app', gitRepo(t, 'app'), 'git-worktree');
  ledger.mounts.add('notes', plainFolder(t, 'notes'), 'read-write');
  ledger.projects.save({
    name: 'Mixed',
    repositories: [
      { source: 'local', ref: 'app', readonly: false },
      { source: 'local', ref: 'notes', readonly: false },
    ],
  });

  /** Run a task to its end and return what each edit's card said about undoing it. */
  const run = async (where: object, files: string[]) => {
    edits = files;
    const res = await api('/tasks', { title: 'Tidy', goal: 'Tidy up.', ...where });
    assert.ok(res.ok);
    const { id } = (await res.json()) as Task;
    const said: boolean[] = [];
    for (const _ of files) {
      const card = await until(() => gate.list().find((c) => c.taskId === id));
      said.push(card.reversible);
      gate.decide(card.id, 'once');
    }
    edits = [];
    assert.equal((await tasks.settled(id))!.error, undefined);
    return { id, said };
  };

  const inPlace = await run({ repository: 'notes' }, ['todo.md']);
  assert.deepEqual(inPlace.said, [false], 'the folder itself');
  const copy = await run({ repository: 'app' }, ['README.md', '../elsewhere.md']);
  assert.deepEqual(copy.said, [true, false], 'a git copy, then a file outside it');
  const standalone = await run({}, ['report.md']);
  assert.deepEqual(standalone.said, [true], 'a workspace of its own');
  const mixed = await run({ project: 'Mixed' }, ['app/README.md', 'notes/todo.md']);
  assert.deepEqual(mixed.said, [true, false], 'each folder of a project speaks for itself');

  // Telling the task what to do next works in the same place.
  const followUp = async (id: string) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('instruct_task', { id, instruction: 'Sort it.' })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage([fauxText('Asked.')]),
    ]);
    await api('/assistant/messages', { text: 'Sort it too' });
    const card = await until(() => gate.list().find((c) => c.preview.includes('Sort it.')));
    gate.decide(card.id, 'deny');
    await until(() => (assistant.view().replying ? undefined : true));
    return card.reversible;
  };
  assert.equal(await followUp(inPlace.id), false);
  assert.equal(await followUp(copy.id), true);
  assert.equal(await followUp(standalone.id), true);
  assert.equal(await followUp(mixed.id), false, 'one of its folders is changed in place');
});

test('the next step raised for a folder changed in place never says it can be undone', async (t) => {
  const { running, api } = await setup(t, undefined, {
    judgeClosure: async () => ({
      verdict: 'needs_decision',
      nextActions: [
        {
          id: 'draft',
          label: '写草稿',
          summary: '在这个任务里写一份草稿',
          executor: 'worker',
          crossesBoundary: false,
          instruction: '写一份草稿',
          primary: true,
        },
      ],
    }),
  });
  const { ledger, gate } = running;
  ledger.mounts.add('app', gitRepo(t, 'app'), 'git-worktree');
  ledger.mounts.add('notes', plainFolder(t, 'notes'), 'read-write');
  const said = async (repository: string) => {
    const res = await api('/tasks', { title: '整理', goal: '整理完之后写一份草稿', repository });
    const { id } = (await res.json()) as Task;
    const card = await until(() =>
      gate.list().find((c) => c.taskId === id && c.what.includes('写草稿')),
    );
    return card.reversible;
  };
  assert.equal(await said('notes'), false);
  assert.equal(await said('app'), true);
});
