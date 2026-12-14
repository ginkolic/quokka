import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQueue, serializeQueue, type QueuedMessage } from '../src/lib/queue-codec.ts';

test('waiting messages survive closing the app and come back as not sent', () => {
  const queue: QueuedMessage[] = [
    { id: 3, text: '断网时写的', state: 'offline', refs: { project: '支付' } as never },
    { id: 4, text: '第二条', state: 'queued', attachments: [{ id: 'a', uri: 'file:///a.png' }] },
  ];
  const restored = parseQueue(serializeQueue(queue));
  assert.deepEqual(
    restored,
    queue.map((item) => ({ ...item, state: 'held' })),
  );
});

test('an empty queue leaves nothing on disk, and a damaged file is ignored', () => {
  assert.equal(serializeQueue([]), undefined);
  assert.deepEqual(parseQueue(undefined), []);
  assert.deepEqual(parseQueue('{bad'), []);
  assert.deepEqual(parseQueue(JSON.stringify({ v: 9, queue: [{ id: 1, text: 'x' }] })), []);
  assert.deepEqual(parseQueue(JSON.stringify({ v: 1, queue: [{ text: 'no id' }, null] })), []);
});
