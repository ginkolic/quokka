// #204: a standing grant and a preference in the user's memory can disagree. Settings shows the
// memory sentence that names the program a grant runs; the gate's decisions do not change.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  commandProgram,
  memoryNoteFor,
  sentenceNaming,
  withMemoryNotes,
} from '../src/approvals/grant-memory.ts';
import { tempDir } from './helpers.ts';
import { Ledger } from '../src/platform/ledger.ts';

test('the program a command runs', () => {
  assert.equal(commandProgram('npx.cmd -y modern-web-guidance@latest retrieve x'), 'npx');
  assert.equal(commandProgram(String.raw`"C:\Program Files\nodejs\npx.cmd" -y x`), 'npx');
  assert.equal(commandProgram('powershell -NoProfile -Command "pnpm test"'), 'pnpm');
  assert.equal(commandProgram('cmd /c git status'), 'git');
  assert.equal(commandProgram('cd src && ls'), undefined);
  assert.equal(commandProgram(''), undefined);
});

test('a memory sentence naming the program as a word', () => {
  const profile = '- 偏好中文回复\n- 不喜 npx 拉外部包查资料\n- 用 pnpm 管理依赖';
  assert.equal(sentenceNaming('npx', profile), '不喜 npx 拉外部包查资料');
  assert.equal(sentenceNaming('pnpm', profile), '用 pnpm 管理依赖');
  assert.equal(sentenceNaming('np', profile), undefined, 'part of a word does not count');
  assert.equal(sentenceNaming('git', 'Likes GitHub Actions.'), undefined);
});

test('the note for a command, from the first profile node that names it', () => {
  const memory = [
    { uri: 'user/profile', abstract: '中文回复，偏好简洁', overview: '不喜 npx 拉外部包查资料。' },
  ];
  assert.deepEqual(memoryNoteFor('npx.cmd -y modern-web-guidance@latest', memory), {
    program: 'npx',
    text: '不喜 npx 拉外部包查资料',
    uri: 'user/profile',
  });
  assert.equal(memoryNoteFor('git push origin main', memory), undefined);
});

test('grants listed for Settings carry the note when the profile names their program', async (t) => {
  const { startDaemon } = await import('../src/daemon.ts');
  const state = join(tempDir(t), 'state');
  const ledger = Ledger.open(join(state, 'ledger.sqlite'));
  const task = ledger.tasks.create({ title: 'x', goal: 'y', runtime: 'agy', repository: '/r' });
  const now = Date.now();
  const insert = ledger.db.prepare(
    `INSERT INTO approval (id, task_id, runtime, actor, tool, effect, what, target, preview, why,
       reversible, confirm_floor, scope, state, answer, decided_by, created_at, decided_at)
     VALUES (?, ?, 'agy', 'worker:agy', ?, 'external-write', ?, 'ws', ?, 'why', 0, 0, ?,
       'approved', 'always', 'user', ?, ?)`,
  );
  insert.run(
    'a1',
    task.id,
    'acp.execute',
    '运行 npx',
    'npx.cmd -y x',
    'acp.execute:npx.cmd -y x',
    now,
    now,
  );
  insert.run(
    'a2',
    task.id,
    'acp.execute',
    '运行 git',
    'git status',
    'acp.execute:git status',
    now,
    now,
  );
  const grant = ledger.db.prepare(
    'INSERT INTO approval_grant (approval_id, scope, created_at) VALUES (?, ?, ?)',
  );
  grant.run('a1', 'acp.execute:npx.cmd -y x', now);
  grant.run('a2', 'acp.execute:git status', now);
  ledger.memory.upsert({
    uri: 'user/profile',
    abstract: '偏好',
    overview: '不喜 npx 拉外部包查资料',
    status: 'active',
    origin: 'explicit',
  });
  ledger.close();
  const running = await startDaemon({ stateDir: state });
  t.after(() => running.stop());
  const grants = withMemoryNotes(running.ledger, running.gate.grants());
  const npx = grants.find((g) => g.what === '运行 npx')!;
  const git = grants.find((g) => g.what === '运行 git')!;
  assert.deepEqual(npx.memoryNote, {
    program: 'npx',
    text: '不喜 npx 拉外部包查资料',
    uri: 'user/profile',
  });
  assert.equal(git.memoryNote, undefined);
});
