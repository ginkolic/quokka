import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cacheHitPercent,
  defaultSelectedBucketIndex,
  formatExactTokens,
  formatTokens,
  formatUsageBucketLabel,
  usageGroupLabel,
  usageSharePercent,
  usageSourceLabel,
  usageSummary,
} from '../src/index.ts';

test('formatTokens and formatExactTokens format compact and full numbers cleanly', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(842), '842');
  assert.equal(formatTokens(1_000), '1K');
  assert.equal(formatTokens(12_450), '12.5K');
  assert.equal(formatTokens(142_800), '143K');
  assert.equal(formatTokens(1_840_000), '1.84M');
  assert.equal(formatTokens(14_900_000), '14.9M');
  assert.equal(formatTokens(120_000_000), '120M');
  assert.equal(formatTokens(-10), '0');
  assert.equal(formatExactTokens(142_800), '142,800');
});

test('cacheHitPercent and usageSharePercent compute bounded percentages safely', () => {
  assert.equal(cacheHitPercent({ input: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
  assert.equal(cacheHitPercent({ input: 1000, cacheRead: 0, cacheWrite: 0 }), undefined);
  assert.equal(cacheHitPercent({ input: 250, cacheRead: 750, cacheWrite: 0 }), 75);
  assert.equal(cacheHitPercent({ input: 200, cacheRead: 600, cacheWrite: 200 }), 60);

  assert.equal(usageSharePercent(0, 100), 0);
  assert.equal(usageSharePercent(1, 10_000), 1);
  assert.equal(usageSharePercent(640, 1000), 64);
  assert.equal(usageSharePercent(1200, 1000), 100);
});

test('formatUsageBucketLabel and defaultSelectedBucketIndex handle every granularity', () => {
  const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  const sample = { ...empty, total: 5000, calls: 2 };
  assert.equal(
    formatUsageBucketLabel(
      { key: '08', startAt: '2026-12-04T00:00:00Z', usage: empty },
      '4h',
      'today',
      false,
    ),
    '08时',
  );
  assert.equal(
    formatUsageBucketLabel(
      { key: '2026-12-04', startAt: '2026-12-04T00:00:00Z', usage: empty },
      'day',
      '7d',
      true,
    ),
    '今天',
  );
  assert.equal(
    formatUsageBucketLabel(
      { key: '2026-12-03', startAt: '2026-12-03T00:00:00Z', usage: empty },
      'day',
      '7d',
      false,
    ),
    '周四',
  );
  assert.equal(
    formatUsageBucketLabel(
      { key: '2026-11-20', startAt: '2026-11-20T00:00:00Z', usage: empty },
      'day',
      '30d',
      false,
    ),
    '11/20',
  );
  assert.equal(
    formatUsageBucketLabel(
      { key: '2026-11', startAt: '2026-11-01T00:00:00Z', usage: empty },
      'month',
      'all',
      false,
    ),
    '11月',
  );

  assert.equal(defaultSelectedBucketIndex([]), -1);
  assert.equal(
    defaultSelectedBucketIndex([
      { key: 'a', startAt: '2026-12-01T00:00:00Z', usage: empty },
      { key: 'b', startAt: '2026-12-02T00:00:00Z', usage: sample },
      { key: 'c', startAt: '2026-12-03T00:00:00Z', usage: empty },
    ]),
    1,
  );
  assert.equal(usageGroupLabel('background'), '后台运行');
  assert.equal(usageSourceLabel('dreaming'), '记忆整理');
  assert.equal(usageSourceLabel('triage'), '只读诊断');
});

test('usageSummary sends range and tzOffsetMinutes query params to GET /usage', async () => {
  let seenUrl = '';
  const fakeFetch: typeof fetch = async (input) => {
    seenUrl = String(input);
    return new Response(
      JSON.stringify({
        range: '30d',
        granularity: 'day',
        totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 },
        unreportedCount: 0,
        series: [],
        bySource: [],
        byModel: [],
        topTasks: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const res = await usageSummary(
    { range: '30d', tzOffsetMinutes: -480 },
    { base: 'http://127.0.0.1:4747/api', fetch: fakeFetch },
  );
  assert.equal(res.ok, true);
  assert.equal(seenUrl, 'http://127.0.0.1:4747/api/usage?range=30d&tzOffsetMinutes=-480');
});
