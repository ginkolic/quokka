import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import type { Approval, Routine } from '@quokka/protocol';
import { parseQuietCheckReply } from '../src/assistant/assistant.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { composeBrief } from '../src/routines/brief.ts';
import { describeSchedule, nextRun, parseSchedule } from '../src/routines/schedule.ts';
import {
  BRIEF_CONFIRM_ID,
  ensureBrief,
  Scheduler,
  type CheckRunContext,
} from '../src/routines/scheduler.ts';
import { tempDir } from './helpers.ts';

const local = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min).getTime();

test('schedules: the next run, in words, and nothing too frequent or malformed', () => {
  const weekdays = parseSchedule({ type: 'daily', time: '09:00', weekdays: true });
  // Friday 2026-11-27 10:00 → Monday 09:00.
  assert.equal(nextRun(weekdays, local(2026, 11, 27, 10)), local(2026, 11, 30, 9));
  // Before nine on a weekday: the same day.
  assert.equal(nextRun(weekdays, local(2026, 11, 26, 8, 59)), local(2026, 11, 26, 9));
  const daily = parseSchedule({ type: 'daily', time: '23:30', weekdays: false });
  assert.equal(nextRun(daily, local(2026, 11, 28, 23, 30)), local(2026, 11, 29, 23, 30));
  const every = parseSchedule({ type: 'every', minutes: 60 });
  assert.equal(nextRun(every, 1000), 1000 + 3_600_000);
  const once = parseSchedule({ type: 'once', at: new Date(local(2026, 11, 27, 15)).toISOString() });
  assert.equal(nextRun(once, local(2026, 11, 27, 14)), local(2026, 11, 27, 15));
  assert.equal(nextRun(once, local(2026, 11, 27, 15)), undefined);
  assert.equal(describeSchedule(weekdays), '工作日 09:00');

  // Sunday 1 p.m. → Friday 5 p.m.; Friday after 5 → a week later.
  const friday = parseSchedule({ type: 'daily', time: '17:00', days: [5] });
  assert.equal(nextRun(friday, local(2026, 12, 13, 13)), local(2026, 12, 18, 17));
  assert.equal(nextRun(friday, local(2026, 12, 18, 17)), local(2026, 12, 25, 17));
  assert.equal(describeSchedule(friday), '每周五 17:00');
  const twice = parseSchedule({ type: 'daily', time: '10:00', days: [7, 1, 1] });
  assert.deepEqual(twice, { type: 'daily', time: '10:00', weekdays: false, days: [1, 7] });
  assert.equal(describeSchedule(twice), '每周一、周日 10:00');
  assert.deepEqual(parseSchedule({ type: 'daily', time: '10:00', days: [1, 2, 3, 4, 5] }), {
    type: 'daily',
    time: '10:00',
    weekdays: true,
  });
  for (const days of [[], [0], [8], ['5'], 5])
    assert.throws(() => parseSchedule({ type: 'daily', time: '10:00', days }), /时间设置不对/);
  assert.equal(describeSchedule(daily), '每天 23:30');
  assert.equal(describeSchedule(every), '每 60 分钟');
  assert.equal(describeSchedule(once), '11月27日 15:00');
  assert.equal(describeSchedule({ type: 'once', at: 'invalid' }), '');
  for (const bad of [
    { type: 'every', minutes: 5 },
    { type: 'every', minutes: 1.5 },
    { type: 'daily', time: '25:00' },
    { type: 'daily', time: '9:00' },
    { type: 'once', at: 'tomorrow' },
    { type: 'cron', expr: '* * * * *' },
    null,
  ])
    assert.throws(() => parseSchedule(bad), /时间设置不对/);
});

function openLedger(t: TestContext) {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  return ledger;
}

test('the brief is created once, weekdays at nine, and deleting it clears confirmation without recreating it', (t) => {
  const ledger = openLedger(t);
  ensureBrief(ledger);
  ensureBrief(ledger);
  const briefs = ledger.routines.list().filter((r) => r.kind === 'brief');
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0]!.when, '工作日 09:00');
  assert.equal(briefs[0]!.confirmed, false);
  const item = ledger.needsYou.get(BRIEF_CONFIRM_ID)!;
  assert.equal(item.title, '早报会在工作日 09:00 送到');
  assert.equal(item.url, '/routines');

  assert.equal(ledger.routines.remove(briefs[0]!.id), true);
  assert.equal(ledger.needsYou.get(BRIEF_CONFIRM_ID), undefined);
  ensureBrief(ledger);
  assert.equal(ledger.routines.list().filter((r) => r.kind === 'brief').length, 0);
});

test('the brief lists what waits, how tasks went and today’s reminders; outside text stays plain', (t) => {
  const ledger = openLedger(t);
  const now = Date.now();
  ledger.needsYou.put({
    id: 'github:1',
    kind: 'event',
    rank: 30,
    title: 'Click [here](javascript:alert(1)) **now**',
    why: 'owner/repo 有人 @ 你',
    createdAt: new Date(now - 60_000).toISOString(),
    source: 'github',
  });
  const task = ledger.tasks.create({
    title: '修 lint',
    goal: 'g',
    runtime: 'agy',
    repository: '/r',
  });
  ledger.tasks.update(task.id, { status: 'done', summary: 'ok' });
  const quiet = composeBrief(openLedger(t), now - 86_400_000, now);
  assert.equal(quiet.text, '自上次早报以来没有新的事，也没有进行中的任务。');
  const brief = composeBrief(ledger, now - 86_400_000, now + 1000);
  assert.match(brief.text, /\*\*需要你（1 项，新增 1 项）\*\*/);
  assert.match(brief.text, /\\\[here\\\]\\\(javascript:alert\\\(1\\\)\\\) \\\*\\\*now\\\*\\\*/);
  assert.equal(brief.text.includes('[here](javascript'), false);
  assert.match(brief.text, /完成：修 lint/);
  assert.equal(brief.summary, '1 项需要你，1 个任务完成，0 个失败');
});

test('a reminder says its text in Needs you and not in the conversation; a one-off then stops', async (t) => {
  const ledger = openLedger(t);
  const routine = ledger.routines.create(
    {
      title: '交周报',
      kind: 'reminder',
      schedule: { type: 'once', at: new Date(Date.now() + 60_000).toISOString() },
      text: '下午 3 点交周报',
    },
    Date.now(),
  );
  const scheduler = new Scheduler({ ledger, runCheck: async () => 'busy' });
  await scheduler.tick(Date.now());
  assert.equal(ledger.needsYou.get(`routine:${routine.id}`), undefined, 'not yet');
  await scheduler.tick(Date.now() + 120_000);
  assert.equal(ledger.chat.recent().length, 0);
  assert.equal(ledger.needsYou.get(`routine:${routine.id}`)!.title, '下午 3 点交周报');
  const after = ledger.routines.get(routine.id)!;
  assert.equal(after.lastStatus, 'done');
  assert.equal(after.enabled, false);
  assert.equal(after.nextRunAt, undefined);
  assert.equal(after.report, undefined, 'a reminder is not a report to read');
  assert.equal(after.hasUnreadRun, undefined);
  assert.equal(ledger.routines.getRun(routine.id, after.lastRunId!)!.content, '下午 3 点交周报');
});

test('reminders: one-off catches up with original time noted; repeating catches up within 1h and misses past 1h', async (t) => {
  const ledger = openLedger(t);
  const base = local(2026, 11, 27, 9, 0);

  // One-off reminder missed by 3 hours still delivers once with original time noted.
  const onceLate = ledger.routines.create(
    {
      title: '交报销',
      kind: 'reminder',
      schedule: { type: 'once', at: new Date(base).toISOString() },
      text: '交报销单',
    },
    base - 60_000,
  );

  // Repeating reminder missed by 30 minutes (within 1h grace, >10m late) delivers with delay note.
  const repeatWithin = ledger.routines.create(
    {
      title: '站起来走走',
      kind: 'reminder',
      schedule: { type: 'daily', time: '11:30', weekdays: false },
      text: '活动一下',
    },
    base,
  );

  // Repeating reminder missed by 3 hours (>1h grace) is recorded as missed quietly.
  const repeatExpired = ledger.routines.create(
    {
      title: '吃药',
      kind: 'reminder',
      schedule: { type: 'daily', time: '09:00', weekdays: false },
      text: '吃早饭药',
    },
    base - 60_000,
  );

  const now = local(2026, 11, 27, 12, 0);
  const scheduler = new Scheduler({ ledger, runCheck: async () => 'busy' });
  await scheduler.tick(now);
  await scheduler.tick(now);

  // Only onceLate and repeatWithin reach Needs you; repeatExpired stayed quiet.
  assert.equal(ledger.chat.recent().length, 0);
  const said = (id: string) =>
    ledger.routines.getRun(id, ledger.routines.get(id)!.lastRunId!)!.content;
  assert.equal(said(onceLate.id), '（原定 09:00）交报销单');
  assert.match(ledger.needsYou.get(`routine:${onceLate.id}`)!.why, /原定 09:00/);
  const onceAfter = ledger.routines.get(onceLate.id)!;
  assert.equal(onceAfter.lastStatus, 'done');
  assert.equal(onceAfter.lastResult, '已补发提醒（原定 09:00）');
  assert.equal(onceAfter.enabled, false);

  assert.equal(said(repeatWithin.id), '（原定 11:30）活动一下');
  assert.match(ledger.needsYou.get(`routine:${repeatWithin.id}`)!.why, /原定 11:30/);
  const withinAfter = ledger.routines.get(repeatWithin.id)!;
  assert.equal(withinAfter.lastStatus, 'done');
  assert.ok(Date.parse(withinAfter.nextRunAt!) > now);

  assert.equal(ledger.needsYou.get(`routine:${repeatExpired.id}`), undefined);
  const expiredAfter = ledger.routines.get(repeatExpired.id)!;
  assert.equal(expiredAfter.lastStatus, 'missed');
  assert.equal(expiredAfter.lastResult, '离线期间错过，已跳过');
  assert.equal(Date.parse(expiredAfter.lastRunAt!), base);
  assert.equal(Date.parse(expiredAfter.nextRunAt!), local(2026, 11, 28, 9, 0));
});

test('brief: catches up within 6h on the same local day, misses beyond 6h or across midnight', async (t) => {
  const ledger = openLedger(t);
  const morning = local(2026, 11, 27, 9, 0);
  const briefSameDay = ledger.routines.create(
    {
      title: '早报',
      kind: 'brief',
      schedule: { type: 'daily', time: '09:00', weekdays: false },
      text: '',
    },
    morning - 60_000,
  );
  const scheduler = new Scheduler({ ledger, runCheck: async () => 'busy' });

  // 5h30m late on the same day -> catches up once.
  const within = local(2026, 11, 27, 14, 30);
  await scheduler.tick(within);
  const sent = ledger.routines.get(briefSameDay.id)!;
  assert.equal(sent.lastStatus, 'done');
  assert.equal(sent.report?.unread, true);
  assert.equal(sent.report?.runId, sent.lastRunId);
  assert.equal(
    ledger.needsYou.get(`routine:${briefSameDay.id}`),
    undefined,
    'a brief asks nothing',
  );
  assert.equal(ledger.chat.recent().length, 0);

  // Next day 09:00 missed until 16:00 (7h late) -> skipped as missed; lastRunAt stays at 09:00.
  const tooLate = local(2026, 11, 28, 16, 0);
  await scheduler.tick(tooLate);
  const afterLate = ledger.routines.get(briefSameDay.id)!;
  assert.equal(afterLate.lastStatus, 'missed');
  assert.equal(Date.parse(afterLate.lastRunAt!), local(2026, 11, 28, 9, 0));
  assert.equal(Date.parse(afterLate.nextRunAt!), local(2026, 11, 29, 9, 0));
  assert.equal(afterLate.report?.runId, sent.lastRunId, 'the unread brief still shows');

  // Late-night brief crossing midnight (23:00 -> next day 00:30, only 1.5h late) -> missed.
  const nightBrief = ledger.routines.create(
    {
      title: '晚报',
      kind: 'brief',
      schedule: { type: 'daily', time: '23:00', weekdays: false },
      text: '',
    },
    local(2026, 11, 27, 22, 0),
  );
  await scheduler.tick(local(2026, 11, 28, 0, 30));
  assert.equal(ledger.routines.get(nightBrief.id)!.lastStatus, 'missed');
});

test('checks: fail closed past 10m grace; a missed one-off check asks in Needs you and can still run manually', async (t) => {
  const ledger = openLedger(t);
  const base = local(2026, 11, 27, 10, 0);
  const withinCheck = ledger.routines.create(
    {
      title: '短延迟检查',
      kind: 'check',
      schedule: { type: 'daily', time: '10:00', weekdays: false },
      text: '检查状态',
    },
    base - 60_000,
  );
  const repeatingExpired = ledger.routines.create(
    {
      title: '凌晨清理',
      kind: 'check',
      schedule: { type: 'daily', time: '03:00', weekdays: false },
      text: '低峰清理',
    },
    local(2026, 11, 27, 2, 0),
  );
  const onceExpired = ledger.routines.create(
    {
      title: '检查发布窗口',
      kind: 'check',
      schedule: { type: 'once', at: new Date(local(2026, 11, 27, 9, 0)).toISOString() },
      text: '看发布状态',
    },
    local(2026, 11, 27, 8, 0),
  );

  const ran: { id: string; context: CheckRunContext | undefined }[] = [];
  const scheduler = new Scheduler({
    ledger,
    runCheck: async (routine, context) => {
      ran.push({ id: routine.id, context });
      return { status: 'done', result: 'ok' };
    },
  });

  // 8 minutes past 10:00: withinCheck runs; 03:00 and 09:00 are past 10m grace and must NOT run.
  const now = local(2026, 11, 27, 10, 8);
  await scheduler.tick(now);
  assert.equal(ran.length, 1);
  assert.equal(ran[0]!.id, withinCheck.id);
  assert.equal(ran[0]!.context?.scheduledAt, base);
  assert.equal(ran[0]!.context?.now, now);

  const repAfter = ledger.routines.get(repeatingExpired.id)!;
  assert.equal(repAfter.lastStatus, 'missed');
  assert.equal(Date.parse(repAfter.lastRunAt!), local(2026, 11, 27, 3, 0));
  assert.equal(Date.parse(repAfter.nextRunAt!), local(2026, 11, 28, 3, 0));
  assert.equal(ledger.needsYou.get(`routine:${repeatingExpired.id}`), undefined);

  const onceAfter = ledger.routines.get(onceExpired.id)!;
  assert.equal(onceAfter.lastStatus, 'missed');
  assert.equal(onceAfter.enabled, false);
  assert.equal(onceAfter.nextRunAt, undefined);
  assert.equal(ledger.chat.recent().length, 0);
  assert.match(
    ledger.routines.getRun(onceExpired.id, onceAfter.lastRunId!)!.content,
    /原定 09:00 的定时检查「检查发布窗口」在离线期间错过了/,
  );
  const missedItem = ledger.needsYou.get(`routine:${onceExpired.id}`)!;
  assert.equal(missedItem.url, '/routines');
  assert.match(missedItem.why, /原定 09:00/);

  // User can still run the missed one-off check manually via runNow().
  await scheduler.runNow(onceExpired.id);
  assert.equal(ran.length, 2);
  assert.equal(ran[1]!.id, onceExpired.id);
  assert.equal(ran[1]!.context?.scheduledAt, undefined);
  assert.equal(ledger.routines.get(onceExpired.id)!.lastStatus, 'done');
});

test('scheduler waits for its startup settle delay before the first tick', async (t) => {
  const ledger = openLedger(t);
  const now = Date.now();
  ledger.routines.create(
    {
      title: '启动检查',
      kind: 'reminder',
      schedule: { type: 'once', at: new Date(now - 1000).toISOString() },
      text: '来了',
    },
    now - 2000,
  );
  const scheduler = new Scheduler({
    ledger,
    runCheck: async () => 'busy',
    firstMs: 80,
    intervalMs: 500,
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ledger.needsYou.list().length, 0, 'does not fire immediately on startup');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ledger.needsYou.list().length, 1, 'fires once the settle delay passes');
});

/** A daemon with an assistant on pi's faux provider and routines checked often. */
async function setup(t: TestContext, gateExpireMs = 200) {
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const running = await startDaemon({
    stateDir: join(tempDir(t), 'state'),
    gate: { expireMs: gateExpireMs },
    routineIntervalMs: 50,
    routineFirstMs: 0,
    assistantRuntime: async () => ({
      label: 'pi · faux',
      thinking: 'off' as const,
      models,
      model: faux.getModel(),
      apiKey: 'k',
    }),
    pluginsOn: ['github'],
    github: { run: async () => '[]', clone: async () => {} },
    runTurn: async () => ({ stopReason: 'end_turn', text: 'ok' }),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const script = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
  const until = async <T>(read: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out');
  };
  return { running, call, script, until };
}

test('the Routines API: the brief’s time is kept or changed, it runs on request, and it can be deleted', async (t) => {
  const { running, call, until } = await setup(t);
  const [brief] = (await (await call('GET', '/routines')).json()) as Routine[];
  assert.equal(brief!.kind, 'brief');
  assert.ok(running.ledger.needsYou.get(BRIEF_CONFIRM_ID));

  const changed = await call('PATCH', `/routines/${brief!.id}`, {
    schedule: { type: 'daily', time: '08:30', weekdays: true },
  });
  assert.equal(changed.status, 200);
  const updated = (await changed.json()) as Routine;
  assert.equal(updated.when, '工作日 08:30');
  assert.equal(updated.confirmed, true);
  assert.equal(
    running.ledger.needsYou.get(BRIEF_CONFIRM_ID),
    undefined,
    'confirming removes the item',
  );
  assert.equal(
    (await call('PATCH', `/routines/${brief!.id}`, { schedule: { type: 'every', minutes: 1 } }))
      .status,
    400,
  );

  const paused = (await (
    await call('PATCH', `/routines/${brief!.id}`, { enabled: false })
  ).json()) as Routine;
  assert.equal(paused.enabled, false);

  assert.equal((await call('POST', `/routines/${brief!.id}/run`)).status, 200);
  const report = await until(() => running.ledger.routines.get(brief!.id)!.report);
  assert.equal(report.unread, true);
  assert.equal(running.assistant.view().messages.length, 0);
  assert.equal(running.ledger.needsYou.get(`routine:${brief!.id}`), undefined);

  assert.equal((await call('DELETE', `/routines/${brief!.id}`)).status, 204);
  assert.deepEqual(await (await call('GET', '/routines')).json(), []);
  ensureBrief(running.ledger);
  assert.deepEqual(await (await call('GET', '/routines')).json(), []);

  const audit = running.ledger.audit.list({}).filter((row) => row.tool === 'routine.update');
  // The new time and the pause; the refused schedule never reached the gate.
  assert.equal(audit.length, 2);
  assert.ok(audit.every((row) => row.decidedBy === 'user'));
  const deleteAudit = running.ledger.audit.list({}).filter((row) => row.tool === 'routine.delete');
  assert.equal(deleteAudit.length, 1);
  assert.equal(deleteAudit[0]!.decidedBy, 'user');
  assert.equal((await call('GET', '/routines/nope')).status, 404);
});

test('the assistant sets up a reminder only once the user approves it on a card', async (t) => {
  const { running, call, script, until } = await setup(t);
  const at = new Date(Date.now() + 3_600_000).toISOString();
  script(
    fauxAssistantMessage(
      [fauxToolCall('create_routine', { title: '交周报', kind: 'reminder', text: '交周报', at })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('等你批准。')]),
  );
  await call('POST', '/assistant/messages', { text: '一小时后提醒我交周报' });
  const card = await until(() => running.gate.list()[0]);
  assert.match(card.what, /^新建例行任务「交周报」（\d+月\d+日 \d\d:\d\d）$/);
  assert.equal(running.ledger.routines.list().filter((r) => r.kind === 'reminder').length, 0);
  running.gate.decide(card.id, 'once');
  const created = await until(() =>
    running.ledger.routines.list().find((r) => r.kind === 'reminder'),
  );
  assert.equal(created.text, '交周报');
  assert.equal(created.nextRunAt, at);
});

test('the assistant can delete the daily brief once the user approves it on a card', async (t) => {
  const { running, call, script, until } = await setup(t);
  running.gate.setMode('ask');
  const [brief] = running.ledger.routines.list();
  assert.equal(brief!.kind, 'brief');
  script(
    fauxAssistantMessage([fauxToolCall('delete_routine', { id: brief!.id })], {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage([fauxText('已请求删除早报，等你批准。')]),
  );
  await call('POST', '/assistant/messages', { text: '删掉早报' });
  const card = await until(() => running.gate.list()[0]);
  assert.equal(card.what, '删除例行任务「早报」');
  assert.equal(card.where, '早报');
  running.gate.decide(card.id, 'once');
  await until(() => (running.ledger.routines.list().length === 0 ? true : undefined));
  assert.equal(running.ledger.needsYou.get(BRIEF_CONFIRM_ID), undefined);
});

test('a check runs with nobody watching: a card it raises expires, and its report says so', async (t) => {
  const { running, script, until } = await setup(t);
  // The model is set up, so the default would be Auto; this is about a card nobody answers.
  running.gate.setMode('ask');
  script(
    (context) => {
      const serialized = JSON.stringify(context.messages);
      assert.match(serialized, /Nobody is watching/);
      assert.match(serialized, /scheduled for /);
      return fauxAssistantMessage(
        [fauxToolCall('start_task', { title: 'x', goal: 'y', repository: 'owner/repo' })],
        { stopReason: 'toolUse' },
      );
    },
    fauxAssistantMessage([fauxText('已请求开任务，等确认。')]),
  );
  const routine = running.ledger.routines.create(
    { title: '看 CI', kind: 'check', schedule: { type: 'every', minutes: 60 }, text: '看看 CI' },
    Date.now() - 3_600_000,
  );
  const report = () => {
    const runId = running.ledger.routines.get(routine.id)!.lastRunId;
    return runId ? running.ledger.routines.getRun(routine.id, runId) : undefined;
  };
  const expired = await until(() =>
    report()?.content.includes('卡片已过期') ? report() : undefined,
  );
  assert.equal(
    expired.content,
    '已请求开任务，等确认。\n\n开始任务「x」没有执行：当时没人确认，卡片已过期。',
  );
  assert.equal(expired.unread, true);
  assert.equal(running.ledger.tasks.list().length, 0);
  const ran = running.ledger.routines.get(routine.id)!;
  assert.equal(ran.lastStatus, 'done');
  assert.equal(ran.lastResult, '已请求开任务，等确认。');
  assert.equal(running.assistant.view().messages.length, 0, 'nothing in the conversation');
});

test('a task started from a routine proposal stays unwatched on settled approvals and emits a visible completion notice', async (t) => {
  const { running, call, script, until } = await setup(t, 60_000);
  const settledEvents: Approval[] = [];
  const stopEvents = running.ledger.events.subscribe((event) => {
    if (event.data.type === 'approval.updated' && event.data.approval.state !== 'waiting') {
      settledEvents.push(event.data.approval);
    }
  });
  t.after(stopEvents);

  script(
    fauxAssistantMessage(
      [fauxToolCall('start_task', { title: '例行巡检任务', goal: '整理今日变更' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已提出巡检任务，等待确认。')]),
  );
  const routine = running.ledger.routines.create({
    title: '巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查并整理变更',
  });
  const outcome = await running.assistant.runRoutine(routine);
  assert.ok(outcome !== 'busy');
  assert.equal(outcome.status, 'done');

  // The routine turn is internal, so its proposal never appears on any visible chat message.
  assert.equal(running.assistant.view().messages.length, 0);
  const [waitingCard] = running.gate.list();
  assert.ok(waitingCard);
  assert.ok(waitingCard.expiresAt, 'routine proposal approval is unwatched and carries expiresAt');
  assert.equal(waitingCard.routineId, routine.id);
  assert.equal(waitingCard.routineTitle, routine.title);
  assert.deepEqual(waitingCard.answers, ['once', 'deny']);
  assert.equal(waitingCard.reasonCode, 'proposal_unwatched');
  assert.equal(waitingCard.proposal?.reasonCode, 'proposal_unwatched');

  // Routine proposals are not main-conversation handoff cards and cannot be revised into chat.
  const badRevise = await call('POST', `/approvals/${waitingCard.id}/decision`, {
    answer: 'revise',
    feedback: '改一下',
  });
  assert.equal(badRevise.status, 400);

  // Approving the routine proposal preserves provenance and creates a routine-originated task.
  const decideRes = await call('POST', `/approvals/${waitingCard.id}/decision`, {
    answer: 'once',
  });
  assert.equal(decideRes.status, 200);
  const started = (await decideRes.json()) as Approval;
  assert.equal(started.state, 'approved');
  assert.equal(started.expiresAt, waitingCard.expiresAt);
  assert.equal(started.routineId, routine.id);
  assert.equal(started.routineTitle, routine.title);
  assert.equal(started.reasonCode, 'proposal_unwatched');
  assert.equal(started.proposal?.state, 'started');
  assert.equal(started.proposal?.reasonCode, 'proposal_unwatched');
  assert.ok(started.proposal?.taskId);

  const taskId = started.proposal!.taskId!;
  const settledTask = await running.tasks.settled(taskId);
  assert.equal(settledTask?.origin?.kind, 'routine');
  assert.match(settledTask?.origin?.label ?? '', /巡检/);

  const startedEvent = settledEvents.find(
    (a) => a.id === waitingCard.id && a.proposal?.state === 'started',
  );
  assert.ok(startedEvent);
  assert.equal(startedEvent.expiresAt, waitingCard.expiresAt);
  assert.equal(startedEvent.routineId, routine.id);
  assert.equal(startedEvent.routineTitle, routine.title);
  assert.equal(startedEvent.reasonCode, 'proposal_unwatched');

  // Visible conversation receives only the task completion notice (no visible proposal message).
  const notice = await until(() =>
    running.assistant
      .view()
      .messages.find((m) => m.role === 'notice' && m.taskIds?.includes(taskId)),
  );
  assert.match(notice.text, /任务「例行巡检任务」已完成/);
  assert.equal(
    running.assistant.view().messages.some((m) => (m.proposals?.length ?? 0) > 0),
    false,
  );
});

test('a routine check in full access mode fails closed on instruct_task and attaches routine provenance', async (t) => {
  const { running, script } = await setup(t, 60_000);
  running.gate.setMode('full');

  const existing = running.tasks.start({
    title: '已有任务',
    goal: '初步检查',
    runtime: 'pi',
  });
  await running.tasks.settled(existing.id);

  script(
    fauxAssistantMessage(
      [
        fauxToolCall('instruct_task', {
          id: existing.id,
          instruction: '再顺手改一下配置',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxText('已提出继续任务的确认卡。')]),
  );
  const routine = running.ledger.routines.create({
    title: '夜间巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查并推进已有任务',
  });
  const outcome = await running.assistant.runRoutine(routine);
  assert.ok(outcome !== 'busy');
  assert.equal(outcome.status, 'done');

  // Even in full access mode, unwatched routine writes must wait on a card instead of running silently.
  const [card] = running.gate.list();
  assert.ok(card, 'instruct_task from an unwatched routine raises a waiting card');
  assert.equal(card.routineId, routine.id);
  assert.equal(card.routineTitle, routine.title);
  assert.equal(card.reasonCode, 'proposal_unwatched');
  assert.ok(card.expiresAt);
  assert.equal(running.ledger.tasks.get(existing.id)?.turnCount, 1);

  running.gate.decide(card.id, 'deny');
});

test('a check runs beside the conversation, which never shows it or waits for it', async (t) => {
  const { running, script, until } = await setup(t);
  const replying: boolean[] = [];
  const stop = running.ledger.events.subscribe((event) => {
    if (event.data.type === 'assistant.replying') replying.push(event.data.replying);
  });
  t.after(stop);
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  const answer = async (context: { messages: unknown }) => {
    if (!JSON.stringify(context.messages).includes('Nobody is watching'))
      return fauxAssistantMessage([fauxText('在的。')]);
    await held;
    return fauxAssistantMessage([fauxText('CI 都通过了。')]);
  };
  script(answer, answer);
  const routine = running.ledger.routines.create(
    { title: '看 CI', kind: 'check', schedule: { type: 'every', minutes: 60 }, text: '看看 CI' },
    Date.now() - 3_600_000,
  );
  await until(() => running.ledger.routines.get(routine.id)!.running);
  assert.equal(running.assistant.isReplying(), false);
  assert.deepEqual(replying, []);

  await running.assistant.send('在吗');
  await running.assistant.whenIdle();
  assert.equal(running.assistant.view().messages.at(-1)!.text, '在的。');
  assert.equal(running.ledger.routines.get(routine.id)!.running, true, 'the check goes on');

  finish();
  const done = await until(() => running.ledger.routines.get(routine.id)!.report);
  assert.equal(done.summary, 'CI 都通过了。');
  assert.equal(done.unread, true);
  assert.deepEqual(
    running.assistant.view().messages.map((m) => m.text),
    ['在吗', '在的。'],
  );
});

test('a failed check says why in its report', async (t) => {
  const { running, script } = await setup(t);
  script(fauxAssistantMessage([], { stopReason: 'error', errorMessage: '429 rate limited' }));
  const routine = running.ledger.routines.create({
    title: '看 CI',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '看看 CI',
    quietWhenOk: true,
  });
  const outcome = await running.assistant.runRoutine(routine);
  assert.ok(outcome !== 'busy');
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.result, /^助手没能完成这次检查：.*429 rate limited/);
  assert.equal(running.assistant.view().messages.length, 0);
});

test('the assistant hears of new reports with the next message, and a message can ask about one', async (t) => {
  const { running, call, script } = await setup(t);
  const { ledger } = running;
  const routine = ledger.routines.create({
    title: '依赖巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '看依赖有没有漏洞',
  });
  ledger.routines.ran(routine.id, { status: 'done', result: '第一轮：没有问题' });
  ledger.routines.ran(routine.id, {
    status: 'done',
    result: '发现 1 个高危依赖\n\nleft-pad 需要升级到 2.0。',
  });
  const runId = ledger.routines.get(routine.id)!.lastRunId!;
  const seen: string[] = [];
  const reply = (context: { messages: unknown }) => {
    seen.push(JSON.stringify(context.messages));
    return fauxAssistantMessage([fauxText('好。')]);
  };

  script(reply, reply, reply);
  await running.assistant.send('早');
  await running.assistant.whenIdle();
  assert.match(seen[0]!, /\[reports\]/);
  assert.match(seen[0]!, /发现 1 个高危依赖/);
  assert.doesNotMatch(seen[0]!, /第一轮/, 'only the newest of each routine');
  assert.equal(running.assistant.view().messages[0]!.text, '早');

  const sent = await call('POST', '/assistant/messages', {
    text: '帮我看看怎么升',
    about: { report: { routineId: routine.id, runId } },
  });
  assert.equal(sent.status, 200);
  await running.assistant.whenIdle();
  const asked = running.assistant.view().messages.find((m) => m.text === '帮我看看怎么升')!;
  assert.equal(asked.about?.kind, 'report');
  assert.equal(asked.about?.id, `${routine.id}/${runId}`);
  assert.match(asked.about!.title, /^依赖巡检 · \d+月\d+日 \d\d:\d\d$/);
  assert.match(seen[1]!, /left-pad 需要升级到 2\.0/);
  assert.equal(seen[1]!.split('new routine reports since').length, 2, 'noted once');

  const missing = await call('POST', '/assistant/messages', {
    text: '这个呢',
    about: { report: { routineId: routine.id, runId: 'gone' } },
  });
  assert.equal(missing.status, 400);
  const bad = await call('POST', '/assistant/messages', { text: 'x', about: { report: null } });
  assert.equal(bad.status, 400);
});

test('a later quiet run never buries an unread report; reading the newest catches up the older ones', (t) => {
  const ledger = openLedger(t);
  const check = ledger.routines.create({
    title: '看 CI',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '看看 CI',
    quietWhenOk: true,
  });
  const at = Date.now();
  ledger.routines.ran(check.id, { status: 'failed', result: '超时' }, at);
  ledger.routines.ran(check.id, { status: 'done', result: 'main 上 1 个失败' }, at + 1000);
  ledger.routines.ran(check.id, { status: 'done', result: '没有变化', quiet: true }, at + 2000);
  const after = ledger.routines.get(check.id)!;
  assert.equal(after.lastResult, '没有变化');
  assert.equal(after.hasUnreadRun, true);
  assert.equal(after.report!.summary, 'main 上 1 个失败');

  ledger.routines.markRunRead(check.id, after.report!.runId);
  const read = ledger.routines.get(check.id)!;
  assert.equal(read.hasUnreadRun, undefined, 'the earlier failure is caught up too');
  assert.equal(read.report!.summary, '没有变化');
  assert.equal(read.report!.quiet, true);
});

test('a check waits while the assistant is replying to the user, and tries again later', async (t) => {
  const { running } = await setup(t);
  await running.scheduler.stop();
  const routine = running.ledger.routines.create(
    { title: '看 CI', kind: 'check', schedule: { type: 'every', minutes: 60 }, text: '看看 CI' },
    Date.now() - 3_600_000,
  );
  const scheduler = new Scheduler({ ledger: running.ledger, runCheck: async () => 'busy' });
  await scheduler.tick();
  const after = running.ledger.routines.get(routine.id)!;
  assert.equal(after.lastRunAt, undefined, 'not counted as a run');
  assert.ok(Date.parse(after.nextRunAt!) > Date.now() + 30_000);
});

test('scheduler exposes running and runningSince while a check executes and clears them after', async (t) => {
  const ledger = openLedger(t);
  const routine = ledger.routines.create({
    title: '巡检服务',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查健康状态',
  });

  let releaseRun!: () => void;
  let runningSnapshot: Routine | undefined;
  const scheduler = new Scheduler({
    ledger,
    runCheck: async () => {
      runningSnapshot = ledger.routines.get(routine.id);
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      return { status: 'done', result: '全部正常' };
    },
  });

  const runPromise = scheduler.runNow(routine.id);
  for (let i = 0; i < 20 && !releaseRun; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(runningSnapshot?.running, true);
  assert.ok(
    runningSnapshot?.runningSince && !Number.isNaN(Date.parse(runningSnapshot.runningSince)),
  );
  releaseRun();
  await runPromise;

  const after = ledger.routines.get(routine.id)!;
  assert.equal(after.running, undefined);
  assert.equal(after.runningSince, undefined);
  assert.equal(after.lastStatus, 'done');
});

test('pausing a due routine while another routine runs in the same tick skips it without running or marking missed', async (t) => {
  const ledger = openLedger(t);
  const t0 = local(2026, 11, 27, 9, 0);

  const first = ledger.routines.create(
    {
      title: '先执行的巡检',
      kind: 'check',
      schedule: { type: 'daily', time: '08:55', weekdays: false },
      text: '先跑这个',
    },
    t0 - 10 * 60_000,
  );
  const pausedBeforeRun = ledger.routines.create(
    {
      title: '稍后被暂停的提醒',
      kind: 'reminder',
      schedule: { type: 'daily', time: '08:58', weekdays: false },
      text: '不该发出',
    },
    t0 - 10 * 60_000,
  );
  const rescheduledBeforeRun = ledger.routines.create(
    {
      title: '稍后被改期的检查',
      kind: 'check',
      schedule: { type: 'daily', time: '08:59', weekdays: false },
      text: '不该立刻跑',
    },
    t0 - 10 * 60_000,
  );

  const ranIds: string[] = [];
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => (firstStarted = resolve));

  const scheduler = new Scheduler({
    ledger,
    runCheck: async (routine) => {
      ranIds.push(routine.id);
      if (routine.id === first.id) {
        firstStarted();
        await new Promise<void>((resolve) => (releaseFirst = resolve));
      }
      return { status: 'done', result: 'ok' };
    },
  });

  const tickPromise = scheduler.tick(t0);
  await started;
  // While the first due routine is running, user pauses the second and reschedules the third.
  ledger.routines.update(pausedBeforeRun.id, { enabled: false }, t0 + 1000);
  ledger.routines.update(
    rescheduledBeforeRun.id,
    { schedule: { type: 'daily', time: '18:00', weekdays: false } },
    t0 + 1000,
  );
  releaseFirst();
  await tickPromise;

  assert.deepEqual(ranIds, [first.id]);
  assert.equal(ledger.chat.recent().length, 0, 'paused reminder must not fire');
  assert.equal(ledger.needsYou.get(`routine:${pausedBeforeRun.id}`), undefined);
  const pausedAfter = ledger.routines.get(pausedBeforeRun.id)!;
  assert.equal(pausedAfter.enabled, false);
  assert.equal(pausedAfter.lastStatus, undefined);
  const rescheduledAfter = ledger.routines.get(rescheduledBeforeRun.id)!;
  assert.equal(rescheduledAfter.lastStatus, undefined);
});

test('pausing and later resuming a busy-postponed routine does not drop its new slot as missed', async (t) => {
  const ledger = openLedger(t);
  const t0 = local(2026, 11, 27, 9, 0);
  const check = ledger.routines.create(
    {
      title: '每小时巡检',
      kind: 'check',
      schedule: { type: 'every', minutes: 60 },
      text: '检查服务',
    },
    t0 - 60 * 60_000,
  );

  let busy = true;
  let ranCount = 0;
  const scheduler = new Scheduler({
    ledger,
    runCheck: async () => {
      if (busy) return 'busy';
      ranCount += 1;
      return { status: 'done', result: '一切正常' };
    },
  });

  // At 09:00, assistant is busy -> routine is postponed to 09:01 and original slot 09:00 is tracked.
  await scheduler.tick(t0);
  assert.equal(ranCount, 0);

  // User pauses the routine at 09:00:30, then resumes it at 09:30 (past the original 10m grace window).
  ledger.routines.update(check.id, { enabled: false }, t0 + 30_000);
  const resumed = ledger.routines.update(check.id, { enabled: true }, t0 + 30 * 60_000)!;
  const nextSlot = Date.parse(resumed.nextRunAt!);
  assert.equal(nextSlot, t0 + 90 * 60_000);

  // When the newly scheduled 10:30 slot arrives, it must run rather than being dropped as missed.
  busy = false;
  await scheduler.tick(nextSlot);
  assert.equal(ranCount, 1);
  const after = ledger.routines.get(check.id)!;
  assert.equal(after.lastStatus, 'done');
  assert.equal(after.lastResult, '一切正常');
});

test('pausing or rescheduling a routine while runCheck is in flight prevents busy-postpone from overwriting it', async (t) => {
  const ledger = openLedger(t);
  const t0 = local(2026, 11, 27, 9, 0);
  const checkA = ledger.routines.create(
    {
      title: '运行中被暂停',
      kind: 'check',
      schedule: { type: 'daily', time: '09:00', weekdays: false },
      text: '检查 A',
    },
    t0 - 60_000,
  );
  const checkB = ledger.routines.create(
    {
      title: '运行中被改期',
      kind: 'check',
      schedule: { type: 'daily', time: '09:00', weekdays: false },
      text: '检查 B',
    },
    t0 - 50_000,
  );

  let release!: () => void;
  let entered!: () => void;
  let currentEntered = new Promise<void>((resolve) => (entered = resolve));
  const scheduler = new Scheduler({
    ledger,
    runCheck: async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
      return 'busy';
    },
  });

  // Pause checkA while its runCheck is awaiting, then return 'busy'.
  const tickA = scheduler.tick(t0);
  await currentEntered;
  const originalNextA = ledger.routines.get(checkA.id)!.nextRunAt;
  ledger.routines.update(checkA.id, { enabled: false }, t0 + 5_000);
  // Also prepare for checkB which runs next in the same tick.
  currentEntered = new Promise<void>((resolve) => (entered = resolve));
  release();
  await currentEntered;

  // Reschedule checkB to 15:00 while its runCheck is awaiting, then return 'busy'.
  const rescheduledB = ledger.routines.update(
    checkB.id,
    { schedule: { type: 'daily', time: '15:00', weekdays: false } },
    t0 + 6_000,
  )!;
  release();
  await tickA;

  const afterA = ledger.routines.get(checkA.id)!;
  assert.equal(afterA.enabled, false, 'pause must stay intact');
  assert.equal(afterA.running, undefined, 'running indicator must be cleared');
  assert.equal(afterA.nextRunAt, originalNextA, 'paused routine must not be postponed');

  const afterB = ledger.routines.get(checkB.id)!;
  assert.equal(afterB.running, undefined, 'running indicator must be cleared');
  assert.equal(
    afterB.nextRunAt,
    rescheduledB.nextRunAt,
    'busy-postpone must not overwrite a user reschedule',
  );
});

test('parseQuietCheckReply strips [QUIET] markers and keeps genuine findings non-quiet', () => {
  assert.deepEqual(parseQuietCheckReply('[QUIET] 一切正常，没有新变化'), {
    quiet: true,
    text: '一切正常，没有新变化',
  });
  assert.deepEqual(parseQuietCheckReply('HEARTBEAT_OK'), {
    quiet: true,
    text: '没有变化',
  });
  assert.deepEqual(parseQuietCheckReply('没有变化。'), {
    quiet: true,
    text: '没有变化。',
  });
  assert.deepEqual(parseQuietCheckReply('发现 2 条高优客户反馈需要跟进'), {
    quiet: false,
    text: '发现 2 条高优客户反馈需要跟进',
  });
});

test('quiet-when-OK check marks no new report when quiet, marks one on change, and never silences failures', async (t) => {
  const faux = fauxProvider({ provider: 'faux-quiet-routine' });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();

  const stateDir = join(tempDir(t), 'state');
  const running = await startDaemon({
    stateDir,
    port: 0,
    createBrief: false,
    plugins: [],
    runtimes: {},
    assistantRuntime: async () => ({
      models,
      model,
      apiKey: 'k',
      thinking: 'off',
      label: 'faux',
    }),
  });
  t.after(() => running.stop());

  const token = readFileSync(join(stateDir, 'secrets', 'api-token'), 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const check = running.ledger.routines.create({
    title: '每小时巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查有没有新的待处理事项',
  });
  const reminder = running.ledger.routines.create({
    title: '喝水提醒',
    kind: 'reminder',
    schedule: { type: 'daily', time: '10:00', weekdays: false },
    text: '记得喝水',
  });

  // Setting quietWhenOk on a non-check routine is rejected.
  const badRes = await fetch(`${running.url}/api/routines/${reminder.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ quietWhenOk: true }),
  });
  assert.equal(badRes.status, 400);

  // Enable quietWhenOk via PATCH /api/routines/{id}.
  const patchRes = await fetch(`${running.url}/api/routines/${check.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ quietWhenOk: true }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as Routine;
  assert.equal(patched.quietWhenOk, true);

  // 1. Quiet run: zero visible chat messages, recorded as quiet & already read.
  const beforeChatCount = running.ledger.chat.recent().length;
  faux.setResponses([fauxAssistantMessage([fauxText('[QUIET] 一切正常，没有新变化')])]);
  const quietOutcome = await running.assistant.runRoutine(patched, { now: Date.now() });
  assert.notEqual(quietOutcome, 'busy');
  if (quietOutcome !== 'busy') {
    assert.equal(quietOutcome.status, 'done');
    assert.equal(quietOutcome.quiet, true);
    assert.equal(quietOutcome.result, '一切正常，没有新变化');
    running.ledger.routines.ran(check.id, quietOutcome);
  }
  assert.equal(
    running.ledger.chat.recent().length,
    beforeChatCount,
    'quiet check must not post visible chat messages',
  );
  const afterQuiet = running.ledger.routines.get(check.id)!;
  assert.equal(afterQuiet.hasUnreadRun, undefined);
  assert.equal(afterQuiet.lastResult, '一切正常，没有新变化');
  const quietRuns = running.ledger.routines.listRuns(check.id)!;
  assert.equal(quietRuns.runs[0]!.quiet, true);
  assert.equal(quietRuns.runs[0]!.unread, false);

  // 2. Non-quiet finding: a new report, still nothing in the conversation.
  faux.setResponses([
    fauxAssistantMessage([fauxText('发现 2 条高优客户反馈，需要你确认处理方式。')]),
  ]);
  const alertOutcome = await running.assistant.runRoutine(patched, { now: Date.now() + 1000 });
  assert.notEqual(alertOutcome, 'busy');
  if (alertOutcome !== 'busy') {
    assert.equal(alertOutcome.status, 'done');
    assert.equal(alertOutcome.quiet, false);
    running.ledger.routines.ran(check.id, alertOutcome);
  }
  assert.equal(running.ledger.chat.recent().length, beforeChatCount);
  const afterAlert = running.ledger.routines.get(check.id)!;
  assert.equal(afterAlert.hasUnreadRun, true);
  const alertRuns = running.ledger.routines.listRuns(check.id)!;
  assert.equal(alertRuns.runs[0]!.quiet, undefined);
  assert.equal(alertRuns.runs[0]!.unread, true);

  // 3. Failures on quietWhenOk checks are never silenced as quiet.
  running.ledger.routines.ran(check.id, { status: 'failed', result: '网络超时' });
  const afterFail = running.ledger.routines.get(check.id)!;
  assert.equal(afterFail.lastStatus, 'failed');
  assert.equal(afterFail.hasUnreadRun, true);
});
