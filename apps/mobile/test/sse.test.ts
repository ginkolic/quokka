import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MobileEventSource, SseParser, type ParsedSseEvent } from '../src/lib/sse.ts';

test('SseParser handles message, named draft/reset events, comments, CRLF and multi-line data', () => {
  const events: ParsedSseEvent[] = [];
  const parser = new SseParser((ev) => events.push(ev));

  parser.feed(': keep-alive\n\n');
  parser.feed('id: 42\r\ndata: {"seq":42}\r\n\r\n');
  parser.feed('event: draft\ndata: {"text":"你好"}\n\n');
  parser.feed('event: reset\ndata: {}\n\n');
  parser.feed('data: line1\ndata: line2\n\n');

  assert.equal(parser.lastId, '42');
  assert.deepEqual(events, [
    { type: 'message', id: '42', data: '{"seq":42}' },
    { type: 'draft', id: '42', data: '{"text":"你好"}' },
    { type: 'reset', id: '42', data: '{}' },
    { type: 'message', id: '42', data: 'line1\nline2' },
  ]);
});

test('MobileEventSource streams chunked UTF-8 Chinese text and fires open/message/draft/reset', async () => {
  const encoder = new TextEncoder();
  const full = encoder.encode(
    'id: 1\ndata: {"hello":"中文"}\n\nevent: draft\ndata: {"text":"流式回复"}\n\nevent: reset\ndata: {}\n\n',
  );
  // Split right inside multi-byte UTF-8 sequences to verify streaming TextDecoder.
  const chunks = [full.slice(0, 19), full.slice(19, 45), full.slice(45)];
  let opened = false;
  const messages: string[] = [];
  const drafts: string[] = [];
  let resets = 0;

  let capturedHeaders: HeadersInit | undefined;
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = init?.headers;
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[i++];
        if (next) controller.enqueue(next);
        else controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }) as typeof globalThis.fetch;

  const es = new MobileEventSource('https://desk.tail.ts.net/api/events?after=0', {
    headers: { authorization: 'Bearer qkd_test' },
    fetch: fakeFetch,
    watchdogMs: 5000,
  });
  es.onopen = () => {
    opened = true;
  };
  es.onmessage = (ev) => messages.push(ev.data);
  es.addEventListener('draft', (ev) => drafts.push(ev.data));
  es.addEventListener('reset', () => {
    resets++;
  });

  await new Promise((r) => setTimeout(r, 30));
  es.close();

  assert.equal(opened, true);
  assert.deepEqual(capturedHeaders, {
    authorization: 'Bearer qkd_test',
    accept: 'text/event-stream',
    'cache-control': 'no-cache',
  });
  assert.deepEqual(messages, ['{"hello":"中文"}']);
  assert.deepEqual(drafts, ['{"text":"流式回复"}']);
  assert.equal(resets, 1);
});

test('MobileEventSource watchdog closes silent connections and notifies onerror', async () => {
  let errored = false;
  const fakeFetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Never sends any bytes: simulates a dead mobile NAT socket.
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof globalThis.fetch;

  const es = new MobileEventSource('https://desk.tail.ts.net/api/events?after=0', {
    fetch: fakeFetch,
    watchdogMs: 30,
  });
  es.onerror = () => {
    errored = true;
  };

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(errored, true);
  assert.equal(es.readyState, 2);
});
