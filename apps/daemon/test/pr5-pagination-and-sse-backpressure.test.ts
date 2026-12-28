import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssistantState, ChatDraft, Event, TaskDraft } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { streamEvents } from '../src/api/server.ts';
import { tempDir } from './helpers.ts';

class FakeSseResponse extends EventEmitter {
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writableLength = 0;
  writableNeedDrain = false;
  writableEnded = false;
  destroyed = false;
  socket = { writableLength: 0 };
  backpressure = false;

  writeHead(_status: number, headers: Record<string, string>): this {
    this.headers = headers;
    return this;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.backpressure) {
      this.writableLength += Buffer.byteLength(chunk);
      this.writableNeedDrain = true;
      return false;
    }
    return true;
  }

  flushDrain(): void {
    this.backpressure = false;
    this.writableLength = 0;
    this.writableNeedDrain = false;
    this.emit('drain');
  }

  end(): this {
    this.writableEnded = true;
    this.emit('close');
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    this.writableEnded = true;
    this.emit('close');
    return this;
  }
}

test('ChatStore.page and GET /assistant?before=&limit= paginate beyond 200 visible messages without duplicates', async (t) => {
  const base = tempDir(t);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    webRoot: join(base, 'no-web'),
  });
  t.after(() => running.stop());

  // Seed 225 visible messages interspersed with toolResult and internal notices that must be excluded.
  const totalVisible = 225;
  for (let i = 1; i <= totalVisible; i += 1) {
    running.ledger.chat.append(
      {
        role: i % 2 === 1 ? 'user' : 'assistant',
        body: { role: i % 2 === 1 ? 'user' : 'assistant', content: `msg-${i}` },
        text: `msg-${i}`,
      },
      1_700_000_000_000 + i * 1000,
    );
    if (i % 15 === 0) {
      running.ledger.chat.append({
        role: 'toolResult',
        body: {
          role: 'toolResult',
          toolName: 'get_status',
          content: [{ type: 'text', text: 'ok' }],
        },
        text: '',
      });
      running.ledger.chat.append({
        role: 'notice',
        body: { role: 'user', content: 'internal settlement' },
        text: 'internal settlement',
        internal: true,
      });
    }
  }

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const get = (path: string) =>
    fetch(running.url + '/api' + path, {
      headers: { authorization: `Bearer ${token}` },
    });

  // Default GET /assistant returns the newest 200 visible messages with hasMore: true.
  const firstRes = await get('/assistant');
  assert.equal(firstRes.status, 200);
  const first = (await firstRes.json()) as AssistantState;
  assert.equal(first.messages.length, 200);
  assert.equal(first.hasMore, true);
  assert.equal(first.messages[0]?.text, 'msg-26');
  assert.equal(first.messages.at(-1)?.text, 'msg-225');

  // Cursor page before the oldest message returns the remaining 25 with hasMore: false.
  const secondRes = await get(`/assistant?before=${first.messages[0]!.id}&limit=100`);
  assert.equal(secondRes.status, 200);
  const second = (await secondRes.json()) as AssistantState;
  assert.equal(second.messages.length, 25);
  assert.equal(second.hasMore, false);
  assert.equal(second.messages[0]?.text, 'msg-1');
  assert.equal(second.messages.at(-1)?.text, 'msg-25');

  // Walk backwards in small pages of 10 and confirm strict ascending order + zero overlaps.
  const collected: string[] = [];
  let cursor: number | undefined;
  let pages = 0;
  for (;;) {
    const qs = cursor === undefined ? '?limit=10' : `?before=${cursor}&limit=10`;
    const res = await get(`/assistant${qs}`);
    assert.equal(res.status, 200);
    const page = (await res.json()) as AssistantState;
    pages += 1;
    assert.ok(page.messages.length <= 10);
    for (let i = 1; i < page.messages.length; i += 1) {
      assert.ok(page.messages[i]!.id > page.messages[i - 1]!.id);
    }
    collected.unshift(...page.messages.map((m) => m.text));
    if (!page.hasMore) break;
    cursor = page.messages[0]!.id;
  }
  assert.equal(pages, 23);
  assert.equal(collected.length, totalVisible);
  assert.equal(collected[0], 'msg-1');
  assert.equal(collected.at(-1), 'msg-225');

  // meta=1 omits messages and hasMore cleanly.
  const metaRes = await get('/assistant?meta=1');
  assert.equal(metaRes.status, 200);
  const meta = (await metaRes.json()) as AssistantState;
  assert.deepEqual(meta.messages, []);
  assert.equal(meta.hasMore, undefined);

  // Invalid cursor/limit parameters are rejected with 400.
  for (const bad of [
    '?before=0',
    '?before=-5',
    '?before=abc',
    '?limit=0',
    '?limit=-1',
    '?limit=1.5',
  ]) {
    const res = await get(`/assistant${bad}`);
    assert.equal(res.status, 400, bad);
  }
});

test('streamEvents coalesces ephemeral drafts under backpressure and destroys stalled slow clients exceeding maxBufferBytes', async (t) => {
  const base = tempDir(t);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    webRoot: join(base, 'no-web'),
  });
  t.after(() => running.stop());

  const draftListeners = new Set<(draft: ChatDraft) => void>();
  const taskDraftListeners = new Set<(draft: TaskDraft) => void>();
  const fakeAssistant = {
    subscribeDrafts(listener: (draft: ChatDraft) => void) {
      draftListeners.add(listener);
      return () => draftListeners.delete(listener);
    },
  };
  const fakeTasks = {
    subscribeTaskDrafts(listener: (draft: TaskDraft) => void) {
      taskDraftListeners.add(listener);
      return () => taskDraftListeners.delete(listener);
    },
  };

  const req = new EventEmitter() as unknown as IncomingMessage;
  const res = new FakeSseResponse();
  const streams = new Map<() => void, string | undefined>();

  streamEvents(req, res as unknown as ServerResponse, running.ledger, 0, streams, undefined, {
    heartbeatMs: 10_000,
    maxBufferBytes: 256,
    draftDelta: true,
    assistant: fakeAssistant as never,
    tasks: fakeTasks as never,
  });
  assert.equal(streams.size, 1);

  // First draft writes normally; then simulate socket backpressure.
  for (const fn of draftListeners) fn({ text: 'Hello' });
  res.backpressure = true;
  // Next draft triggers backpressure (res.write returns false); subsequent bursts coalesce!
  for (const fn of draftListeners) fn({ text: 'Hello world' });
  const chunksAfterPressure = res.chunks.length;
  for (const fn of draftListeners) fn({ text: 'Hello world!' });
  for (const fn of draftListeners) fn({ text: 'Hello world!! final' });
  for (const fn of taskDraftListeners) {
    fn({ taskId: 't1', turn: 1, itemId: 'i1', kind: 'text', text: 'step-1' });
    fn({ taskId: 't1', turn: 1, itemId: 'i1', kind: 'text', text: 'step-1-2-3' });
  }
  assert.equal(
    res.chunks.length,
    chunksAfterPressure,
    'ephemeral drafts must not write while backpressured',
  );

  // Once socket drains, exactly one full snapshot per coalesced draft is delivered cleanly.
  res.flushDrain();
  const flushedDrafts = res.chunks.slice(chunksAfterPressure);
  assert.equal(flushedDrafts.length, 2);
  assert.match(flushedDrafts[0]!, /"text":"Hello world!! final"/);
  assert.equal(flushedDrafts[0]!.includes('"delta"'), false);
  assert.match(flushedDrafts[1]!, /"text":"step-1-2-3"/);

  // Now simulate a completely stalled socket whose buffered bytes exceed maxBufferBytes on a durable event.
  res.backpressure = true;
  res.writableLength = 300;
  running.ledger.needsYou.put({
    id: 'github:stall-1',
    kind: 'event',
    rank: 10,
    title: 'Stalled client durable event',
    why: 'owner/repo',
    createdAt: new Date().toISOString(),
    source: 'github',
  });
  assert.equal(res.destroyed, true, 'stalled SSE socket should be destroyed immediately');
  assert.equal(streams.size, 0, 'stream should be removed from active stream registry');
  assert.equal(draftListeners.size, 0, 'draft listener must be unsubscribed');
  assert.equal(taskDraftListeners.size, 0, 'task draft listener must be unsubscribed');

  // Durable ledger event remains safely persisted for Last-Event-ID reconnect replay.
  const latestSeq = running.ledger.events.latest();
  const replayed = running.ledger.events.after(0) as Event[];
  assert.equal(replayed.at(-1)?.seq, latestSeq);
  assert.equal(replayed.at(-1)?.data.type, 'needs-you.added');
});
