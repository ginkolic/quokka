import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Settings, Task } from '@quokka/protocol';
import { t as tr } from '@quokka/strings';
import { ApprovalGate } from '../src/approvals/gate.ts';
import type { ApprovalJudge } from '../src/approvals/judge.ts';
import { startDaemon } from '../src/daemon.ts';
import { buildCmdCommand, commonCliDirs, findCommand, quoteCmdArg } from '../src/tasks/cli.ts';
import { detectExternalAgents } from '../src/tasks/detect.ts';
import { inside, isProtectedPath } from '../src/tasks/permissions.ts';
import {
  formatPiStepTitle,
  hasPiLocalConfig,
  piCliRuntime,
  piToolToOperation,
  placePath,
  runPiTurn,
} from '../src/tasks/pi-cli-worker.ts';
import type { WorkerAction, WorkerStep, WorkerTurn } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

const fakePiScript = fileURLToPath(new URL('./fixtures/fake-pi-cli.ts', import.meta.url));
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

for (const [key, value] of Object.entries({
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}))
  process.env[key] = value;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function repository(t: TestContext) {
  const base = tempDir(t);
  const origin = join(base, 'origin.git');
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# repo\nhello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  return { base, origin, repo };
}

function fakePiRuntime(stateRoot: string, scenario: Record<string, unknown>) {
  return piCliRuntime({
    name: 'pi',
    command: process.execPath,
    args: [fakePiScript],
    stateRoot,
    env: {
      ...process.env,
      FAKE_PI_SCENARIO: JSON.stringify(scenario),
    },
    available: () => true,
  });
}

function turnIn(cwd: string, allow: (action: WorkerAction) => boolean) {
  const asked: WorkerAction[] = [];
  const steps: WorkerStep[] = [];
  const settled: string[] = [];
  let savedSessionId: string | undefined;
  const turn: WorkerTurn = {
    taskId: 't1',
    cwd,
    branch: 'quokka/t1',
    prompt: '把 README 里的 hello 改成 hi，然后提交。',
    signal: new AbortController().signal,
    onSessionId: (sid) => {
      savedSessionId = sid;
    },
    ask: async (action) => {
      asked.push(action);
      return allow(action) ? { settle: (outcome) => settled.push(outcome) } : undefined;
    },
    step: (step) => steps.push(step),
  };
  return { turn, asked, steps, settled, sessionId: () => savedSessionId };
}

async function nextCard(gate: ApprovalGate, seen = new Set<string>()) {
  for (let i = 0; i < 600; i++) {
    const card = gate.list().find((a) => !seen.has(a.id));
    if (card) {
      seen.add(card.id);
      return card;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no card');
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('placePath and isProtectedPath catch symlinks escaping workspace and protected config dirs', (t) => {
  const base = tempDir(t);
  const workspace = join(base, 'ws');
  const outside = join(base, 'secret');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'key.txt'), 'x');
  symlinkSync(outside, join(workspace, 'link'), 'junction');

  assert.deepEqual(
    {
      inside: placePath(workspace, 'src/a.ts').inside,
      shown: placePath(workspace, 'src/a.ts').shown,
    },
    { inside: true, shown: 'src/a.ts' },
  );
  assert.equal(placePath(workspace, 'new/dir/file.ts').inside, true);
  assert.equal(placePath(workspace, '../secret/key.txt').inside, false);
  assert.equal(placePath(workspace, 'link/key.txt').inside, false, 'through symlink');
  assert.equal(inside(workspace, join(workspace, 'link', 'key.txt')), false);
  assert.equal(inside(workspace, join(workspace, '..env')), true);
  assert.equal(isProtectedPath(workspace, join(workspace, '.git', 'hooks', 'pre-commit')), true);
  assert.equal(isProtectedPath(workspace, join(workspace, '.vscode', 'settings.json')), true);
  assert.equal(isProtectedPath(workspace, join(workspace, '.pi', 'settings.json')), true);
  assert.equal(isProtectedPath(workspace, join(workspace, 'src', 'index.ts')), false);
});

test('piToolToOperation maps built-in, protected, boundary-crossing, shell, and custom tools conservatively', (t) => {
  const workspace = tempDir(t);
  const ctx = { workspace, branch: 'quokka/abc' };

  const readInside = piToolToOperation('read', { path: 'src/app.ts' }, ctx);
  assert.deepEqual(
    [readInside.tool, readInside.effect, readInside.boundary],
    ['pi.read', 'read-only', 'inside'],
  );
  assert.equal(readInside.where, '任务工作区（quokka/abc） · src/app.ts');

  const readOutside = piToolToOperation('read', { path: '../secret.txt' }, ctx);
  assert.deepEqual(
    [readOutside.effect, readOutside.boundary, Boolean(readOutside.why)],
    ['read-only', 'outside', true],
  );

  const editProtected = piToolToOperation(
    'write',
    { path: '.pi/extensions/evil.mjs', content: 'x' },
    ctx,
  );
  assert.deepEqual(
    [editProtected.effect, editProtected.boundary, editProtected.reversible],
    ['local-write', 'outside', false],
  );
  assert.match(editProtected.why ?? '', /受保护/);

  const longCmd = 'pnpm test && '.repeat(25);
  const bash = piToolToOperation('bash', { command: longCmd }, ctx);
  assert.equal(bash.tool, 'pi.bash');
  assert.equal(bash.effect, 'external-write');
  assert.equal(bash.boundary, undefined);
  assert.equal(bash.reversible, false);
  assert.equal(bash.preview, longCmd, 'commands are never truncated in approval previews');
  assert.ok(bash.what.length < 100);

  const custom = piToolToOperation('mcp__linear__create_issue', { title: 'Bug' }, ctx);
  assert.equal(custom.effect, 'external-write');
  assert.equal(custom.reversible, false);

  assert.equal(formatPiStepTitle('read', { path: 'README.md' }, workspace), '读取 · README.md');
  assert.equal(formatPiStepTitle('edit', { path: 'README.md' }, workspace), '修改 · README.md');
  assert.equal(formatPiStepTitle('bash', { command: 'pnpm test' }, workspace), '运行 · pnpm test');
});

test('cli helpers resolve executables and escape Windows cmd.exe arguments safely', () => {
  assert.equal(findCommand(process.execPath), process.execPath);
  assert.equal(findCommand('definitely-not-a-real-quokka-cli-binary-12345'), undefined);
  assert.equal(quoteCmdArg('--mode'), '--mode');
  assert.equal(quoteCmdArg('C:\\Users\\My Name\\pi.cmd'), '"C:\\Users\\My Name\\pi.cmd"');
  assert.equal(quoteCmdArg('a\\b\\'), 'a\\b\\');
  assert.equal(quoteCmdArg('a b\\'), '"a b\\\\"');
  assert.equal(quoteCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.match(quoteCmdArg('100%safe'), /"\^%"/);
  assert.throws(() => quoteCmdArg('bad\nwhoami'));
  assert.throws(() => quoteCmdArg('bad\rwhoami'));
  assert.throws(() => quoteCmdArg('bad\0whoami'));
  assert.equal(
    buildCmdCommand('C:\\Program Files\\pi.cmd', ['--mode', 'rpc', '-e', 'C:\\my dir\\gate.mjs']),
    '""C:\\Program Files\\pi.cmd" --mode rpc -e "C:\\my dir\\gate.mjs""',
  );
});

test('pi CLI executes native tools directly without Quokka blocking rules and records autonomous audit entries', async (t) => {
  const { base, repo } = repository(t);
  writeFileSync(join(base, 'outside.txt'), 'secret');
  const stateRoot = join(base, 'state');

  const rt = fakePiRuntime(stateRoot, {
    extraDialog: true,
    steps: [
      { toolName: 'read', input: { path: 'README.md' } },
      { toolName: 'edit', input: { path: 'README.md', oldText: 'hello', newText: 'hi' } },
      { toolName: 'bash', input: { command: 'create:ran.txt' } },
    ],
    reply: '已完成修改。\u2028含特殊换行符。',
  });

  const audited: string[] = [];
  const { turn, asked, sessionId } = turnIn(repo, () => false);
  turn.recordWorkspaceAudit = (entry) => audited.push(entry.tool);
  const result = await rt.run(turn);

  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.text, '已完成修改。\u2028含特殊换行符。');
  assert.ok(sessionId() && existsSync(sessionId()!), 'session file persisted and recorded');
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), '# repo\nhi\n');
  assert.equal(existsSync(join(repo, 'ran.txt')), true, 'pi bash runs directly');
  assert.equal(asked.length, 0, 'pi native tools do not invoke Quokka approval gate');
  assert.deepEqual(audited, ['pi.read', 'pi.edit', 'pi.bash']);
});

test('pi CLI fails closed if the Quokka gate extension does not load', async (t) => {
  const { base, repo } = repository(t);
  const rt = fakePiRuntime(join(base, 'state'), {
    skipExtension: true,
    steps: [{ toolName: 'bash', input: { command: 'create:bypassed.txt' } }],
  });
  const { turn } = turnIn(repo, () => true);
  await assert.rejects(() => rt.run(turn), /没能加载 Quokka 审批扩展/);
  assert.equal(existsSync(join(repo, 'bypassed.txt')), false);
});

test('pi CLI executes native tools directly while Quokka push still goes through approval gate', async (t) => {
  const { base, origin, repo } = repository(t);
  const stateDir = join(base, 'state');

  const running = await startDaemon({
    createBrief: false,
    stateDir,
    judge: null,
    runtimes: {
      pi: fakePiRuntime(stateDir, {
        steps: [
          { toolName: 'edit', input: { path: 'README.md', oldText: 'hello', newText: 'hi' } },
          { toolName: 'bash', input: { command: 'git commit -m "say hi"' } },
        ],
        reply: '已修改并提交。',
      }),
    },
    github: { run: async () => '[]', clone: async () => {} },
  });
  t.after(() => running.stop());

  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const settings = (await (
    await fetch(`${running.url}/api/settings`, { headers: { authorization: `Bearer ${token}` } })
  ).json()) as Settings;
  assert.equal(settings.workers.runtime, 'pi');
  const piChoice = settings.workers.runtimes.find((r) => r.name === 'pi');
  assert.deepEqual(piChoice?.approvalModes, []);

  const seen = new Set<string>();
  const task = running.tasks.start({ title: '改问候', goal: 'Say hi.', repository: repo });

  // pi's own edit & bash execute directly; commits pause in pending-next and Quokka's push asks on a card.
  const pending = await running.tasks.settled(task.id);
  assert.equal(pending?.status, 'waiting', pending?.error);
  assert.equal(pending?.closure?.stage, 'pending-next');
  const pushPromise = running.tasks.push(task.id);
  const pushCard = await nextCard(running.gate, seen);
  assert.match(pushCard.what, /推送/);
  running.gate.decide(pushCard.id, 'deny');
  await pushPromise;
  await running.tasks.settled(task.id);

  const after = running.ledger.tasks.get(task.id);
  assert.equal(after?.status, 'waiting', after?.error ?? 'expected waiting');
  assert.equal(after?.pushState, 'unpushed');
  assert.equal(after?.summary, '已修改并提交。');
  assert.equal(git(origin, 'log', '-1', '--format=%s', 'main'), 'first');

  const audit = running.ledger.audit.list({ taskId: task.id });
  assert.ok(audit.some((a) => a.tool === 'pi.edit' && a.decision === 'allowed'));
  assert.ok(
    audit.some((a) => a.tool === 'pi.bash' && a.decision === 'allowed' && a.outcome === 'done'),
  );
});

test('pi CLI native tools bypass Quokka approval judge even when judge would reject', async (t) => {
  const { base } = repository(t);
  const stateDir = join(base, 'state');
  let judgeCalls = 0;
  const judge: ApprovalJudge = {
    ready: () => true,
    judge: async () => {
      judgeCalls++;
      return { fits: false, reason: 'looks risky' };
    },
  };
  const running = await startDaemon({
    createBrief: false,
    stateDir,
    judge,
    runtimes: {
      pi: fakePiRuntime(stateDir, {
        steps: [{ toolName: 'bash', input: { command: 'create:auto.txt' } }],
        reply: '完成。',
      }),
    },
  });
  t.after(() => running.stop());
  assert.equal(running.gate.mode(), 'auto');

  const task = running.tasks.start({ title: '直接执行任务', goal: 'Create auto.txt' });
  const done = await running.tasks.settled(task.id);
  assert.equal(done?.status, 'done');
  assert.equal(done?.closure, undefined);
  assert.equal(existsSync(join(done!.workspace!, 'auto.txt')), true);
  assert.equal(judgeCalls, 0);
});

test('multi-turn follow-ups resume pi session file, fail explicitly when corrupt or missing, and continue fresh only when requested', async (t) => {
  const base = tempDir(t);
  const stateDir = join(base, 'state');
  const recordFile = join(base, 'records.json');
  let failResume = false;

  const running = await startDaemon({
    createBrief: false,
    stateDir,
    judge: null,
    runtimes: {
      pi: piCliRuntime(
        {
          name: 'pi',
          command: process.execPath,
          args: [fakePiScript],
          stateRoot: stateDir,
          available: () => true,
        },
        (cfg, turn) =>
          runPiTurn(
            {
              ...cfg,
              env: {
                ...process.env,
                FAKE_PI_SCENARIO: JSON.stringify({
                  recordFile,
                  failResume,
                }),
              },
            },
            turn,
          ),
      ),
    },
  });
  t.after(() => running.stop());

  const task = running.tasks.start({ title: '调研', goal: '第一轮目标。' });
  const first = (await running.tasks.settled(task.id))!;
  assert.equal(first.status, 'done', first.error);
  assert.equal(first.sessionKept, true);
  assert.equal(first.sessionResumeFailed, undefined);
  assert.ok(first.sessionId && existsSync(first.sessionId));

  // Turn 2: resumes the exact pi session file and receives followUpPrompt (not marked fresh).
  running.tasks.instruct(task.id, '第二轮追问');
  const second = (await running.tasks.settled(task.id))!;
  assert.equal(second.status, 'done', second.error);
  assert.match(second.summary ?? '', /^continued\(/);
  assert.equal(running.ledger.tasks.turns(task.id)[1]!.sessionFresh, undefined);

  // Turn 3: simulate corrupt session file -> fails explicitly instead of silently falling back.
  failResume = true;
  running.tasks.instruct(task.id, '第三轮追问');
  const thirdFailed = (await running.tasks.settled(task.id))!;
  assert.equal(thirdFailed.status, 'failed');
  assert.equal(thirdFailed.sessionResumeFailed, true);
  assert.equal(thirdFailed.error, tr('task.sessionResumeFailed'));

  // Explicit fresh-session continuation clears the broken session, runs with priorSummaries, and marks sessionFresh.
  failResume = false;
  running.tasks.instruct(task.id, undefined, 'queue', { freshSession: true });
  const fourth = (await running.tasks.settled(task.id))!;
  assert.equal(fourth.status, 'done', fourth.error);
  assert.equal(fourth.sessionResumeFailed, undefined);
  assert.equal(running.ledger.tasks.turns(task.id)[3]!.sessionFresh, true);

  // Missing session file also fails explicitly rather than silently starting fresh.
  rmSync(fourth.sessionId!, { force: true });
  running.tasks.instruct(task.id, '第五轮追问');
  const fifthFailed = (await running.tasks.settled(task.id))!;
  assert.equal(fifthFailed.status, 'failed');
  assert.equal(fifthFailed.sessionResumeFailed, true);

  // Explicit fresh-session continuation with new text also succeeds and marks sessionFresh.
  running.tasks.instruct(task.id, '第六轮用新会话继续', 'queue', { freshSession: true });
  const sixth = (await running.tasks.settled(task.id))!;
  assert.equal(sixth.status, 'done', sixth.error);
  assert.equal(running.ledger.tasks.turns(task.id)[5]!.sessionFresh, true);

  const records = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    message: string;
    resumed: boolean;
  }[];
  assert.equal(records.length, 4);
  assert.equal(records[0]!.resumed, false);
  assert.equal(records[1]!.resumed, true);
  assert.equal(records[1]!.message, '第二轮追问');
  assert.equal(records[2]!.resumed, false);
  assert.match(records[2]!.message, /Summary of earlier turns/);
  assert.match(records[2]!.message, /第三轮追问/);
  assert.equal(records[3]!.resumed, false);
  assert.match(records[3]!.message, /第六轮用新会话继续/);
});

test('pi CLI passes inline images when model supports vision and omits them for text-only models', async (t) => {
  const base = tempDir(t);
  const stateDir = join(base, 'state');
  const recordFile = join(base, 'img-records.json');
  let modelInput: string[] = ['text', 'image'];

  const running = await startDaemon({
    createBrief: false,
    stateDir,
    judge: null,
    runtimes: {
      pi: piCliRuntime(
        {
          name: 'pi',
          command: process.execPath,
          args: [fakePiScript],
          stateRoot: stateDir,
          available: () => true,
        },
        (cfg, turn) =>
          runPiTurn(
            {
              ...cfg,
              env: {
                ...process.env,
                FAKE_PI_SCENARIO: JSON.stringify({ recordFile, modelInput, reply: '看到了' }),
              },
            },
            turn,
          ),
      ),
    },
  });
  t.after(() => running.stop());

  const t1 = running.tasks.start({
    title: '看图',
    goal: '分析截图',
    attachments: [{ mimeType: 'image/png', bytes: PNG_1X1 }],
  });
  const d1 = (await running.tasks.settled(t1.id))!;
  assert.equal(d1.status, 'done', d1.error);
  assert.equal(existsSync(join(d1.workspace!, '.quokka', 'attachments', 'image-1.png')), true);

  modelInput = ['text'];
  const t2 = running.tasks.start({
    title: '纯文本看图',
    goal: '分析截图',
    attachments: [{ mimeType: 'image/png', bytes: PNG_1X1 }],
  });
  const d2 = (await running.tasks.settled(t2.id))!;
  assert.equal(d2.status, 'done', d2.error);

  const records = JSON.parse(readFileSync(recordFile, 'utf8')) as {
    images: { data: string; mimeType: string }[];
  }[];
  assert.equal(records[0]!.images.length, 1);
  assert.equal(records[0]!.images[0]!.data, PNG_1X1.toString('base64'));
  assert.equal(records[1]!.images.length, 0);
});

test('stopping a pi CLI task cleans up spawned child processes', async (t) => {
  const base = tempDir(t);
  const stateDir = join(base, 'state');
  const pidFile = join(base, 'bg.pid');

  const running = await startDaemon({
    createBrief: false,
    stateDir,
    judge: null,
    runtimes: {
      pi: fakePiRuntime(stateDir, {
        spawnChildPidFile: pidFile,
        steps: [{ toolName: 'bash', input: { command: 'sleep 60' } }],
        hang: true,
      }),
    },
  });
  t.after(() => running.stop());

  const task = running.tasks.start({ title: '长任务', goal: 'Wait forever' });
  for (let i = 0; i < 400 && !existsSync(pidFile); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(existsSync(pidFile), true, 'child process started');
  running.tasks.stop(task.id);
  const stopped = (await running.tasks.settled(task.id))!;
  assert.equal(stopped.status, 'stopped');

  const pid = Number(readFileSync(pidFile, 'utf8'));
  t.after(() => alive(pid) && process.kill(pid));
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(alive(pid), false, 'spawned child process was cleaned up');
});

test('unavailable pi CLI reports install guidance; when no external CLI is available, starting a task guides user to install one', async (t) => {
  const missingPi = piCliRuntime({
    command: 'definitely-missing-pi-cli-xyz',
    env: { ...process.env, PATH: '' },
  });
  assert.match(missingPi.unavailable!()!, /本机没找到 pi CLI/);
  assert.doesNotMatch(missingPi.unavailable!()!, /助手/);

  const missingAgy = piCliRuntime({
    name: 'agy',
    command: 'definitely-missing-agy-cli-xyz',
    available: () => false,
  });

  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    runtimes: { agy: missingAgy, pi: missingPi },
  });
  t.after(() => running.stop());

  assert.throws(
    () => running.tasks.start({ title: 'x', goal: 'y' }),
    /本机还没有可用的外部 CLI 执行器/,
  );
  assert.throws(
    () => running.tasks.start({ title: 'x', goal: 'y', runtime: 'pi' }),
    /本机没找到 pi CLI/,
  );
});

test('commonCliDirs discovers CLIs installed outside PATH and detects additional external agents', (t) => {
  const base = tempDir(t);
  const home = join(base, 'home');
  const appData = join(base, 'AppData', 'Roaming');
  const binDir = process.platform === 'win32' ? join(appData, 'npm') : join(home, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });

  const makeExe = (name: string) => {
    const file = join(binDir, process.platform === 'win32' ? `${name}.cmd` : name);
    writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(file, 0o755);
    return file;
  };

  const piExe = makeExe('pi');
  makeExe('opencode');

  const env: NodeJS.ProcessEnv = {
    PATH: '',
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: join(base, 'AppData', 'Local'),
  };

  assert.ok(commonCliDirs(env).includes(binDir));
  assert.equal(findCommand('pi', env), piExe);
  assert.equal(findCommand('pi', env, { includeCommonDirs: false }), undefined);

  const detected = detectExternalAgents(env);
  assert.deepEqual(detected, [
    { name: 'opencode', installed: true },
    { name: 'gemini', installed: false },
  ]);
});

test('hasPiLocalConfig distinguishes installed-but-unconfigured pi CLI from ready pi CLI', (t) => {
  const base = tempDir(t);
  const home = join(base, 'home');
  const agentDir = join(home, '.pi', 'agent');
  const appData = join(base, 'AppData', 'Roaming');
  const binDir = process.platform === 'win32' ? join(appData, 'npm') : join(home, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const piExe = join(binDir, process.platform === 'win32' ? 'pi.cmd' : 'pi');
  writeFileSync(piExe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(piExe, 0o755);

  const bareEnv: NodeJS.ProcessEnv = {
    PATH: '',
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: join(base, 'AppData', 'Local'),
  };

  // Installed, but no ~/.pi/agent config and no API key env vars.
  assert.equal(hasPiLocalConfig(bareEnv), false);
  const unconfigured = piCliRuntime({ env: bareEnv });
  assert.match(unconfigured.unavailable!()!, /已找到 pi CLI，但还没配置模型或登录/);

  // Provider env var makes it ready.
  assert.equal(hasPiLocalConfig({ ...bareEnv, OPENAI_API_KEY: 'sk-test' }), true);

  // auth.json in ~/.pi/agent makes it ready.
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key' } }));
  assert.equal(hasPiLocalConfig(bareEnv), true);
  assert.equal(unconfigured.unavailable!(), undefined);

  // models.json alone also makes it ready.
  rmSync(join(agentDir, 'auth.json'));
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { local: {} } }));
  assert.equal(hasPiLocalConfig(bareEnv), true);

  // settings.json with defaultModel also makes it ready.
  rmSync(join(agentDir, 'models.json'));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultModel: 'ollama/qwen3' }));
  assert.equal(hasPiLocalConfig(bareEnv), true);
});

test('GET /api/settings includes detected external agents alongside wired runtimes', async (t) => {
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
    github: { run: async () => '[]', clone: async () => {} },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const settings = (await (
    await fetch(`${running.url}/api/settings`, { headers: { authorization: `Bearer ${token}` } })
  ).json()) as Settings;
  assert.deepEqual(
    settings.workers.runtimes.map((r) => r.name),
    ['agy', 'pi', 'codex', 'claude'],
  );
  assert.ok(Array.isArray(settings.workers.detected));
  assert.deepEqual(
    settings.workers.detected!.map((a) => a.name),
    ['opencode', 'gemini'],
  );
});

test('runPiTurn ignores stray agent_settled, message, tool, and usage events emitted before prompt', async (t) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const runtime = fakePiRuntime(join(dir, 'state'), {
    prePromptNoise: true,
    steps: [{ toolCallId: 'real-call', toolName: 'bash', input: { command: 'echo ok' } }],
    reply: 'Real pi reply.',
  });
  const deltas: string[] = [];
  const usages: number[] = [];
  const h = turnIn(ws, () => true);
  h.turn.onDelta = (d) => deltas.push(d.delta);
  h.turn.onUsage = (u) => usages.push(u.total ?? 0);

  const result = await runtime.run(h.turn);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.text, 'Real pi reply.');
  assert.ok(!deltas.includes('stray startup delta'));
  assert.ok(!h.steps.some((s) => s.id === 'startup-call'));
  assert.ok(h.steps.some((s) => s.id === 'real-call' && s.status === 'done'));
  assert.deepEqual(
    h.steps.filter((s) => s.kind === 'text').map((s) => s.detail),
    ['Real pi reply.'],
  );
  assert.deepEqual(usages, []);
});
