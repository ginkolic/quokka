// Unit & integration tests for Desktop OpenSSH remote support:
// - ssh-config parsing and strict host/port validation
// - ssh-proxy Host/Origin guards, header rewriting, SSE streaming, reconnect stability, 401 callback
// - ssh-tunnel port-forwarding lifecycle, health checks, remote credential issuance, error mapping
// - profile-store encrypted persistence for mode: 'ssh'
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProfileStore, type SecretCrypto } from '../src/profile-store.ts';
import { listSshConfigHosts, validatePort, validateSshHost } from '../src/ssh-config.ts';
import { startSshLocalProxy } from '../src/ssh-proxy.ts';
import {
  classifySshError,
  issueRemoteSshCredential,
  openSshTunnel,
  startSshSession,
} from '../src/ssh-tunnel.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-desktop-ssh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Write a Node ESM mock script invoked via `sshCommand: process.execPath, sshArgsPrefix: [jsPath]`
 * so tests run identically across Windows, macOS, and Linux without needing a real SSH server.
 */
function writeMockSsh(
  dir: string,
  scriptBody: string,
): { sshCommand: string; sshArgsPrefix: string[] } {
  const jsPath = join(dir, 'mock-ssh.mjs');
  writeFileSync(jsPath, scriptBody, 'utf8');
  return { sshCommand: process.execPath, sshArgsPrefix: [jsPath] };
}

test('ssh-config parses concrete Host aliases, follows Include, and skips wildcards/loops', (t) => {
  const dir = tempDir(t);
  const sshDir = join(dir, '.ssh');
  mkdirSync(join(sshDir, 'conf.d'), { recursive: true });
  writeFileSync(
    join(sshDir, 'conf.d', 'work.conf'),
    [
      'Include ../config', // cycle back to root must not infinite-loop
      'Host gpu-box build-01 *.internal !bad-host',
      '  HostName 10.0.0.5',
    ].join('\n'),
  );
  writeFileSync(
    join(sshDir, 'config'),
    [
      '# comment',
      'Include conf.d/work.conf',
      'Include conf.d/*.conf', // globs skipped gracefully
      'Host dev-server # inline comment',
      '  User ubuntu',
      'Host=prod-nas dev-server -badflag',
      'Host *',
      '  ServerAliveInterval 60',
    ].join('\n'),
  );

  const hosts = listSshConfigHosts({ configPath: join(sshDir, 'config'), homeDir: dir });
  assert.deepEqual(hosts, ['gpu-box', 'build-01', 'dev-server', 'prod-nas']);
  assert.deepEqual(listSshConfigHosts({ configPath: join(dir, 'missing') }), []);
});

test('validateSshHost and validatePort reject injection hazards and invalid ranges', () => {
  assert.equal(validateSshHost('dev-box'), 'dev-box');
  assert.equal(validateSshHost('ubuntu@10.0.0.5'), 'ubuntu@10.0.0.5');
  assert.equal(validateSshHost('user@[::1]'), 'user@[::1]');
  assert.equal(validateSshHost('-oProxyCommand=calc'), undefined);
  assert.equal(validateSshHost('host; rm -rf /'), undefined);
  assert.equal(validateSshHost('host name'), undefined);
  assert.equal(validateSshHost(''), undefined);

  assert.equal(validatePort(4747), 4747);
  assert.equal(validatePort('22'), 22);
  assert.equal(validatePort(0), undefined);
  assert.equal(validatePort(70000), undefined);
  assert.equal(validatePort('abc'), undefined);
});

test('SshLocalProxy enforces local Host/Origin, rewrites upstream headers, streams SSE, survives target port swap, and reports 401', async (t) => {
  let seenHeaders: IncomingHttpHeaders | undefined;
  let sseClosedOnServer = false;
  let return401 = false;

  const makeUpstream = () =>
    createServer((req, res) => {
      seenHeaders = req.headers;
      if (return401) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'unauthorized' }));
        return;
      }
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('id: 1\ndata: {"type":"hello"}\n\n');
        req.on('close', () => {
          sseClosedOnServer = true;
        });
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'should_be_stripped=1',
      });
      res.end(JSON.stringify({ ok: true, host: req.headers.host }));
    });

  const up1 = makeUpstream();
  await new Promise<void>((r) => up1.listen(0, '127.0.0.1', r));
  const up2 = makeUpstream();
  await new Promise<void>((r) => up2.listen(0, '127.0.0.1', r));
  t.after(async () => {
    up1.closeAllConnections?.();
    up2.closeAllConnections?.();
    await Promise.all([
      new Promise<void>((r) => up1.close(() => r())),
      new Promise<void>((r) => up2.close(() => r())),
    ]);
  });

  let targetPort: number | undefined = (up1.address() as AddressInfo).port;
  let unauthorizedCount = 0;

  const proxy = await startSshLocalProxy({
    remotePort: 4747,
    token: 'qkd_test_secret_token',
    getTargetPort: () => targetPort,
    onUnauthorized: () => {
      unauthorizedCount += 1;
    },
  });
  t.after(() => proxy.close());

  // Normal request rewrites Host/Origin, injects Bearer + X-Quokka-Via, strips Cookie/Set-Cookie.
  const okRes = await fetch(`${proxy.url}/api/settings`, {
    headers: {
      origin: proxy.url,
      cookie: 'leaked=1',
      'x-forwarded-for': '1.2.3.4',
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('set-cookie'), null);
  assert.equal(seenHeaders?.host, '127.0.0.1:4747');
  assert.equal(seenHeaders?.origin, 'http://127.0.0.1:4747');
  assert.equal(seenHeaders?.authorization, 'Bearer qkd_test_secret_token');
  assert.equal(seenHeaders?.['x-quokka-via'], 'ssh');
  assert.equal(seenHeaders?.cookie, undefined);
  assert.equal(seenHeaders?.['x-forwarded-for'], undefined);

  // Foreign Origin is rejected.
  const badOriginRes = await fetch(`${proxy.url}/api/settings`, {
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(badOriginRes.status, 400);

  // Bad Host is rejected.
  const badHostStatus = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: proxy.port,
        path: '/api/settings',
        headers: { host: 'evil.com' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostStatus, 400);

  // SSE streams live chunks and aborts upstream when client disconnects.
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${proxy.url}/api/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.match(new TextDecoder().decode(firstChunk.value), /"hello"/);
  sseAbort.abort();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sseClosedOnServer, true);

  // Reconnect gap returns 503; swapping to a new tunnel port keeps proxy.url stable.
  targetPort = undefined;
  const downRes = await fetch(`${proxy.url}/api/settings`);
  assert.equal(downRes.status, 503);

  targetPort = (up2.address() as AddressInfo).port;
  const recoveredRes = await fetch(`${proxy.url}/api/settings`);
  assert.equal(recoveredRes.status, 200);

  // 401 on /api/* fires onUnauthorized once.
  return401 = true;
  assert.equal((await fetch(`${proxy.url}/api/needs-you`)).status, 401);
  assert.equal((await fetch(`${proxy.url}/api/needs-you`)).status, 401);
  assert.equal(unauthorizedCount, 1);
});

test('classifySshError maps common OpenSSH failures to actionable messages', () => {
  assert.equal(classifySshError('', 'dev-box', 'ENOENT').code, 'ssh_missing');
  assert.equal(classifySshError('Host key verification failed.', 'dev-box').code, 'host_key');
  assert.equal(
    classifySshError('ubuntu@dev-box: Permission denied (publickey).', 'dev-box').code,
    'auth_failed',
  );
  assert.equal(
    classifySshError(
      'ssh: Could not resolve hostname dev-box: Name or service not known',
      'dev-box',
    ).code,
    'unreachable',
  );
  assert.equal(classifySshError('something unexpected', 'dev-box').code, 'failed');
});

test('openSshTunnel, issueRemoteSshCredential, and startSshSession work end-to-end with a mock OpenSSH binary', async (t) => {
  const dir = tempDir(t);

  // Simulated remote Quokka daemon that enforces Host: 127.0.0.1:4747.
  const remoteDaemon = createServer((req, res) => {
    if (req.headers.host !== '127.0.0.1:4747') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'bad host' }));
      return;
    }
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ instance: 'remote-instance-1' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        auth: req.headers.authorization,
        via: req.headers['x-quokka-via'],
      }),
    );
  });
  await new Promise<void>((r) => remoteDaemon.listen(0, '127.0.0.1', r));
  const realDaemonPort = (remoteDaemon.address() as AddressInfo).port;
  t.after(async () => {
    remoteDaemon.closeAllConnections?.();
    await new Promise<void>((r) => remoteDaemon.close(() => r()));
  });

  // Mock ssh binary supporting both `-N -L <local>:127.0.0.1:<remote>` TCP forwarding and
  // one-shot remote command execution for `issue-ssh`.
  const mockSsh = writeMockSsh(
    dir,
    `
import { createConnection, createServer } from 'node:net';

const args = process.argv.slice(2);
const lIdx = args.indexOf('-L');
if (lIdx !== -1) {
  const spec = args[lIdx + 1] ?? '';
  const localPort = Number(spec.split(':')[1]);
  const host = args[args.length - 1];
  if (host === 'daemon-down') {
    process.stderr.write('channel 2: open failed: connect failed: Connection refused\\n');
    setInterval(() => {}, 10000);
  } else {
    const server = createServer((client) => {
      const target = createConnection({ host: '127.0.0.1', port: ${realDaemonPort} });
      client.pipe(target);
      target.pipe(client);
      client.on('error', () => target.destroy());
      target.on('error', () => client.destroy());
    });
    server.listen(localPort, '127.0.0.1');
    process.on('SIGTERM', () => { server.close(); process.exit(0); });
  }
} else {
  const host = args[args.indexOf('--') + 1];
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (host === 'missing-cli') {
    process.stderr.write('__QUOKKA_CLI_MISSING__\\n');
    process.exit(127);
  }
  if (host === 'old-cli') {
    process.stderr.write('用法：quokka <start|stop>\\n');
    process.exit(1);
  }
  const input = JSON.parse(raw || '{}');
  process.stdout.write(JSON.stringify({
    device: { id: 'dev-ssh-1', name: input.name || 'Desktop', kind: input.kind || 'desktop', lastVia: 'ssh' },
    token: 'qkd_mock_issued_token_123456',
  }) + '\\n');
}
`,
  );

  // 1. Failing fast when remote daemon port is not listening.
  const down = await openSshTunnel({
    host: 'daemon-down',
    remotePort: 4747,
    ...mockSsh,
    readyTimeoutMs: 4_000,
  });
  assert.equal(down.ok, false);
  if (!down.ok) assert.equal(down.code, 'daemon_not_running');

  // 2. Credential issuance error mappings.
  const missingCli = await issueRemoteSshCredential({
    host: 'missing-cli',
    remotePort: 4747,
    deviceName: 'My Laptop',
    ...mockSsh,
  });
  assert.equal(missingCli.ok, false);
  if (!missingCli.ok) assert.equal(missingCli.code, 'cli_missing');

  const oldCli = await issueRemoteSshCredential({
    host: 'old-cli',
    remotePort: 4747,
    deviceName: 'My Laptop',
    ...mockSsh,
  });
  assert.equal(oldCli.ok, false);
  if (!oldCli.ok) assert.equal(oldCli.code, 'cli_outdated');

  // 3. Full happy path: open tunnel -> issue credential -> start session -> query via local proxy.
  const opened = await openSshTunnel({
    host: 'dev-box',
    remotePort: 4747,
    ...mockSsh,
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;

  const issued = await issueRemoteSshCredential({
    host: 'dev-box',
    remotePort: 4747,
    deviceName: 'ThinkPad · Windows',
    ...mockSsh,
  });
  assert.equal(issued.ok, true);
  if (!issued.ok) return;
  assert.equal(issued.deviceName, 'ThinkPad · Windows');
  assert.equal(issued.token, 'qkd_mock_issued_token_123456');

  const session = await startSshSession(
    {
      host: 'dev-box',
      remotePort: 4747,
      token: issued.token,
      ...mockSsh,
    },
    opened.tunnel,
  );
  t.after(() => session.stop());

  const res = await fetch(`${session.url}/api/whoami`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { auth: string; via: string };
  assert.equal(body.auth, 'Bearer qkd_mock_issued_token_123456');
  assert.equal(body.via, 'ssh');
});

test('ProfileStore persists and reloads encrypted SSH profiles and rejects bad hosts', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'profile.json');
  const crypto: SecretCrypto = {
    isAvailable: () => true,
    encrypt: (s) => `enc:${Buffer.from(s).toString('base64')}`,
    decrypt: (c) =>
      c.startsWith('enc:') ? Buffer.from(c.slice(4), 'base64').toString('utf8') : '',
  };
  const store = new ProfileStore(file, crypto);

  store.save({
    mode: 'ssh',
    host: 'dev-box',
    sshPort: 2222,
    remotePort: 4747,
    deviceName: 'ThinkPad · Windows',
    deviceId: 'dev-1',
    token: 'qkd_super_secret',
  });

  // Token must never appear in plaintext on disk.
  const raw = readFileSync(file, 'utf8');
  assert.equal(raw.includes('qkd_super_secret'), false);

  const loaded = store.load();
  assert.deepEqual(loaded, {
    mode: 'ssh',
    host: 'dev-box',
    sshPort: 2222,
    remotePort: 4747,
    deviceName: 'ThinkPad · Windows',
    deviceId: 'dev-1',
    token: 'qkd_super_secret',
  });

  assert.throws(() =>
    store.save({
      mode: 'ssh',
      host: '-bad-host',
      remotePort: 4747,
      deviceName: 'Bad',
      token: 'qkd_x',
    }),
  );

  // Undecryptable token falls back safely to local mode.
  const broken = new ProfileStore(file, {
    isAvailable: () => true,
    encrypt: (s) => s,
    decrypt: () => {
      throw new Error('corrupt');
    },
  });
  assert.deepEqual(broken.load(), { mode: 'local' });
});
