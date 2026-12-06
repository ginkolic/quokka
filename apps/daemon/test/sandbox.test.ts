// Ported from ginkolic/devbot@24976df test/sandbox.test.ts, test/sandbox-availability.test.ts and
// the sensitive-path tests in test/classifier.test.ts. Tests of DevBot's bash tool, approval cards,
// routines and daemon settings stay behind with those parts.
import assert from 'node:assert/strict';
import type { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, posix, win32 } from 'node:path';
import { test } from 'node:test';
import {
  probeSandbox,
  probeSandboxAsync,
  resetSandboxProbeCache,
} from '../src/sandbox/availability.ts';
import { localHost, type SandboxHost } from '../src/sandbox/host.ts';
import {
  DEFAULT_SANDBOX_DOMAINS,
  initializeRuntime,
  PROTECTED_WRITES,
  protectedWorkspacePaths,
  sandboxDomains,
  sandboxFailure,
  sandboxInstallationError,
  sandboxPolicy,
  shellEnvironment,
} from '../src/sandbox/sandbox.ts';
import {
  envFilesUnder,
  globIsSensitive,
  isSensitive,
  sensitiveSet,
} from '../src/sandbox/sensitive.ts';
import {
  formatSandboxToolchain,
  probeSandboxToolchain,
  resetSandboxToolchainCache,
} from '../src/sandbox/toolchain.ts';
import {
  nodeSandboxReady,
  powershellPath,
  startFolder,
  toMxcPolicy,
  windowsSandbox,
  windowsSandboxError,
} from '../src/sandbox/windows.ts';
import { tempDir } from './helpers.ts';

/** A host whose git queries all fail, as in a workspace that is not a repository. */
const noGit = (
  run: SandboxHost['run'] = async () => ({ code: 1, stdout: '', stderr: '' }),
): SandboxHost => ({
  ...localHost,
  run,
});

test('a runtime whose bridges come up late is reset and started again; other failures are not', async () => {
  const policy = {} as Parameters<typeof initializeRuntime>[1];
  const runtime = (failures: string[]) => {
    const calls: string[] = [];
    return {
      calls,
      initialize: async () => {
        calls.push('initialize');
        const failure = failures.shift();
        if (failure) throw new Error(failure);
      },
      reset: async () => void calls.push('reset'),
    };
  };
  const late = 'Failed to create bridge sockets after 5 attempts';

  const recovers = runtime([late, late]);
  await initializeRuntime(recovers, policy);
  assert.deepEqual(recovers.calls, ['initialize', 'reset', 'initialize', 'reset', 'initialize']);

  const stays = runtime([late, late, late]);
  await assert.rejects(initializeRuntime(stays, policy), /bridge sockets/);
  assert.equal(stays.calls.filter((call) => call === 'initialize').length, 3);

  const broken = runtime(['bwrap: No permissions to create new namespace']);
  await assert.rejects(initializeRuntime(broken, policy), /namespace/);
  assert.deepEqual(broken.calls, ['initialize']);
});

test('filesystem and proxy/network denial messages provide boundary evidence', () => {
  for (const text of [
    'Permission denied',
    'Operation not permitted',
    'Access is denied',
    'Read-only file system',
    'EROFS',
    'EACCES',
    'EPERM',
    'proxy denied',
    'CONNECT tunnel failed, response 403',
    'ENOTFOUND',
    'Could not resolve host',
    'ECONNREFUSED',
    'X-Proxy-Error: denied',
  ])
    assert.ok(sandboxFailure(text), text);
  assert.equal(sandboxFailure('Tests: 1 failed; expected 2 but got 3'), undefined);
});

test('Linux permits scope writes and bounds every read glob to scope or home', async (t) => {
  // Resolved: macOS temp is a symlink (/var -> /private/var), and the policy resolves links.
  const root = realpathSync(tempDir(t));
  const workspace = join(root, 'work');
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  for (const p of [workspace, home, temp]) mkdirSync(p);
  const policy = await sandboxPolicy(noGit(), { workspace, home, temp, platform: 'linux' });
  assert.ok(
    policy.filesystem.allowWrite.some((p) => typeof p !== 'string' && p.path === workspace),
  );
  assert.ok(
    !policy.filesystem.denyWrite.some((p) => typeof p !== 'string' && p.path === workspace),
  );
  for (const name of PROTECTED_WRITES)
    assert.ok(
      policy.filesystem.denyWrite.some(
        (p) => typeof p !== 'string' && p.path === join(workspace, name),
      ),
      name,
    );
  assert.equal(
    policy.mandatoryDenySearchDepth,
    undefined,
    'keep runtime default nested protections',
  );
  const globs = policy.filesystem.denyRead.filter((p): p is string => typeof p === 'string');
  assert.ok(globs.length > 0);
  for (const glob of globs) {
    assert.ok(glob.startsWith(workspace + '/') || glob.startsWith(home + '/'), glob);
    if (glob.startsWith(home + '/')) assert.ok(!glob.includes('**'), glob);
  }
  const env = '.[eE][nN][vV]';
  for (const suffix of ['', '.*']) {
    assert.ok(globs.includes(`${workspace}/**/${env}${suffix}`));
    assert.ok(!globs.includes(`${temp}/**/${env}${suffix}`));
    for (const depth of ['', '*/', '*/*/'])
      assert.ok(globs.includes(`${home}/${depth}${env}${suffix}`));
  }
});

test('volatile or unreadable temp entries cannot affect policy; workspace under temp is still scanned', async (t) => {
  const temp = realpathSync(tempDir(t));
  const workspace = join(temp, 'work');
  const allowed = join(temp, 'allowed');
  for (const dir of [
    workspace,
    allowed,
    join(workspace, 'sub/.vscode'),
    join(allowed, 'sub/.claude'),
    join(temp, 'vanishing'),
    join(temp, 'unreadable'),
  ])
    mkdirSync(dir, { recursive: true });
  const read = fsPromises.readdir;
  const scanned: string[] = [];
  t.mock.method(fsPromises, 'readdir', async (...args: Parameters<typeof read>) => {
    const dir = String(args[0]);
    scanned.push(dir);
    if (dir === join(temp, 'vanishing') || dir === join(temp, 'unreadable'))
      throw Object.assign(new Error('volatile temp entry'), {
        code: dir.endsWith('vanishing') ? 'ENOENT' : 'EACCES',
      });
    return read(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const queried: string[] = [];
  const host = noGit(async (_argv, cwd) => {
    queried.push(cwd);
    return { code: 1, stdout: '', stderr: '' };
  });
  for (const platform of ['linux', 'darwin'] as const) {
    const policy = await sandboxPolicy(host, {
      workspace,
      temp,
      home: join(temp, 'home'),
      directories: [allowed],
      platform,
    });
    assert.ok(policy.filesystem.allowWrite.some((p) => typeof p !== 'string' && p.path === temp));
    for (const dir of [workspace, allowed])
      for (const name of PROTECTED_WRITES)
        assert.ok(
          policy.filesystem.denyWrite.some(
            (p) => typeof p !== 'string' && p.path === join(dir, name),
          ),
        );
    for (const name of PROTECTED_WRITES) {
      assert.ok(
        !policy.filesystem.denyWrite.some(
          (p) => typeof p !== 'string' && p.path === join(temp, name),
        ),
      );
      assert.ok(
        !policy.filesystem.denyWrite.some(
          (p) => typeof p === 'string' && p.startsWith(temp + '/**/'),
        ),
      );
    }
    if (platform === 'linux') {
      for (const file of [join(workspace, 'sub/.vscode'), join(allowed, 'sub/.claude')])
        assert.ok(
          policy.filesystem.denyWrite.some((p) => typeof p !== 'string' && p.path === file),
        );
      assert.ok(
        !policy.filesystem.denyRead.some(
          (p) => typeof p === 'string' && p.startsWith(temp + '/**/'),
        ),
      );
    }
  }
  assert.ok(scanned.includes(workspace));
  assert.ok(scanned.includes(allowed));
  assert.ok(
    !scanned.some(
      (p) => p === temp || p === join(temp, 'vanishing') || p === join(temp, 'unreadable'),
    ),
  );
  assert.deepEqual([...new Set(queried)], [workspace, allowed]);
});

test('Linux policy denies protected paths in the workspace even when the daemon runs elsewhere', async (t) => {
  const workspace = realpathSync(tempDir(t));
  const paths = ['sub/.vscode', 'repo/.git', 'worktree/.git', 'empty/.claude', 'sub/.mcp.json'];
  for (const dir of ['sub/.vscode', 'repo/.git', 'worktree', 'empty/.claude'])
    mkdirSync(join(workspace, dir), { recursive: true });
  writeFileSync(join(workspace, 'worktree/.git'), 'gitdir: ../../git-storage\n');
  writeFileSync(join(workspace, 'sub/.mcp.json'), '{}');
  const cwd = process.cwd();
  const policy = await sandboxPolicy(noGit(), { workspace, platform: 'linux' });
  for (const name of paths)
    assert.ok(
      policy.filesystem.denyWrite.some(
        (p) => typeof p !== 'string' && p.path === join(workspace, name),
      ),
      name,
    );
  assert.equal(process.cwd(), cwd, 'policy generation must not change the daemon directory');
});

test('the workspace scan skips node_modules and links, and fails closed past its limits', async (t) => {
  const workspace = tempDir(t);
  const outside = tempDir(t);
  mkdirSync(join(outside, '.vscode'));
  for (const dir of ['node_modules/pkg/.git', 'a/b/c/d/e/.claude', 'a/b/c/d/e/f/g/.claude'])
    mkdirSync(join(workspace, dir), { recursive: true });
  symlinkSync(outside, join(workspace, 'link'), 'junction');
  assert.deepEqual(await protectedWorkspacePaths(workspace), [
    join(workspace, 'a/b/c/d/e/.claude'),
  ]);
  await assert.rejects(protectedWorkspacePaths(workspace, { entries: 2, denies: 10 }), /过多/);
  await assert.rejects(protectedWorkspacePaths(workspace, { entries: 100, denies: 0 }), /过多/);
  await assert.rejects(protectedWorkspacePaths(join(workspace, 'missing')));
});

test('environment allowlist drops arbitrary secrets and shell startup injection', () => {
  assert.deepEqual(
    shellEnvironment({
      PATH: '/bin',
      HOME: '/home/bot',
      LANG: 'C',
      OPENAI_API_KEY: 'secret',
      GH_TOKEN: 'secret',
      CUSTOM_CREDENTIAL: 'secret',
      AWS_SESSION_TOKEN: 'secret',
      SSH_AUTH_SOCK: '/agent',
      NODE_OPTIONS: '--require bad',
      BASH_ENV: '/bad',
      ENV: '/bad',
      HTTPS_PROXY: 'http://user:secret@proxy',
      APPDATA: '/secret',
    }),
    { PATH: '/bin', HOME: '/home/bot', LANG: 'C' },
  );
});

test('network settings reject local, metadata, literal and wildcard grants', () => {
  assert.deepEqual(sandboxDomains(DEFAULT_SANDBOX_DOMAINS), DEFAULT_SANDBOX_DOMAINS);
  assert.deepEqual(sandboxDomains(['REGISTRY.NPMJS.ORG.']), ['registry.npmjs.org']);
  for (const host of [
    'localhost',
    'x.localhost',
    '127.0.0.1',
    '127.1',
    '2130706433',
    '[::1]',
    '::ffff:127.0.0.1',
    '169.254.169.254',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata.goog',
    '*.example.com',
    'example.com:123',
    'http://example.com',
    'evil.local',
    'example..com',
    '0x7f.0.0.1',
    '0xa9.0xfe.0xa9.0xfe',
  ])
    assert.throws(() => sandboxDomains([host]), host);
});

test('policy shares sensitive and protected lists, resolves git targets and carves state exceptions', async (t) => {
  const root = tempDir(t);
  const workspace = join(root, 'workspaces', 'dev');
  const ownDir = join(root, 'agents', 'dev');
  for (const dir of [workspace, ownDir, join(root, 'secrets'), join(ownDir, 'skills')])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(ownDir, 'AGENT.md'), 'agent');
  writeFileSync(join(ownDir, 'memory.md'), 'memory');
  writeFileSync(join(ownDir, 'agent.toml'), 'name="dev"');
  const common = join(root, 'repo', '.git');
  const gitdir = join(common, 'worktrees', 'dev');
  const host = noGit(async (argv) => ({
    code: 0,
    stdout: argv.at(-1) === '--absolute-git-dir' ? gitdir : common,
    stderr: '',
  }));
  const policy = await sandboxPolicy(host, {
    workspace,
    stateRoot: root,
    ownDir,
    ownSecrets: ['sessions'],
    ownReadable: ['skills', 'memory.md', 'AGENT.md', 'agent.toml'],
    home: root,
    temp: join(root, 'tmp'),
    platform: 'darwin',
  });
  const text = JSON.stringify(policy);
  for (const name of PROTECTED_WRITES)
    assert.ok(text.includes(join(workspace, name).replaceAll('\\', '\\\\')), name);
  assert.ok(text.includes(gitdir.replaceAll('\\', '\\\\')));
  assert.ok(text.includes(common.replaceAll('\\', '\\\\')));
  const reads = policy.filesystem.denyRead.filter((p) => typeof p !== 'string').map((p) => p.path);
  assert.ok(reads.includes(join(root, '.ssh')));
  assert.ok(reads.includes(join(root, '.git-credentials')));
  assert.ok(reads.includes(join(ownDir, 'sessions')));
  assert.ok(!reads.includes(join(ownDir, 'agent.toml')));
  for (const allowed of [
    root,
    workspace,
    ownDir,
    join(ownDir, 'AGENT.md'),
    join(ownDir, 'memory.md'),
    join(ownDir, 'skills'),
  ])
    assert.ok(!reads.includes(allowed), allowed);
  assert.deepEqual(policy.network.parentProxy, { http: '', https: '', noProxy: '' });
  assert.ok(policy.network.deniedResolvedAddresses?.includes('127.0.0.0/8'));
  assert.equal(policy.network.strictAllowlist, true);
});

test('runtime in either writable root is unavailable, including symlink-resolved paths', (t) => {
  const root = tempDir(t);
  const writable = /可写的工作范围/;
  assert.match(
    sandboxInstallationError(root, join(root, 'tmp'), join(root, 'runtime.js'))!,
    writable,
  );
  assert.match(
    sandboxInstallationError(join(root, 'work'), root, join(root, 'runtime.js'))!,
    writable,
  );
  assert.equal(
    sandboxInstallationError(
      join(root, 'work'),
      join(root, 'tmp'),
      join(root, 'app', 'runtime.js'),
    ),
    undefined,
  );
  mkdirSync(join(root, 'work'));
  symlinkSync(
    join(root, 'work'),
    join(root, 'alias'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.match(
    sandboxInstallationError(
      join(root, 'work'),
      join(root, 'tmp'),
      join(root, 'alias', 'runtime.js'),
    )!,
    writable,
  );
});

test('Windows policy keeps the work scope writable, git readable and existing secrets denied', () => {
  const exists = (file: string) => !file.includes('missing') && !file.includes('absent');
  const policy = {
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: {
      allowWrite: [
        { path: 'C:\\work', literal: true as const },
        { path: 'C:\\tmp', literal: true as const },
      ],
      denyRead: [
        { path: 'C:\\home\\.ssh', literal: true as const },
        '/**/.[eE][nN][vV]',
        { path: 'C:\\missing-secret', literal: true as const },
      ],
      denyWrite: [
        { path: 'C:\\work\\.git', literal: true as const },
        { path: 'C:\\work\\.vscode', literal: true as const },
        { path: 'C:\\absent\\.mcp.json', literal: true as const },
      ],
    },
  };
  const mxc = toMxcPolicy(policy, { denied: ['C:\\work\\.env'], readonly: [] }, exists);
  assert.deepEqual(mxc.readwritePaths, ['C:\\work', 'C:\\tmp']);
  assert.ok(mxc.readonlyPaths.includes('C:\\'));
  assert.ok(mxc.readonlyPaths.includes('C:\\work\\.git'));
  assert.ok(!mxc.deniedPaths.includes('C:\\work\\.git'));
  assert.ok(mxc.deniedPaths.includes('C:\\work\\.env'));
  assert.ok(mxc.deniedPaths.includes('C:\\home\\.ssh'));
  assert.ok(mxc.deniedPaths.includes('C:\\work\\.vscode'));
  assert.ok(!mxc.deniedPaths.includes('C:\\missing-secret'));
  assert.ok(!mxc.deniedPaths.includes('C:\\absent\\.mcp.json'));
  assert.ok(!mxc.deniedPaths.some((file) => file.includes('*')));
  assert.ok(!mxc.readonlyPaths.includes('D:\\'));
  // PowerShell and Node on another drive: the shell must launch and Node lstats the drive root.
  const tools = toMxcPolicy(policy, { denied: [], readonly: [] }, exists, [
    'd:\\runner\\powershell',
    'C:\\node',
  ]);
  assert.deepEqual(
    tools.readonlyPaths.filter((file) => /^[A-Z]:\\$/.test(file)),
    ['C:\\', 'D:\\'],
  );
  assert.equal(nodeSandboxReady('24.14.0'), false);
  assert.equal(nodeSandboxReady('24.21.0'), true);
  assert.equal(nodeSandboxReady('24.22.2'), true);
});

test('Windows: a leading cd to a read-only folder becomes the starting folder', () => {
  const fs = {
    readwritePaths: ['C:\\work', 'C:\\tmp'],
    deniedPaths: ['C:\\repo\\.env', 'C:\\home\\.ssh'],
  };
  const dirs = new Set(['C:\\repo', 'C:\\work\\sub', 'C:\\home\\.ssh', 'C:\\with space']);
  const isDir = (dir: string) => dirs.has(dir);
  const start = (command: string) => startFolder(command, 'C:\\work', fs, isDir);
  assert.deepEqual(start('cd "C:/repo" && ls src'), { command: ' ls src', cwd: 'C:\\repo' });
  assert.deepEqual(start("cd 'C:/repo'; git log -1"), { command: ' git log -1', cwd: 'C:\\repo' });
  assert.deepEqual(start('cd C:/repo\nrg foo'), { command: 'rg foo', cwd: 'C:\\repo' });
  assert.deepEqual(start('cd "C:/with space" && ls'), { command: ' ls', cwd: 'C:\\with space' });
  const unchanged = [
    'cd sub && ls',
    'cd C:/home/.ssh && ls',
    'cd C:/missing && ls',
    'cd C:/repo || ls',
    'cd "$HOME" && ls',
    'cd ~ && ls',
    'cd C:/repo',
    'echo x && cd C:/repo && ls',
    'cd C:\\repo && ls',
    'cd - && ls',
  ];
  for (const command of unchanged)
    assert.deepEqual(start(command), { command, cwd: 'C:\\work' }, command);
});

test('an old Node or a missing PowerShell makes the Windows backend refuse, never run bare', async (t) => {
  assert.match((await windowsSandboxError({ node: '24.20.0' })) ?? '', /24.21/);
  assert.match(
    (await windowsSandboxError({ node: '26.0.0', shell: 'missing-powershell-file' })) ?? '',
    /未找到 Windows PowerShell/,
  );
  const workspace = tempDir(t);
  const policy = await sandboxPolicy(noGit(), { workspace });
  for (const overrides of [{ node: '24.14.0' }, { shell: join(workspace, 'missing.exe') }])
    await assert.rejects(
      windowsSandbox(overrides).execute('Write-Output MUST_NOT_RUN', workspace, policy, {
        onData: () => {},
      }),
      /24.21|PowerShell/,
    );
});

test('discovery is bounded and returns platform-specific installation help on errors or timeout', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const failure of ['missing', 'timeout', 'malformed', 'exit', 'throw', 'ok']) {
      const run = ((
        _cmd: string,
        args: string[],
        options: { timeout: number; windowsHide: boolean },
      ) => {
        assert.equal(options.timeout, 2000);
        assert.equal(options.windowsHide, true);
        assert.match(
          args.join(' '),
          platform === 'win32' ? /windowsSandboxError/ : /checkDependenciesAsync/,
        );
        if (failure === 'throw') throw new Error('spawn failed');
        return {
          status: failure === 'exit' ? 1 : 0,
          stderr: '',
          stdout:
            failure === 'missing' ? '["backend missing"]' : failure === 'malformed' ? 'oops' : '[]',
          error: failure === 'timeout' ? new Error('ETIMEDOUT') : undefined,
        };
      }) as typeof spawnSync;
      const status = probeSandbox(run, platform);
      assert.equal(status.available, failure === 'ok');
      if (!status.available) {
        assert.match(status.reason, /还没装好/);
        assert.doesNotMatch(
          status.reason,
          /powershell|pnpm|apt|brew/i,
          'the reason is plain words',
        );
        assert.match(status.detail!, /系统沙箱不可用/);
        assert.match(
          status.detail!,
          platform === 'linux'
            ? /apt install bubblewrap socat ripgrep/
            : platform === 'win32'
              ? /Windows PowerShell/
              : /brew install ripgrep/,
        );
      }
    }
  }
});

test('the env file walk skips installed packages and follows links only when asked', (t) => {
  const root = realpathSync(tempDir(t));
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'pkg', '.env'), 'A=1\n');
  writeFileSync(join(root, '.env.example'), 'A=\n');
  // Env files that installed packages ship are published fixtures, not the user's secrets.
  assert.deepEqual(envFilesUnder(root, false), []);
  assert.deepEqual(envFilesUnder(root, true), []);
  const keys = join(root, 'outside');
  mkdirSync(keys);
  symlinkSync(keys, join(root, 'keys'), 'junction');
  assert.equal(envFilesUnder(root, true, (link) => link.endsWith('keys'))?.length, 1);
  assert.deepEqual(envFilesUnder(root, true), []);
  writeFileSync(join(root, '.env.local'), 'A=1\n');
  assert.deepEqual(
    envFilesUnder(root, false)?.map((file) => file.replaceAll('\\', '/')),
    [join(root, '.env.local').replaceAll('\\', '/')],
  );
});

test('state configs are readable only as exact regular files, and case matters on Linux', () => {
  const linux = sensitiveSet({
    path: posix,
    workspace: '/work',
    home: '/home/u',
    stateRoot: '/state',
    stateConfigs: ['approvals.toml'],
    platform: 'linux',
    physical: (p) => p,
  });
  linux.readableConfigs = ['/state/approvals.toml'];
  assert.equal(isSensitive('/state/approvals.toml', linux), false);
  assert.equal(isSensitive('/state/approvals.toml', linux, 'write'), true);
  assert.equal(isSensitive('/state/APPROVALS.toml', linux), true);
  assert.equal(isSensitive('/state/approvals.toml.bak', linux), true);
  assert.equal(isSensitive('/state/secrets/auth.json', linux), true);
});

test('home secrets, env files, own folders and the workspace are told apart on every platform', () => {
  const linux = sensitiveSet({
    path: posix,
    workspace: '/state/workspaces/dev',
    home: '/home/u',
    stateRoot: '/state',
    ownDir: '/state/agents/dev',
    ownSecrets: ['sessions'],
    ownReadable: ['skills'],
    platform: 'linux',
    physical: (p) => p,
  });
  for (const file of [
    '/home/u/.ssh/id_rsa',
    '/home/u/.config/gh/hosts.yml',
    '/home/u/.codex/auth.json',
    '/etc/shadow',
    '/home/u/.config/google-chrome/Default/Cookies',
    '/anywhere/.env',
    '/state/agents/dev/sessions/a.jsonl',
    '/state/other',
  ])
    assert.equal(isSensitive(file, linux), true, file);
  for (const file of [
    '/home/u/project/readme.md',
    '/state/workspaces/dev/src/index.ts',
    '/state/agents/dev/skills/x.md',
    '/anywhere/.env.example',
  ])
    assert.equal(isSensitive(file, linux), false, file);
  assert.equal(globIsSensitive('/home/u/.ss*/id_rsa', linux), true);
  assert.equal(globIsSensitive('/home/u/project/*.ts', linux), false);
  assert.equal(globIsSensitive('/work/.env*', linux), true);

  const win = sensitiveSet({
    path: win32,
    workspace: 'C:\\Users\\u\\ws',
    home: 'C:\\Users\\u',
    appData: 'D:\\Roaming',
    platform: 'win32',
    physical: (p) => p,
  });
  for (const file of [
    'C:\\Users\\u\\.SSH\\id_rsa',
    'C:\\Users\\u\\.ssh.\\id_rsa',
    'C:\\Users\\u\\.ssh::$DATA',
    'C:\\Users\\u\\AppData\\Roaming\\GitHub CLI\\hosts.yml',
    'D:\\Roaming\\gcloud\\credentials.db',
    'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies',
  ])
    assert.equal(isSensitive(file, win), true, file);
  assert.equal(isSensitive('C:\\Users\\u\\ws\\src\\a.ts', win), false);
});

test('powershellPath prefers QUOKKA_POWERSHELL_PATH, then system WindowsPowerShell', (t) => {
  const prev = process.env['QUOKKA_POWERSHELL_PATH'];
  t.after(() => {
    if (prev === undefined) delete process.env['QUOKKA_POWERSHELL_PATH'];
    else process.env['QUOKKA_POWERSHELL_PATH'] = prev;
  });
  delete process.env['QUOKKA_POWERSHELL_PATH'];
  assert.match(powershellPath(), /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);

  process.env['QUOKKA_POWERSHELL_PATH'] = 'C:\\custom\\powershell.exe';
  assert.equal(powershellPath(), 'C:\\custom\\powershell.exe');
});

test('probeSandboxAsync warms probeSandbox cache without spawning process.execPath', async (t) => {
  const state = tempDir(t);
  resetSandboxProbeCache();
  t.after(() => resetSandboxProbeCache());
  const status = await probeSandboxAsync({ stateRoot: state });
  assert.equal(typeof status.available, 'boolean');
  // Calling probeSandbox() with default runner now returns the cached result directly.
  assert.deepEqual(probeSandbox(), status);
});

test('formatSandboxToolchain omits unavailable shell and Windows probe checks PowerShell availability', async (t) => {
  assert.equal(
    formatSandboxToolchain({
      shell: 'powershell',
      shellAvailable: false,
      interpreters: [{ name: 'node', command: 'node', version: 'v24.21.0' }],
      runtimeReadRoots: [],
    }),
    'node v24.21.0',
  );
  if (process.platform === 'win32') {
    const prev = process.env['QUOKKA_POWERSHELL_PATH'];
    t.after(() => {
      if (prev === undefined) delete process.env['QUOKKA_POWERSHELL_PATH'];
      else process.env['QUOKKA_POWERSHELL_PATH'] = prev;
      resetSandboxToolchainCache();
    });
    const missingState = tempDir(t);
    process.env['QUOKKA_POWERSHELL_PATH'] = join(missingState, 'missing-powershell.exe');
    resetSandboxToolchainCache();
    const tc = await probeSandboxToolchain({ stateRoot: missingState, force: true });
    assert.equal(tc.shell, 'powershell');
    assert.equal(tc.shellAvailable, false);
  }
});
