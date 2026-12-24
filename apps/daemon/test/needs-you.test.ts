import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Event } from '@quokka/protocol';
import { Ledger } from '../src/platform/ledger.ts';
import type { NeedsYouEntry } from '../src/needs-you/store.ts';
import { tempDir } from './helpers.ts';

function open(t: Parameters<typeof tempDir>[0]) {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  return ledger;
}

const review: NeedsYouEntry = {
  id: 'github:1',
  kind: 'event',
  rank: 10,
  title: 'Fix the flaky test',
  why: 'owner/repo 请你评审',
  createdAt: '2026-11-20T10:00:00.000Z',
  source: 'github',
  url: 'https://github.com/owner/repo/pull/1',
};

test('items list by rank, then newest first, and leave the rank out', (t) => {
  const ledger = open(t);
  ledger.needsYou.put(review);
  ledger.needsYou.put({ ...review, id: 'github:2', rank: 30, createdAt: '2026-11-21T00:00:00Z' });
  ledger.needsYou.put({ ...review, id: 'github:3', createdAt: '2026-11-22T00:00:00Z' });
  const list = ledger.needsYou.list();
  assert.deepEqual(
    list.map((item) => item.id),
    ['github:3', 'github:1', 'github:2'],
  );
  const { rank: _, ...item } = review;
  assert.deepEqual(list[1], item);
  assert.equal(list[0]!.createdAt, '2026-11-22T00:00:00.000Z');
});

test('every real change is one event, and a put that changes nothing writes none', (t) => {
  const ledger = open(t);
  assert.equal(ledger.needsYou.put(review, 1000), true);
  assert.equal(ledger.needsYou.put(review, 2000), false);
  assert.equal(ledger.needsYou.put({ ...review, title: 'Renamed' }, 3000), true);
  assert.equal(ledger.needsYou.remove('github:1', 4000), true);
  assert.equal(ledger.needsYou.remove('github:1', 5000), false);
  const events = ledger.events.after(0);
  assert.deepEqual(
    events.map((e) => [e.seq, e.at, e.data.type]),
    [
      [1, new Date(1000).toISOString(), 'needs-you.added'],
      [2, new Date(3000).toISOString(), 'needs-you.added'],
      [3, new Date(4000).toISOString(), 'needs-you.removed'],
    ],
  );
  assert.deepEqual(events[2]!.data, { type: 'needs-you.removed', id: 'github:1' });
  assert.deepEqual(
    ledger.events.after(1, 1).map((e) => e.seq),
    [2],
  );
});

test("reconcile makes a source's items exactly the given ones and leaves other sources alone", (t) => {
  const ledger = open(t);
  ledger.needsYou.put({ ...review, id: 'other:1', source: 'other' });
  ledger.needsYou.reconcile('github', [review, { ...review, id: 'github:2' }]);
  const before = ledger.events.after(0).length;
  ledger.needsYou.reconcile('github', [{ ...review, id: 'github:2' }]);
  assert.deepEqual(
    ledger.needsYou
      .list()
      .map((item) => item.id)
      .sort(),
    ['github:2', 'other:1'],
  );
  assert.deepEqual(
    ledger.events
      .after(0)
      .slice(before)
      .map((e) => e.data),
    [{ type: 'needs-you.removed', id: 'github:1' }],
  );
});

test('listeners hear events after commit, never after a rollback, and seq is never reused', async (t) => {
  const ledger = open(t);
  const heard: Event[] = [];
  const unsubscribe = ledger.events.subscribe((event) => heard.push(event));
  ledger.atomic(() => {
    ledger.needsYou.put(review);
    assert.equal(heard.length, 0);
  });
  assert.deepEqual(
    heard.map((e) => e.seq),
    [1],
  );
  assert.throws(() =>
    ledger.atomic(() => {
      ledger.needsYou.put({ ...review, id: 'github:2' });
      throw new Error('fail');
    }),
  );
  await Promise.resolve();
  assert.equal(heard.length, 1);
  // With every event gone, the next one still does not get seq 1 again.
  ledger.db.exec('DELETE FROM event');
  ledger.needsYou.remove('github:1');
  assert.deepEqual(
    heard.map((e) => e.seq),
    [1, 2],
  );
  unsubscribe();
  ledger.needsYou.put(review);
  assert.equal(heard.length, 2);
});

test('a version 1 ledger is brought up to the current schema and keeps its audit trail', (t) => {
  const path = join(tempDir(t), 'ledger.sqlite');
  const ledger = Ledger.open(path);
  ledger.audit.record({
    actor: 'worker:pi',
    tool: 'git',
    effect: 'local-write',
    what: 'Commit',
    decision: 'allowed',
    decidedBy: 'mode',
  });
  ledger.db.exec(
    'DROP TABLE proactive_evolution_run; DROP TABLE proactive_spec; DROP TABLE proactive_outbox; DROP TABLE proactive_ledger; DROP TABLE warm_context; DROP TABLE deferred_call; DROP TABLE open_loop; DROP TABLE observation_snapshot; DROP TABLE event_inbox; DROP TABLE task_commit_fact; DROP TABLE local_mount; DROP TABLE routine_run; DROP TABLE approval_ask_rule; DROP TABLE audit_undo; DROP TABLE audit_meta; DROP TABLE task_proposal; DROP TABLE dream_run; DROP TABLE memory_node; DROP TABLE history_fts; DROP TABLE chat_epoch; DROP TABLE chat_attachment; DROP TABLE task_message; DROP TABLE task_queue; DROP TABLE task_turn; DROP TABLE pairing; DROP TABLE device; DROP TABLE routine; DROP TABLE needs_you_dismissed; DROP TABLE chat_message; DROP TABLE task_step; DROP TABLE task; DROP TABLE approval_grant; DROP TABLE approval; DROP TABLE setting; DROP TABLE needs_you; DROP TABLE event; PRAGMA user_version = 1',
  );
  ledger.close();
  const reopened = Ledger.open(path);
  t.after(() => reopened.close());
  assert.equal(reopened.audit.list().length, 1);
  reopened.needsYou.put(review);
  assert.equal(reopened.needsYou.list().length, 1);
});
