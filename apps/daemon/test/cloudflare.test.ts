import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Connector, DevicesSetup, OpenedPairing } from '@quokka/protocol';
import { HEARTBEAT_MS } from '../src/api/server.ts';
import { startDaemon } from '../src/daemon.ts';
import { parseHostname, type CloudflaredCommand } from '../src/devices/cloudflare.ts';
import type { CheckReach, RunTailscale } from '../src/devices/tailscale.ts';
import { tempDir } from './helpers.ts';

const HOSTNAME = 'quokka.example.com';
const REMOTE = `https://${HOSTNAME}`;
const FAKE: CloudflaredCommand = {
  file: process.execPath,
  args: [join(import.meta.dirname, 'fixtures', 'fake-cloudflared.ts')],
};
/** Tailscale installed but not running, so only Cloudflare can be on. */
const tailscaleStopped: RunTailscale = async () => JSON.stringify({ BackendState: 'Stopped' });

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** A request to 127.0.0.1:<port> with any Host. */
function send(
  port: number,
  method: string,
  path: string,
  host: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: '/api' + path,
        headers: {
          host,
          ...(text === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw ? (JSON.parse(raw) as unknown) : undefined,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(text);
  });
}

async function daemon(
  t: TestContext,
  options: { command?: CloudflaredCommand; heartbeatMs?: number } = {},
) {
  const base = tempDir(t);
  const stateDir = join(base, 'state');
  const portFile = join(base, 'edge-port');
  /** The fake edge's port, once cloudflared runs. */
  const edgePort = () => (existsSync(portFile) ? Number(readFileSync(portFile, 'utf8')) : 0);
  /** https://quokka.example.com is the fake edge on 127.0.0.1. */
  const check: CheckReach = async (url, instance) => {
    const port = edgePort();
    if (url !== REMOTE || !port) return false;
    try {
      const reply = await send(port, 'GET', '/health', HOSTNAME);
      return (reply.body as { instance?: string }).instance === instance;
    } catch {
      return false;
    }
  };
  const running = await startDaemon({
    createBrief: false,
    stateDir,
    webRoot: join(base, 'no-web'),
    tailscale: { run: tailscaleStopped, check: async () => false },
    cloudflare: {
      command: options.command ?? FAKE,
      pollMs: 50,
      connectMs: 10_000,
      check,
    },
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const port = Number(new URL(running.url).port);
  const owner = { authorization: `Bearer ${token}` };
  const local = (method: string, path: string, body?: unknown) =>
    send(port, method, path, `127.0.0.1:${port}`, owner, body);
  /** Through the fake edge, as a phone on the internet. */
  const viaEdge = (
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) => send(edgePort(), method, path, HOSTNAME, headers, body);
  /** A tunnel token the fake cloudflared reads, for a tunnel to this daemon. */
  const tunnelToken = (extra: Record<string, unknown> = {}) =>
    Buffer.from(
      JSON.stringify({
        origin: `http://127.0.0.1:${port}`,
        hostname: HOSTNAME,
        portFile,
        ...extra,
      }),
    ).toString('base64url');
  const cloudflare = (setup: DevicesSetup) =>
    setup.connections.find((c) => c.name === 'cloudflare') as Connector;
  const turnOn = async (body: Record<string, unknown>) => {
    const reply = await local('PUT', '/devices/connections/cloudflare', { on: true, ...body });
    return {
      reply,
      state: reply.status === 200 ? cloudflare(reply.body as DevicesSetup) : undefined,
    };
  };
  /** Pair a browser through the edge; its cookie. */
  const pair = async () => {
    const opened = (await local('POST', '/devices/pairing')).body as OpenedPairing;
    const secret = opened.url.split('#')[1]!;
    const redeemed = await viaEdge(
      'POST',
      '/pair',
      {},
      { secret, name: 'Pixel · Chrome', kind: 'browser' },
    );
    const { claim } = redeemed.body as { claim: string };
    assert.equal((await local('POST', '/devices/pairing/allow')).status, 200);
    const allowed = await viaEdge('POST', '/pair/claim', {}, { claim });
    return { opened, cookie: allowed.headers['set-cookie']![0]!.split(';')[0]! };
  };
  return {
    running,
    port,
    local,
    viaEdge,
    tunnelToken,
    cloudflare,
    turnOn,
    pair,
    edgePort,
    stateDir,

    check,
  };
}

test('Cloudflare is off by default, and its hostname is refused until the user turns it on', async (t) => {
  const { local, port, cloudflare } = await daemon(t);
  const setup = (await local('GET', '/devices')).body as DevicesSetup;
  assert.deepEqual(cloudflare(setup), {
    name: 'cloudflare',
    status: 'off',
    public: false,
    hasToken: false,
    target: `http://127.0.0.1:${port}`,
  });
  assert.equal(
    (await send(port, 'GET', '/health', HOSTNAME, { 'cf-connecting-ip': '1.2.3.4' })).status,
    400,
  );
  assert.equal((await local('POST', '/devices/pairing')).status, 409);
});

test('with a token, the daemon runs cloudflared, and devices pair and stay connected through it', async (t) => {
  const { local, viaEdge, tunnelToken, turnOn, pair, running, edgePort } = await daemon(t);
  const token = tunnelToken();
  const { reply, state } = await turnOn({ hostname: `https://${HOSTNAME.toUpperCase()}/`, token });
  assert.equal(reply.status, 200);
  assert.deepEqual(
    {
      status: state!.status,
      url: state!.url,
      public: state!.public,
      hasToken: state!.hasToken,
      hostname: state!.hostname,
    },
    { status: 'on', url: REMOTE, public: true, hasToken: true, hostname: HOSTNAME },
  );
  // Through the edge only a paired device gets in.
  assert.equal((await viaEdge('GET', '/health')).status, 200);
  assert.equal((await viaEdge('GET', '/needs-you')).status, 401);

  const { opened, cookie } = await pair();
  assert.equal(opened.via, 'cloudflare');
  assert.ok(opened.url.startsWith(`${REMOTE}/pair#`));
  assert.equal((await viaEdge('GET', '/needs-you', { cookie })).status, 200);
  const seen = (await viaEdge('GET', '/devices', { cookie })).body as DevicesSetup;
  assert.equal(seen.devices[0]!.lastVia, 'cloudflare');
  // The phone's page can post from its own origin.
  assert.equal(
    (await viaEdge('DELETE', '/devices/pairing', { cookie, origin: REMOTE })).status,
    200,
  );

  // Recorded as the user's own press; the token is kept in the secrets directory only.
  const audit = (await local('GET', '/audit')).body as {
    entries: { what: string; decidedBy: string; outcome?: string }[];
  };
  const entry = audit.entries.find((e) => e.what === '开启通过 Cloudflare Tunnel 远程访问');
  assert.equal(entry?.decidedBy, 'user');
  assert.equal(entry?.outcome, 'done');
  const rows = running.ledger.db.prepare('SELECT * FROM audit').all();
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.ok(
    !JSON.stringify(running.ledger.db.prepare('SELECT * FROM setting').all()).includes(token),
  );
  assert.equal(readFileSync(join(running.paths.secrets, 'cloudflare-token'), 'utf8').trim(), token);

  // Off stops cloudflared and refuses the hostname again; the hostname and token stay for next time.
  const off = await local('PUT', '/devices/connections/cloudflare', { on: false });
  const after = (off.body as DevicesSetup).connections.find((c) => c.name === 'cloudflare')!;
  assert.equal(after.status, 'off');
  assert.equal(after.public, false);
  assert.equal(after.hostname, HOSTNAME);
  assert.equal(after.hasToken, true);
  await assert.rejects(waitUntilRefused(edgePort()));
});

/** Rejects once nothing listens on the edge's port: cloudflared ended. */
async function waitUntilRefused(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await send(port, 'GET', '/health', HOSTNAME);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('a tunnel left on starts again with the daemon, and stops with it', async (t) => {
  const first = await daemon(t);
  await first.turnOn({ hostname: HOSTNAME, token: first.tunnelToken() });
  const edge = first.edgePort();
  await first.running.stop();
  await assert.rejects(waitUntilRefused(edge));

  // The fake edge reads its origin from the token, so the next daemon keeps the same port.
  const again = await startDaemon({
    createBrief: false,
    stateDir: first.stateDir,
    port: first.port,
    tailscale: { run: tailscaleStopped, check: async () => false },
    cloudflare: { command: FAKE, check: first.check, pollMs: 50 },
  });
  t.after(() => again.stop());
  const token = readFileSync(again.paths.apiToken, 'utf8').trim();
  let state: Connector | undefined;
  for (let i = 0; i < 100 && state?.status !== 'on'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const setup = (
      await send(first.port, 'GET', '/devices', `127.0.0.1:${first.port}`, {
        authorization: `Bearer ${token}`,
      })
    ).body as DevicesSetup;
    state = setup.connections.find((c) => c.name === 'cloudflare');
  }
  // Its cloudflared runs: the fake edge answers again, as this daemon.
  assert.equal(state?.status, 'on');
  assert.notEqual(first.edgePort(), edge);
});

test('quick tunnels, bad hostnames and bad tokens are refused before anything changes', async (t) => {
  const { turnOn, local, cloudflare } = await daemon(t);
  for (const [body, message] of [
    [{ hostname: 'calm-river-1234.trycloudflare.com' }, /临时隧道/],
    [{ hostname: 'not a host' }, /主机名/],
    [{ hostname: '127.0.0.1' }, /主机名/],
    [{}, /先填公共主机名/],
    [{ hostname: HOSTNAME, token: 'short' }, /令牌/],
  ] as const) {
    const { reply } = await turnOn(body);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.match((reply.body as { message: string }).message, message);
  }
  assert.equal(cloudflare((await local('GET', '/devices')).body as DevicesSetup).status, 'off');
  assert.equal(parseHostname(' HTTPS://Quokka.Example.com/ '), HOSTNAME);
});

test('a token cloudflared refuses ends it, and Settings says so', async (t) => {
  const { turnOn } = await daemon(t);
  const { state } = await turnOn({ hostname: HOSTNAME, token: 'x'.repeat(40) });
  assert.equal(state!.status, 'failed');
  assert.match(state!.reason ?? '', /cloudflared 自己退出了/);
  // Still on, so the user can turn it off or try another token.
  assert.equal(state!.public, true);
});

test('without a token the user runs the tunnel; until it answers, Settings says how', async (t) => {
  const { turnOn, port } = await daemon(t);
  const { state } = await turnOn({ hostname: HOSTNAME });
  assert.equal(state!.status, 'stopped');
  assert.equal(state!.hasToken, false);
  assert.match(state!.reason ?? '', /cloudflared 服务/);
  // Turned on: the hostname takes requests, so the tunnel can be checked once it runs.
  assert.equal(
    (await send(port, 'GET', '/health', HOSTNAME, { 'cf-connecting-ip': '1.2.3.4' })).status,
    200,
  );
});

test('a computer without cloudflared is told to install it', async (t) => {
  const { local, cloudflare, turnOn, tunnelToken } = await daemon(t, {
    command: { file: 'cloudflared-not-installed-here', args: [] },
  });
  assert.equal(cloudflare((await local('GET', '/devices')).body as DevicesSetup).status, 'missing');
  const { state } = await turnOn({ hostname: HOSTNAME, token: tunnelToken() });
  assert.equal(state!.status, 'missing');
});

test('events stream through the edge as they happen, kept alive by the heartbeat', async (t) => {
  // Cloudflare drops a response after 100 seconds without a byte.
  assert.ok(HEARTBEAT_MS < 100_000);
  const { local, turnOn, tunnelToken, pair, edgePort } = await daemon(t, { heartbeatMs: 100 });
  // Here the edge drops a quiet response after 2 s, and the heartbeat comes every 100 ms. The
  // margin is wide on purpose: on a busy machine the event loop can stall for several hundred ms.
  const idleMs = 2_000;
  await turnOn({ hostname: HOSTNAME, token: tunnelToken({ idleMs }) });
  const { cookie } = await pair();
  // From now on: only what happens while the stream is open.
  const seq = (await local('GET', '/needs-you')).headers['event-seq'];

  const received: string[] = [];
  let ended = false;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: edgePort(),
        path: `/api/events?after=${String(seq)}`,
        headers: { host: HOSTNAME, cookie, accept: 'text/event-stream', 'accept-encoding': 'gzip' },
      },
      resolve,
    );
    req.on('error', reject);
    req.end();
    t.after(() => req.destroy());
  });
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers['cache-control']), /no-transform/);
  response.setEncoding('utf8');
  response.on('data', (chunk: string) => received.push(chunk));
  response.on('close', () => (ended = true));

  // Well past the edge's idle limit, the stream is still open.
  await new Promise((resolve) => setTimeout(resolve, idleMs * 2 + 500));
  assert.equal(ended, false);
  assert.ok(received.join('').split(': keep-alive').length > 3);

  // An event arrives while the stream stays open: nothing holds it back.
  await local('PUT', '/settings/cleanup', { workspaceDays: 7 });
  for (let i = 0; i < 200 && !received.join('').includes('settings.changed'); i++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.match(received.join(''), /"type":"settings\.changed"/);
  assert.equal(ended, false);
});
