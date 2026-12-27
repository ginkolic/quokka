// What a change event carries, and whether an important change reaches the user (PRODUCT 3.3).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { extractFactsDeterministically } from '../src/proactivity/camel.ts';
import { boundStateJson, diffExcerpts } from '../src/proactivity/state-diff.ts';
import { ToolDiffObserver } from '../src/proactivity/observer.ts';
import { DEFAULT_PROACTIVE_SPEC } from '../src/proactivity/spec.ts';
import { tempDir } from './helpers.ts';

const MAX = 1_500;
const ENTITY = 'github:pr:acme/app#88';

test('excerpts show the changed field however long the unchanged text before it is', () => {
  const body = '很长的说明。'.repeat(2_000);
  const state = (checks: string) =>
    boundStateJson(JSON.stringify({ body, checks, state: 'open', title: '修复登录' }), 16_384);
  const { prev, next } = diffExcerpts(state('pending'), state('failure'), MAX);
  assert.deepEqual(JSON.parse(prev), { title: '修复登录', checks: 'pending' });
  assert.deepEqual(JSON.parse(next), { title: '修复登录', checks: 'failure' });
});

test('a change past the cut of a long text and a new list entry both show', () => {
  const long = 'x'.repeat(20_000);
  const a = boundStateJson(JSON.stringify({ body: `${long}a` }), 16_384);
  const b = boundStateJson(JSON.stringify({ body: `${long}b` }), 16_384);
  assert.notEqual(a, b);
  assert.notDeepEqual(diffExcerpts(a, b, MAX).prev, diffExcerpts(a, b, MAX).next);

  const comments = [1, 2, 3].map((id) => ({ id, body: `评论 ${id}` }));
  const { prev, next } = diffExcerpts(
    JSON.stringify({ comments: comments.slice(0, 2) }),
    JSON.stringify({ comments: comments.slice(1) }),
    MAX,
  );
  assert.deepEqual(JSON.parse(prev), { comments: [] });
  assert.deepEqual(JSON.parse(next), { comments: [{ id: 3, body: '评论 3' }] });
});

test('excerpts stay within the limit and are valid JSON', () => {
  const runs = (conclusion: string) =>
    JSON.stringify({
      runs: Array.from({ length: 200 }, (_, id) => ({ id, conclusion, log: 'y'.repeat(300) })),
      state: conclusion,
    });
  for (const side of Object.values(diffExcerpts(runs('pending'), runs('failure'), MAX))) {
    assert.ok(side.length <= MAX);
    assert.ok(JSON.parse(side).state);
  }
});

test('a passing check does not settle a loop that waits for a merge, a merge does', () => {
  const read = (next: object) =>
    extractFactsDeterministically({
      entityUri: ENTITY,
      trustLevel: 'untrusted_external',
      prevStateExcerpt: '{}',
      nextStateExcerpt: JSON.stringify(next),
      loopTitle: '盯住 PR #88',
      stopCondition: 'PR #88 已合并',
    });
  assert.equal(read({ checks: 'success' }).resolvedEvidence, undefined);
  assert.ok(read({ state: 'merged', name: 'app' }).resolvedEvidence);
});

async function watching(t: { after(fn: () => unknown): void }) {
  const running = await startDaemon({
    stateDir: tempDir(t as never),
    port: 0,
    plugins: [],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());
  const loop = running.ledger.proactivity.loops.create({
    provenance: 'explicit',
    status: 'active',
    title: '盯住 PR #88',
    intent: '盯住 PR #88 的 CI',
    autonomyCeiling: 'D1',
  });
  const observe = (rawResult: unknown) =>
    running.observer.recordObservation({
      entityUri: ENTITY,
      observerKind: 'tool_diff',
      rawResult,
      loopId: loop.id,
    });
  return { running, observe };
}

test('with no feedback yet, failing CI under a long description reaches the user as a notification', async (t) => {
  const { running, observe } = await watching(t);
  const body = '很长的说明。'.repeat(2_000);
  observe({ body, checks: 'pending', state: 'open', title: '修复登录' });
  observe({ body, checks: 'failure', state: 'open', title: '修复登录' });
  await running.inboxWorker.drain();
  const row = running.ledger.proactivity.outbox.list(10).find((r) => r.kind === 'interrupt');
  assert.ok(row?.needsYouId, 'a high-severity change interrupts on a cold start');
  assert.equal(running.ledger.needsYou.get(row.needsYouId)?.notify, true);
});

test('a burst is measured from the state before it, not from its last step', (t) => {
  // No worker here: events coalesce only while they are still queued.
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const observer = new ToolDiffObserver({ ledger });
  const observe = (rawResult: unknown) =>
    observer.recordObservation({ entityUri: ENTITY, observerKind: 'tool_diff', rawResult });
  observe({ checks: 'pending', review: 'none' });
  observe({ checks: 'failure', review: 'none' });
  observe({ checks: 'failure', review: 'approved' });
  const rows = ledger.db
    .prepare("SELECT payload_json FROM event_inbox WHERE kind = 'observer_delta'")
    .all() as { payload_json: string }[];
  assert.equal(rows.length, 1);
  const payload = JSON.parse(rows[0]!.payload_json);
  assert.deepEqual(JSON.parse(payload.prevStateExcerpt), { checks: 'pending', review: 'none' });
  assert.deepEqual(JSON.parse(payload.nextStateExcerpt), {
    checks: 'failure',
    review: 'approved',
  });
});

test('a change put off by waiting is decided on again, unless the state moved on', async (t) => {
  const { running, observe } = await watching(t);
  const { ledger } = running;
  const dueNow = () =>
    ledger.db.prepare("UPDATE event_inbox SET available_at = 0 WHERE kind = 'timer_due'").run();
  const actions = () => ledger.proactivity.telemetry.list(20).map((row) => row.action);

  observe({ checks: 'pending' });
  observe({ checks: 'in_progress' });
  await running.inboxWorker.drain();
  assert.deepEqual(actions(), ['wait']);
  dueNow();
  await running.inboxWorker.drain();
  assert.ok(actions().length > 1, 'the re-evaluation is not dropped as a repeat');

  // A later change makes whatever is still put off for the old state moot.
  const before = ledger.proactivity.snapshots.get(ENTITY)!.fingerprint;
  observe({ checks: 'failure' });
  await running.inboxWorker.drain();
  const decided = actions().length;
  ledger.inbox.enqueue({
    kind: 'timer_due',
    trustLevel: 'untrusted_external',
    payload: { entityUri: ENTITY, nextFingerprint: before, waitCount: 1, nextStateExcerpt: '{}' },
  });
  await running.inboxWorker.drain();
  assert.equal(actions().length, decided);
});

test('migration 57 corrects only the built-in policy and marks what the user saved', (t) => {
  const path = join(tempDir(t), 'ledger.sqlite');
  const first = Ledger.open(path);
  const save = (uri: string, origin: 'explicit' | 'dream', text: string) =>
    first.memory.upsert({ uri, abstract: text, overview: text, status: 'active', origin });
  save('topics/mine', 'explicit', '用户说的');
  save('topics/mine', 'dream', '整理后的');
  save('topics/seen', 'dream', '观察到的');
  first.proactivity.specs.getActive();
  const old = JSON.stringify({ ...DEFAULT_PROACTIVE_SPEC, interruptUtilityThreshold: 0.2 });
  first.db.prepare('UPDATE proactive_spec SET spec_json = ?').run(old);
  first.db.exec(`
    ALTER TABLE needs_you DROP COLUMN notify;
    ALTER TABLE memory_node DROP COLUMN facts;
    ALTER TABLE memory_node DROP COLUMN user_saved;
    ALTER TABLE memory_node DROP COLUMN last_used_at;
    PRAGMA user_version = 56;
  `);
  first.close();

  const ledger = Ledger.open(path);
  t.after(() => ledger.close());
  const specs = ledger.db.prepare('SELECT proposed_by, spec_json FROM proactive_spec').all() as {
    proposed_by: string;
    spec_json: string;
  }[];
  assert.ok(specs.length > 0);
  for (const row of specs)
    assert.equal(
      JSON.parse(row.spec_json).interruptUtilityThreshold,
      row.proposed_by === 'default' ? 0.15 : 0.2,
    );
  const later = Date.now() + 40 * 24 * 60 * 60_000;
  ledger.memory.pruneStale(later);
  assert.ok(ledger.memory.activeByUri('topics/mine'));
  assert.equal(ledger.memory.activeByUri('topics/seen'), undefined);
});
