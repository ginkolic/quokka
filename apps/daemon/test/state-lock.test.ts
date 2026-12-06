// Ported from ginkolic/devbot@24976df test/state-lock-stop.test.ts. The tests that drive the stop
// CLI and a running daemon come back with the daemon's CLI.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { lockState, physicalPath, stopDaemon } from '../src/platform/state-lock.ts';
import { UserError } from '../src/shared/errors.ts';
import { tempDir } from './helpers.ts';

const hmac = (token: string, domain: string, message: string) =>
  createHmac('sha256', token).update(`quokka-stop-${domain}-v1\n${message}`).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const noToken = () => {
  throw new Error('the token must not be read');
};

// Assert the existing pipe/socket spelling, independently of the production address helper.
function address(state: string): string {
  const root = physicalPath(state);
  const hash = createHash('sha256')
    .update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex')
    .slice(0, 32);
  if (process.platform === 'win32') return `\\\\.\\pipe\\quokka-${hash}`;
  const beside = `${root}.lock`;
  return beside.length < 100 ? beside : join(tmpdir(), `quokka-${hash}.lock`);
}

function peer(path: string) {
  const socket = connect(path);
  const lines: string[] = [];
  let buffer = '';
  let receive: ((value: string) => void) | undefined;
  socket.on('data', (data) => {
    buffer += String(data);
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      const value = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (receive) {
        const done = receive;
        receive = undefined;
        done(value);
      } else lines.push(value);
    }
  });
  const next = () =>
    lines.length
      ? Promise.resolve(lines.shift()!)
      : new Promise<string>((resolve) => {
          receive = resolve;
        });
  return { socket, next };
}

async function stoppable(t: TestContext) {
  const state = tempDir(t);
  const token = newToken();
  const lock = await lockState(state);
  t.after(() => lock.release());
  let stops = 0;
  lock.setStopHandler(token, async () => {
    stops++;
  });
  return { state, token, lock, stops: () => stops };
}

async function authenticate(client: ReturnType<typeof peer>, token: string) {
  const [, nonce, pid] = (await client.next()).split(' ');
  const clientNonce = 'a'.repeat(64);
  const message = `${nonce}\n${clientNonce}`;
  const response = `response ${clientNonce} ${hmac(token, 'client', message)}\n`;
  client.socket.write(response.slice(0, 20));
  client.socket.write(response.slice(20));
  assert.equal(await client.next(), `stopping ${hmac(token, 'server', `${message}\n${pid}`)}`);
}

test('stop is idempotent with no daemon and reads no token', async (t) => {
  const state = join(tempDir(t), 'not-created');
  assert.equal(await stopDaemon(state, noToken), false);
  assert.equal(existsSync(state), false);
});

test('a lock without a handler cannot be stopped, including while restore or startup holds it', async (t) => {
  const state = tempDir(t);
  const lock = await lockState(state);
  t.after(() => lock.release());
  await assert.rejects(stopDaemon(state, noToken), /不是可停止的守护进程/);
  await assert.rejects(lockState(state), /正在被另一个 Quokka 使用/);
});

test('probes, missing or wrong tokens and malformed responses never stop the owner', async (t) => {
  const owner = await stoppable(t);
  const probe = connect(address(owner.state));
  await once(probe, 'connect');
  probe.destroy();
  await assert.rejects(lockState(owner.state), /正在被另一个 Quokka 使用/);
  await assert.rejects(stopDaemon(owner.state, newToken), /无法验证停止通道或令牌/);
  const missing = new UserError('no token');
  const unreadable = () => {
    throw missing;
  };
  await assert.rejects(stopDaemon(owner.state, unreadable), (err) => err === missing);
  for (const response of ['stop\n', `response ${'a'.repeat(64)} bad\n`, 'x'.repeat(513)]) {
    const client = peer(address(owner.state));
    const closed = once(client.socket, 'close');
    await client.next();
    client.socket.write(response);
    await closed;
  }
  assert.equal(owner.stops(), 0);
  await assert.rejects(lockState(owner.state), /正在被另一个 Quokka 使用/);
});

for (const trickle of [false, true]) {
  const name = `${trickle ? 'a trickling' : 'an idle'} client is dropped after a short absolute handshake timeout`;
  test(name, { timeout: 6000 }, async (t) => {
    const owner = await stoppable(t);
    const client = peer(address(owner.state));
    // A write racing the server's close fails with EPIPE (Windows pipes) or ECONNRESET; the drop is what we assert.
    client.socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!trickle || (error.code !== 'EPIPE' && error.code !== 'ECONNRESET')) throw error;
    });
    const closed = new Promise<void>((resolve) => client.socket.once('close', () => resolve()));
    await client.next();
    const timer = trickle
      ? setInterval(() => {
          if (client.socket.writable) client.socket.write('a');
        }, 100)
      : undefined;
    t.after(() => clearInterval(timer));
    await closed;
    clearInterval(timer);
    assert.equal(owner.stops(), 0);
  });
}

test('each challenge is fresh and a captured response cannot be replayed on another connection', async (t) => {
  const owner = await stoppable(t);
  const first = peer(address(owner.state));
  t.after(() => first.socket.destroy());
  const [, nonce] = (await first.next()).split(' ');
  const clientNonce = 'a'.repeat(64);
  const captured = `response ${clientNonce} ${hmac(owner.token, 'client', `${nonce}\n${clientNonce}`)}\n`;
  const second = peer(address(owner.state));
  const [, nextNonce] = (await second.next()).split(' ');
  assert.notEqual(nonce, nextNonce);
  const closed = once(second.socket, 'close');
  second.socket.write(captured);
  assert.equal(await second.next(), 'denied');
  await closed;
  assert.equal(owner.stops(), 0);
});

test(
  'release destroys idle and authenticated sockets, is idempotent, and coalesces stop requests',
  { timeout: 5000 },
  async (t) => {
    const owner = await stoppable(t);
    const at = address(owner.state);
    const clients = [peer(at), peer(at), peer(at)];
    const closed = clients.map((client) => once(client.socket, 'close'));
    await clients[0]!.next();
    await authenticate(clients[1]!, owner.token);
    await authenticate(clients[2]!, owner.token);
    assert.equal(owner.stops(), 1);
    await Promise.all([owner.lock.release(), owner.lock.release(), ...closed]);
    await (await lockState(owner.state)).release();
  },
);

test('client timeout is nonzero even when authenticated: releasing the lock is not process exit', async (t) => {
  const owner = await stoppable(t);
  owner.lock.setStopHandler(owner.token, () => owner.lock.release());
  await assert.rejects(
    stopDaemon(owner.state, () => owner.token, 150),
    /等待 Quokka 停止超时/,
  );
  assert.equal(await stopDaemon(owner.state, noToken), false);
  const source = readFileSync(new URL('../src/platform/state-lock.ts', import.meta.url), 'utf8');
  const wait = Number(source.match(/STOP_WAIT_MS = ([\d_]+)/)![1]!.replaceAll('_', ''));
  assert.ok(wait > 60_000 + 5000, 'the real client allows the entire 60s drain and close');
});

test('a squatted pipe never receives the token, and a forged server proof is rejected', async (t) => {
  const state = tempDir(t);
  const token = newToken();
  let request = '';
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.write(`challenge ${'c'.repeat(64)} ${process.pid}\n`);
    socket.once('data', (data) => {
      request = String(data);
      socket.end(`stopping ${'0'.repeat(64)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(address(state), resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await assert.rejects(
    stopDaemon(state, () => token),
    /无法验证停止通道或令牌/,
  );
  assert.ok(request.startsWith('response '));
  assert.ok(!request.includes(token));
  const [, nonce, proof] = request.trim().split(' ');
  assert.equal(proof, hmac(token, 'client', `${'c'.repeat(64)}\n${nonce}`));
});
