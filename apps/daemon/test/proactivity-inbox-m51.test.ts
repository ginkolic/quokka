import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { Housekeeping } from '../src/platform/housekeeping.ts';
import { LEDGER_SCHEMA, Ledger } from '../src/platform/ledger.ts';
import { INBOX_KEEP_MS, InboxWorker } from '../src/proactivity/inbox.ts';
import { tempDir } from './helpers.ts';

test('Migration 52 -> 57 upgrades losslessly, backfills follow-up metadata onto routine, and preserves audit/approval triggers', (t) => {
  const path = join(tempDir(t), 'ledger.sqlite');
  const first = Ledger.open(path);
  const auditId = first.audit.record({
    actor: 'assistant',
    tool: 'routine.create',
    effect: 'local-write',
    what: '新建例行',
    decision: 'allowed',
    decidedBy: 'user',
  });
  first.audit.settle(auditId, 'done');
  const routine = first.routines.create({
    title: '每小时巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查状态',
  });

  // Simulate a v56 database where follow-up fields lived only in open_loop, then upgrade to v57.
  const expiresAt = Date.now() + 86_400_000;
  first.db
    .prepare(
      `INSERT INTO open_loop (id, provenance, status, title, intent, stop_condition_json, expires_at,
         state_memory_json, autonomy_ceiling, legacy_routine_id, created_at, updated_at)
       VALUES ('loop-1', 'explicit', 'active', '跟进构建', '检查状态', ?, ?, ?, 'D1', ?, ?, ?)`,
    )
    .run(
      JSON.stringify({ summary: 'CI 全绿' }),
      expiresAt,
      JSON.stringify({ lastStateSummary: '构建中 2/3', followup: true }),
      routine.id,
      Date.now(),
      Date.now(),
    );
  first.db.exec(`
    UPDATE routine
       SET stop_condition = NULL, expires_at = NULL, last_state_summary = NULL, is_followup = 0
     WHERE id = '${routine.id}';
    PRAGMA user_version = 56;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());

  const versionRow = migrated.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, LEDGER_SCHEMA);
  const upgradedRoutine = migrated.routines.get(routine.id);
  assert.equal(upgradedRoutine?.title, '每小时巡检');
  assert.equal(upgradedRoutine?.stopCondition, 'CI 全绿');
  assert.equal(upgradedRoutine?.expiresAt, new Date(expiresAt).toISOString());
  assert.equal(upgradedRoutine?.lastStateSummary, '构建中 2/3');
  assert.equal(migrated.routines.countActiveFollowups(), 1);
  assert.equal(migrated.audit.list().length, 1);

  // Append-only and settle-once audit triggers must still reject tampering.
  assert.throws(() => migrated.db.exec('DELETE FROM audit'), /append-only/);
  assert.throws(
    () => migrated.db.exec(`UPDATE audit SET outcome = 'failed' WHERE id = ${auditId}`),
    /settled once/,
  );

  // Prepared approval immutability trigger must remain enforced.
  migrated.db
    .prepare(
      `INSERT INTO approval (id, task_id, runtime, actor, tool, effect, what, target, preview,
         why, reversible, confirm_floor, scope, state, created_at)
       VALUES ('a-imm', 'assistant', 'pi', 'assistant', 'github.comment', 'public', '评论', 'repo',
               '原始正文', '公开发布', 0, 1, 'github.comment', 'waiting', ?)`,
    )
    .run(Date.now());
  assert.throws(
    () => migrated.db.exec("UPDATE approval SET preview = '被篡改' WHERE id = 'a-imm'"),
    /an approval binds one prepared operation and is settled once/,
  );
});

test('EventInboxStore handles dedupe_key idempotency, coalesce_key burst merging, crash recovery, and dead-lettering', async (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());

  const t0 = 1_700_000_000_000;
  // 1. Exact dedupe_key idempotency
  const first = ledger.inbox.enqueue({
    kind: 'approval_resolved',
    trustLevel: 'first_party',
    dedupeKey: 'approval:dup-1',
    payload: { approvalId: 'dup-1' },
    now: t0,
  });
  const second = ledger.inbox.enqueue({
    kind: 'approval_resolved',
    trustLevel: 'first_party',
    dedupeKey: 'approval:dup-1',
    payload: { approvalId: 'dup-1', extra: true },
    now: t0 + 100,
  });
  assert.equal(first.deduplicated, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.seq, first.seq);

  // 2. Coalesce_key burst merging within 15s window without upgrading untrusted trust_level
  const burst1 = ledger.inbox.enqueue({
    kind: 'observer_delta',
    trustLevel: 'untrusted_external',
    coalesceKey: 'entity:pr/42',
    payload: { version: 1 },
    now: t0,
  });
  const burst2 = ledger.inbox.enqueue({
    kind: 'observer_delta',
    trustLevel: 'first_party',
    coalesceKey: 'entity:pr/42',
    payload: { version: 2 },
    now: t0 + 5_000,
  });
  assert.equal(burst1.coalesced, false);
  assert.equal(burst2.coalesced, true);
  assert.equal(burst2.seq, burst1.seq);
  const coalescedRow = ledger.inbox.get(burst1.seq)!;
  assert.equal(coalescedRow.payload['version'], 2);
  assert.equal(coalescedRow.payload['coalescedCount'], 2);
  assert.equal(
    coalescedRow.trustLevel,
    'untrusted_external',
    'coalescing must never upgrade untrusted_external to first_party',
  );

  // 3. Crash recovery (processing -> pending) and single-active processing + dead-lettering
  const claimed = ledger.inbox.claimNext(t0 + 10_000)!;
  assert.equal(claimed.seq, first.seq);
  assert.equal(ledger.inbox.get(first.seq)!.status, 'processing');

  // Add a failing event to verify retry -> dead-letter
  const bad = ledger.inbox.enqueue({
    kind: 'manual_trigger',
    trustLevel: 'first_party',
    payload: { boom: true },
    now: t0 + 10_000,
  });

  const handled: number[] = [];
  let failAttempts = 0;
  let clock = t0 + 10_000;
  const worker = new InboxWorker({
    inbox: ledger.inbox,
    maxAttempts: 2,
    pollIntervalMs: 50,
    now: () => clock,
    handlers: {
      approval_resolved: (ev) => {
        handled.push(ev.seq);
      },
      observer_delta: (ev) => {
        handled.push(ev.seq);
      },
      manual_trigger: () => {
        failAttempts++;
        throw new Error('simulated transient failure');
      },
    },
  });
  t.after(() => worker.stop());

  worker.start();
  await worker.drain();
  assert.deepEqual(
    handled,
    [first.seq, burst1.seq],
    'in-flight row recovered and processed in order',
  );
  assert.equal(ledger.inbox.get(first.seq)!.status, 'done');
  assert.equal(ledger.inbox.get(burst1.seq)!.status, 'done');
  assert.equal(failAttempts, 1);
  assert.equal(ledger.inbox.get(bad.seq)!.status, 'pending');

  // Advance clock past exponential backoff so 2nd attempt runs and dead-letters
  clock += 5_000;
  await worker.drain();
  assert.equal(failAttempts, 2);
  assert.equal(ledger.inbox.get(bad.seq)!.status, 'dead');
  assert.match(ledger.inbox.get(bad.seq)!.lastError ?? '', /simulated transient failure/);
});

test('Housekeeping prunes aged inbox rows while preserving audit', async (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());

  const now = Date.now();
  const auditId = ledger.audit.record(
    {
      actor: 'user',
      tool: 'settings.test',
      effect: 'local-write',
      what: '保留审计记录',
      decision: 'allowed',
      decidedBy: 'user',
    },
    now - 90 * 24 * 60 * 60_000,
  );
  ledger.audit.settle(auditId, 'done');

  const oldInbox = ledger.inbox.enqueue({
    kind: 'manual_trigger',
    trustLevel: 'first_party',
    payload: { old: true },
    now: now - INBOX_KEEP_MS - 60_000,
  });
  ledger.inbox.complete(oldInbox.seq, now - INBOX_KEEP_MS - 30_000);
  const freshInbox = ledger.inbox.enqueue({
    kind: 'manual_trigger',
    trustLevel: 'first_party',
    payload: { fresh: true },
    now,
  });

  const housekeeping = new Housekeeping({
    ledger,
    workspaceDays: () => undefined,
  });
  await housekeeping.run();

  assert.equal(ledger.inbox.get(oldInbox.seq), undefined);
  assert.ok(ledger.inbox.get(freshInbox.seq));
  assert.equal(ledger.audit.list().length, 1, 'audit trail is never pruned');
});
