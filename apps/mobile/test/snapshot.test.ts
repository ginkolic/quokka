import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import { parseSnapshot, serializeSnapshot } from '../src/lib/snapshot-codec.ts';

test('serializeSnapshot trims drafts, caps history, and round-trips cleanly', () => {
  const empty: NeedsYouState = {
    items: undefined,
    approvals: {},
    settled: {},
    tasks: [],
    assistant: undefined,
    routines: undefined,
    settings: undefined,
    connection: 'connecting',
  };
  assert.equal(serializeSnapshot(empty), undefined);

  const messages = Array.from({ length: 65 }, (_, i) => ({
    id: i + 1,
    at: '2026-11-28T10:00:00.000Z',
    role: 'user' as const,
    text: `m${i + 1}`,
  }));
  const live: NeedsYouState = {
    items: [
      {
        id: 'gh:1',
        kind: 'event',
        title: 'CI failed',
        why: 'check',
        createdAt: '2026-11-28T10:00:00.000Z',
      },
    ],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: {
      replying: true,
      draft: 'partial stream',
      draftStatus: 'thinking',
      runtime: 'pi · openrouter/m',
      messages,
    },
    routines: [],
    settings: undefined,
    connection: 'live',
  };

  const encoded = serializeSnapshot(live, 1234);
  assert.ok(encoded);
  const parsed = parseSnapshot(encoded);
  assert.ok(parsed);
  // The time it was saved comes back too: offline, the app says how old the screen is.
  assert.equal(parsed.savedAt, 1234);
  const restored = parsed.state;
  assert.equal(restored.items?.length, 1);
  assert.equal(restored.assistant?.replying, false);
  assert.equal(restored.assistant?.draft, '');
  assert.equal(restored.assistant?.messages.length, 50);
  assert.equal(restored.assistant?.messages[0]?.id, 16);
  assert.equal(restored.assistant?.runtime, 'pi · openrouter/m');
});

test('parseSnapshot rejects malformed or incompatible payloads', () => {
  assert.equal(parseSnapshot(undefined), undefined);
  assert.equal(parseSnapshot('{bad json'), undefined);
  assert.equal(parseSnapshot(JSON.stringify({ v: 99, state: { items: [] } })), undefined);
  assert.equal(parseSnapshot(JSON.stringify({ v: 1, state: {} })), undefined);
});
