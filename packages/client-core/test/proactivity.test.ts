import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createQuokkaClient } from '../src/index.ts';

test('createQuokkaClient wires every proactivity control-plane endpoint with auth headers and bodies', async () => {
  const calls: Array<{ url: string; method: string; body?: string; auth?: string | null }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      auth: headers.get('authorization'),
    });
    if (url.endsWith('/proactivity/loops') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/proactivity/spec/rollback')) {
      return new Response(
        JSON.stringify({
          version: 1,
          status: 'active',
          rationale: 'v1',
          spec: {
            interruptUtilityThreshold: 0.2,
            baseInterruptCost: 0.2,
            activeFocusPenalty: 0.28,
            focusWindowMs: 480_000,
            waitBaseMs: 300_000,
            maxDailyInterrupts: 5,
            maxDailyPreps: 3,
            maxDailyInquiries: 2,
            prepMinPAct: 0.45,
            inquireMinPAct: 0.35,
            suppressBaseHours: 24,
          },
          proposedBy: 'system',
          createdAt: '2026-12-01T00:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (init?.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createQuokkaClient({
    base: 'http://127.0.0.1:4123/api',
    token: 'tok-proactive',
    fetch: fakeFetch,
  });

  assert.equal((await client.proactivityLoops()).ok, true);
  assert.equal((await client.confirmProactivityLoop('loop/1')).ok, true);
  assert.equal((await client.updateProactivityLoop('loop-1', { autonomyCeiling: 'D2' })).ok, true);
  assert.equal((await client.archiveProactivityLoop('loop-1')).ok, true);
  assert.equal((await client.proactivityWarmContext()).ok, true);
  assert.equal((await client.removeProactivityWarmContext('wc-1')).ok, true);
  assert.equal((await client.proactivitySpec()).ok, true);
  const rb = await client.rollbackProactivitySpec(1);
  assert.equal(rb.ok, true);
  if (rb.ok) assert.equal(rb.value.version, 1);
  assert.equal((await client.proactivityEvolutionRuns()).ok, true);
  assert.equal((await client.runProactivityEvolution()).ok, true);
  assert.equal((await client.proactivityStats()).ok, true);

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.replace('http://127.0.0.1:4123', '')}`),
    [
      'GET /api/proactivity/loops',
      'POST /api/proactivity/loops/loop%2F1/confirm',
      'PATCH /api/proactivity/loops/loop-1',
      'DELETE /api/proactivity/loops/loop-1',
      'GET /api/proactivity/warm-context',
      'DELETE /api/proactivity/warm-context/wc-1',
      'GET /api/proactivity/spec',
      'POST /api/proactivity/spec/rollback',
      'GET /api/proactivity/evolution',
      'POST /api/proactivity/evolution/run',
      'GET /api/proactivity/stats',
    ],
  );
  assert.ok(calls.every((c) => c.auth === 'Bearer tok-proactive'));
  assert.equal(calls[2]?.body, JSON.stringify({ autonomyCeiling: 'D2' }));
  assert.equal(calls[7]?.body, JSON.stringify({ version: 1 }));
});
