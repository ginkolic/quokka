import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Approval, Event, NeedsYouItem } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { serveApi } from '../src/api/server.ts';
import { SIGN_IN_TTL_MS, signInPath } from '../src/api/web-session.ts';
import type { NeedsYouEntry } from '../src/needs-you/store.ts';
import { tempDir } from './helpers.ts';

const review: NeedsYouEntry = {
  id: 'github:1',
  kind: 'event',
  rank: 10,
  title: 'Add the API',
  why: 'owner/repo 请你评审',
  createdAt: '2026-11-20T10:00:00.000Z',
  source: 'github',
};

async function daemon(t: TestContext, webRoot?: string) {
  const base = tempDir(t);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    webRoot: webRoot ?? join(base, 'no-web'),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(running.url + '/api' + path, {
      headers: { authorization: `Bearer ${token}`, ...headers },
    });
  return { running, token, get };
}

/** Reads server-sent events from a response until `count` have arrived. */
async function readEvents(
  response: Response,
  count: number,
): Promise<{ id: string; event: Event }[]> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const out: { id: string; event: Event }[] = [];
  let buffer = '';
  while (out.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const id = block.match(/^id: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (id && data) out.push({ id, event: JSON.parse(data) as Event });
    }
  }
  await reader.cancel();
  return out;
}

test('the daemon serves Needs you and the event log on loopback, with its token', async (t) => {
  const { running, get } = await daemon(t);
  assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  running.ledger.needsYou.put(review, 1000);
  const list = await get('/needs-you');
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.equal(list.headers.get('event-seq'), '1');
  const { rank: _, ...item } = review;
  assert.deepEqual((await list.json()) as NeedsYouItem[], [item]);
  running.ledger.needsYou.remove(review.id, 2000);
  const events = (await (await get('/events')).json()) as Event[];
  assert.deepEqual(events, [
    { seq: 1, at: new Date(1000).toISOString(), data: { type: 'needs-you.added', item } },
    {
      seq: 2,
      at: new Date(2000).toISOString(),
      data: { type: 'needs-you.removed', id: review.id },
    },
  ]);
  assert.deepEqual(
    ((await (await get('/events?after=1')).json()) as Event[]).map((e) => e.seq),
    [2],
  );
});

test('requests without the token, with a bad position or to an unknown path are refused', async (t) => {
  const { running, token, get } = await daemon(t);
  for (const authorization of [undefined, 'Bearer wrong', `Bearer ${token}x`, token]) {
    const response = await fetch(running.url + '/api/needs-you', {
      headers: authorization === undefined ? {} : { authorization },
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { message: '缺少接口令牌，或令牌不对' });
  }
  for (const after of ['-1', 'x', '1.5', '9'.repeat(16)])
    assert.equal((await get(`/events?after=${after}`)).status, 400, after);
  assert.equal((await get('/tasks/nope')).status, 404);
  assert.equal((await get('')).status, 404);
});

test('a Host header that does not name this machine is refused, so DNS rebinding cannot reach it', async (t) => {
  const { running, token } = await daemon(t);
  const port = new URL(running.url).port;
  const status = (host: string) =>
    new Promise<number>((resolve, reject) => {
      request(
        running.url + '/api/needs-you',
        { headers: { host, authorization: `Bearer ${token}` } },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      )
        .on('error', reject)
        .end();
    });
  assert.equal(await status(`evil.example:${port}`), 400);
  assert.equal(await status(`localhost:${Number(port) + 1}`), 400);
  assert.equal(await status(`localhost:${port}`), 200);
});

test('the event stream sends the backlog, then live events, and resumes from Last-Event-ID', async (t) => {
  const { running, get } = await daemon(t);
  const { needsYou } = running.ledger;
  needsYou.put(review);
  needsYou.put({ ...review, id: 'github:2' });
  const stream = await get('/events?after=1', { accept: 'text/event-stream' });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type')!, /^text\/event-stream/);
  const reading = readEvents(stream, 3);
  // Live: written after the stream opened.
  setTimeout(() => {
    needsYou.remove('github:1');
    needsYou.remove('github:2');
  }, 50);
  const got = await reading;
  assert.deepEqual(
    got.map((e) => [e.id, e.event.seq, e.event.data.type]),
    [
      ['2', 2, 'needs-you.added'],
      ['3', 3, 'needs-you.removed'],
      ['4', 4, 'needs-you.removed'],
    ],
  );
  // A reconnect names the last id it saw, which wins over the URL's position.
  const resumed = await get('/events?after=0', {
    accept: 'text/event-stream',
    'last-event-id': '3',
  });
  assert.deepEqual(
    (await readEvents(resumed, 1)).map((e) => e.event.seq),
    [4],
  );
});

test('stopping the daemon ends open streams', async (t) => {
  const { running, get } = await daemon(t);
  const stream = await get('/events', { accept: 'text/event-stream' });
  const reader = stream.body!.getReader();
  await reader.read();
  await running.stop();
  for (;;) {
    const { done } = await reader.read().catch(() => ({ done: true }));
    if (done) break;
  }
});

test('a port already in use is a plain error', async (t) => {
  const { running } = await daemon(t);
  const port = Number(new URL(running.url).port);
  await assert.rejects(
    serveApi({
      ledger: running.ledger,
      gate: running.gate,
      tasks: running.tasks,
      actions: undefined as never,
      token: 'x',
      port,
    }),
    new RegExp(`端口 ${port} 已被占用`),
  );
});

test('a sign-in link sets a session cookie that the API accepts, and an expired one does not', async (t) => {
  const { running, token } = await daemon(t);
  const signIn = await fetch(running.signInUrl(), { redirect: 'manual' });
  assert.equal(signIn.status, 303);
  assert.equal(signIn.headers.get('location'), '/');
  const cookie = signIn.headers.get('set-cookie')!;
  assert.match(cookie, /^quokka_session_\d+=[\w-]+; HttpOnly; SameSite=Strict; Path=\//);
  assert.equal(cookie.includes(token), false, 'the cookie is not the token itself');
  const session = cookie.split(';')[0]!;
  const withCookie = await fetch(running.url + '/api/needs-you', { headers: { cookie: session } });
  assert.equal(withCookie.status, 200);
  const forged = session.replace(/=.*/, '=forged');
  assert.equal(
    (await fetch(running.url + '/api/needs-you', { headers: { cookie: forged } })).status,
    401,
  );
  const old = signInPath(token, Date.now() - SIGN_IN_TTL_MS - 1);
  const expired = await fetch(running.url + old, { redirect: 'manual' });
  assert.equal(expired.status, 303);
  assert.equal(expired.headers.get('set-cookie'), null);
  const tampered = running.signInUrl().replace(/sig=.*/, 'sig=nope');
  assert.equal((await fetch(tampered, { redirect: 'manual' })).headers.get('set-cookie'), null);
});

test("a request another site's page sends is refused, even with a session", async (t) => {
  const { running, get } = await daemon(t);
  assert.equal((await get('/needs-you', { origin: 'http://evil.example' })).status, 400);
  assert.equal((await get('/needs-you', { origin: running.url })).status, 200);
});

test('the web app is served at /, with routes falling back to index.html and no way out', async (t) => {
  const web = join(tempDir(t), 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(web, 'assets', 'app-1234.js'), 'console.log(1)');
  writeFileSync(join(tempDir(t), 'secret.txt'), 'secret');
  const { running } = await daemon(t, web);
  const page = await fetch(running.url + '/needs-you');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type')!, /^text\/html/);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.equal(await page.text(), '<!doctype html><title>app</title>');
  const script = await fetch(running.url + '/assets/app-1234.js');
  assert.match(script.headers.get('content-type')!, /^text\/javascript/);
  assert.match(script.headers.get('cache-control')!, /immutable/);
  for (const path of ['/assets/missing.js', '/..%2F..%2Fsecret.txt', '/%2e%2e/secret.txt'])
    assert.equal((await fetch(running.url + path)).status, 404, path);
  assert.equal((await fetch(running.url + '/', { method: 'POST' })).status, 404);
});

test('large answers and web files are compressed for clients that accept it, and streams never', async (t) => {
  const web = join(tempDir(t), 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  const script = 'console.log("quokka");\n'.repeat(500);
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(web, 'assets', 'app-1234.js'), script);
  writeFileSync(join(web, 'assets', 'font-1234.woff2'), Buffer.alloc(4096));
  const { running, get } = await daemon(t, web);
  const asset = (name: string, encoding: string) =>
    fetch(`${running.url}/assets/${name}`, { headers: { 'accept-encoding': encoding } });

  // Twice: the second answer comes from the kept compressed copy.
  for (let i = 0; i < 2; i++) {
    const packed = await asset('app-1234.js', 'gzip, br');
    assert.equal(packed.headers.get('content-encoding'), 'gzip');
    assert.equal(packed.headers.get('vary'), 'Accept-Encoding');
    assert.ok(Number(packed.headers.get('content-length')) < script.length / 10);
    assert.equal(await packed.text(), script);
  }
  for (const encoding of ['identity', 'gzip;q=0', 'br']) {
    const plain = await asset('app-1234.js', encoding);
    assert.equal(plain.headers.get('content-encoding'), null, encoding);
    assert.equal(plain.headers.get('vary'), 'Accept-Encoding');
    assert.equal(await plain.text(), script);
  }
  const font = await asset('font-1234.woff2', 'gzip');
  assert.equal(font.headers.get('content-encoding'), null);

  const small = await get('/needs-you', { 'accept-encoding': 'gzip' });
  assert.equal(small.headers.get('content-encoding'), null);
  running.ledger.needsYou.put({ ...review, why: '很长的原因。'.repeat(500) }, 1000);
  const large = await get('/needs-you', { 'accept-encoding': 'gzip' });
  assert.equal(large.headers.get('content-encoding'), 'gzip');
  assert.equal(large.headers.get('event-seq'), '1');
  assert.equal(((await large.json()) as NeedsYouItem[])[0]!.id, review.id);

  const stream = await get('/events', { accept: 'text/event-stream', 'accept-encoding': 'gzip' });
  assert.equal(stream.headers.get('content-encoding'), null);
  assert.equal((await readEvents(stream, 1)).length, 1);
});

test('task steps can be limited to the newest, without what the agent wrote', async (t) => {
  const { running, get } = await daemon(t);
  const { tasks } = running.ledger;
  const task = tasks.create({ title: 'T', goal: 'G', runtime: 'codex', repository: '' });
  for (const [kind, title] of [
    ['tool', 'a'],
    ['tool', 'b'],
    ['text', 'c'],
    ['tool', 'd'],
    ['thought', 'e'],
  ] as const)
    tasks.step(task.id, { kind, title, status: 'done' });
  const titles = async (query: string) =>
    ((await (await get(`/tasks/${task.id}/steps${query}`)).json()) as { title: string }[])
      .map((step) => step.title)
      .join('');
  assert.equal(await titles(''), 'abcde');
  assert.equal(await titles('?limit=2'), 'de');
  assert.equal(await titles('?limit=2&prose=false'), 'bd');
  assert.equal(await titles('?prose=false'), 'abd');
  for (const bad of ['0', '-1', 'x', ''])
    assert.equal((await get(`/tasks/${task.id}/steps?limit=${bad}`)).status, 400, bad);
});

test('without a built web app, / says how to build it', async (t) => {
  const { running } = await daemon(t);
  const page = await fetch(running.url + '/');
  assert.equal(page.status, 404);
  assert.match(await page.text(), /pnpm --filter @quokka\/web build/);
});

test('approvals are listed, read and answered over the API, and a second answer is refused', async (t) => {
  const { running, token, get } = await daemon(t);
  const pending = running.gate.request(
    {
      taskId: 'task-1',
      runtime: 'claude-code',
      actor: 'worker:claude-code',
      tool: 'git.push',
      effect: 'external-write',
      what: 'Push branch fix-ci to origin',
      where: 'github.com/owner/repo',
      preview: 'git push origin fix-ci',
      reversible: true,
    },
    { watched: true },
  );
  let waiting: Approval[] = [];
  while (waiting.length === 0) waiting = (await (await get('/approvals')).json()) as Approval[];
  const id = waiting[0]!.id;
  assert.equal(((await (await get(`/approvals/${id}`)).json()) as Approval).state, 'waiting');
  assert.equal((await get('/approvals/missing')).status, 404);
  const decide = (answer: unknown, headers: Record<string, string> = {}) =>
    fetch(`${running.url}/api/approvals/${id}/decision`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ answer }),
    });
  assert.equal((await decide('maybe')).status, 400);
  assert.equal((await decide('once', { origin: 'http://evil.example' })).status, 400);
  const answered = await decide('once', { origin: running.url });
  assert.equal(answered.status, 200);
  assert.equal(((await answered.json()) as Approval).state, 'approved');
  assert.equal((await pending).run, true);
  const again = await decide('deny');
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { message: '这个审批已经处理过了，或者已失效' });
  assert.deepEqual(await (await get('/approvals')).json(), []);
});
