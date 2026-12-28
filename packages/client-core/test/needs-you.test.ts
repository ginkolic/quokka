import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Approval, ChatMessage, Event, NeedsYouItem, Settings, Task } from '@quokka/protocol';
import {
  redeemPairing,
  removeDevice,
  applyApproval,
  applyDraftUpdate,
  applySettled,
  applyChat,
  applyRoutine,
  applyEvent,
  applyTask,
  askNextTimeAuditEntry,
  auditPage,
  createDraftStore,
  createQuokkaClient,
  decideApproval,
  EMPTY_DRAFT,
  markRoutineRunRead,
  LIVE_STEPS_IDLE_KEEP,
  resumeTask,
  revokeAskRule,
  routineRun,
  routineRuns,
  taskSteps,
  undoAuditEntry,
  watchNeedsYou,
  type DraftSnapshot,
  type EventSourceLike,
  type NeedsYouState,
  type WatchOptions,
} from '../src/index.ts';

const item = (id: string, title = id): NeedsYouItem => ({
  id,
  kind: 'event',
  title,
  why: 'why',
  createdAt: '2026-11-20T10:00:00.000Z',
});
const added = (seq: number, value: NeedsYouItem): Event => ({
  seq,
  at: '2026-11-20T10:00:00.000Z',
  data: { type: 'needs-you.added', item: value },
});
const removed = (seq: number, id: string): Event => ({
  seq,
  at: '2026-11-20T10:00:00.000Z',
  data: { type: 'needs-you.removed', id },
});

test('events replace an item in place, put a new one first, and remove by id', () => {
  const list = [item('a'), item('b')];
  assert.deepEqual(applyEvent(list, added(1, item('b', 'B'))), [item('a'), item('b', 'B')]);
  assert.deepEqual(applyEvent(list, added(2, item('c'))), [item('c'), item('a'), item('b')]);
  assert.deepEqual(applyEvent(list, removed(3, 'a')), [item('b')]);
});

class FakeSource implements EventSourceLike {
  static opened: FakeSource[] = [];
  readyState = 0;
  onopen: EventSourceLike['onopen'] = null;
  onmessage: EventSourceLike['onmessage'] = null;
  onerror: EventSourceLike['onerror'] = null;
  readonly named = new Map<string, (ev: { data: string }) => void>();
  closed = false;
  readonly url: string;
  readonly init: { headers?: Record<string, string> } | undefined;
  constructor(url: string, init?: { headers?: Record<string, string> }) {
    this.url = url;
    this.init = init;
    FakeSource.opened.push(this);
  }
  addEventListener(type: string, listener: (ev: { data: string }) => void) {
    this.named.set(type, listener);
  }
  draft(text: string, status?: string) {
    this.named.get('draft')!({ data: JSON.stringify(status ? { text, status } : { text }) });
  }
  reset() {
    this.named.get('reset')!({ data: '{}' });
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    (this.onopen as (ev: unknown) => void)({});
  }
  send(event: Event) {
    (this.onmessage as (ev: { data: string }) => void)({ data: JSON.stringify(event) });
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    (this.onerror as (ev: unknown) => void)({});
  }
}

let settingsNow: Settings = {
  assistant: {
    hasKey: false,
    keys: [],
    signedIn: [],
    saved: [],
    providers: ['openrouter'],
    subscriptions: [],
    gateways: [{ id: 'magpie', defaultBaseUrl: 'http://127.0.0.1:3425/v1' }],
    gatewayUrls: {},
    gatewayKeys: [],
  },
  approvals: { mode: 'ask', auto: false },
  workers: { runtime: 'agy', runtimes: [{ name: 'agy' }] },
  cleanup: {},
  grants: [],
  devices: { devices: [], connections: [] },
  plugins: [],
};
let runtimeNow: string | undefined;
const SETTINGS = settingsNow;

function harness(
  replies: (() => { status: number; body?: unknown; seq?: number })[],
  cards: Approval[] = [],
) {
  FakeSource.opened = [];
  const states: NeedsYouState[] = [];
  const asked: string[] = [];
  const fetch: WatchOptions['fetch'] = async (url) => {
    // The cards are read right after each list; only the list requests are counted.
    if (url.endsWith('/approvals'))
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => cards };
    if (url.endsWith('/tasks'))
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
    if (url.endsWith('/routines'))
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
    if (url.endsWith('/settings'))
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => settingsNow };
    if (url.endsWith('/assistant') || url.endsWith('/assistant?meta=1'))
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          replying: false,
          messages: [],
          ...(runtimeNow === undefined ? {} : { runtime: runtimeNow }),
        }),
      };
    asked.push(url);
    const next = replies.shift();
    if (!next) throw new Error('offline');
    const reply = next();
    return {
      ok: reply.status === 200,
      status: reply.status,
      headers: { get: (name) => (name === 'Event-Seq' ? String(reply.seq ?? 0) : null) },
      json: async () => reply.body,
    };
  };
  const stop = watchNeedsYou({
    fetch,
    EventSource: FakeSource,
    retryMs: 5,
    onChange: (state) => states.push(state),
  });
  return { states, asked, stop, last: () => states.at(-1)! };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('the list comes first, then the stream follows from its seq and keeps it current', async () => {
  const h = harness([() => ({ status: 200, body: [item('a')], seq: 7 })]);
  assert.deepEqual(h.states[0], {
    items: undefined,
    approvals: {},
    settled: {},
    tasks: [],
    assistant: undefined,
    routines: undefined,
    settings: undefined,
    connection: 'connecting',
  });
  await tick();
  assert.deepEqual(h.asked, ['/api/needs-you']);
  const [source] = FakeSource.opened;
  assert.equal(source!.url, '/api/events?after=7');
  assert.deepEqual(h.last(), {
    items: [item('a')],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: { replying: false, messages: [], draft: '' },
    routines: [],
    settings: SETTINGS,
    connection: 'connecting',
  });
  source!.open();
  assert.equal(h.last().connection, 'live');
  source!.send(added(8, item('b')));
  source!.send(removed(9, 'a'));
  assert.deepEqual(h.last().items, [item('b')]);
  // A dropped stream keeps the last known list while the browser reconnects.
  source!.fail(false);
  assert.deepEqual(h.last(), {
    items: [item('b')],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: { replying: false, messages: [], draft: '' },
    routines: [],
    settings: SETTINGS,
    connection: 'reconnecting',
  });
  h.stop();
  assert.equal(source!.closed, true);
});

test('a refused stream reads the list again, and a sign-out says so and stops', async () => {
  const h = harness([() => ({ status: 200, body: [item('a')], seq: 1 }), () => ({ status: 401 })]);
  await tick();
  FakeSource.opened[0]!.fail(true);
  assert.equal(h.last().connection, 'reconnecting');
  await tick(20);
  assert.equal(h.asked.length, 2);
  assert.deepEqual(h.last(), {
    items: [item('a')],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: { replying: false, messages: [], draft: '' },
    routines: [],
    settings: SETTINGS,
    connection: 'signedOut',
  });
  await tick(20);
  assert.equal(h.asked.length, 2, 'no retries once signed out');
  h.stop();
});

test('an unreachable daemon is retried until it answers', async () => {
  const h = harness([() => ({ status: 500 }), () => ({ status: 200, body: [], seq: 0 })]);
  await tick();
  // A failed first try is said at once, even with nothing on screen yet.
  assert.equal(h.last().connection, 'reconnecting');
  await tick(20);
  assert.deepEqual(h.last(), {
    items: [],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: { replying: false, messages: [], draft: '' },
    routines: [],
    settings: SETTINGS,
    connection: 'reconnecting',
  });
  assert.equal(FakeSource.opened.length, 1);
  h.stop();
});

const card = (id: string, state: Approval['state'] = 'waiting'): Approval => ({
  id,
  taskId: 'task-1',
  runtime: 'claude-code',
  what: 'Push branch fix-ci to origin',
  where: 'github.com/owner/repo',
  preview: 'git push origin fix-ci',
  why: 'why',
  effect: 'external-write',
  reversible: true,
  confirmFloor: false,
  answers: ['once', 'task', 'always', 'deny'],
  state,
  createdAt: '2026-11-20T10:00:00.000Z',
});
const updated = (seq: number, approval: Approval): Event => ({
  seq,
  at: '2026-11-20T10:00:00.000Z',
  data: { type: 'approval.updated', approval },
});

test('new approvals lead the list, and other new items go after them', () => {
  const approval: NeedsYouItem = { ...item('approval:x'), kind: 'approval', approvalId: 'x' };
  const list = applyEvent([approval, item('a')], added(1, item('b')));
  assert.deepEqual(
    list.map((i) => i.id),
    ['approval:x', 'b', 'a'],
  );
  const next = applyEvent(list, added(2, { ...approval, id: 'approval:y' }));
  assert.equal(next[0]!.id, 'approval:y');
});

test('waiting cards are kept by id, and leave once settled', async () => {
  assert.deepEqual(applyApproval({}, updated(1, card('x'))), { x: card('x') });
  assert.deepEqual(applyApproval({ x: card('x') }, updated(2, card('x', 'approved'))), {});
  const h = harness([() => ({ status: 200, body: [], seq: 3 })], [card('x')]);
  await tick();
  assert.deepEqual(h.last().approvals, { x: card('x') });
  FakeSource.opened[0]!.send(updated(4, card('x', 'denied')));
  assert.deepEqual(h.last().approvals, {});
  assert.deepEqual(h.last().settled, { x: card('x', 'denied') });
  h.stop();
});

test('only cards seen waiting are kept once settled, newest last and at most 20', () => {
  assert.deepEqual(applySettled({}, {}, updated(1, card('x', 'approved'))), {});
  let settled = {};
  for (let i = 0; i < 25; i++)
    settled = applySettled(
      settled,
      { [`c${i}`]: card(`c${i}`) },
      updated(i, card(`c${i}`, 'expired')),
    );
  const ids = Object.keys(settled);
  assert.equal(ids.length, 20);
  assert.equal(ids.at(-1), 'c24');
  assert.deepEqual(applySettled(settled, {}, updated(30, card('c5'))), settled);
});

test('an answer is posted as JSON, and a refusal carries its message', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: unknown) =>
    (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  const ok = await decideApproval('x', 'once', { fetch: reply(200, card('x', 'approved')) });
  assert.deepEqual(ok, { ok: true, approval: card('x', 'approved') });
  assert.equal(sent[0]!.url, '/api/approvals/x/decision');
  assert.equal(sent[0]!.init.method, 'POST');
  assert.equal(sent[0]!.init.body, '{"answer":"once"}');
  const refused = await decideApproval('x', 'deny', { fetch: reply(409, { message: 'done' }) });
  assert.deepEqual(refused, { ok: false, status: 409, message: 'done' });
  const offline = await decideApproval('x', 'deny', {
    fetch: (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(offline, { ok: false, status: 0 });
});

test('tasks are replaced in place, and a new task goes first', () => {
  const task = (id: string, status: 'running' | 'done' = 'running') => ({
    id,
    title: id,
    goal: 'g',
    status,
    runtime: 'agy',
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
  });
  const event = (t: ReturnType<typeof task>): Event => ({
    seq: 1,
    at: '2026-11-20T10:00:00.000Z',
    data: { type: 'task.updated', task: t },
  });
  assert.deepEqual(applyTask([task('a')], event(task('b'))), [task('b'), task('a')]);
  assert.deepEqual(applyTask([task('a'), task('b')], event(task('b', 'done'))), [
    task('a'),
    task('b', 'done'),
  ]);
});

const chat = (id: number, role: ChatMessage['role'], text: string): ChatMessage => ({
  id,
  at: '2026-11-20T10:00:00.000Z',
  role,
  text,
});
const said = (seq: number, message: ChatMessage): Event => ({
  seq,
  at: '2026-11-20T10:00:00.000Z',
  data: { type: 'assistant.message', message },
});

test('the conversation adds each message once, in order, and a finished reply replaces its draft', () => {
  const start = { replying: true, messages: [chat(1, 'user', '在吗')], draft: '在' };
  const replied = applyChat(start, said(5, chat(2, 'assistant', '在。')))!;
  assert.deepEqual(
    replied.messages.map((m) => m.id),
    [1, 2],
  );
  assert.equal(replied.draft, '');
  // Replayed after a reconnect: kept once.
  assert.equal(applyChat(replied, said(5, chat(2, 'assistant', '在。'))), replied);
  const done = applyChat(
    { ...replied, draft: '半句' },
    {
      seq: 6,
      at: '2026-11-20T10:00:00.000Z',
      data: { type: 'assistant.replying', replying: false },
    },
  )!;
  assert.equal(done.replying, false);
  assert.equal(done.draft, '');
  assert.equal(applyChat(undefined, said(7, chat(3, 'user', 'x'))), undefined);

  // approval.updated syncs settled task proposals onto persisted messages without downgrading.
  const waitingProposal = {
    approvalId: 'apr-1',
    title: '修复统计',
    runtime: 'agy',
    where: 'owner/repo',
    summary: '修复统计',
    goal: '修复统计',
    willAsk: ['推送分支'],
    state: 'waiting' as const,
  };
  const withProposal = {
    replying: false,
    draft: '',
    messages: [{ ...chat(10, 'assistant', '卡片已出'), proposals: [waitingProposal] }],
  };
  const startedProposal = {
    ...waitingProposal,
    state: 'started' as const,
    taskId: 't-1',
    settledAt: '2026-11-20T10:01:00.000Z',
  };
  const synced = applyChat(withProposal, {
    seq: 8,
    at: '2026-11-20T10:01:00.000Z',
    data: {
      type: 'approval.updated',
      approval: {
        id: 'apr-1',
        taskId: 'assistant',
        runtime: 'assistant',
        effect: 'local-write',
        what: '开始任务「修复统计」',
        where: 'owner/repo',
        preview: '修复统计',
        reversible: true,
        confirmFloor: false,
        why: '在工作区改代码',
        answers: ['once', 'revise', 'deny'],
        state: 'approved',
        createdAt: '2026-11-20T10:00:00.000Z',
        proposal: startedProposal,
      },
    },
  })!;
  assert.equal(synced.messages[0]?.proposals?.[0]?.state, 'started');
  assert.equal(synced.messages[0]?.proposals?.[0]?.taskId, 't-1');
  // Stale waiting update must never downgrade a started+taskId proposal.
  const ignoredDowngrade = applyChat(synced, {
    seq: 9,
    at: '2026-11-20T10:01:01.000Z',
    data: {
      type: 'approval.updated',
      approval: {
        id: 'apr-1',
        taskId: 'assistant',
        runtime: 'assistant',
        effect: 'local-write',
        what: '开始任务「修复统计」',
        where: 'owner/repo',
        preview: '修复统计',
        reversible: true,
        confirmFloor: false,
        why: '在工作区改代码',
        answers: ['once', 'revise', 'deny'],
        state: 'approved',
        createdAt: '2026-11-20T10:00:00.000Z',
        proposal: waitingProposal,
      },
    },
  });
  assert.equal(ignoredDowngrade, synced);
});

test('drafts stream into the conversation and are never kept as messages', async () => {
  const h = harness([() => ({ status: 200, body: [], seq: 0 })]);
  await tick();
  const [source] = FakeSource.opened;
  source!.open();
  source!.send({
    seq: 1,
    at: '2026-11-20T10:00:00.000Z',
    data: { type: 'assistant.replying', replying: true },
  });
  source!.draft('', '助手正在思考');
  assert.equal(h.last().assistant!.draftStatus, '助手正在思考');
  source!.draft('一二');
  source!.draft('一二三');
  assert.equal(h.last().assistant!.draft, '一二三');
  assert.equal(h.last().assistant!.draftStatus, undefined);
  assert.equal(h.last().assistant!.messages.length, 0);
  source!.send(said(2, chat(1, 'assistant', '一二三四')));
  assert.equal(h.last().assistant!.draft, '');
  assert.deepEqual(h.last().assistant!.messages, [chat(1, 'assistant', '一二三四')]);
  h.stop();
});

test('a reset event resyncs the full state after pruned history', async () => {
  const h = harness([
    () => ({ status: 200, body: [item('a')], seq: 1 }),
    () => ({ status: 200, body: [item('b')], seq: 5000 }),
  ]);
  await tick();
  assert.deepEqual(h.last().items, [item('a')]);
  FakeSource.opened[0]!.reset();
  await tick();
  assert.deepEqual(h.last().items, [item('b')]);
  assert.equal(FakeSource.opened.at(-1)!.url, '/api/events?after=5000');
  h.stop();
});

test('routines follow their events: updated in place, added at the end, removed by id', () => {
  const routine = (id: string, title = id) =>
    ({
      id,
      title,
      kind: 'reminder',
      schedule: { type: 'every', minutes: 60 },
      when: '每 60 分钟',
      text: 'x',
      enabled: true,
      confirmed: true,
      createdAt: '2026-11-20T10:00:00.000Z',
    }) as const;
  const event = (data: Event['data']): Event => ({ seq: 1, at: '2026-11-20T10:00:00.000Z', data });
  const list = [routine('a'), routine('b')];
  assert.deepEqual(
    applyRoutine(list, event({ type: 'routine.updated', routine: routine('a', 'A') }))!.map(
      (r) => r.title,
    ),
    ['A', 'b'],
  );
  assert.deepEqual(
    applyRoutine(list, event({ type: 'routine.updated', routine: routine('c') }))!.map((r) => r.id),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    applyRoutine(list, event({ type: 'routine.removed', id: 'a' }))!.map((r) => r.id),
    ['b'],
  );
  assert.equal(applyRoutine(undefined, event({ type: 'routine.removed', id: 'a' })), undefined);
});

test('a settings change reads settings and the runtime label again', async () => {
  const h = harness([() => ({ status: 200, body: [], seq: 1 })]);
  await tick();
  const [source] = FakeSource.opened;
  source!.open();
  settingsNow = {
    ...SETTINGS,
    assistant: {
      provider: 'openrouter',
      model: 'm',
      hasKey: true,
      keys: ['openrouter'],
      signedIn: [],
      saved: [{ provider: 'openrouter', model: 'm' }],
      providers: ['openrouter'],
      subscriptions: [],
      gateways: [{ id: 'magpie', defaultBaseUrl: 'http://127.0.0.1:3425/v1' }],
      gatewayUrls: {},
      gatewayKeys: [],
    },
  };
  runtimeNow = 'pi · openrouter/m';
  source!.send({ seq: 2, at: '2026-01-01T00:00:00Z', data: { type: 'settings.changed' } });
  await tick();
  assert.equal(h.last().settings?.assistant.model, 'm');
  assert.equal(h.last().assistant?.runtime, 'pi · openrouter/m');
  h.stop();
  settingsNow = SETTINGS;
  runtimeNow = undefined;
});

test("the app's token goes with every read and with the stream", async () => {
  FakeSource.opened = [];
  const seen: { url: string; headers?: Record<string, string> }[] = [];
  const bodies: Record<string, unknown> = {
    'needs-you': [],
    approvals: [],
    tasks: [],
    routines: [],
    settings: settingsNow,
    assistant: { replying: false, messages: [] },
  };
  const stop = watchNeedsYou({
    base: 'https://desk.tail1234.ts.net/api',
    token: 'qkd_secret',
    fetch: async (url, init) => {
      seen.push({ url, ...(init.headers ? { headers: init.headers } : {}) });
      return {
        ok: true,
        status: 200,
        headers: { get: () => '3' },
        json: async () => bodies[url.split('/api/')[1]!],
      };
    },
    EventSource: FakeSource,
    onChange: () => {},
  });
  await tick(10);
  stop();
  assert.equal(seen.length, 6);
  for (const request of seen)
    assert.deepEqual(request.headers, { authorization: 'Bearer qkd_secret' }, request.url);
  assert.equal(FakeSource.opened[0]!.url, 'https://desk.tail1234.ts.net/api/events?after=3');
  assert.deepEqual(FakeSource.opened[0]!.init, {
    headers: { authorization: 'Bearer qkd_secret' },
  });
});

test('pairing calls send what the daemon needs, and the token only when there is one', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ claim: 'c' }), { status: 200 });
  }) as typeof globalThis.fetch;
  const redeemed = await redeemPairing('s3cret', 'iPhone · Safari', 'browser', { fetch });
  assert.deepEqual(redeemed, { ok: true, value: { claim: 'c' } });
  assert.equal(sent[0]!.url, '/api/pair');
  assert.equal(sent[0]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(sent[0]!.init.body as string), {
    secret: 's3cret',
    name: 'iPhone · Safari',
    kind: 'browser',
  });
  assert.deepEqual(sent[0]!.init.headers, { 'content-type': 'application/json' });
  await removeDevice('d 1', { fetch, token: 'qkd_x', base: 'https://desk/api' });
  assert.equal(sent[1]!.url, 'https://desk/api/devices/d%201');
  assert.deepEqual(sent[1]!.init.headers, { authorization: 'Bearer qkd_x' });
});

test('decideApproval supports feedback; audit, task resume, and routine runs hit protocol endpoints', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof globalThis.fetch;

  await decideApproval('apr-1', 'revise', {
    fetch,
    token: 'qkd_t',
    base: 'https://desk/api',
    feedback: '改用 pi 执行',
  });
  assert.equal(sent[0]!.url, 'https://desk/api/approvals/apr-1/decision');
  assert.equal(sent[0]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(sent[0]!.init.body as string), {
    answer: 'revise',
    feedback: '改用 pi 执行',
  });

  await auditPage(
    {
      groupBy: 'task',
      filter: 'auto',
      range: 'today',
      since: '2026-12-01T00:00:00Z',
      taskId: 't-1',
      before: 10,
      limit: 20,
      q: 'push',
    },
    { fetch },
  );
  assert.equal(
    sent[1]!.url,
    '/api/audit?groupBy=task&before=10&limit=20&filter=auto&q=push&range=today&since=2026-12-01T00%3A00%3A00Z&taskId=t-1',
  );

  await undoAuditEntry(42, { fetch });
  assert.equal(sent[2]!.url, '/api/audit/42/undo');
  assert.equal(sent[2]!.init.method, 'POST');

  await askNextTimeAuditEntry(42, { fetch });
  assert.equal(sent[3]!.url, '/api/audit/42/ask-next-time');
  assert.equal(sent[3]!.init.method, 'POST');

  await revokeAskRule(7, { fetch });
  assert.equal(sent[4]!.url, '/api/settings/ask-rules/7');
  assert.equal(sent[4]!.init.method, 'DELETE');

  await resumeTask('task/1', { fetch });
  assert.equal(sent[5]!.url, '/api/tasks/task%2F1/resume');
  assert.equal(sent[5]!.init.method, 'POST');

  await routineRuns('r-1', { before: 'run-9', limit: 10 }, { fetch });
  assert.equal(sent[6]!.url, '/api/routines/r-1/runs?before=run-9&limit=10');
  assert.equal(sent[6]!.init.method, 'GET');

  await routineRun('r-1', 'run-8', { fetch });
  assert.equal(sent[7]!.url, '/api/routines/r-1/runs/run-8');
  assert.equal(sent[7]!.init.method, 'GET');

  await markRoutineRunRead('r-1', 'run-8', { fetch });
  assert.equal(sent[8]!.url, '/api/routines/r-1/runs/run-8/read');
  assert.equal(sent[8]!.init.method, 'POST');

  const client = createQuokkaClient({ fetch, token: 'qkd_c', base: 'https://desk/api' });
  await client.decideApproval('apr-2', 'revise', { feedback: '换仓库' });
  await client.resumeTask('task-2');
  await client.routineRuns('r-2');
  await client.routineRun('r-2', 'run-1');
  await client.markRoutineRunRead('r-2', 'run-1');
  await client.undoAuditEntry(9);
  await client.askNextTimeAuditEntry(9);
  await client.revokeAskRule(3);
  assert.equal(sent.length, 17);
  assert.deepEqual(sent[9]!.init.headers, {
    authorization: 'Bearer qkd_c',
    'content-type': 'application/json',
  });
});

test('applyDraftUpdate and createDraftStore decode snapshot and delta payloads with dedupe', () => {
  const store = createDraftStore();
  const seen: DraftSnapshot[] = [];
  const off = store.subscribe(() => seen.push(store.getSnapshot()));

  const s1 = applyDraftUpdate('', { text: '你好' });
  assert.equal(s1.text, '你好');
  store.set(s1);
  // Duplicate payload does not notify listeners again.
  store.set({ text: '你好' });
  assert.equal(seen.length, 1);

  const s2 = applyDraftUpdate(s1.text, { text: '', delta: '，世界' });
  assert.equal(s2.text, '你好，世界');
  store.set(s2);

  // Empty status-only delta keeps prior text intact.
  const s3 = applyDraftUpdate(s2.text, { text: '', delta: '', status: '工具执行中' });
  assert.equal(s3.text, '你好，世界');
  assert.equal(s3.status, '工具执行中');
  store.set(s3);

  // Explicit empty snapshot clears the draft back to EMPTY_DRAFT.
  const cleared = applyDraftUpdate(s3.text, { text: '' });
  assert.equal(cleared, EMPTY_DRAFT);
  store.reset();
  assert.equal(store.getSnapshot(), EMPTY_DRAFT);
  off();
});

test('watchNeedsYou negotiates draft=delta and isolates high-frequency drafts when separateDraft is true', async () => {
  FakeSource.opened.length = 0;
  const states: NeedsYouState[] = [];
  const drafts: DraftSnapshot[] = [];
  const stop = watchNeedsYou({
    fetch: async (url) => {
      const path = url.split('/api/')[1]!;
      const body =
        path === 'assistant'
          ? { replying: false, messages: [] }
          : path === 'settings'
            ? SETTINGS
            : [];
      return { ok: true, status: 200, headers: { get: () => '4' }, json: async () => body };
    },
    EventSource: FakeSource,
    draftDelta: true,
    separateDraft: true,
    onDraftChange: (d) => drafts.push(d),
    onChange: (s) => states.push(s),
  });
  await tick();
  const [source] = FakeSource.opened;
  assert.equal(source!.url, '/api/events?after=4&draft=delta');
  source!.open();
  source!.send({
    seq: 5,
    at: '2026-11-20T10:00:00.000Z',
    data: { type: 'assistant.replying', replying: true },
  });
  const stateCountBeforeDrafts = states.length;

  source!.named.get('draft')!({ data: JSON.stringify({ text: '第一段' }) });
  source!.named.get('draft')!({ data: JSON.stringify({ text: '', delta: '，第二段' }) });
  source!.named.get('draft')!({ data: JSON.stringify({ text: '', delta: '。' }) });

  // Isolated draft updates never re-triggered global onChange.
  assert.equal(states.length, stateCountBeforeDrafts);
  assert.deepEqual(
    drafts.map((d) => d.text),
    ['第一段', '第一段，第二段', '第一段，第二段。'],
  );

  // Committing the finished assistant message clears the isolated draft channel.
  source!.send(said(6, chat(1, 'assistant', '第一段，第二段。')));
  assert.equal(drafts.at(-1)?.text, '');
  stop();
});

test('live steps stay for running tasks and the few updated last, and a resync drops them', async () => {
  const task = (id: string, status: Task['status'], minute: number): Task => ({
    id,
    title: id,
    goal: id,
    runtime: 'codex',
    status,
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: `2026-11-20T10:${String(minute).padStart(2, '0')}:00.000Z`,
  });
  let seq = 1;
  const event = (data: Event['data']): Event => ({
    seq: ++seq,
    at: '2026-11-20T10:00:00.000Z',
    data,
  });
  const step = (taskId: string, id: number): Event =>
    event({
      type: 'task.step',
      step: {
        id,
        taskId,
        at: '2026-11-20T10:00:00.000Z',
        kind: 'tool',
        title: 'read',
        status: 'done',
      },
    });
  const first = () => ({ status: 200, body: [], seq: 1 });
  const h = harness([first, first]);
  await tick();
  const source = FakeSource.opened[0]!;
  source.open();
  source.send(event({ type: 'task.updated', task: task('busy', 'running', 0) }));
  source.send(step('busy', 1));
  const ended = Array.from({ length: LIVE_STEPS_IDLE_KEEP + 2 }, (_, i) => `t${i}`);
  ended.forEach((id, i) => {
    source.send(event({ type: 'task.updated', task: task(id, 'running', i + 1) }));
    source.send(step(id, 10 + i));
    source.send(event({ type: 'task.updated', task: task(id, 'done', i + 1) }));
  });
  // The task the last event was about stays on top of the ones kept.
  assert.deepEqual(Object.keys(h.last().liveSteps!), ['busy', ...ended.slice(1)]);
  // A late step of a task dropped before is still heard.
  source.send(step('t0', 99));
  assert.deepEqual(
    h.last().liveSteps!['t0']!.map((s) => s.id),
    [99],
  );
  source.reset();
  await tick();
  assert.equal(h.last().liveSteps, undefined);
  h.stop();
});

test('taskSteps asks only for what it needs', async () => {
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    asked.push(url);
    return new Response('[]', { status: 200 });
  }) as typeof globalThis.fetch;
  await taskSteps('t1', { fetch });
  await createQuokkaClient({ fetch }).taskSteps('t1', { limit: 20, prose: false });
  assert.deepEqual(asked, ['/api/tasks/t1/steps', '/api/tasks/t1/steps?limit=20&prose=false']);
});
