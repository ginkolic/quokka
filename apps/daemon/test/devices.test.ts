import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DevicesSetup, OpenedPairing, PairResult, Settings } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { deviceName, PAIRING_TRIES } from '../src/devices/store.ts';
import {
  resolveTailscaleCommand,
  tailscaleFallbackPaths,
  type RunTailscale,
} from '../src/devices/tailscale.ts';
import { tempDir } from './helpers.ts';

const DNS = 'desk.tail1234.ts.net';
const REMOTE = `https://${DNS}`;

/** The tailscale CLI as a signed-in machine with HTTPS on, serving whatever it was told to. */
function fakeTailscale(options: { installed?: boolean; https?: boolean } = {}) {
  const calls: string[][] = [];
  let proxy: string | undefined;
  const run: RunTailscale = async (args) => {
    calls.push(args);
    if (options.installed === false)
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    if (args[0] === 'status')
      return JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: `${DNS}.` },
        CertDomains: options.https === false ? null : [DNS],
      });
    if (args.join(' ') === 'serve status --json')
      return proxy
        ? JSON.stringify({ Web: { [`${DNS}:443`]: { Handlers: { '/': { Proxy: proxy } } } } })
        : '{}';
    if (args[0] === 'serve' && args[1] === '--bg') proxy = args[3];
    else if (args.join(' ') === 'serve --https=443 off') proxy = undefined;
    return '';
  };
  return { run, calls };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: unknown;
}

async function daemon(t: TestContext, tailscale = fakeTailscale()) {
  const base = tempDir(t);
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    webRoot: join(base, 'no-web'),
    tailscale: { run: tailscale.run, check: async () => true },
    // Never the real cloudflared; test/cloudflare.test.ts covers Cloudflare Tunnel.
    cloudflare: { command: { file: 'cloudflared-not-installed-here', args: [] } },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const port = Number(new URL(running.url).port);
  /** A request with any Host; fetch cannot set one. */
  const call = (
    method: string,
    path: string,
    options: { host?: string; headers?: Record<string, string>; body?: unknown } = {},
  ) =>
    new Promise<Reply>((resolve, reject) => {
      const body = options.body === undefined ? undefined : JSON.stringify(options.body);
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: '/api' + path,
          headers: {
            host: options.host ?? `127.0.0.1:${port}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...options.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: text ? (JSON.parse(text) as unknown) : undefined,
            });
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  const owner = { authorization: `Bearer ${token}` };
  const remote = (
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) => call(method, path, { host: DNS, headers, ...(body === undefined ? {} : { body }) });
  const turnOn = async () => {
    const on = await call('PUT', '/devices/connections/tailscale', {
      headers: owner,
      body: { on: true },
    });
    assert.equal(on.status, 200);
    return on.body as DevicesSetup;
  };
  /** Open a pairing on this machine and redeem it from the phone; returns the claim. */
  const pairUntilWaiting = async (kind: 'browser' | 'app' | 'desktop' = 'browser') => {
    const opened = (await call('POST', '/devices/pairing', { headers: owner }))
      .body as OpenedPairing;
    const secret = opened.url.split('#')[1]!;
    const redeemed = await remote('POST', '/pair', {}, { secret, name: 'iPhone · Safari', kind });
    assert.equal(redeemed.status, 200);
    return (redeemed.body as { claim: string }).claim;
  };
  const pair = async (kind: 'browser' | 'app' | 'desktop' = 'browser') => {
    const claim = await pairUntilWaiting(kind);
    assert.equal((await call('POST', '/devices/pairing/allow', { headers: owner })).status, 200);
    return remote('POST', '/pair/claim', {}, { claim });
  };
  return { running, token, port, call, owner, remote, turnOn, pair, pairUntilWaiting, tailscale };
}

const cookieOf = (reply: Reply) => {
  const header = reply.headers['set-cookie']?.[0] ?? '';
  return header.split(';')[0]!;
};

test('the connection is off until the user turns it on, and its host is refused until then', async (t) => {
  const { call, owner, remote, turnOn, tailscale, port } = await daemon(t);
  assert.equal((await remote('GET', '/needs-you')).status, 400);
  const before = (await call('GET', '/devices', { headers: owner })).body as DevicesSetup;
  assert.deepEqual(before.connections[0], { name: 'tailscale', status: 'off', public: false });
  assert.equal((await call('POST', '/devices/pairing', { headers: owner })).status, 409);

  const after = await turnOn();
  assert.deepEqual(after.connections[0], {
    name: 'tailscale',
    status: 'on',
    url: REMOTE,
    public: false,
  });
  assert.ok(
    tailscale.calls.some(
      (args) => args.join(' ') === `serve --bg --https=443 http://127.0.0.1:${port}`,
    ),
  );
  // Reachable now, but not with this machine's own credentials.
  assert.equal((await remote('GET', '/needs-you', owner)).status, 401);
  assert.equal((await remote('GET', '/health')).status, 200);
  const audit = (await call('GET', '/audit', { headers: owner })).body as {
    entries: { what: string; decidedBy: string; outcome?: string }[];
  };
  assert.equal(audit.entries[0]!.what, '开启通过 Tailscale 远程访问');
  assert.equal(audit.entries[0]!.decidedBy, 'user');
  assert.equal(audit.entries[0]!.outcome, 'done');

  const off = await call('PUT', '/devices/connections/tailscale', {
    headers: owner,
    body: { on: false },
  });
  assert.equal((off.body as DevicesSetup).connections[0]!.status, 'off');
  assert.equal((await remote('GET', '/health')).status, 400);
});

test('a missing Tailscale, or one without HTTPS, is reported and not changed', async (t) => {
  const missing = await daemon(t, fakeTailscale({ installed: false }));
  const read = await missing.call('PUT', '/devices/connections/tailscale', {
    headers: missing.owner,
    body: { on: true },
  });
  assert.equal((read.body as DevicesSetup).connections[0]!.status, 'missing');

  const noHttps = await daemon(t, fakeTailscale({ https: false }));
  const set = await noHttps.call('PUT', '/devices/connections/tailscale', {
    headers: noHttps.owner,
    body: { on: true },
  });
  assert.equal((set.body as DevicesSetup).connections[0]!.status, 'noHttps');
  assert.ok(!noHttps.tailscale.calls.some((args) => args[1] === '--bg'));
});

test('a phone pairs with a link, waits to be allowed, and gets its own cookie', async (t) => {
  const { call, owner, remote, turnOn, pairUntilWaiting } = await daemon(t);
  await turnOn();
  const opened = (await call('POST', '/devices/pairing', { headers: owner })).body as OpenedPairing;
  const pairPrefix = `${REMOTE}/pair#`;
  assert.ok(opened.url.startsWith(pairPrefix));
  assert.match(opened.url.slice(pairPrefix.length), /^[\w-]{20,}$/);
  assert.equal(opened.via, 'tailscale');
  // The secret is in the link only, never in what Settings shows.
  const shown = (await call('GET', '/settings', { headers: owner })).body as Settings;
  assert.equal(shown.devices.pairing?.status, 'open');
  assert.ok(!JSON.stringify(shown).includes(opened.url.split('#')[1]!));

  // Pairing happens through the connection only.
  assert.equal((await call('POST', '/pair', { body: { secret: 'x' } })).status, 401);
  const wrong = await remote('POST', '/pair', {}, { secret: 'nope', name: 'x', kind: 'browser' });
  assert.equal(wrong.status, 400);

  const claim = await pairUntilWaiting();
  assert.deepEqual((await remote('POST', '/pair/claim', {}, { claim })).body, {
    status: 'waiting',
  });
  const waiting = (await call('GET', '/devices', { headers: owner })).body as DevicesSetup;
  assert.equal(waiting.pairing?.status, 'waiting');
  assert.equal(waiting.pairing?.deviceName, 'iPhone · Safari');

  assert.equal((await call('POST', '/devices/pairing/allow', { headers: owner })).status, 200);
  const allowed = await remote('POST', '/pair/claim', {}, { claim });
  const { status, device } = allowed.body as { status: string; device: { id: string } };
  assert.equal(status, 'allowed');
  assert.ok(!('token' in (allowed.body as object)), 'a browser never sees its token');
  const setCookie = allowed.headers['set-cookie']![0]!;
  assert.match(setCookie, /^quokka_device=qkd_[\w-]+; HttpOnly; Secure; SameSite=Strict; Path=\//);
  // Collected once.
  assert.deepEqual((await remote('POST', '/pair/claim', {}, { claim })).body, {
    status: 'expired',
  });

  const cookie = cookieOf(allowed);
  assert.equal((await remote('GET', '/needs-you', { cookie })).status, 200);
  const own = (await remote('GET', '/settings', { cookie })).body as Settings;
  assert.equal(own.devices.thisDevice, device.id);
  assert.equal(own.devices.devices[0]!.lastVia, 'tailscale');
  assert.equal(own.devices.devices[0]!.kind, 'browser');
  // The phone's browser can post from its own page.
  const sameSite = await remote('POST', '/devices/pairing', { cookie, origin: REMOTE });
  assert.equal(sameSite.status, 200);
  const foreign = await remote('GET', '/needs-you', { cookie, origin: 'https://evil.example' });
  assert.equal(foreign.status, 400);
});

test('the app gets its token in the reply and uses it as a bearer token', async (t) => {
  const { remote, turnOn, pair } = await daemon(t);
  await turnOn();
  const allowed = await pair('app');
  const { token, device } = allowed.body as { token: string; device: { kind: string } };
  assert.equal(device.kind, 'app');
  assert.match(token, /^qkd_/);
  assert.equal(allowed.headers['set-cookie'], undefined);
  assert.equal(
    (await remote('GET', '/needs-you', { authorization: `Bearer ${token}` })).status,
    200,
  );
});

test('a denied device gets nothing, and wrong secrets close the pairing', async (t) => {
  const { call, owner, remote, turnOn, pairUntilWaiting } = await daemon(t);
  await turnOn();
  const claim = await pairUntilWaiting();
  assert.equal((await call('POST', '/devices/pairing/deny', { headers: owner })).status, 200);
  assert.deepEqual((await remote('POST', '/pair/claim', {}, { claim })).body, { status: 'denied' });
  assert.equal((await call('POST', '/devices/pairing/allow', { headers: owner })).status, 409);

  const opened = (await call('POST', '/devices/pairing', { headers: owner })).body as OpenedPairing;
  for (let i = 0; i < PAIRING_TRIES; i++)
    await remote('POST', '/pair', {}, { secret: `wrong-${i}`, name: 'x', kind: 'browser' });
  const right = { secret: opened.url.split('#')[1], name: 'x', kind: 'browser' };
  assert.equal((await remote('POST', '/pair', {}, right)).status, 400);
  assert.equal(
    ((await call('GET', '/devices', { headers: owner })).body as DevicesSetup).pairing,
    undefined,
  );
  // Ten tries a minute per client IP, then that IP is turned away without blocking another IP.
  let last = 0;
  for (let i = 0; i < 5; i++) last = (await remote('POST', '/pair', {}, right)).status;
  assert.equal(last, 429);
  assert.equal(
    (await remote('POST', '/pair', { 'x-forwarded-for': '203.0.113.9' }, right)).status,
    400,
    'a different IP is not blocked by another IP’s rate limit',
  );
});

test('removing a device stops its credential and ends its open stream at once', async (t) => {
  const { call, owner, remote, turnOn, pair, port } = await daemon(t);
  await turnOn();
  const allowed = await pair();
  const cookie = cookieOf(allowed);
  const { device } = allowed.body as { device: { id: string } };

  const ended = new Promise<void>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/events',
        headers: { host: DNS, cookie, accept: 'text/event-stream' },
      },
      (res) => {
        assert.equal(res.statusCode, 200);
        res.resume();
        res.on('end', resolve);
      },
    );
    req.on('error', reject);
    req.end();
  });
  // The stream is open once the server answered; give it a moment to register.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const removed = await call('DELETE', `/devices/${device.id}`, { headers: owner });
  assert.equal(removed.status, 200);
  assert.deepEqual((removed.body as DevicesSetup).devices, []);
  await ended;
  assert.equal((await remote('GET', '/needs-you', { cookie })).status, 401);
  const audit = (await call('GET', '/audit', { headers: owner })).body as {
    entries: { what: string }[];
  };
  assert.equal(audit.entries[0]!.what, '移除设备「iPhone · Safari」');
  assert.equal((await call('DELETE', `/devices/${device.id}`, { headers: owner })).status, 404);
});

test('a request a proxy forwarded counts as remote, whatever Host it kept', async (t) => {
  const { call, owner } = await daemon(t);
  assert.equal((await call('GET', '/needs-you', { headers: owner })).status, 200);
  for (const header of ['x-forwarded-for', 'tailscale-user-login', 'forwarded']) {
    const forwarded = await call('GET', '/needs-you', {
      headers: { ...owner, [header]: 'somewhere' },
    });
    assert.equal(forwarded.status, 401, header);
  }
});

test('device names are one short line', () => {
  assert.equal(deviceName('  iPhone\n‮Safari\t '), 'iPhone Safari');
  assert.equal(deviceName('x'.repeat(100)).length, 60);
  assert.equal(deviceName(''), '没起名字的设备');
  assert.equal(deviceName(42), '没起名字的设备');
});

test('only hashes of credentials are kept in the ledger', async (t) => {
  const { running, turnOn, pair } = await daemon(t);
  await turnOn();
  const allowed = await pair('app');
  const { token } = allowed.body as { token: string };
  const path = running.paths.ledger;
  await running.stop();
  const ledger = Ledger.open(path);
  try {
    const rows = JSON.stringify([
      ledger.db.prepare('SELECT * FROM device').all(),
      ledger.db.prepare('SELECT * FROM pairing').all(),
    ]);
    assert.ok(!rows.includes(token));
    assert.ok(!rows.includes(token.slice(4)));
  } finally {
    ledger.close();
  }
});

test('local dev pairing is off by default and works over loopback when QUOKKA_DEV_LOCAL_PAIRING=1', async (t) => {
  const prev = process.env['QUOKKA_DEV_LOCAL_PAIRING'];
  delete process.env['QUOKKA_DEV_LOCAL_PAIRING'];
  t.after(() => {
    if (prev === undefined) delete process.env['QUOKKA_DEV_LOCAL_PAIRING'];
    else process.env['QUOKKA_DEV_LOCAL_PAIRING'] = prev;
  });

  const off = await daemon(t);
  assert.equal(
    (await off.call('POST', '/devices/pairing/local', { headers: off.owner })).status,
    404,
  );
  assert.equal(
    (await off.call('POST', '/pair', { body: { secret: 'x', name: 'Emu', kind: 'app' } })).status,
    401,
  );

  process.env['QUOKKA_DEV_LOCAL_PAIRING'] = '1';
  const on = await daemon(t);
  const opened = await on.call('POST', '/devices/pairing/local', { headers: on.owner });
  assert.equal(opened.status, 200);
  const { url } = opened.body as { url: string };
  assert.ok(url.startsWith(`http://127.0.0.1:${on.port}/pair#`));
  const secret = url.split('#')[1]!;

  const redeemed = await on.call('POST', '/pair', {
    body: { secret, name: 'Pixel Emulator', kind: 'app' },
  });
  assert.equal(redeemed.status, 200);
  const { claim } = redeemed.body as { claim: string };

  assert.equal(
    (await on.call('POST', '/devices/pairing/allow', { headers: on.owner })).status,
    200,
  );
  const claimed = await on.call('POST', '/pair/claim', { body: { claim } });
  assert.equal(claimed.status, 200);
  const { status, token } = claimed.body as { status: string; token: string };
  assert.equal(status, 'allowed');
  assert.ok(token.length > 10);

  const authed = await on.call('GET', '/needs-you', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(authed.status, 200);
});

test('a desktop app pairs as kind=desktop, receives a bearer token, and authenticates remotely', async (t) => {
  const { turnOn, pair, remote, call, owner } = await daemon(t);
  await turnOn();
  const claimed = await pair('desktop');
  assert.equal(claimed.status, 200);
  const body = claimed.body as PairResult;
  assert.equal(body.status, 'allowed');
  assert.equal(body.device?.kind, 'desktop');
  assert.ok(body.token && body.token.startsWith('qkd_'));
  assert.equal(claimed.headers['set-cookie'], undefined);

  const authed = await remote('GET', '/needs-you', { authorization: `Bearer ${body.token}` });
  assert.equal(authed.status, 200);

  const listed = (await call('GET', '/devices', { headers: owner })).body as DevicesSetup;
  assert.equal(listed.devices[0]?.kind, 'desktop');
});

test('POST /devices/ssh issues an audited desktop credential for local owner only and tracks ssh lastVia', async (t) => {
  const { running, turnOn, remote, call, owner } = await daemon(t);
  await turnOn();

  // Local owner can issue a dedicated SSH desktop credential.
  const issuedRes = await call('POST', '/devices/ssh', {
    headers: owner,
    body: { name: 'ThinkPad · Windows', kind: 'desktop' },
  });
  assert.equal(issuedRes.status, 200);
  const issued = issuedRes.body as {
    device: { id: string; name: string; kind: string; lastVia?: string };
    token: string;
  };
  assert.equal(issued.device.name, 'ThinkPad · Windows');
  assert.equal(issued.device.kind, 'desktop');
  assert.equal(issued.device.lastVia, 'ssh');
  assert.ok(issued.token.startsWith('qkd_'));

  // Audit trail recorded the issuance.
  assert.equal(running.ledger.audit.list()[0]?.tool, 'devices.ssh');

  // The issued desktop credential authenticates over loopback with X-Quokka-Via: ssh.
  const authed = await call('GET', '/devices', {
    headers: { authorization: `Bearer ${issued.token}`, 'x-quokka-via': 'ssh' },
  });
  assert.equal(authed.status, 200);
  const setup = authed.body as DevicesSetup;
  assert.equal(setup.thisDevice, issued.device.id);
  assert.equal(setup.devices[0]?.lastVia, 'ssh');
  assert.ok(setup.devices[0]?.lastSeenAt);

  // Neither a paired device token nor a remote request may issue new SSH credentials.
  const byDevice = await call('POST', '/devices/ssh', {
    headers: { authorization: `Bearer ${issued.token}` },
    body: { name: 'Rogue', kind: 'desktop' },
  });
  assert.equal(byDevice.status, 404);
  const byRemote = await remote('POST', '/devices/ssh', {
    authorization: `Bearer ${issued.token}`,
  });
  assert.equal(byRemote.status, 404);

  // Revoking the device immediately rejects its credential.
  const removed = await call('DELETE', `/devices/${issued.device.id}`, { headers: owner });
  assert.equal(removed.status, 200);
  const rejected = await call('GET', '/needs-you', {
    headers: { authorization: `Bearer ${issued.token}`, 'x-quokka-via': 'ssh' },
  });
  assert.equal(rejected.status, 401);
});

test('resolveTailscaleCommand prefers PATH and falls back to platform-native install paths', (t) => {
  const binDir = tempDir(t);
  const binName = process.platform === 'win32' ? 'tailscale.cmd' : 'tailscale';
  const binPath = join(binDir, binName);
  writeFileSync(binPath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
  if (process.platform !== 'win32') chmodSync(binPath, 0o755);

  const fromPath = resolveTailscaleCommand({ env: { PATH: binDir } });
  assert.deepEqual(fromPath, { file: binPath, display: 'tailscale' });

  // macOS App Store / standalone bundle in /Applications.
  const macApp = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  assert.deepEqual(
    resolveTailscaleCommand({
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      isExecutable: (file) => file === macApp,
    }),
    { file: macApp, display: macApp },
  );

  // macOS user-level ~/Applications with spaces in home path gets quoted for terminal hints.
  const userMacApp = '/Users/Alice Smith/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  assert.deepEqual(
    resolveTailscaleCommand({
      env: {},
      platform: 'darwin',
      homeDir: '/Users/Alice Smith',
      isExecutable: (file) => file === userMacApp,
    }),
    { file: userMacApp, display: `"${userMacApp}"` },
  );

  // Windows Program Files install gets quoted because of the space in "Program Files".
  const winExe = 'C:\\Program Files\\Tailscale\\tailscale.exe';
  assert.deepEqual(
    resolveTailscaleCommand({
      env: { ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      isExecutable: (file) => file === winExe,
    }),
    { file: winExe, display: `"${winExe}"` },
  );

  // Linux fallback includes /usr/sbin and /snap/bin when omitted from a minimal service PATH.
  assert.ok(tailscaleFallbackPaths({}, 'linux').includes('/snap/bin/tailscale'));
  assert.deepEqual(
    resolveTailscaleCommand({
      env: {},
      platform: 'linux',
      isExecutable: (file) => file === '/usr/sbin/tailscale',
    }),
    { file: '/usr/sbin/tailscale', display: '/usr/sbin/tailscale' },
  );

  // Missing everywhere returns undefined so callers surface ENOENT / status: 'missing'.
  assert.equal(
    resolveTailscaleCommand({
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      isExecutable: () => false,
    }),
    undefined,
  );
});
