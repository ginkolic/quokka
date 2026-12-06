// Unit tests for M3 macOS/Linux login-shell PATH resolution.
import assert from 'node:assert/strict';
import type { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { extractShellPath, mergePathEntries, resolveDaemonEnv } from '../src/shell-path.ts';

test('mergePathEntries preserves priority order and removes duplicates', () => {
  assert.equal(
    mergePathEntries('/usr/bin:/bin', ['/opt/homebrew/bin', '/usr/bin', '/usr/local/bin'], ':'),
    '/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin',
  );
});

test('extractShellPath reads PATH cleanly between sentinel markers despite MOTD noise', () => {
  const noisy =
    'Welcome to zsh\n__QUOKKA_PATH_START__/opt/homebrew/bin:/usr/local/bin__QUOKKA_PATH_END__\nbye\n';
  assert.deepEqual(extractShellPath(noisy), ['/opt/homebrew/bin', '/usr/local/bin']);
  assert.deepEqual(extractShellPath('no markers here'), []);
});

test('resolveDaemonEnv merges login-shell PATH on macOS/Linux and leaves Windows untouched', () => {
  const winEnv = resolveDaemonEnv({ PATH: 'C:\\Windows\\System32' }, 'win32');
  assert.equal(winEnv['PATH'], 'C:\\Windows\\System32');

  let invokedShell = '';
  const fakeRun = ((cmd: string) => {
    invokedShell = cmd;
    return {
      status: 0,
      stdout: '__QUOKKA_PATH_START__/opt/homebrew/bin:/custom/bin__QUOKKA_PATH_END__',
    };
  }) as typeof spawnSync;

  const macEnv = resolveDaemonEnv(
    { PATH: '/usr/bin:/bin', SHELL: '/bin/zsh', HOME: '/Users/dev' },
    'darwin',
    fakeRun,
  );
  assert.equal(invokedShell, '/bin/zsh');
  assert.ok(macEnv['PATH']?.startsWith('/opt/homebrew/bin:/custom/bin:'));
});
