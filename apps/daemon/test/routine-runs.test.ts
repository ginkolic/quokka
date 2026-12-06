import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Event, Routine, RoutineRun, RoutineRunPage } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { Housekeeping } from '../src/platform/housekeeping.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { Scheduler } from '../src/routines/scheduler.ts';
import { extractRunSummary } from '../src/routines/store.ts';
import { tempDir } from './helpers.ts';

const DAY = 24 * 60 * 60_000;

async function setupDaemon(t: TestContext) {
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    routineFirstMs: 60_000,
    routineIntervalMs: 60_000,
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { running, call };
}

test('extractRunSummary derives a clean one-line conclusion from Markdown', () => {
  const md = [
    '',
    '## 榜单没有新面孔，diagram-design 一天升了 5 位',
    '',
    '| 项目 | 名次 | 日增 |',
    '| --- | --- | --- |',
    '| diagram-design | 升 5 位 | +208 |',
  ].join('\n');
  assert.equal(extractRunSummary(md), '榜单没有新面孔，diagram-design 一天升了 5 位');
});

test('running routines persists each run with summary, Markdown content, failure reason, and server-side unread state', async (t) => {
  const { running, call } = await setupDaemon(t);

  const trend = running.ledger.routines.create({
    title: 'GitHub 趋势',
    kind: 'check',
    schedule: { type: 'daily', time: '08:30', weekdays: false },
    text: '检查 GitHub 趋势',
  });
  const security = running.ledger.routines.create({
    title: '安全公告',
    kind: 'check',
    schedule: { type: 'daily', time: '08:00', weekdays: false },
    text: '检查安全公告',
  });

  const markdown = [
    '# 榜单没有新面孔，diagram-design 一天升了 5 位',
    '',
    '和昨天比，6 个项目的名次变了。',
    '',
    '- diagram-design: 升 5 位',
    '- minimind: 升 1 位',
  ].join('\n');

  const scheduler = new Scheduler({
    ledger: running.ledger,
    runCheck: async (routine) => {
      if (routine.id === security.id) {
        throw new Error('网络连接中断');
      }
      return { status: 'done', result: markdown };
    },
  });

  await scheduler.runNow(trend.id);
  await scheduler.runNow(security.id);

  // List routines shows lastRunId and hasUnreadRun.
  const list = (await (await call('GET', '/routines')).json()) as Routine[];
  const trendAfter = list.find((r) => r.id === trend.id)!;
  assert.ok(trendAfter.lastRunId);
  assert.equal(trendAfter.hasUnreadRun, true);

  // List runs for trend.
  const runsRes = await call('GET', `/routines/${trend.id}/runs`);
  assert.equal(runsRes.status, 200);
  const runsPage = (await runsRes.json()) as RoutineRunPage;
  assert.equal(runsPage.runs.length, 1);
  const firstSummary = runsPage.runs[0]!;
  assert.equal(firstSummary.id, trendAfter.lastRunId);
  assert.equal(firstSummary.status, 'done');
  assert.equal(firstSummary.summary, '榜单没有新面孔，diagram-design 一天升了 5 位');
  assert.equal(firstSummary.unread, true);
  assert.ok(Date.parse(firstSummary.finishedAt) >= Date.parse(firstSummary.startedAt));
  assert.equal('content' in firstSummary, false, 'list omits full Markdown body');

  // Detail endpoint returns full Markdown body without mutating read state.
  const detailRes = await call('GET', `/routines/${trend.id}/runs/${firstSummary.id}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as RoutineRun;
  assert.equal(detail.content, markdown);
  assert.equal(detail.unread, true);

  // Mark read updates unread state on the server and emits routine.updated for other devices.
  const seqBefore = running.ledger.events.latest();
  const readRes = await call('POST', `/routines/${trend.id}/runs/${firstSummary.id}/read`);
  assert.equal(readRes.status, 200);
  const readRun = (await readRes.json()) as RoutineRun;
  assert.equal(readRun.unread, false);
  assert.ok(readRun.readAt);

  const afterRead = running.ledger.routines.get(trend.id)!;
  assert.equal(afterRead.hasUnreadRun, undefined);
  const newEvents = running.ledger.events.after(seqBefore) as Event[];
  assert.ok(
    newEvents.some((e) => e.data.type === 'routine.updated' && e.data.routine.id === trend.id),
  );

  // Failed run records failure reason in `error`.
  const secRuns = (await (
    await call('GET', `/routines/${security.id}/runs`)
  ).json()) as RoutineRunPage;
  assert.equal(secRuns.runs.length, 1);
  assert.equal(secRuns.runs[0]!.status, 'failed');
  assert.equal(secRuns.runs[0]!.error, '网络连接中断');

  const secDetail = (await (
    await call('GET', `/routines/${security.id}/runs/${secRuns.runs[0]!.id}`)
  ).json()) as RoutineRun;
  assert.equal(secDetail.status, 'failed');
  assert.equal(secDetail.error, '网络连接中断');

  // Brief run stores both one-line summary and full Markdown content.
  const brief = running.ledger.routines.create({
    title: '每日简报',
    kind: 'brief',
    schedule: { type: 'daily', time: '09:00', weekdays: true },
    text: '',
  });
  await scheduler.runNow(brief.id);
  const briefRuns = (await (
    await call('GET', `/routines/${brief.id}/runs`)
  ).json()) as RoutineRunPage;
  assert.equal(briefRuns.runs.length, 1);
  const briefDetail = (await (
    await call('GET', `/routines/${brief.id}/runs/${briefRuns.runs[0]!.id}`)
  ).json()) as RoutineRun;
  assert.equal(briefDetail.status, 'done');
  assert.ok(briefDetail.summary.length > 0);
  assert.ok(briefDetail.content.length > 0);

  // 404s for missing routine or run.
  assert.equal((await call('GET', '/routines/missing/runs')).status, 404);
  assert.equal((await call('GET', `/routines/${trend.id}/runs/missing`)).status, 404);
  assert.equal((await call('POST', `/routines/${trend.id}/runs/missing/read`)).status, 404);
});

test('GET /routines/{id}/runs paginates newest first cleanly including same-millisecond runs', async (t) => {
  const { running, call } = await setupDaemon(t);
  const routine = running.ledger.routines.create({
    title: '依赖巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查依赖',
  });

  const base = Date.now() - 10_000;
  // Record 5 runs: runs 3 & 4 share the exact same timestamp to test deterministic tie-breaking.
  running.ledger.routines.ran(routine.id, { status: 'done', result: '第 1 期' }, base + 1000);
  running.ledger.routines.ran(routine.id, { status: 'done', result: '第 2 期' }, base + 2000);
  running.ledger.routines.ran(routine.id, { status: 'done', result: '第 3 期' }, base + 3000);
  running.ledger.routines.ran(routine.id, { status: 'done', result: '第 4 期' }, base + 3000);
  running.ledger.routines.missed(routine.id, base + 4000, '离线期间错过，已跳过', base + 4500);

  const p1 = (await (
    await call('GET', `/routines/${routine.id}/runs?limit=2`)
  ).json()) as RoutineRunPage;
  assert.deepEqual(
    p1.runs.map((r) => [r.status, r.summary]),
    [
      ['missed', '离线期间错过，已跳过'],
      ['done', '第 4 期'],
    ],
  );
  assert.equal(p1.runs[0]!.unread, false, 'missed runs are never unread');
  assert.ok(p1.nextBefore);

  const p2 = (await (
    await call('GET', `/routines/${routine.id}/runs?limit=2&before=${p1.nextBefore}`)
  ).json()) as RoutineRunPage;
  assert.deepEqual(
    p2.runs.map((r) => r.summary),
    ['第 3 期', '第 2 期'],
  );
  assert.ok(p2.nextBefore);

  const p3 = (await (
    await call('GET', `/routines/${routine.id}/runs?limit=2&before=${p2.nextBefore}`)
  ).json()) as RoutineRunPage;
  assert.deepEqual(
    p3.runs.map((r) => r.summary),
    ['第 1 期'],
  );
  assert.equal(p3.nextBefore, undefined);

  assert.equal((await call('GET', `/routines/${routine.id}/runs?limit=0`)).status, 400);
  assert.equal((await call('GET', `/routines/${routine.id}/runs?before=bad-cursor`)).status, 400);
});

test('housekeeping prunes old routine runs aligned with existing cleanup window while keeping the latest run', async (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const now = Date.now();
  const routine = ledger.routines.create(
    {
      title: '每日巡检',
      kind: 'check',
      schedule: { type: 'daily', time: '09:00', weekdays: false },
      text: '巡检',
    },
    now - 60 * DAY,
  );

  ledger.routines.ran(routine.id, { status: 'done', result: '45 天前' }, now - 45 * DAY);
  ledger.routines.ran(routine.id, { status: 'done', result: '10 天前' }, now - 10 * DAY);
  ledger.routines.ran(routine.id, { status: 'done', result: '2 天前' }, now - 2 * DAY);

  // Default (cleanup off): uses the 30-day event retention window -> 45-day run removed.
  let days: number | undefined;
  const keeper = new Housekeeping({ ledger, workspaceDays: () => days, intervalMs: 60_000 });
  await keeper.run();
  assert.deepEqual(
    ledger.routines.listRuns(routine.id)!.runs.map((r) => r.summary),
    ['2 天前', '10 天前'],
  );

  // Cleanup on with 7 days: aligns with workspaceDays -> 10-day run removed, 2-day run kept.
  days = 7;
  await keeper.run();
  assert.deepEqual(
    ledger.routines.listRuns(routine.id)!.runs.map((r) => r.summary),
    ['2 天前'],
  );

  // Even when all runs are older than retention, the newest run is always kept.
  days = 1;
  await keeper.run();
  assert.deepEqual(
    ledger.routines.listRuns(routine.id)!.runs.map((r) => r.summary),
    ['2 天前'],
  );
  await keeper.stop();
});

test('migrating a v22 ledger to v23 backfills existing routine last_run_* into routine_run cleanly', (t) => {
  const path = join(tempDir(t), 'ledger.sqlite');
  const first = Ledger.open(path);
  const now = Date.now() - 3_600_000;

  // Simulate a v22 database with pre-existing routines that have last_run_at/last_status/last_result.
  first.db.exec(`
    DROP TABLE routine_run;
    DROP TABLE task_research;
    DROP TRIGGER IF EXISTS approval_prepared;
    ALTER TABLE approval DROP COLUMN reply_to;
    ALTER TABLE task DROP COLUMN mandate;
    ALTER TABLE task DROP COLUMN inline;
    ALTER TABLE chat_attachment DROP COLUMN kind;
    ALTER TABLE chat_attachment DROP COLUMN filename;
    DROP TABLE IF EXISTS local_mount;
    ALTER TABLE needs_you DROP COLUMN triage;
    ALTER TABLE task DROP COLUMN session_resume_failed;
    ALTER TABLE task_turn DROP COLUMN session_fresh;
    ALTER TABLE task_proposal DROP COLUMN context_items;
    ALTER TABLE chat_message DROP COLUMN internal;
    ALTER TABLE task DROP COLUMN result_summary;
    PRAGMA user_version = 22;
  `);
  first.db
    .prepare(
      `INSERT INTO routine
         (id, title, kind, schedule, text, enabled, confirmed, next_run_at, last_run_at,
          last_status, last_result, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'old-ok',
      'GitHub 趋势',
      'check',
      JSON.stringify({ type: 'daily', time: '08:30', weekdays: false }),
      '看趋势',
      now + DAY,
      now,
      'done',
      '榜单没有变化',
      now - DAY,
      now,
    );
  first.db
    .prepare(
      `INSERT INTO routine
         (id, title, kind, schedule, text, enabled, confirmed, next_run_at, last_run_at,
          last_status, last_result, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'old-fail',
      '安全公告',
      'check',
      JSON.stringify({ type: 'daily', time: '08:00', weekdays: false }),
      '看公告',
      now + DAY,
      now,
      'failed',
      '请求超时',
      now - DAY,
      now,
    );
  first.close();

  // Reopen triggers migration 23.
  const migrated = Ledger.open(path);
  t.after(() => migrated.close());

  const okRoutine = migrated.routines.get('old-ok')!;
  assert.equal(okRoutine.lastRunId, 'legacy-old-ok');
  assert.equal(okRoutine.hasUnreadRun, undefined, 'migrated historical runs start read');
  const okPage = migrated.routines.listRuns('old-ok')!;
  assert.equal(okPage.runs.length, 1);
  assert.equal(okPage.runs[0]!.summary, '榜单没有变化');
  assert.equal(okPage.runs[0]!.status, 'done');
  assert.equal(okPage.runs[0]!.unread, false);
  const okDetail = migrated.routines.getRun('old-ok', 'legacy-old-ok')!;
  assert.equal(okDetail.content, '榜单没有变化');

  const failDetail = migrated.routines.getRun('old-fail', 'legacy-old-fail')!;
  assert.equal(failDetail.status, 'failed');
  assert.equal(failDetail.error, '请求超时');
  assert.equal(failDetail.summary, '请求超时');
});
