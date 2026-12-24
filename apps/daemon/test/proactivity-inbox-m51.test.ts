import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { OpenLoopView, WarmContextItem } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { Housekeeping } from '../src/platform/housekeeping.ts';
import { LEDGER_SCHEMA, Ledger } from '../src/platform/ledger.ts';
import { INBOX_KEEP_MS, InboxWorker } from '../src/proactivity/inbox.ts';
import { PROACTIVE_LEDGER_KEEP_MS } from '../src/proactivity/store.ts';
import { tempDir } from './helpers.ts';

test('Migration 52 -> 55 upgrades losslessly and preserves audit and approval immutability triggers', (t) => {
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

  // Simulate a v52 database by dropping v53-v55 proactivity tables and downgrading user_version to 52.
  first.db.exec(`
    DROP TABLE proactive_evolution_run;
    DROP TABLE proactive_spec;
    DROP TABLE proactive_outbox;
    DROP TABLE proactive_ledger;
    DROP TABLE warm_context;
    DROP TABLE deferred_call;
    DROP TABLE open_loop;
    DROP TABLE observation_snapshot;
    DROP TABLE event_inbox;
    PRAGMA user_version = 52;
  `);
  first.close();

  const migrated = Ledger.open(path);
  t.after(() => migrated.close());

  const versionRow = migrated.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, LEDGER_SCHEMA);
  assert.equal(migrated.routines.get(routine.id)?.title, '每小时巡检');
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

test('Housekeeping prunes expired warm_context, aged inbox and proactive_ledger rows while preserving audit', async (t) => {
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

  const expiredCapsule = ledger.proactivity.warmContext.upsert({
    topicKey: 'old-topic',
    predictedNeed: '旧预备材料',
    evidenceMd: '已过期内容',
    ttlMs: 60_000,
    now: now - 120_000,
  });
  const activeCapsule = ledger.proactivity.warmContext.upsert({
    topicKey: 'fresh-topic',
    predictedNeed: '新预备材料',
    evidenceMd: '未过期内容',
    ttlMs: 3_600_000,
    now,
  });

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

  const oldTelemetry = ledger.proactivity.telemetry.record({
    action: 'precompute',
    depth: 'D1',
    now: now - PROACTIVE_LEDGER_KEEP_MS - 60_000,
  });
  const freshTelemetry = ledger.proactivity.telemetry.record({
    action: 'precompute',
    depth: 'D1',
    now,
  });

  const housekeeping = new Housekeeping({
    ledger,
    workspaceDays: () => undefined,
  });
  await housekeeping.run();

  assert.equal(ledger.proactivity.warmContext.get(expiredCapsule.id), undefined);
  assert.ok(ledger.proactivity.warmContext.get(activeCapsule.id));
  assert.equal(ledger.inbox.get(oldInbox.seq), undefined);
  assert.ok(ledger.inbox.get(freshInbox.seq));
  assert.equal(ledger.proactivity.telemetry.get(oldTelemetry.id), undefined);
  assert.ok(ledger.proactivity.telemetry.get(freshTelemetry.id));
  assert.equal(ledger.audit.list().length, 1, 'audit trail is never pruned');
});

test('Proactivity HTTP API lists, confirms, and archives open loops and manages warm context capsules', async (t) => {
  const stateDir = tempDir(t);
  const running = await startDaemon({
    stateDir,
    port: 0,
    plugins: [],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const api = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${running.url}/api${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as unknown) : undefined };
  };

  const loop = running.ledger.proactivity.loops.create({
    provenance: 'inferred',
    status: 'candidate',
    title: '跟进 PR #88 合并后发版',
    intent: '等 PR #88 合并后检查发版步骤',
    autonomyCeiling: 'D1',
  });
  const capsule = running.ledger.proactivity.warmContext.upsert({
    topicKey: 'pr-88',
    predictedNeed: '查看 PR #88 最新检查状态',
    evidenceMd: 'CI 正在运行，2/3 通过。',
    sources: ['github.read_pr'],
  });

  const listedLoops = await api('/proactivity/loops');
  assert.equal(listedLoops.status, 200);
  const loops = listedLoops.body as OpenLoopView[];
  assert.equal(loops.length, 1);
  assert.equal(loops[0]!.id, loop.id);
  assert.equal(loops[0]!.status, 'candidate');

  const confirmed = await api(`/proactivity/loops/${loop.id}/confirm`, { method: 'POST' });
  assert.equal(confirmed.status, 200);
  assert.equal((confirmed.body as OpenLoopView).status, 'active');
  assert.equal((confirmed.body as OpenLoopView).provenance, 'explicit');

  // Confirming an already-active loop returns 409.
  const confirmAgain = await api(`/proactivity/loops/${loop.id}/confirm`, { method: 'POST' });
  assert.equal(confirmAgain.status, 409);

  const archived = await api(`/proactivity/loops/${loop.id}`, { method: 'DELETE' });
  assert.equal(archived.status, 204);
  assert.equal(running.ledger.proactivity.loops.get(loop.id)?.status, 'archived');

  const listedWarm = await api('/proactivity/warm-context');
  assert.equal(listedWarm.status, 200);
  const items = listedWarm.body as WarmContextItem[];
  assert.equal(items.length, 1);
  assert.equal(items[0]!.id, capsule.id);
  assert.equal(items[0]!.topicKey, 'pr-88');

  const deletedWarm = await api(`/proactivity/warm-context/${capsule.id}`, { method: 'DELETE' });
  assert.equal(deletedWarm.status, 204);
  const afterDelete = await api('/proactivity/warm-context');
  assert.deepEqual(afterDelete.body, []);
  const deleteMissing = await api(`/proactivity/warm-context/${capsule.id}`, { method: 'DELETE' });
  assert.equal(deleteMissing.status, 404);
});
