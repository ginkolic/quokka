// Unit tests for @quokka/desktop lifecycle orchestration, security checks, and design rules.
// Runs under plain Node (`pnpm check`) with no Electron binary required.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isAllowedOrigin,
  isSafeExternalUrl,
  probeExistingDaemon,
  startDesktopDaemon,
  type FetchLike,
  type UtilityProcessLike,
} from '../src/daemon-manager.ts';
import type { ParentToDaemonMessage } from '../src/daemon-protocol.ts';

class FakeUtilityProcess extends EventEmitter implements UtilityProcessLike {
  readonly sent: ParentToDaemonMessage[] = [];
  killed = false;

  postMessage(message: ParentToDaemonMessage): void {
    this.sent.push(message);
  }

  kill(): boolean {
    this.killed = true;
    this.emit('exit', 0);
    return true;
  }
}

test('attaches to an already-running Quokka daemon for the same state dir and never stops it', async () => {
  let forked = false;
  const fakeFetch: FetchLike = async (url, init) => {
    if (url.endsWith('/api/health')) return { ok: true, status: 200 };
    if (url.endsWith('/api/needs-you')) {
      return {
        ok: init?.headers?.['authorization'] === 'Bearer valid-token-123',
        status: init?.headers?.['authorization'] === 'Bearer valid-token-123' ? 200 : 401,
      };
    }
    return { ok: false, status: 404 };
  };

  const daemon = await startDesktopDaemon({
    daemonScript: '/fake/daemon.mjs',
    stateDir: '/tmp/quokka-state',
    port: 4747,
    fetch: fakeFetch,
    readToken: () => 'valid-token-123',
    forkUtility: () => {
      forked = true;
      return new FakeUtilityProcess();
    },
  });

  assert.equal(forked, false);
  assert.equal(daemon.mode, 'attached');
  assert.equal(daemon.url, 'http://127.0.0.1:4747');
  assert.equal(daemon.port, 4747);
  assert.match(daemon.signInUrl, /^http:\/\/127\.0\.0\.1:4747\/api\/session\?expires=\d+&sig=/);
  await daemon.stop();
});

test('spawns a managed utilityProcess when no daemon is running and stops it gracefully', async () => {
  const proc = new FakeUtilityProcess();
  let receivedEnv: NodeJS.ProcessEnv | undefined;

  const startPromise = startDesktopDaemon({
    daemonScript: '/fake/daemon.mjs',
    webRoot: '/fake/web',
    catalogPath: '/fake/official.json',
    stateDir: '/tmp/quokka-state',
    port: 4747,
    fetch: async () => {
      throw new Error('ECONNREFUSED');
    },
    forkUtility: (_script, env) => {
      receivedEnv = env;
      queueMicrotask(() => {
        proc.emit('message', {
          type: 'ready',
          url: 'http://127.0.0.1:4747',
          signInUrl: 'http://127.0.0.1:4747/api/session?expires=1&sig=abc',
          port: 4747,
        });
      });
      return proc;
    },
  });

  const daemon = await startPromise;
  assert.equal(daemon.mode, 'managed');
  assert.equal(daemon.port, 4747);
  assert.equal(receivedEnv?.['QUOKKA_PORT'], '4747');
  assert.equal(receivedEnv?.['QUOKKA_STATE_DIR'], '/tmp/quokka-state');
  assert.equal(receivedEnv?.['QUOKKA_WEB_ROOT'], '/fake/web');
  assert.equal(receivedEnv?.['QUOKKA_CATALOG_PATH'], '/fake/official.json');

  const stopPromise = daemon.stop();
  assert.deepEqual(proc.sent, [{ type: 'stop' }]);
  proc.emit('message', { type: 'stopped' });
  await stopPromise;
  assert.equal(proc.killed, false);
});

test('falls back to an ephemeral port (0) when an unrelated server occupies the preferred port', async () => {
  const proc = new FakeUtilityProcess();
  let spawnPort: string | undefined;

  const probe = await probeExistingDaemon(
    4747,
    '/tmp/quokka-state',
    async () => ({ ok: false, status: 404 }),
    () => 'token',
  );
  assert.equal(probe.kind, 'occupied');

  const daemon = await startDesktopDaemon({
    daemonScript: '/fake/daemon.mjs',
    stateDir: '/tmp/quokka-state',
    port: 4747,
    fetch: async () => ({ ok: false, status: 404 }),
    readToken: () => 'token',
    forkUtility: (_script, env) => {
      spawnPort = env['QUOKKA_PORT'];
      queueMicrotask(() => {
        proc.emit('message', {
          type: 'ready',
          url: 'http://127.0.0.1:51234',
          signInUrl: 'http://127.0.0.1:51234/api/session?expires=1&sig=xyz',
          port: 51234,
        });
      });
      return proc;
    },
  });

  assert.equal(spawnPort, '0');
  assert.equal(daemon.mode, 'managed');
  assert.equal(daemon.port, 51234);
});

test('propagates daemon startup error and notifies on unexpected exit after ready', async () => {
  await assert.rejects(
    startDesktopDaemon({
      daemonScript: '/fake/daemon.mjs',
      port: 0,
      forkUtility: () => {
        const proc = new FakeUtilityProcess();
        queueMicrotask(() => proc.emit('message', { type: 'error', message: 'lock held' }));
        return proc;
      },
    }),
    /lock held/,
  );

  let exitedWith: number | undefined;
  const proc = new FakeUtilityProcess();
  await startDesktopDaemon({
    daemonScript: '/fake/daemon.mjs',
    port: 0,
    onUnexpectedExit: (code) => {
      exitedWith = code;
    },
    forkUtility: () => {
      queueMicrotask(() => {
        proc.emit('message', {
          type: 'ready',
          url: 'http://127.0.0.1:50000',
          signInUrl: 'http://127.0.0.1:50000/api/session?expires=1&sig=xyz',
          port: 50000,
        });
      });
      return proc;
    },
  });
  proc.emit('exit', 7);
  assert.equal(exitedWith, 7);
});

test('origin and external URL guards allow only daemon origin and safe schemes', () => {
  assert.equal(isAllowedOrigin('http://127.0.0.1:4747/needs-you', 'http://127.0.0.1:4747'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:4748/needs-you', 'http://127.0.0.1:4747'), false);
  assert.equal(isAllowedOrigin('https://evil.example/', 'http://127.0.0.1:4747'), false);
  assert.equal(isAllowedOrigin('not a url', 'http://127.0.0.1:4747'), false);

  assert.equal(isSafeExternalUrl('https://github.com/org/repo'), true);
  assert.equal(isSafeExternalUrl('http://localhost:3000'), true);
  assert.equal(isSafeExternalUrl('mailto:user@example.com'), true);
  assert.equal(isSafeExternalUrl('file:///C:/Windows/System32/calc.exe'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
});

test('desktop source files follow DESIGN rules: no raw colors and no literal Chinese copy', () => {
  const srcDir = fileURLToPath(new URL('../src', import.meta.url));
  const files = readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(srcDir, entry.name));

  const comment = /^\s*(\/\/|\/\*|\*)/;
  const rawColor = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
  const literalChinese = /[㐀-鿿＀-￯]/;

  const offenders: string[] = [];
  for (const file of files) {
    const rel = relative(srcDir, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (comment.test(line)) return;
      if (rawColor.test(line)) offenders.push(`color ${rel}:${idx + 1}: ${line.trim()}`);
      if (literalChinese.test(line)) offenders.push(`copy ${rel}:${idx + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});
