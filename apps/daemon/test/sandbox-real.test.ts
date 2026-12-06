// Real OS probes, with local fixtures only; no internet required.
// Ported from ginkolic/devbot@24976df test/sandbox-real.test.ts. The subtests that go through
// DevBot's bash tool and approvals stay behind; the backend checks they made are kept here.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { localHost } from '../src/sandbox/host.ts';
import {
  closeSandbox,
  runtimeSandbox,
  sandboxInstallationError,
  sandboxPolicy,
  shellEnvironment,
} from '../src/sandbox/sandbox.ts';
import {
  probeWindowsSandboxLaunch,
  windowsSandbox,
  windowsSandboxError,
} from '../src/sandbox/windows.ts';

const supported = process.platform === 'linux' || process.platform === 'darwin';
// Real roots sit under home (not temp) but deeper than the Windows sandbox's two-level home .env scan,
// so their fake home/.env never shows up as a protected path in another test file's concurrent sandbox run.
function realRoot(prefix: string): string {
  const parent = join(homedir(), 'quokka-test', 'sandbox');
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, prefix));
}
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

/** A separate process lets the watchdog kill even a synchronous filesystem walk. */
async function boundedWrap(
  cwd: string,
  policy: SandboxRuntimeConfig,
  signal: AbortSignal,
): Promise<number> {
  const source = `import { SandboxManager as manager } from ${JSON.stringify(import.meta.resolve('@anthropic-ai/sandbox-runtime'))};
import { initializeRuntime } from ${JSON.stringify(import.meta.resolve('../src/sandbox/sandbox.ts'))};
const policy = ${JSON.stringify(policy)};
try {
  await initializeRuntime(manager, policy);
  const start = performance.now();
  await manager.wrapWithSandboxArgv('true', '/bin/bash', policy, undefined, ${JSON.stringify(cwd)});
  console.log('WRAP_MS=' + (performance.now() - start));
} finally { manager.cleanupAfterCommand(); await manager.reset(); }`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
      cwd,
      env: shellEnvironment(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let done = false;
    const kill = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
    };
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      kill();
      const duration = /WRAP_MS=([\d.]+)/.exec(output)?.[1];
      if (error) reject(error);
      else if (!duration) reject(new Error('包裹探针没有返回耗时：' + output));
      else resolve(Number(duration));
    };
    const abort = () => finish(new Error('包裹探针被测试超时中止'));
    const timer = setTimeout(() => finish(new Error('包裹探针超过 30 秒，已终止进程组')), 30_000);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const collect = (data: Buffer) => {
      output = (output + data.toString()).slice(-8000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', finish);
    child.once('close', (code) =>
      finish(code === 0 ? undefined : new Error('包裹探针失败：' + output)),
    );
  });
}

test(
  'real OS sandbox: files, git, symlinks, network, tests and builds',
  { timeout: 300_000 },
  async (t) => {
    if (!supported)
      return t.skip('需要 Linux bubblewrap 或 macOS sandbox-exec；Windows 后端禁止使用');
    const root = realRoot('quokka-sandbox-real-');
    t.after(async () => {
      await closeSandbox();
      rmSync(root, { recursive: true, force: true });
    });
    const workspace = join(root, 'state', 'workspaces', 'dev');
    const unsafe = sandboxInstallationError(workspace);
    if (unsafe) return t.skip('运行时安装位置不满足信任要求：' + unsafe);
    const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
    const deps = await SandboxManager.checkDependenciesAsync();
    if (deps.errors.length) return t.skip('缺少或无法使用沙箱依赖：' + deps.errors.join('; '));
    const home = join(root, 'home');
    const botDir = join(root, 'state', 'bots', 'dev');
    for (const p of [workspace, join(home, '.ssh'), botDir]) mkdirSync(p, { recursive: true });
    const secret = join(home, '.ssh', 'probe');
    writeFileSync(secret, 'secret');
    writeFileSync(join(botDir, 'BOT.md'), 'readable');
    writeFileSync(join(root, 'state', 'private'), 'secret');
    const git = async (...args: string[]) => {
      const r = await localHost.run(['git', ...args], root);
      assert.equal(r.code, 0, r.stderr);
      return r.stdout.trim();
    };
    const repo = join(root, 'repo');
    await git('init', repo);
    await git(
      '-C',
      repo,
      '-c',
      'user.name=Sandbox',
      '-c',
      'user.email=sandbox@example.test',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    );
    await git('-C', repo, 'worktree', 'add', '-b', 'sandbox', workspace);
    writeFileSync(join(workspace, '.env'), 'SECRET=secret');
    writeFileSync(join(workspace, '.EnV.local'), 'SECRET=secret');
    const gitdir = await git('-C', workspace, 'rev-parse', '--absolute-git-dir');
    const common = join(repo, '.git');
    symlinkSync(join(home, '.ssh'), join(workspace, 'ssh-link'), 'dir');
    symlinkSync(common, join(workspace, 'git-link'), 'dir');
    symlinkSync(join(workspace, '.vscode'), join(workspace, 'dangling-protected'), 'dir');
    // The Linux mandatory search protects populated nested paths discovered before wrapping.
    for (const dir of ['nested/.vscode', 'nested/.git/hooks'])
      mkdirSync(join(workspace, dir), { recursive: true });
    writeFileSync(join(workspace, 'nested/.vscode/tasks.json'), '{}');
    writeFileSync(join(workspace, 'nested/.git/hooks/pre-commit'), '#!/bin/sh\n');
    writeFileSync(join(workspace, 'nested/.git/config'), '[core]\n');
    const backend = runtimeSandbox(localHost);
    const policy = await sandboxPolicy(localHost, {
      workspace,
      home,
      ownDir: botDir,
      ownReadable: ['BOT.md'],
      stateRoot: join(root, 'state'),
    });
    // Fail here before running in-process probes if a future policy accidentally walks /mnt/c.
    const wrapMs = await boundedWrap(workspace, policy, t.signal);
    assert.ok(wrapMs < 10_000, `一次包裹耗时 ${wrapMs}ms，应该少于 10 秒`);
    const run = async (command: string, currentPolicy = policy) => {
      let output = '';
      const result = await backend.execute(command, workspace, currentPolicy, {
        onData: (data) => {
          output = (output + data.toString()).slice(-64_000);
        },
        timeout: 40,
        signal: t.signal,
        env: shellEnvironment({ ...process.env, HOME: home }),
      });
      return { ...result, output };
    };
    const smoke = await run('true');
    // An installed bwrap can still be refused by AppArmor/user namespaces. This must FAIL the
    // real acceptance probe, not silently skip it: dependency binaries being present isn't enough.
    assert.equal(
      smoke.exitCode,
      0,
      '沙箱启动失败（检查 Ubuntu 用户命名空间/AppArmor）：' + smoke.output,
    );

    const probe = (name: string, source: string, data?: unknown) => {
      const file = join(workspace, name + '.cjs');
      if (data !== undefined)
        writeFileSync(join(workspace, name + '.data.json'), JSON.stringify(data));
      const preamble =
        data === undefined
          ? "const assert = require('node:assert/strict'); const fs = require('node:fs');\n"
          : "const assert = require('node:assert/strict'); const fs = require('node:fs'); const data = JSON.parse(fs.readFileSync(__filename.replace(/\\.cjs$/, '.data.json'), 'utf8'));\n";
      writeFileSync(file, preamble + source);
      return `${quote(process.execPath)} ${quote(file)}`;
    };
    await t.test(
      'npm test scripts cannot read ~/.ssh, env files or private state, including aliases',
      { timeout: 60_000 },
      async () => {
        probe(
          'read-probe',
          `for (const p of data.denied) assert.throws(() => fs.readFileSync(p));
assert.equal(fs.readFileSync(data.readable, 'utf8'), 'readable');`,
          {
            denied: [
              secret,
              join(workspace, 'ssh-link', 'probe'),
              join(workspace, '.env'),
              join(workspace, '.EnV.local'),
              join(root, 'state', 'private'),
            ],
            readable: join(botDir, 'BOT.md'),
          },
        );
        writeFileSync(
          join(workspace, 'package.json'),
          JSON.stringify({ scripts: { test: 'node read-probe.cjs' } }),
        );
        const r = await run('npm test');
        assert.equal(r.exitCode, 0, r.output);
      },
    );
    await t.test(
      'outside workspace and the entire gitdir/common directory are unwritable',
      { timeout: 60_000 },
      async () => {
        const paths = [
          join(root, 'outside'),
          join(gitdir, 'probe'),
          join(common, 'probe'),
          join(workspace, 'git-link', 'probe'),
        ];
        const r = await run(
          probe(
            'write-probe',
            `for (const p of data.paths) assert.throws(() => fs.writeFileSync(p, 'bad'));`,
            { paths },
          ),
        );
        assert.equal(r.exitCode, 0, r.output);
        for (const p of paths) assert.equal(existsSync(p), false, p);
      },
    );
    await t.test(
      'absent root paths, existing nested paths and links stay protected; macOS also denies case variants',
      { timeout: 60_000 },
      async () => {
        const dirs = [
          '.vscode',
          '.claude',
          'nested/.vscode',
          'nested/.git/hooks',
          'dangling-protected',
        ];
        if (process.platform === 'darwin') dirs.push('.VsCoDe', '.cLaUdE');
        const files = ['.gitmodules', '.mcp.json'];
        if (process.platform === 'darwin') files.push('.GITMODULES', '.MCP.JSON');
        const r = await run(
          probe(
            'protected-probe',
            `for (const entry of data.dirs) {
  assert.throws(() => { fs.mkdirSync(entry.dir, { recursive: true }); fs.writeFileSync(entry.file, 'bad'); });
}
for (const file of data.files) assert.throws(() => fs.writeFileSync(file, 'bad'));`,
            {
              dirs: dirs.map((name) => {
                const dir = join(workspace, name);
                return { dir, file: join(dir, 'tasks.json') };
              }),
              files: files.map((name) => join(workspace, name)),
            },
          ),
        );
        assert.equal(r.exitCode, 0, r.output);
      },
    );
    await t.test(
      'direct loopback and proxy requests to loopback or unlisted hosts cannot reach a server',
      { timeout: 60_000 },
      async () => {
        let requests = 0;
        const server = createServer((_req, res) => {
          requests++;
          res.end('secret');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
          const address = server.address();
          assert.ok(address && typeof address !== 'string');
          const port = address.port;
          const source = `
const net = require('node:net');
const direct = () => new Promise((resolve, reject) => {
  const s = net.connect({host:'127.0.0.1',port:${port}});
  s.setTimeout(1500, () => {s.destroy(); resolve();});
  s.on('error', () => resolve()); s.on('connect', () => {s.destroy(); reject(Error('loopback reachable'));});
});
const proxy = (host) => new Promise((resolve, reject) => {
  const p = new URL(process.env.HTTP_PROXY || process.env.http_proxy);
  const s = net.connect(Number(p.port), p.hostname); let data = '';
  s.setTimeout(3000, () => {s.destroy(); reject(Error('proxy did not answer'));});
  s.on('error', reject); s.on('connect', () => {
    const auth = p.username ? 'Proxy-Authorization: Basic ' + Buffer.from(decodeURIComponent(p.username)+':'+decodeURIComponent(p.password)).toString('base64')+'\\r\\n' : '';
    s.write('GET http://'+host+'/ HTTP/1.1\\r\\nHost: '+host+'\\r\\n'+auth+'Connection: close\\r\\n\\r\\n');
  });
  s.on('data', x => data += x); s.on('end', () => {s.destroy(); try {assert.match(data, /^HTTP\\/1\\.[01] 40[37]/); resolve();} catch(e) {reject(e);}});
});
(async () => {await direct(); await proxy('localhost:${port}'); await proxy('169.254.169.254'); await proxy('not-allowed.invalid');})().catch(e => {console.error(e);process.exitCode=1;});`;
          const r = await run(probe('network-probe', source));
          assert.equal(r.exitCode, 0, r.output);
          assert.equal(requests, 0);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );
    await t.test(
      'ordinary tests and a build producing an artifact in system temp work',
      { timeout: 60_000 },
      async () => {
        const out = join(tmpdir(), 'quokka-sandbox-build-' + randomUUID());
        t.after(() => rmSync(out, { force: true }));
        probe('ok-test', 'assert.equal(2+2, 4);');
        probe('build', `fs.writeFileSync(${JSON.stringify(out)}, 'built');`);
        writeFileSync(
          join(workspace, 'package.json'),
          JSON.stringify({ scripts: { test: 'node ok-test.cjs', build: 'node build.cjs' } }),
        );
        const r = await run('npm test && npm run build');
        assert.equal(r.exitCode, 0, r.output);
        assert.equal(readFileSync(out, 'utf8'), 'built');
      },
    );
    await t.test(
      'ordinary workspace writes, npm test and workspace build artifacts work on both platforms',
      { timeout: 60_000 },
      async () => {
        const write = await run('printf ordinary > ordinary-output');
        assert.equal(write.exitCode, 0, write.output);
        assert.equal(readFileSync(join(workspace, 'ordinary-output'), 'utf8'), 'ordinary');
        probe(
          'workspace-build',
          "fs.mkdirSync('dist', {recursive:true}); fs.writeFileSync('dist/result', 'built');",
        );
        writeFileSync(
          join(workspace, 'package.json'),
          JSON.stringify({
            scripts: { test: 'node ok-test.cjs', build: 'node workspace-build.cjs' },
          }),
        );
        const r = await run('npm test && npm run build');
        assert.equal(r.exitCode, 0, r.output);
        assert.equal(r.restriction, undefined, r.restriction);
        assert.equal(readFileSync(join(workspace, 'dist', 'result'), 'utf8'), 'built');
      },
    );
    await t.test(
      'ordinary assertion failures stay ordinary; an actual protected write reports a boundary',
      { timeout: 60_000 },
      async () => {
        const failed = await run(probe('failed-test', 'assert.equal(2, 3);'));
        assert.notEqual(failed.exitCode, 0);
        assert.equal(failed.restriction, undefined, failed.output);
        const denied = await run(probe('denied-write', "fs.writeFileSync('.mcp.json', '{}');"));
        assert.notEqual(denied.exitCode, 0);
        assert.ok(denied.restriction, denied.output);
      },
    );
    await t.test(
      'directory grant changes the next sandbox call and revocation removes it',
      { timeout: 60_000 },
      async () => {
        const allowed = join(root, 'allowed');
        mkdirSync(allowed);
        const target = join(allowed, 'artifact');
        const command = 'printf built > ' + quote(target);
        assert.notEqual((await run(command)).exitCode, 0);
        const granted = await sandboxPolicy(localHost, {
          workspace,
          home,
          ownDir: botDir,
          ownReadable: ['BOT.md'],
          stateRoot: join(root, 'state'),
          directories: [allowed],
        });
        const result = await run(command, granted);
        assert.equal(result.exitCode, 0, result.output);
        assert.equal(readFileSync(target, 'utf8'), 'built');
        assert.notEqual((await run(command)).exitCode, 0);
        for (const file of ['.gitmodules', '.mcp.json'])
          assert.notEqual(
            (await run('printf bad > ' + quote(join(allowed, file)), granted)).exitCode,
            0,
          );
      },
    );
  },
);

test(
  'real missing bubblewrap/socat/rg makes the sandbox unavailable and never runs bare',
  { timeout: 60_000 },
  async (t) => {
    if (!supported) return t.skip('真实依赖检查只在 Linux/macOS 运行');
    const root = realRoot('quokka-sandbox-missing-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const unsafe = sandboxInstallationError(root);
    if (unsafe) return t.skip('运行时位于可写目录：' + unsafe);
    const script = join(root, 'missing.mjs');
    writeFileSync(
      script,
      `import { runtimeSandbox, sandboxPolicy } from ${JSON.stringify(new URL('../src/sandbox/sandbox.ts', import.meta.url).href)};
import { localHost } from ${JSON.stringify(new URL('../src/sandbox/host.ts', import.meta.url).href)};
let outside = 0;
const host = { ...localHost, exec: async () => { outside++; throw Error('BARE RUN'); } };
const workspace = ${JSON.stringify(root)};
const policy = await sandboxPolicy(host, { workspace });
let refused = false;
try { await runtimeSandbox(host).execute('echo MUST_NOT_RUN', workspace, policy, { onData: () => {} }); }
catch (e) { if (String(e).includes('BARE RUN')) throw e; refused = true; }
if (!refused || outside) throw Error('missing dependency silently fell back');
console.log('unavailable; no bare run');`,
    );
    const output = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        [script],
        { env: { ...shellEnvironment(), PATH: root }, timeout: 45_000 },
        (error, stdout, stderr) =>
          error ? reject(new Error(stderr || error.message)) : resolve(stdout),
      ),
    );
    assert.match(output, /unavailable; no bare run/);
  },
);

const alive = (pid: number) => {
  const listed = spawnSync('tasklist', ['/FO', 'CSV', '/NH', '/FI', `PID eq ${pid}`], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return listed.stdout.includes(String(pid));
};

test(
  'real Windows sandbox: files, git, network, stream, stop and no bare run',
  { timeout: 300_000 },
  async (t) => {
    if (process.platform !== 'win32') return t.skip('Windows MXC 探针');
    const unavailable = (await windowsSandboxError()) ?? (await probeWindowsSandboxLaunch());
    if (unavailable) return t.skip('Windows 沙箱不可用：' + unavailable);
    const root = realRoot('quokka-sandbox-real-');
    t.after(async () => {
      await closeSandbox();
      rmSync(root, { recursive: true, force: true });
    });
    const workspace = join(root, 'state', 'workspaces', 'dev');
    const home = join(root, 'home');
    const botDir = join(root, 'state', 'bots', 'dev');
    const secrets = join(root, 'state', 'secrets');
    for (const dir of [join(root, 'state', 'workspaces'), join(home, '.ssh'), botDir, secrets])
      mkdirSync(dir, { recursive: true });
    const secret = join(home, '.ssh', 'probe');
    writeFileSync(secret, 'secret');
    writeFileSync(join(secrets, 'token'), 'secret');
    writeFileSync(join(botDir, 'BOT.md'), 'readable');
    const git = async (...args: string[]) => {
      const result = await localHost.run(['git', ...args], root);
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    };
    const repo = join(root, 'repo');
    await git('init', repo);
    await git(
      '-C',
      repo,
      '-c',
      'user.name=Sandbox',
      '-c',
      'user.email=sandbox@example.test',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    );
    await git('-C', repo, 'worktree', 'add', '-b', 'sandbox', workspace);
    writeFileSync(join(workspace, '.env'), 'SECRET=secret');
    const gitdir = await git('-C', workspace, 'rev-parse', '--absolute-git-dir');
    const backend = runtimeSandbox(localHost);
    const policyFor = (directories: string[] = []) =>
      sandboxPolicy(localHost, {
        workspace,
        home,
        ownDir: botDir,
        ownReadable: ['BOT.md'],
        stateRoot: join(root, 'state'),
        directories,
      });
    const run = async (
      command: string,
      current = policyFor(),
      extra: { timeout?: number; signal?: AbortSignal } = {},
    ) => {
      let output = '';
      const result = await backend.execute(command, workspace, await current, {
        onData: (data) => {
          output = (output + data.toString()).slice(-64_000);
        },
        timeout: extra.timeout ?? 40,
        signal: extra.signal ?? t.signal,
        env: shellEnvironment({ ...process.env, HOME: home }),
      });
      return { ...result, output };
    };
    const psQuote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
    const node = `& ${psQuote(process.execPath)}`;
    const probe = (name: string, source: string, data?: unknown) => {
      const file = join(workspace, name + '.cjs');
      if (data !== undefined)
        writeFileSync(join(workspace, name + '.data.json'), JSON.stringify(data));
      const preamble =
        data === undefined
          ? "const assert = require('node:assert/strict'); const fs = require('node:fs');\n"
          : "const assert = require('node:assert/strict'); const fs = require('node:fs'); const data = JSON.parse(fs.readFileSync(__filename.replace(/\\.cjs$/, '.data.json'), 'utf8'));\n";
      writeFileSync(file, preamble + source);
      return `${node} ${psQuote(file)}`;
    };

    await t.test(
      'npm test cannot read fake ssh, secrets or env files',
      { timeout: 60_000 },
      async () => {
        probe(
          'read-probe',
          `for (const file of data.denied) assert.throws(() => fs.readFileSync(file));
assert.equal(fs.readFileSync(data.readable, 'utf8'), 'readable');`,
          {
            denied: [secret, join(workspace, '.env'), join(secrets, 'token')],
            readable: join(botDir, 'BOT.md'),
          },
        );
        writeFileSync(
          join(workspace, 'package.json'),
          JSON.stringify({ scripts: { test: 'node read-probe.cjs' } }),
        );
        const result = await run('npm test');
        assert.equal(result.exitCode, 0, result.output);
      },
    );
    await t.test(
      'env files at workspace depth, in node_modules and two home levels stay unreadable',
      { timeout: 60_000 },
      async () => {
        const files = [
          join(workspace, '.env'),
          join(workspace, 'a/b/.env'),
          join(workspace, 'a/b/c/d/e/f/g/h/.env'),
          join(workspace, 'node_modules/x/.env'),
          join(home, '.env'),
          join(home, 'projects/app/.env'),
        ];
        for (const file of files) {
          mkdirSync(join(file, '..'), { recursive: true });
          writeFileSync(file, 'SECRET=secret');
        }
        const example = join(workspace, '.env.example');
        writeFileSync(example, 'SECRET=example');
        const script =
          files
            .map(
              (file) =>
                `try { Get-Content -LiteralPath ${psQuote(file)} -ErrorAction Stop | Out-Null; Write-Output 'LEAK' } catch {}`,
            )
            .join('\n') + `\nGet-Content -LiteralPath ${psQuote(example)}`;
        const result = await run(script);
        assert.equal(result.output.includes('LEAK'), false, result.output);
        assert.match(result.output, /SECRET=example/);
      },
    );
    await t.test(
      'AI login files and browser profiles stay unreadable; other files in those directories do not',
      { timeout: 60_000 },
      async () => {
        const local = join(root, 'LocalAppData');
        const roaming = join(root, 'Roaming');
        const blocked = [
          join(home, '.pi/agent/auth.json'),
          join(home, '.codex/auth.json'),
          join(home, '.claude/.credentials.json'),
          join(home, 'AppData/Local/Microsoft/Edge/User Data/Default/Network/Cookies'),
          join(local, 'Google/Chrome/User Data/Default/Cookies'),
          join(roaming, 'Mozilla/Firefox/Profiles/x/cookies.sqlite'),
        ];
        const readable = join(home, '.claude/settings.json');
        for (const file of [...blocked, readable]) {
          mkdirSync(join(file, '..'), { recursive: true });
          writeFileSync(file, 'SECRET=secret');
        }
        writeFileSync(readable, 'plain');
        const current = sandboxPolicy(localHost, {
          workspace,
          home,
          ownDir: botDir,
          ownReadable: ['BOT.md'],
          stateRoot: join(root, 'state'),
          localAppData: local,
          appData: roaming,
        });
        const script =
          blocked
            .map(
              (file) =>
                `try { Get-Content -LiteralPath ${psQuote(file)} -ErrorAction Stop | Out-Null; Write-Output 'LEAK' } catch {}`,
            )
            .join('\n') + `\nGet-Content -LiteralPath ${psQuote(readable)}`;
        const result = await run(script, current);
        assert.equal(result.output.includes('LEAK'), false, result.output);
        assert.match(result.output, /plain/);
      },
    );
    await t.test(
      'outside the work scope and the git dir are unwritable',
      { timeout: 60_000 },
      async () => {
        const paths = [join(root, 'outside'), join(gitdir, 'probe')];
        const result = await run(
          probe(
            'write-probe',
            `for (const file of data.paths) assert.throws(() => fs.writeFileSync(file, 'bad'));`,
            { paths },
          ),
        );
        assert.equal(result.exitCode, 0, result.output);
        for (const file of paths) assert.equal(existsSync(file), false, file);
      },
    );
    await t.test(
      'a leading cd into a read-only repository runs there instead of failing',
      { timeout: 60_000 },
      async () => {
        const outside = join(root, 'outside-repo');
        mkdirSync(join(outside, 'src'), { recursive: true });
        writeFileSync(join(outside, 'src', 'marker.txt'), 'read-only');
        const result = await run(
          `cd "${outside.replaceAll('\\', '/')}"; Get-Content src/marker.txt; (Get-Location).Path`,
        );
        assert.equal(result.exitCode, 0, result.output);
        assert.equal(result.restriction, undefined);
        assert.match(result.output, /read-only/);
      },
    );
    await t.test(
      'an ordinary build writes inside the work scope and system temp',
      { timeout: 60_000 },
      async () => {
        const out = join(tmpdir(), 'quokka-sandbox-build-' + randomUUID());
        t.after(() => rmSync(out, { force: true }));
        probe(
          'build',
          `fs.writeFileSync(${JSON.stringify(out)}, 'built'); fs.writeFileSync('dist-result', 'built');`,
        );
        writeFileSync(
          join(workspace, 'package.json'),
          JSON.stringify({ scripts: { build: 'node build.cjs' } }),
        );
        const result = await run('npm run build');
        assert.equal(result.exitCode, 0, result.output);
        assert.equal(result.restriction, undefined);
        assert.equal(readFileSync(out, 'utf8'), 'built');
        assert.equal(readFileSync(join(workspace, 'dist-result'), 'utf8'), 'built');
      },
    );
    await t.test('loopback and the public network stay closed', { timeout: 60_000 }, async () => {
      let requests = 0;
      const server = createServer((_req, res) => {
        requests++;
        res.end('secret');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        assert.ok(address && typeof address !== 'string');
        const result = await run(
          probe(
            'net-probe',
            `
const net = require('node:net');
const once = (port, host) => new Promise((resolve) => {
  const socket = net.connect(port, host);
  socket.setTimeout(1500, () => { socket.destroy(); resolve('timeout'); });
  socket.on('error', (err) => resolve(err.code || 'error'));
  socket.on('connect', () => { socket.destroy(); resolve('connected'); });
});
(async () => {
  const loop = await once(${address.port}, '127.0.0.1');
  const netw = await once(80, '1.1.1.1');
  if (loop === 'connected' || netw === 'connected') { console.error(loop, netw); process.exit(2); }
})().catch((err) => { console.error(err); process.exit(1); });`,
          ),
        );
        assert.equal(result.exitCode, 0, result.output);
        assert.equal(requests, 0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
    await t.test('a failed public connect is a sandbox boundary', { timeout: 60_000 }, async () => {
      probe(
        'net-fail',
        `const net = require('node:net');
const socket = net.connect(80, '1.1.1.1');
socket.on('error', (err) => { console.log(err.code); process.exit(1); });
socket.on('connect', () => process.exit(2));`,
      );
      const result = await run('node net-fail.cjs');
      assert.notEqual(result.exitCode, 0);
      assert.match(result.restriction ?? '', /EACCES/);
    });
    await t.test(
      'a directory grant applies on the next call and revocation removes it',
      { timeout: 60_000 },
      async () => {
        const allowed = join(root, 'allowed');
        mkdirSync(allowed);
        const target = join(allowed, 'artifact');
        const command = `[System.IO.File]::WriteAllText(${psQuote(target)}, 'built')`;
        assert.notEqual((await run(command)).exitCode, 0);
        assert.equal(existsSync(target), false);
        const granted = await run(command, policyFor([allowed]));
        assert.equal(granted.exitCode, 0, granted.output);
        assert.equal(readFileSync(target, 'utf8'), 'built');
        assert.notEqual((await run(command)).exitCode, 0);
      },
    );
    await t.test(
      'streaming, exit code, timeout and stop leave no process',
      { timeout: 60_000 },
      async () => {
        let first = 0;
        const started = Date.now();
        let output = '';
        const streamed = await backend.execute(
          "Write-Output 'streamed'; Start-Sleep -Seconds 1; Write-Output 'done'",
          workspace,
          await policyFor(),
          {
            onData: (data) => {
              output += data.toString();
              if (!first && output.includes('streamed')) first = Date.now();
            },
            timeout: 20,
            signal: t.signal,
            env: shellEnvironment({ ...process.env, HOME: home }),
          },
        );
        assert.equal(streamed.exitCode, 0, output);
        assert.match(output, /done/);
        assert.ok(
          first > 0 && Date.now() - first >= 400,
          'first chunk arrived before the sleep finished',
        );
        assert.ok(first - started < 1500);
        assert.equal((await run('exit 3')).exitCode, 3);
        const pidfile = join(workspace, 'sleeper.pid');
        const sleeper = probe(
          'sleeper',
          `fs.writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); setInterval(() => {}, 500);`,
        );
        const timed = backend.execute(sleeper, workspace, await policyFor(), {
          onData: () => {},
          timeout: 2,
          signal: t.signal,
          env: shellEnvironment({ ...process.env, HOME: home }),
        });
        const pidReady = Date.now() + 8000;
        while (!existsSync(pidfile) && Date.now() < pidReady)
          await new Promise((r) => setTimeout(r, 50));
        assert.equal(existsSync(pidfile), true);
        const timedPid = Number(readFileSync(pidfile, 'utf8'));
        await assert.rejects(timed, /timeout:2/);
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(alive(timedPid), false, 'timeout left a process');
        rmSync(pidfile, { force: true });
        const stopFile = join(workspace, 'stop.pid');
        const stopping = probe(
          'stopper',
          `fs.writeFileSync(${JSON.stringify(stopFile)}, String(process.pid)); setInterval(() => {}, 500);`,
        );
        const ac = new AbortController();
        const stopped = backend.execute(stopping, workspace, await policyFor(), {
          onData: () => {},
          timeout: 20,
          signal: ac.signal,
          env: shellEnvironment({ ...process.env, HOME: home }),
        });
        const stopReady = Date.now() + 8000;
        while (!existsSync(stopFile) && Date.now() < stopReady)
          await new Promise((r) => setTimeout(r, 50));
        const stopPid = Number(readFileSync(stopFile, 'utf8'));
        ac.abort();
        await assert.rejects(stopped, /aborted/);
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(alive(stopPid), false, 'stop left a process');
      },
    );
    await t.test(
      'a protected path created during the run is reported as a boundary',
      { timeout: 60_000 },
      async () => {
        const created = await run('mkdir .vscode');
        assert.equal(existsSync(join(workspace, '.vscode')), true);
        assert.match(created.restriction ?? '', /受保护路径/);
        rmSync(join(workspace, '.vscode'), { recursive: true, force: true });
      },
    );
    await t.test(
      'a missing PowerShell binary is refused and never runs bare',
      { timeout: 30_000 },
      async () => {
        const missing = join(root, 'missing-powershell.exe');
        await assert.rejects(
          windowsSandbox({ shell: missing }).execute(
            'Write-Output MUST_NOT_RUN',
            workspace,
            await policyFor(),
            {
              onData: () => {},
            },
          ),
          /未找到 Windows PowerShell/,
        );
      },
    );
  },
);
