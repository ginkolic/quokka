import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { startDaemon } from '../src/daemon.ts';
import { backupToFile } from '../src/platform/backup.ts';
import { Ledger, LEDGER_SCHEMA, sqlite, type AuditEntry } from '../src/platform/ledger.ts';
import { restoreBackup } from '../src/platform/restore.ts';
import { statePaths, STATE_LAYOUT } from '../src/platform/state.ts';
import { tempDir } from './helpers.ts';

const push: AuditEntry = {
  taskId: 'task-1',
  actor: 'worker:claude-code',
  tool: 'git',
  effect: 'external-write',
  what: 'Push branch fix-ci to origin',
  target: 'github.com/owner/repo',
  decision: 'approved',
  decidedBy: 'user',
};

function open(t: Parameters<typeof tempDir>[0]) {
  const path = join(tempDir(t), 'ledger.sqlite');
  const ledger = Ledger.open(path);
  // Closed before the temp directory is removed: Windows cannot remove an open database.
  t.after(() => ledger.close());
  return { path, ledger };
}

test('the schema is created once, and a ledger from a newer version refuses to open', (t) => {
  const { path, ledger } = open(t);
  const version = () =>
    (ledger.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  assert.equal(version(), LEDGER_SCHEMA);
  ledger.close();
  Ledger.open(path).close();
  const raw = new (sqlite().DatabaseSync)(path);
  raw.exec(`PRAGMA user_version = ${LEDGER_SCHEMA + 1}`);
  raw.close();
  assert.throws(() => Ledger.open(path), /来自更新版本的 Quokka/);
});

test('nested transactions join the outer one, and after-commit work never runs after a rollback', async (t) => {
  const { ledger } = open(t);
  const ran: string[] = [];
  ledger.atomic(() => {
    ledger.audit.record(push);
    ledger.atomic(() => ledger.afterCommit(() => ran.push('committed')));
    assert.deepEqual(ran, []);
  });
  assert.deepEqual(ran, ['committed']);
  assert.throws(() =>
    ledger.atomic(() => {
      ledger.audit.record(push);
      ledger.afterCommit(() => ran.push('rolled back'));
      throw new Error('fail');
    }),
  );
  await Promise.resolve();
  assert.deepEqual(ran, ['committed']);
  assert.equal(ledger.audit.list().length, 1);
});

test('audit rows keep what was decided, redact secrets, and list newest first by task', (t) => {
  const { ledger } = open(t);
  const first = ledger.audit.record(push, 1000);
  const second = ledger.audit.record(
    {
      ...push,
      taskId: 'task-2',
      what: 'Run curl -H "Authorization: Bearer abc123secret" https://api.example.com',
      decision: 'allowed',
      decidedBy: 'grant',
    },
    2000,
  );
  const third = ledger.audit.record({ ...push, effect: 'read-only', decision: 'denied' }, 3000);
  const rows = ledger.audit.list();
  assert.deepEqual(
    rows.map((r) => r.id),
    [third, second, first],
  );
  assert.equal(rows[1]!.what.includes('abc123secret'), false);
  assert.match(rows[1]!.what, /\[REDACTED\]/);
  assert.deepEqual(rows[2], { id: first, at: new Date(1000), ...push });
  assert.deepEqual(
    ledger.audit.list({ taskId: 'task-1' }).map((r) => r.id),
    [third, first],
  );
  assert.deepEqual(
    ledger.audit.list({ before: third, limit: 1 }).map((r) => r.id),
    [second],
  );
});

test('an effect outside the spec is refused by the database itself', (t) => {
  const { ledger } = open(t);
  assert.throws(() => ledger.audit.record({ ...push, effect: 'delete' as never }), /CHECK/);
});

test('a row is settled once with its outcome, and the trail is append-only', (t) => {
  const { ledger } = open(t);
  const id = ledger.audit.record(push);
  assert.equal(ledger.audit.settle(id, 'done', 'password=hunter2 pushed', 5000), true);
  assert.equal(ledger.audit.settle(id, 'failed'), false);
  const [row] = ledger.audit.list();
  assert.equal(row!.outcome, 'done');
  assert.equal(row!.detail, 'password=[REDACTED] pushed');
  assert.deepEqual(row!.settledAt, new Date(5000));
  assert.throws(() => ledger.db.prepare('DELETE FROM audit').run(), /append-only/);
  assert.throws(
    () => ledger.db.prepare("UPDATE audit SET what = 'something else' WHERE id = ?").run(id),
    /never rewritten/,
  );
  const unsettled = ledger.audit.record(push);
  assert.throws(
    () => ledger.db.prepare("UPDATE audit SET decision = 'allowed' WHERE id = ?").run(unsettled),
    /never rewritten/,
  );
});

test('the daemon opens the ledger, and a backup taken while it writes restores its rows', async (t) => {
  const base = tempDir(t);
  const state = join(base, 'state');
  const daemon = await startDaemon({ stateDir: state });
  t.after(() => daemon.stop());
  daemon.ledger.audit.record(push);
  const archive = join(base, 'backup.tar.gz');
  // Taken while the daemon still has the ledger open, with the row only in the WAL so far.
  await backupToFile(state, STATE_LAYOUT, archive);
  daemon.ledger.audit.record({ ...push, what: 'after the backup' });
  await daemon.stop();
  await restoreBackup(archive, state, STATE_LAYOUT);
  const restored = Ledger.open(statePaths(state).ledger);
  try {
    assert.deepEqual(
      restored.audit.list().map((r) => r.what),
      [push.what],
    );
  } finally {
    restored.close();
  }
});

test('migrating chat_message to v20 succeeds with bound chat_attachment rows and allows about_kind=message', (t) => {
  const path = join(tempDir(t), 'migrate-v20.sqlite');
  const first = Ledger.open(path);
  // Seed a message with an image attachment, then downgrade chat_message to the v19 schema + user_version=19.
  first.chat.addAttachment({ id: 'att-1', mimeType: 'image/png', bytes: 12 });
  const seed = first.chat.append({
    role: 'user',
    body: { role: 'user', content: '带图消息', attachments: ['att-1'], timestamp: Date.now() },
    text: '带图消息',
    attachmentIds: ['att-1'],
  });
  first.db.exec('PRAGMA foreign_keys = OFF');
  first.db.exec(`
    CREATE TABLE chat_message_v19 (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'toolResult', 'notice')),
      body TEXT NOT NULL,
      text TEXT NOT NULL,
      activity TEXT,
      error TEXT,
      task_ids TEXT,
      routine_id TEXT,
      routine_title TEXT,
      routine_kind TEXT CHECK (routine_kind IN ('brief', 'reminder', 'check')),
      about_kind TEXT CHECK (about_kind IN ('approval', 'item', 'task')),
      about_id TEXT,
      about_title TEXT,
      context_scope TEXT NOT NULL DEFAULT 'main' CHECK (context_scope IN ('main', 'routine'))
    );
    INSERT INTO chat_message_v19
      (id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
       routine_kind, about_kind, about_id, about_title, context_scope)
    SELECT id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
           routine_kind, about_kind, about_id, about_title, context_scope
    FROM chat_message;
    DROP TABLE chat_message;
    ALTER TABLE chat_message_v19 RENAME TO chat_message;
    ALTER TABLE task DROP COLUMN mandate;
    ALTER TABLE task DROP COLUMN inline;
    ALTER TABLE chat_attachment DROP COLUMN kind;
    ALTER TABLE chat_attachment DROP COLUMN filename;
    DROP TABLE IF EXISTS local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 19;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  assert.equal(migrated.chat.get(seed.id)?.attachments?.[0]?.id, 'att-1');
  const reply = migrated.chat.append({
    role: 'user',
    body: { role: 'user', content: '回复上一条', timestamp: Date.now() },
    text: '回复上一条',
    about: { kind: 'message', id: String(seed.id), title: '带图消息' },
  });
  assert.deepEqual(reply.about, { kind: 'message', id: String(seed.id), title: '带图消息' });
});

test('migrating to v50 keeps the conversation, reads earlier runs and takes briefs out of Needs you', (t) => {
  const path = join(tempDir(t), 'migrate-v50.sqlite');
  const first = Ledger.open(path);
  const check = first.routines.create({
    title: '看 CI',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '看看 CI',
  });
  first.routines.ran(check.id, { status: 'done', result: 'main 上 1 个失败' });
  const said = first.chat.append({
    role: 'notice',
    body: { text: 'main 上 1 个失败', timestamp: 1 },
    text: 'main 上 1 个失败',
    routineId: check.id,
    routineTitle: check.title,
    routineKind: 'check',
    refs: { skills: [{ id: 's', name: 's' }] },
  });
  first.chat.append({ role: 'notice', body: {}, text: '只给模型看', internal: true });
  const put = (id: string, kind: 'review' | 'event') =>
    first.needsYou.put({
      id,
      kind,
      rank: 15,
      title: id,
      why: '',
      createdAt: new Date().toISOString(),
      source: 'routine',
    });
  put('routine:brief', 'review');
  put('routine:reminder', 'event');
  first.db.exec('PRAGMA user_version = 49');
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  assert.deepEqual(migrated.chat.recent(), [said], 'earlier routine messages stay as they were');
  assert.equal(migrated.routines.get(check.id)!.hasUnreadRun, undefined);
  assert.equal(migrated.routines.get(check.id)!.report?.unread, false);
  assert.equal(migrated.needsYou.get('routine:brief'), undefined);
  assert.ok(migrated.needsYou.get('routine:reminder'));
  const about = { kind: 'report' as const, id: `${check.id}/r`, title: '看 CI' };
  const asked = migrated.chat.append({ role: 'user', body: {}, text: '怎么修', about });
  assert.deepEqual(asked.about, about);
});

test('migrating v23 to v24 moves task.research.* settings into task_research, drops orphans, and survives restart', (t) => {
  const path = join(tempDir(t), 'migrate-v24.sqlite');
  const first = Ledger.open(path);
  const taskA = first.tasks.create(
    { title: '调研 A', goal: '对比向量库', runtime: 'pi', repository: '' },
    1_700_000_000_000,
  );
  const taskB = first.tasks.create(
    { title: '调研 B', goal: '旧格式兼容', runtime: 'pi', repository: '' },
    1_700_000_100_000,
  );
  const taskC = first.tasks.create(
    { title: '调研 C', goal: '无时间戳兜底', runtime: 'pi', repository: '' },
    1_700_000_200_000,
  );

  // Simulate a v23 database before task_research (v24), approval.reply_to (v25), and task.mandate/inline (v26) existed.
  first.db.exec(`
    DROP TABLE task_research;
    DROP TRIGGER IF EXISTS approval_prepared;
    ALTER TABLE approval DROP COLUMN reply_to;
    ALTER TABLE task DROP COLUMN mandate;
    ALTER TABLE task DROP COLUMN inline;
    ALTER TABLE chat_attachment DROP COLUMN kind;
    ALTER TABLE chat_attachment DROP COLUMN filename;
    DROP TABLE IF EXISTS local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 23;
  `);

  const storedA = JSON.stringify({
    v: 1,
    research: {
      plan: [{ text: '读文档', status: 'done' }],
      findings: ['LanceDB 嵌入进程内'],
      caveat: '尚未基准测试',
      sources: [{ ref: 'lancedb.github.io', kind: 'doc', note: '快速上手', status: 'done' }],
      updatedAt: '2026-04-01T10:00:00.000Z',
    },
    observed: [{ ref: 'lancedb.github.io', isLocal: false }],
    hasNativePlan: true,
  });
  const legacyRawB = JSON.stringify({
    findings: ['直接存的 TaskResearch'],
    updatedAt: '2026-04-02T12:30:00.000Z',
  });
  const badJsonC = '{not-valid-json';
  const orphanData = JSON.stringify({
    v: 1,
    research: { findings: ['孤儿任务数据'], updatedAt: '2026-04-03T00:00:00.000Z' },
  });

  first.setSetting(`task.research.${taskA.id}`, storedA);
  first.setSetting(`task.research.${taskB.id}`, legacyRawB);
  first.setSetting(`task.research.${taskC.id}`, badJsonC);
  first.setSetting('task.research.deleted-orphan-task', orphanData);
  first.setSetting('approval.mode', 'ask');
  first.close();

  const migrated = Ledger.open(path);
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);

  // Old task.research.* setting rows (both valid and orphan) are removed; unrelated settings stay.
  const leftover = migrated.db
    .prepare("SELECT key FROM setting WHERE key LIKE 'task.research.%'")
    .all();
  assert.deepEqual(leftover, []);
  assert.equal(migrated.setting('approval.mode'), 'ask');

  // Existing tasks are migrated into task_research with expected data and updated_at.
  const rowA = migrated.db
    .prepare('SELECT task_id, data, updated_at FROM task_research WHERE task_id = ?')
    .get(taskA.id) as { task_id: string; data: string; updated_at: string } | undefined;
  assert.ok(rowA);
  assert.deepEqual(
    { ...rowA },
    {
      task_id: taskA.id,
      data: storedA,
      updated_at: '2026-04-01T10:00:00.000Z',
    },
  );
  const storedLoadedA = migrated.tasks.storedResearch(taskA.id);
  assert.equal(storedLoadedA?.hasNativePlan, true);
  assert.deepEqual(storedLoadedA?.observed, [{ ref: 'lancedb.github.io', isLocal: false }]);
  assert.deepEqual(migrated.tasks.get(taskA.id)?.research?.findings, ['LanceDB 嵌入进程内']);
  assert.deepEqual(migrated.tasks.list().find((item) => item.id === taskA.id)?.research?.findings, [
    'LanceDB 嵌入进程内',
  ]);

  const rowB = migrated.db
    .prepare('SELECT updated_at FROM task_research WHERE task_id = ?')
    .get(taskB.id) as { updated_at: string } | undefined;
  assert.equal(rowB?.updated_at, '2026-04-02T12:30:00.000Z');
  assert.deepEqual(migrated.tasks.get(taskB.id)?.research?.findings, ['直接存的 TaskResearch']);

  const rowC = migrated.db
    .prepare('SELECT updated_at FROM task_research WHERE task_id = ?')
    .get(taskC.id) as { updated_at: string } | undefined;
  assert.equal(rowC?.updated_at, new Date(1_700_000_200_000).toISOString());

  // Orphan row was dropped.
  const orphanRow = migrated.db
    .prepare('SELECT task_id FROM task_research WHERE task_id = ?')
    .get('deleted-orphan-task');
  assert.equal(orphanRow, undefined);

  migrated.close();

  // Reopening an already-migrated database succeeds cleanly with all data intact.
  const reopened = Ledger.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.tasks.get(taskA.id)?.research?.findings, ['LanceDB 嵌入进程内']);
  assert.equal(reopened.setting('approval.mode'), 'ask');
});

test('migrating approval from v24 to v25 adds reply_to while preserving earlier rows', (t) => {
  const path = join(tempDir(t), 'migrate-v25.sqlite');
  const first = Ledger.open(path);
  first.db.exec('PRAGMA foreign_keys = OFF');
  first.db.exec(`
    DROP TRIGGER IF EXISTS approval_prepared;
    CREATE TABLE approval_v24 (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      runtime TEXT NOT NULL,
      actor TEXT NOT NULL,
      tool TEXT NOT NULL,
      effect TEXT NOT NULL,
      what TEXT NOT NULL,
      target TEXT NOT NULL,
      preview TEXT NOT NULL,
      why TEXT NOT NULL,
      reversible INTEGER NOT NULL,
      confirm_floor INTEGER NOT NULL,
      scope TEXT NOT NULL,
      state TEXT NOT NULL,
      answer TEXT,
      decided_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      decided_at INTEGER,
      audit_id INTEGER,
      edit_max INTEGER,
      edited_content TEXT
    );
    INSERT INTO approval_v24
      (id, task_id, runtime, actor, tool, effect, what, target, preview, why, reversible,
       confirm_floor, scope, state, answer, decided_by, created_at, expires_at, decided_at,
       audit_id, edit_max, edited_content)
    VALUES
      ('old-apr', 'assistant', 'pi', 'assistant', 'github.comment', 'public', 'Post', 'acme/web',
       'hi', 'why', 0, 1, 'github.comment:acme/web', 'denied', 'deny', 'user', 1000, NULL, 2000,
       NULL, 10000, NULL);
    DROP TABLE approval;
    ALTER TABLE approval_v24 RENAME TO approval;
    ALTER TABLE task DROP COLUMN mandate;
    ALTER TABLE task DROP COLUMN inline;
    ALTER TABLE chat_attachment DROP COLUMN kind;
    ALTER TABLE chat_attachment DROP COLUMN filename;
    DROP TABLE IF EXISTS local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 24;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);
  const row = migrated.db
    .prepare('SELECT id, reply_to FROM approval WHERE id = ?')
    .get('old-apr') as { id: string; reply_to: string | null } | undefined;
  assert.equal(row?.id, 'old-apr');
  assert.equal(row?.reply_to, null);
  assert.throws(
    () => migrated.db.prepare("UPDATE approval SET reply_to = '{}' WHERE id = 'old-apr'").run(),
    /prepared operation/,
  );
});

test('migrating task from v25 to v26 adds mandate and inline with safe defaults', (t) => {
  const path = join(tempDir(t), 'migrate-v26.sqlite');
  const first = Ledger.open(path);
  const legacy = first.tasks.create({
    title: '旧任务',
    goal: '保留默认边界',
    runtime: 'pi',
    repository: '',
  });
  first.db.exec(`
    ALTER TABLE task DROP COLUMN mandate;
    ALTER TABLE task DROP COLUMN inline;
    ALTER TABLE chat_attachment DROP COLUMN kind;
    ALTER TABLE chat_attachment DROP COLUMN filename;
    DROP TABLE IF EXISTS local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 25;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);
  const loaded = migrated.tasks.get(legacy.id);
  assert.equal(loaded?.title, '旧任务');
});

test('migrating chat_attachment from v26 to v27 adds kind and filename while preserving existing images', (t) => {
  const path = join(tempDir(t), 'migrate-v27.sqlite');
  const first = Ledger.open(path);
  first.chat.addAttachment({
    id: 'legacy-img',
    mimeType: 'image/png',
    bytes: 42,
    width: 10,
    height: 10,
  });
  first.db.exec(`
    ALTER TABLE chat_attachment DROP COLUMN kind;
    ALTER TABLE chat_attachment DROP COLUMN filename;
    DROP TABLE IF EXISTS local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 26;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);
  const img = migrated.chat.getAttachment('legacy-img');
  assert.equal(img?.kind, 'image');
  assert.equal(img?.filename, undefined);
  assert.equal(img?.mimeType, 'image/png');

  migrated.chat.addAttachment({
    id: 'csv-1',
    kind: 'file',
    filename: 'orders.csv',
    mimeType: 'text/csv',
    bytes: 120,
  });
  const csv = migrated.chat.getAttachment('csv-1');
  assert.equal(csv?.kind, 'file');
  assert.equal(csv?.filename, 'orders.csv');
  assert.equal(csv?.mimeType, 'text/csv');
});

test('migrating ledger from v27 to v28 adds local_mount and needs_you.triage', (t) => {
  const path = join(tempDir(t), 'migrate-v28.sqlite');
  const first = Ledger.open(path);
  first.db.exec(`
    DROP TABLE local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 27;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);
  assert.deepEqual(migrated.mounts.list(), []);
});

test('migrating ledger from v28 to v29 adds session_resume_failed and task_turn.session_fresh', (t) => {
  const path = join(tempDir(t), 'migrate-v29.sqlite');
  const first = Ledger.open(path);
  const task = first.tasks.create({
    title: '会话追踪',
    goal: '第一轮目标',
    runtime: 'pi',
    repository: '',
  });
  first.tasks.startTurn(task.id, '第一轮目标');
  first.db.exec(`
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 28;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);
  assert.equal(migrated.tasks.get(task.id)?.sessionResumeFailed, undefined);
  assert.equal(migrated.tasks.turns(task.id)[0]?.sessionFresh, undefined);

  migrated.tasks.update(task.id, { sessionResumeFailed: true });
  assert.equal(migrated.tasks.get(task.id)?.sessionResumeFailed, true);
  const turn2 = migrated.tasks.startTurn(task.id, '第二轮', { sessionFresh: true });
  assert.equal(turn2.sessionFresh, true);
  assert.equal(migrated.tasks.turns(task.id)[1]?.sessionFresh, true);
});

test('migrating ledger from v29 to v30 adds task_proposal.context_items', (t) => {
  const path = join(tempDir(t), 'migrate-v30.sqlite');
  const first = Ledger.open(path);
  first.db.exec(`
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 29;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);
  const cols = migrated.db.prepare('PRAGMA table_info(task_proposal)').all() as { name: string }[];
  assert.ok(cols.some((c) => c.name === 'context_items'));
});

test('migrating ledger from v30 to v31 adds chat_message.internal and hides internal notices from visible chat', (t) => {
  const path = join(tempDir(t), 'migrate-v31.sqlite');
  const first = Ledger.open(path);
  first.chat.append({
    role: 'notice',
    body: { text: '旧版可见通知', timestamp: Date.now() },
    text: '旧版可见通知',
  });
  first.db.exec(`
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 30;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);

  const internalMsg = migrated.chat.append({
    role: 'notice',
    body: { text: '已开始任务「内部回传」', timestamp: Date.now() },
    text: '已开始任务「内部回传」',
    internal: true,
  });
  assert.equal(migrated.chat.recent().length, 1);
  assert.equal(migrated.chat.recent()[0]?.text, '旧版可见通知');
  assert.equal(migrated.chat.get(internalMsg.id), undefined);
  assert.ok(
    migrated.chat.mainContext().some((m) => m.id === internalMsg.id && m.text.includes('内部回传')),
    'internal notice remains available to mainContext() for the assistant',
  );
  assert.equal(
    migrated.events
      .after(0)
      .some((e) => e.data.type === 'assistant.message' && e.data.message.id === internalMsg.id),
    false,
    'internal notice does not emit a user-visible assistant.message SSE event',
  );
});

test('migrating ledger from v31 to v32 adds task.result_summary with backward-compatible validation', (t) => {
  const path = join(tempDir(t), 'migrate-v32.sqlite');
  const first = Ledger.open(path);
  const legacy = first.tasks.create({
    title: '历史任务',
    goal: '没有 result_summary 列时的旧数据',
    runtime: 'pi',
    repository: '',
  });
  first.db.exec(`
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 31;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());
  const version = (migrated.db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  assert.equal(version, LEDGER_SCHEMA);

  // Historical row loads cleanly with undefined resultSummary.
  assert.equal(migrated.tasks.get(legacy.id)?.resultSummary, undefined);

  // Valid structured summary round-trips and sanitizes fields.
  migrated.tasks.update(legacy.id, {
    resultSummary: {
      conclusion: '  已修复滚动定位并补齐测试。  ',
      changedFilesCount: 3,
      outputFilesCount: 1,
      outputs: ['apps/web/src/pages/chat.tsx', 'apps/web/src/pages/chat.tsx'],
    },
  });
  assert.deepEqual(migrated.tasks.get(legacy.id)?.resultSummary, {
    conclusion: '已修复滚动定位并补齐测试。',
    changedFilesCount: 3,
    outputFilesCount: 1,
    outputs: ['apps/web/src/pages/chat.tsx'],
  });

  // Invalid / overly short empty shell clears result_summary instead of storing junk.
  migrated.tasks.update(legacy.id, { resultSummary: { conclusion: 'ok' } });
  assert.equal(migrated.tasks.get(legacy.id)?.resultSummary, undefined);

  // Corrupted JSON in SQLite degrades gracefully to undefined without throwing.
  migrated.db
    .prepare('UPDATE task SET result_summary = ? WHERE id = ?')
    .run('{not-json', legacy.id);
  assert.equal(migrated.tasks.get(legacy.id)?.resultSummary, undefined);
});
