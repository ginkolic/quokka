// Git config handed down through the environment by whatever started Quokka: an incomplete set
// must not stop git from running.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startDaemon } from '../src/daemon.ts';
import { repairGitConfigEnvironment } from '../src/platform/process.ts';
import { git } from '../src/tasks/workspace.ts';
import { mountTempDir, tempDir } from './helpers.ts';

const repaired = (env: NodeJS.ProcessEnv) => {
  repairGitConfigEnvironment(env);
  return env;
};

/** Set the git config of this process's environment for one test. */
function gitConfigEnv(t: TestContext, env: Record<string, string>) {
  const clear = () => {
    for (const name of Object.keys(process.env))
      if (/^GIT_CONFIG_(COUNT|(KEY|VALUE)_\d+)$/i.test(name)) delete process.env[name];
  };
  const before = Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_/i.test(name));
  clear();
  Object.assign(process.env, env);
  t.after(() => {
    clear();
    Object.assign(process.env, Object.fromEntries(before));
  });
}

test('complete git config in the environment is left as it is', () => {
  for (const env of [
    {},
    { GIT_CONFIG_COUNT: '0' },
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' },
    // Without a count git does not read it.
    { GIT_CONFIG_KEY_0: 'credential.helper' },
  ])
    assert.deepEqual(repaired({ ...env }), env);
});

test('only the incomplete entries are taken out, and the rest are numbered again', () => {
  assert.deepEqual(repaired({ PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b' }), {
    PATH: '/bin',
  });
  assert.deepEqual(repaired({ GIT_CONFIG_COUNT: 'many', GIT_CONFIG_VALUE_0: 'x' }), {});
  assert.deepEqual(
    repaired({
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'one',
      GIT_CONFIG_VALUE_2: 'no key',
      GIT_CONFIG_KEY_3: 'user.email',
      GIT_CONFIG_VALUE_3: 'three',
    }),
    {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'one',
      GIT_CONFIG_KEY_1: 'user.email',
      GIT_CONFIG_VALUE_1: 'three',
    },
  );
});

test('a repository is added and a task starts when GIT_CONFIG_VALUE_0 is missing', async (t) => {
  const repo = join(mountTempDir(t), 'app');
  mkdirSync(repo);
  const run = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: repo,
    });
  run('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# app\n');
  run('add', '.');
  run('commit', '-qm', 'init');

  gitConfigEnv(t, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_KEY_1: 'quokka.kept',
    GIT_CONFIG_VALUE_1: 'yes',
  });
  await assert.rejects(git(repo, ['status']), /GIT_CONFIG_VALUE_0/, 'git refuses to run as it is');

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    skills: { externalDirs: [] },
    runtimes: {
      fake: {
        name: 'fake',
        async run() {
          return { stopReason: 'end_turn', text: 'Done.' };
        },
      },
    },
  });
  t.after(() => running.stop());
  const res = await fetch(`${running.url}/api/settings/projects`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${readFileSync(running.paths.apiToken, 'utf8').trim()}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'App', repositories: [{ source: 'local', path: repo }] }),
  });
  assert.ok(res.ok, await res.text());
  const mount = running.ledger.mounts.list()[0]!;
  assert.equal(mount.mode, 'git-worktree');
  const task = running.tasks.start({
    title: 'Look',
    goal: 'Look around.',
    repository: mount.path,
    runtime: 'fake',
  });
  assert.equal((await running.tasks.settled(task.id))!.error, undefined);
  assert.equal(await git(repo, ['config', '--get', 'quokka.kept']), 'yes');
});

test('git still runs with an empty value, which is complete', async (t) => {
  gitConfigEnv(t, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
  });
  repairGitConfigEnvironment();
  assert.match(await git(tempDir(t), ['version']), /^git version/);
  await git(tempDir(t), ['config', '--list']);
});
