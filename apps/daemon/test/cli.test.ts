// The daemon's command line, run as a real process. The stop tests follow those in
// ginkolic/devbot@24976df test/state-lock-stop.test.ts that drive the stop CLI.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseCliArgs } from '../src/cli.ts';
import { lockState } from '../src/platform/state-lock.ts';
import { statePaths } from '../src/platform/state.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const call = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args]);

/** A running `start`, resolved once it has printed its state directory. */
async function start(t: TestContext, state: string) {
  const child = spawn(process.execPath, [cli, 'start', '--state', state, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (data) => (output += String(data)));
  child.stderr.on('data', (data) => (errors += String(data)));
  // Start takes under a second, but a stalled CI machine has taken longer than 15 s; the wait ends as
  // soon as it prints, so a generous deadline costs nothing when all is well.
  const deadline = Date.now() + 60_000;
  while (!output.includes('状态目录：')) {
    if (child.exitCode !== null) throw new Error(`start failed: ${output}\n${errors}`);
    if (Date.now() > deadline) {
      // Read what is already in the pipe before giving up: timers run before pending I/O.
      await new Promise((resolve) => setImmediate(resolve));
      if (output.includes('状态目录：')) break;
      throw new Error(`start timed out: ${output}\n${errors}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { child, exited, output: () => output };
}

describe('cli', { concurrency: true }, () => {
  test('stop is idempotent with no daemon, creates nothing, and rejects invalid options', async (t) => {
    const state = join(tempDir(t), 'not-created');
    assert.match((await call('stop', '--state', state)).stdout, /没有运行中的 Quokka/);
    assert.equal(existsSync(state), false);
    for (const args of [
      ['stop', '--state', state, 'extra'],
      ['stop', '--state', state, '--port', '1'],
      ['stop', '--state', state, '--with-workspaces'],
      ['stop', '--state', state, '-o', 'x'],
      ['backup', '--state', state],
      ['restore', '--state', state],
      ['unknown'],
      [],
    ])
      assert.throws(() => parseCliArgs(args), /用法：quokka/, args.join(' '));
    // Verify the real CLI entrypoint surfaces usage errors and exits non-zero.
    await assert.rejects(call('unknown'), /用法：quokka/);
  });

  test('start holds the state directory and a real stop waits until it has exited', async (t) => {
    const state = join(tempDir(t), 'state');
    const daemon = await start(t, state);
    const paths = statePaths(state);
    assert.ok(existsSync(paths.stopToken));
    if (process.platform !== 'win32')
      assert.equal((await import('node:fs')).statSync(paths.stopToken).mode & 0o777, 0o600);
    await assert.rejects(lockState(state), /正在被另一个 Quokka 使用/);
    await assert.rejects(
      call('start', '--state', state, '--port', '0'),
      /正在被另一个 Quokka 使用/,
    );
    assert.match((await call('stop', '--state', state)).stdout, /Quokka 已停止/);
    assert.deepEqual(await daemon.exited, [0, null]);
    assert.match(daemon.output(), /Quokka 已停止/);
    assert.match((await call('stop', '--state', state)).stdout, /没有运行中的 Quokka/);
  });

  test('the stop token survives restarts, and a broken one stops nothing', async (t) => {
    const state = join(tempDir(t), 'state');
    const paths = statePaths(state);
    await call('stop', '--state', state);
    const first = await start(t, state);
    const token = readFileSync(paths.stopToken, 'utf8');
    await call('stop', '--state', state);
    await first.exited;
    const second = await start(t, state);
    assert.equal(readFileSync(paths.stopToken, 'utf8'), token);
    writeFileSync(paths.stopToken, 'broken');
    await assert.rejects(call('stop', '--state', state), /无法读取停止令牌/);
    assert.equal(second.child.exitCode, null);
    writeFileSync(paths.stopToken, token);
    await call('stop', '--state', state);
    await second.exited;
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(
      `${signal} stops the daemon and releases the state directory`,
      { skip: process.platform === 'win32' },
      async (t) => {
        const state = join(tempDir(t), 'state');
        const daemon = await start(t, state);
        daemon.child.kill(signal);
        const [code] = await daemon.exited;
        assert.equal(code, 0);
        await (await lockState(state)).release();
      },
    );
  }

  test('backup and restore go through the CLI, and restore is refused while the daemon runs', async (t) => {
    const base = tempDir(t);
    const state = join(base, 'state');
    const paths = statePaths(state);
    const daemon = await start(t, state);
    writeFileSync(paths.config, 'saved = true\n');
    const archive = join(base, 'backup.tar.gz');
    assert.match((await call('backup', '--state', state, '-o', archive)).stdout, /已备份到/);
    await assert.rejects(call('restore', archive, '--state', state), /正在被另一个 Quokka 使用/);
    await call('stop', '--state', state);
    await daemon.exited;
    writeFileSync(paths.config, 'changed = true\n');
    const restored = await call('restore', archive, '--state', state);
    assert.match(restored.stdout, /已恢复到/);
    assert.match(restored.stdout, /原来的数据保留在/);
    assert.equal(readFileSync(paths.config, 'utf8'), 'saved = true\n');
    assert.ok(existsSync(paths.stopToken), 'secrets stay where they were');
  });

  test('devices lists and removes paired devices straight in the ledger when none is running', async (t) => {
    const state = join(tempDir(t), 'state');
    const ledger = Ledger.open(statePaths(state).ledger);
    const { secret } = ledger.devices.open();
    const { claim } = ledger.devices.redeem(secret, 'Pixel · Chrome', 'browser')!;
    ledger.devices.decide(true);
    const paired = ledger.devices.claim(claim);
    ledger.close();
    assert.equal(paired.status, 'allowed');
    const id = paired.status === 'allowed' ? paired.device.id : '';

    // Port 1 has no daemon on it.
    const listed = await call('devices', '--state', state, '--port', '1');
    assert.match(listed.stdout, new RegExp(`${id}  Pixel · Chrome  还没连接过`));
    await assert.rejects(
      call('devices', 'remove', 'nope', '--state', state, '--port', '1'),
      /没有编号为 nope 的设备/,
    );
    const removed = await call('devices', 'remove', id, '--state', state, '--port', '1');
    assert.match(removed.stdout, /已移除这台设备/);
    assert.match(removed.stdout, /还没有配对的设备/);
    const reopened = Ledger.open(statePaths(state).ledger);
    t.after(() => reopened.close());
    assert.equal(reopened.audit.list()[0]!.what, '移除设备「Pixel · Chrome」');
    await assert.rejects(call('devices', 'forget', id, '--state', state), /用法：quokka/);
  });

  test('devices issue-ssh issues a dedicated credential from a running daemon and fails when stopped', async (t) => {
    const state = join(tempDir(t), 'ssh-cli');
    await assert.rejects(
      call('devices', 'issue-ssh', '--state', state, '--port', '1', '--json'),
      /没有运行中的 Quokka/,
    );

    const running = await start(t, state);
    const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(running.output());
    assert.ok(match?.[1], 'expected daemon port in start output');
    const port = match[1];

    const child = spawn(
      process.execPath,
      [cli, 'devices', 'issue-ssh', '--state', state, '--port', port, '--stdin', '--json'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.stdin.end(JSON.stringify({ name: 'MacBook · SSH', kind: 'desktop' }));
    const [code] = (await once(child, 'exit')) as [number | null];
    assert.equal(code, 0, stderr);
    const issued = JSON.parse(stdout.trim()) as {
      device: { id: string; name: string; kind: string; lastVia?: string };
      token: string;
    };
    assert.equal(issued.device.name, 'MacBook · SSH');
    assert.equal(issued.device.kind, 'desktop');
    assert.equal(issued.device.lastVia, 'ssh');
    assert.ok(issued.token.startsWith('qkd_'));

    const res = await fetch(`http://127.0.0.1:${port}/api/devices`, {
      headers: { authorization: `Bearer ${issued.token}`, 'x-quokka-via': 'ssh' },
    });
    assert.equal(res.status, 200);
    const setup = (await res.json()) as {
      thisDevice?: string;
      devices: { id: string; lastVia?: string }[];
    };
    assert.equal(setup.thisDevice, issued.device.id);
    assert.equal(setup.devices[0]?.lastVia, 'ssh');
  });
});
