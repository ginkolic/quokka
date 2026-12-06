// One owner per state directory: a daemon, or a restore. The lock is a listening local socket, so
// it goes away with its process however that process ends, and a pid that was reused later cannot
// look like a running daemon. It lives beside the state directory, which a restore renames.
// Ported from ginkolic/devbot@24976df src/platform/state-lock.ts.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';

/** A Unix socket path over about this length cannot be bound. */
const MAX_SOCKET_PATH = 100;
const TAKEOVER_MS = 10_000;
const HANDSHAKE_MS = 3000;
const STOP_WAIT_MS = 75_000;

export interface StateLock {
  setStopHandler(token: string, stop: () => Promise<void>): void;
  release(): Promise<void>;
}

function mac(token: string, domain: string, message: string): string {
  return createHmac('sha256', token).update(`quokka-stop-${domain}-v1\n${message}`).digest('hex');
}

function matches(actual: string, expected: string): boolean {
  return (
    /^[a-f0-9]{64}$/.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

/** One bounded line per handshake message; probes can still connect and immediately disconnect. */
function line(socket: Socket, receive: (value: string) => void): void {
  let buffered = '';
  const data = (chunk: Buffer) => {
    buffered += chunk.toString('ascii');
    if (buffered.length > 512) return socket.destroy();
    if (!buffered.includes('\n')) return;
    socket.off('data', data);
    receive(buffered.slice(0, buffered.indexOf('\n')));
  };
  socket.on('data', data);
}

/** The path with symlinks resolved, as far as it exists. */
export function physicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(physicalPath(parent), basename(abs));
  }
}

function address(root: string): string {
  const hash = () =>
    createHash('sha256')
      .update(process.platform === 'win32' ? root.toLowerCase() : root)
      .digest('hex')
      .slice(0, 32);
  if (process.platform === 'win32') return `\\\\.\\pipe\\quokka-${hash()}`;
  const beside = `${root}.lock`;
  return beside.length < MAX_SOCKET_PATH ? beside : join(tmpdir(), `quokka-${hash()}.lock`);
}

function listen(path: string, accept: (socket: Socket) => void): Promise<Server> {
  return new Promise((done, fail) => {
    const server = createServer(accept);
    server.once('error', fail);
    server.listen(path, () => {
      server.off('error', fail);
      server.unref();
      done(server);
    });
  });
}

function answers(path: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

/**
 * Replace a dead Unix socket. Two starters may both have found it dead, and the slower one must not
 * delete the socket the faster one just bound, so only one at a time gets here, and it looks again.
 */
async function takeOver(path: string, accept: (socket: Socket) => void): Promise<Server> {
  const claim = `${path}.takeover`;
  // Left by a crash in the few lines below.
  const stale = statSync(claim, { throwIfNoEntry: false });
  if (stale && Date.now() - stale.mtimeMs > TAKEOVER_MS) rmSync(claim, { force: true });
  closeSync(openSync(claim, 'wx'));
  try {
    if (await answers(path)) throw Object.assign(new Error('held'), { code: 'EADDRINUSE' });
    rmSync(path, { force: true });
    return await listen(path, accept);
  } finally {
    rmSync(claim, { force: true });
  }
}

/** Take the state directory, or throw a UserError when something else has it. */
export async function lockState(stateDir: string): Promise<StateLock> {
  const root = physicalPath(stateDir);
  mkdirSync(dirname(root), { recursive: true });
  const path = address(root);
  const held = () => new UserError(t('stateLock.held', { root }));
  const sockets = new Set<Socket>();
  let handler: { token: string; stop: () => Promise<void> } | undefined;
  let stopping: Promise<void> | undefined;
  const accept = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
    timer.unref();
    socket.once('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
    if (!handler) return void socket.end('unavailable\n');
    const { token, stop } = handler;
    const nonce = randomBytes(32).toString('hex');
    socket.write(`challenge ${nonce} ${process.pid}\n`);
    line(socket, (value) => {
      const [kind, clientNonce, response] = value.split(' ');
      const message = `${nonce}\n${clientNonce}`;
      if (
        kind !== 'response' ||
        !/^[a-f0-9]{64}$/.test(clientNonce ?? '') ||
        !matches(response ?? '', mac(token, 'client', message))
      ) {
        socket.end('denied\n');
        return;
      }
      clearTimeout(timer);
      socket.write(`stopping ${mac(token, 'server', `${message}\n${process.pid}`)}\n`, () => {
        stopping ??= Promise.resolve().then(stop);
        void stopping.catch(() => socket.destroy());
      });
    });
  };
  let server: Server;
  try {
    server = await listen(path, accept);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    // A Unix socket file outlives a crash; only a socket that answers is held.
    if (process.platform === 'win32' || (await answers(path))) throw held();
    server = await takeOver(path, accept).catch((again: NodeJS.ErrnoException) => {
      throw again.code === 'EADDRINUSE' || again.code === 'EEXIST' ? held() : again;
    });
  }
  let releasing: Promise<void> | undefined;
  return {
    setStopHandler(token, stop) {
      handler = { token, stop };
    },
    release() {
      releasing ??= new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      });
      return releasing;
    },
  };
}

/**
 * Authenticate both peers, then wait for the daemon process, not merely the lock, to disappear.
 * `readToken` is called only once a daemon has answered, so stopping nothing needs no token; when
 * it throws, its error is the result.
 */
export function stopDaemon(
  stateDir: string,
  readToken: () => string,
  timeoutMs = STOP_WAIT_MS,
): Promise<boolean> {
  return new Promise((done, fail) => {
    const socket = connect(address(physicalPath(stateDir)));
    let authenticated = false;
    let settled = false;
    let pid: number | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const timer = setTimeout(() => finish(new UserError(t('stateLock.stopTimeout'))), timeoutMs);
    const finish = (error?: Error, stopped = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(handshake);
      clearInterval(poll);
      socket.destroy();
      if (error) fail(error);
      else done(stopped);
    };
    const hostile = () => finish(new UserError(t('stateLock.unverified')));
    const handshake = setTimeout(hostile, HANDSHAKE_MS);
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (authenticated) return;
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') finish(undefined, false);
      else hostile();
    });
    socket.once('close', () => {
      if (settled) return;
      if (!authenticated || pid === undefined) return hostile();
      const exited = () => {
        try {
          process.kill(pid!, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH') finish();
        }
      };
      poll = setInterval(exited, 25);
      exited();
    });
    line(socket, (challenge) => {
      if (challenge === 'unavailable') {
        finish(new UserError(t('stateLock.notStoppable')));
        return;
      }
      const [kind, nonce, processId] = challenge.split(' ');
      if (
        kind !== 'challenge' ||
        !/^[a-f0-9]{64}$/.test(nonce ?? '') ||
        !/^[1-9]\d*$/.test(processId ?? '')
      )
        return hostile();
      pid = Number(processId);
      let token: string;
      try {
        token = readToken();
      } catch (err) {
        finish(err as Error);
        return;
      }
      const clientNonce = randomBytes(32).toString('hex');
      const message = `${nonce}\n${clientNonce}`;
      line(socket, (reply) => {
        const [status, proof] = reply.split(' ');
        if (
          status !== 'stopping' ||
          !matches(proof ?? '', mac(token, 'server', `${message}\n${pid}`))
        )
          return hostile();
        authenticated = true;
        clearTimeout(handshake);
      });
      socket.write(`response ${clientNonce} ${mac(token, 'client', message)}\n`);
    });
  });
}
