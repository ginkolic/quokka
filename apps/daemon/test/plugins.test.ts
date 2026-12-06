import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { definePlugin, type PluginContext } from '@quokka/plugin-sdk';
import type { AuditPage, Settings } from '@quokka/protocol';
import type { Operation } from '../src/approvals/gate.ts';
import { startDaemon, type DaemonOptions } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { statePaths } from '../src/platform/state.ts';
import { tempDir } from './helpers.ts';

async function daemon(t: TestContext, options: Partial<DaemonOptions> = {}, stateDir?: string) {
  const running = await startDaemon({
    createBrief: false,
    stateDir: stateDir ?? join(tempDir(t), 'state'),
    github: { run: async () => '[]', clone: async () => {} },
    ...options,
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
  const settings = async () => (await (await call('/settings')).json()) as Settings;
  return { running, call, settings };
}

const github = (settings: Settings) => settings.plugins.find((p) => p.id === 'github')!;

test('a fresh install has GitHub off, also on its next start; an older install keeps it on', async (t) => {
  const fresh = join(tempDir(t), 'state');
  const first = await daemon(t, {}, fresh);
  const listed = github(await first.settings());
  assert.equal(listed.on, false);
  assert.deepEqual(listed.programs, ['gh']);
  assert.deepEqual(listed.services, ['github.com']);
  assert.ok(listed.effects.includes('public'), 'what it can do is shown before it is turned on');
  assert.deepEqual(
    first.running.plugins
      .tools()
      .map(({ tool }) => tool.name)
      .sort(),
    ['web_fetch', 'web_search'],
  );
  await first.running.stop();
  const again = await daemon(t, {}, fresh);
  assert.equal(github(await again.settings()).on, false);
  await again.running.stop();

  // A ledger from before plugins existed: GitHub was always on there.
  const older = join(tempDir(t), 'state');
  mkdirSync(older, { recursive: true });
  Ledger.open(statePaths(older).ledger).close();
  const upgraded = await daemon(t, {}, older);
  assert.equal(github(await upgraded.settings()).on, true);
  assert.deepEqual(
    upgraded.running.plugins
      .tools()
      .map(({ tool }) => tool.name)
      .sort(),
    [
      'create_github_issue',
      'create_github_pr',
      'fix_ci',
      'list_github_repos',
      'list_github_runs',
      'merge_github_pr',
      'read_github_file',
      'read_github_item',
      'reply_on_github',
      'rerun_github_ci',
      'review_github_pr',
      'search_github_code',
      'search_github_issues',
      'web_fetch',
      'web_search',
    ],
  );
});

const fixCi: Operation = {
  taskId: 'assistant',
  runtime: 'pi',
  actor: 'assistant',
  tool: 'github.fix_ci',
  effect: 'local-write',
  what: '修复 owner/repo 的 CI',
  where: 'owner/repo',
  preview: 'CI failed',
  reversible: true,
  scope: 'github.fix_ci:owner/repo',
};

test('turning GitHub off clears its items and takes back its grants; both are the user’s own change', async (t) => {
  const { running, call, settings } = await daemon(t);
  const on = await call('/settings/plugins/github', 'PUT', { on: true });
  assert.equal(on.status, 200);
  assert.equal(github((await on.json()) as Settings).on, true);
  running.ledger.needsYou.reconcile('github', [
    {
      id: 'github:1',
      kind: 'event',
      rank: 20,
      title: 'CI failed on main',
      why: 'owner/repo 的 CI 有失败',
      createdAt: new Date().toISOString(),
      repository: 'owner/repo',
      action: 'fix-ci',
    },
  ]);
  const asked = running.gate.request(fixCi, { watched: true });
  for (let i = 0; i < 100 && running.gate.list().length === 0; i++)
    await new Promise((resolve) => setImmediate(resolve));
  running.gate.decide(running.gate.list()[0]!.id, 'always');
  assert.equal((await asked).run, true);
  assert.equal((await settings()).grants.length, 1);

  const off = (await (
    await call('/settings/plugins/github', 'PUT', { on: false })
  ).json()) as Settings;
  assert.equal(github(off).on, false);
  assert.deepEqual(off.grants, [], 'its grants are taken back');
  assert.equal(running.ledger.needsYou.get('github:1'), undefined, 'its items leave');
  assert.deepEqual(
    running.plugins.tools().filter(({ plugin }) => plugin === 'github'),
    [],
    'its tools leave',
  );

  const audit = (await (await call('/audit')).json()) as AuditPage;
  assert.deepEqual(
    audit.entries.filter((e) => e.actor === 'user').map((e) => [e.what, e.decidedBy]),
    [
      ['关闭插件 GitHub', 'user'],
      ['打开插件 GitHub', 'user'],
    ],
  );
  assert.equal((await call('/settings/plugins/github', 'PUT', { on: 'yes' })).status, 400);
  assert.equal((await call('/settings/plugins/nope', 'PUT', { on: true })).status, 404);
});

test('a plugin reaches only its own items and the programs it declares, and only while on', async (t) => {
  let ctx: PluginContext | undefined;
  const ran: string[][] = [];
  const probe = definePlugin({
    manifest: {
      id: 'probe',
      name: 'Probe',
      summary: 'For tests',
      programs: ['probe-cli'],
      services: [],
      effects: ['read-only'],
    },
    activate(context) {
      ctx = context;
      return {};
    },
  });
  const { running } = await daemon(t, {
    plugins: [probe],
    pluginsOn: ['probe'],
    runProgram: async (program, args) => {
      ran.push([program, ...args]);
      return 'ok';
    },
  });
  assert.ok(ctx, 'a plugin the user turned on is activated at start');
  assert.equal(await ctx.run('probe-cli', ['status']), 'ok');
  await assert.rejects(ctx.run('git', ['push']), /does not declare git/);
  assert.deepEqual(ran, [['probe-cli', 'status']]);

  const item = {
    id: 'probe:1',
    rank: 10,
    title: 'Something',
    why: 'For tests',
    createdAt: new Date().toISOString(),
  };
  assert.throws(() => ctx!.items.reconcile([{ ...item, id: 'github:9' }]), /not its own/);
  ctx.items.reconcile([item]);
  assert.equal(running.ledger.needsYou.get('probe:1')?.source, 'probe');
  running.ledger.needsYou.reconcile('github', [{ ...item, id: 'github:2', kind: 'event' }]);
  assert.equal(ctx.items.get('github:2'), undefined, 'another plugin’s item is not visible');
  assert.equal(ctx.items.get('probe:1')?.title, 'Something');

  await running.plugins.turn('probe', false);
  assert.equal(running.ledger.needsYou.get('probe:1'), undefined);
  assert.throws(
    () => running.plugins.guard('probe', () => 'ran'),
    /已经关了/,
    'an action approved after its plugin was turned off does not run',
  );
  ctx.items.reconcile([item]);
  assert.equal(
    running.ledger.needsYou.get('probe:1'),
    undefined,
    'a plugin that is off writes nothing',
  );
});
