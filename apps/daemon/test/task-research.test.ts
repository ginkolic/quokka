import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Event, Task, TaskResearch } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { acpRuntime, type AcpRuntime, type TurnHooks } from '../src/tasks/acp-worker.ts';
import { codexRuntime } from '../src/tasks/codex-worker.ts';
import { piCliRuntime } from '../src/tasks/pi-cli-worker.ts';
import {
  extractObservedSourcesFromTool,
  inferSourceKind,
  mergeResearch,
  normalizeSourceRef,
  observeFilePath,
  observeMountFilePath,
  parseResearchJson,
  RESEARCH_FILE_MAX_BYTES,
  RESEARCH_MAX_CAVEAT,
  RESEARCH_MAX_FINDINGS,
  RESEARCH_MAX_PLAN,
  RESEARCH_MAX_SOURCES,
  RESEARCH_MAX_TEXT,
  ResearchTracker,
  readResearchFile,
  sanitizeSourceUrl,
} from '../src/tasks/research.ts';
import { workspaceDiff } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

const fakePiScript = fileURLToPath(new URL('./fixtures/fake-pi-cli.ts', import.meta.url));

for (const [key, value] of Object.entries({
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
})) {
  process.env[key] = value;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function makeGitRepo(tCtx: TestContext) {
  const base = tempDir(tCtx);
  const origin = join(base, 'origin.git');
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), '# demo repo\nhello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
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

test('string catalog exposes #111 research source kind and reading status labels', () => {
  assert.equal(t('task.research.sourceKind.doc'), '文档');
  assert.equal(t('task.research.sourceKind.readme'), 'README');
  assert.equal(t('task.research.sourceKind.web'), '网页');
  assert.equal(t('task.research.sourceKind.file'), '文件');
  assert.equal(t('task.research.sourceStatus.done'), '读完');
  assert.equal(t('task.research.sourceStatus.partial'), '读到一半');
});

test('normalizeSourceRef strips URL query/fragment and inferSourceKind follows spec rules', () => {
  assert.deepEqual(normalizeSourceRef('https://github.com/asg017/sqlite-vec?tab=readme#install'), {
    ref: 'github.com/asg017/sqlite-vec',
    isWeb: true,
  });
  assert.deepEqual(normalizeSourceRef('https://lancedb.github.io/?ref=hn#top'), {
    ref: 'lancedb.github.io',
    isWeb: true,
  });
  assert.deepEqual(normalizeSourceRef('docs.trychroma.com/?page=1#intro'), {
    ref: 'docs.trychroma.com',
    isWeb: true,
  });
  assert.deepEqual(normalizeSourceRef('./docs\\README.md'), {
    ref: 'docs/README.md',
    isWeb: false,
  });

  // README -> readme, local path -> file, otherwise -> web
  assert.equal(inferSourceKind('README.md', true), 'readme');
  assert.equal(
    inferSourceKind('github.com/asg017/sqlite-vec/blob/main/README.md', false),
    'readme',
  );
  assert.equal(inferSourceKind('src/tasks/research.ts', true), 'file');
  assert.equal(inferSourceKind('notes/summary.md', false), 'file');
  assert.equal(inferSourceKind('lancedb.github.io', false), 'web');
});

test('observeFilePath skips internal .quokka paths and extracts relative workspace paths', (tCtx) => {
  const ws = tempDir(tCtx);
  assert.equal(observeFilePath(ws, '.quokka/research.json'), undefined);
  assert.equal(observeFilePath(ws, join(ws, '.quokka', 'skills', 'a', 'SKILL.md')), undefined);
  assert.deepEqual(observeFilePath(ws, join(ws, 'README.md')), {
    ref: 'README.md',
    isLocal: true,
  });
  assert.deepEqual(observeFilePath(ws, './src/app.ts'), {
    ref: 'src/app.ts',
    isLocal: true,
  });

  // sanitizeSourceUrl enforces http(s) and rejects credentials & unsafe schemes.
  assert.equal(
    sanitizeSourceUrl('https://docs.trychroma.com/guide?v=1#top'),
    'https://docs.trychroma.com/guide?v=1#top',
  );
  assert.equal(sanitizeSourceUrl('javascript:alert(1)'), undefined);
  assert.equal(sanitizeSourceUrl('file:///etc/passwd'), undefined);
  assert.equal(sanitizeSourceUrl('https://tok:sec@example.com/a'), undefined);

  // observeMountFilePath accepts clean @mount/<alias>/... paths and rejects traversal / regular paths.
  assert.deepEqual(observeMountFilePath('@mount/docs/api/spec.md'), {
    ref: '@mount/docs/api/spec.md',
    isLocal: true,
  });
  assert.equal(observeMountFilePath('@mount/docs/../secret.txt'), undefined);
  assert.equal(observeMountFilePath('src/app.ts'), undefined);
});

test('parseResearchJson sanitizes untrusted input, enforces limits, and ignores invalid payloads', (tCtx) => {
  const debugLogs: string[] = [];
  const log = (msg: string) => debugLogs.push(msg);

  // Broken JSON
  assert.equal(parseResearchJson('{not-json', log), undefined);
  // Wrong version
  assert.equal(parseResearchJson(JSON.stringify({ version: 2, findings: ['x'] }), log), undefined);
  // Missing version
  assert.equal(parseResearchJson(JSON.stringify({ findings: ['x'] }), log), undefined);
  // Non-object root
  assert.equal(parseResearchJson('[]', log), undefined);
  // Over 64 KB limit
  const huge = JSON.stringify({ version: 1, findings: ['a'.repeat(RESEARCH_FILE_MAX_BYTES + 10)] });
  assert.equal(parseResearchJson(huge, log), undefined);
  assert.ok(debugLogs.length >= 5);

  // File size check on disk
  const ws = tempDir(tCtx);
  mkdirSync(join(ws, '.quokka'), { recursive: true });
  writeFileSync(join(ws, '.quokka', 'research.json'), huge, 'utf8');
  assert.equal(readResearchFile(ws, log).status, 'invalid');

  // Control characters, unknown fields, wrong field types, and over-limit arrays/strings
  const longText = '字'.repeat(RESEARCH_MAX_TEXT + 50);
  const longCaveat = '限'.repeat(RESEARCH_MAX_CAVEAT + 40);
  const parsed = parseResearchJson(
    JSON.stringify({
      version: 1,
      unknownRoot: 123,
      plan: [
        {
          text: `步骤1\u0000\u0007\n换行\t制表${longText}`,
          detail: `细节\x1b[31m${longText}`,
          status: 'done',
          extraField: true,
        },
        { text: '无效状态', status: 'bogus' },
        { text: 42, status: 'current' },
        ...Array.from({ length: 20 }, (_, i) => ({
          text: `plan-${i + 2}`,
          status: i === 0 ? 'current' : 'planned',
        })),
      ],
      findings: [
        `发现1\u0001\r\n${longText}`,
        12345,
        '',
        ...Array.from({ length: 15 }, (_, i) => `finding-${i + 2}`),
      ],
      caveat: `保留\u0000说明${longCaveat}`,
      sources: [
        {
          ref: 'https://github.com/asg017/sqlite-vec?tab=readme#install',
          kind: 'readme',
          note: `安装\u0000${longText}`,
          status: 'partial',
          extra: 'ignored',
        },
        {
          // Duplicate ref with query/fragment stripped should dedupe
          ref: 'github.com/asg017/sqlite-vec#other',
          kind: 'web',
          note: 'ignored-dup',
          status: 'done',
        },
        {
          // Bad kind & bad status should be omitted rather than crashing; spoofed mismatched URL must be dropped.
          ref: 'docs.trychroma.com',
          url: 'https://phishing.evil.example/steal',
          kind: 'invalid-kind',
          status: 'invalid-status',
          note: 999,
        },
        ...Array.from({ length: 40 }, (_, i) => ({
          ref: `https://example.com/p/${i}`,
          kind: 'web',
        })),
      ],
    }),
    log,
  );

  assert.ok(parsed);
  assert.equal(parsed.plan?.length, RESEARCH_MAX_PLAN);
  assert.equal(Array.from(parsed.plan![0]!.text).length, RESEARCH_MAX_TEXT);
  assert.ok(!/[\u0000-\u001F\u007F]/.test(parsed.plan![0]!.text));
  assert.equal(Array.from(parsed.plan![0]!.detail!).length, RESEARCH_MAX_TEXT);
  assert.equal('extraField' in parsed.plan![0]!, false);

  assert.equal(parsed.findings?.length, RESEARCH_MAX_FINDINGS);
  assert.equal(Array.from(parsed.findings![0]!).length, RESEARCH_MAX_TEXT);
  assert.ok(!/[\u0000-\u001F\u007F]/.test(parsed.findings![0]!));

  assert.equal(Array.from(parsed.caveat!).length, RESEARCH_MAX_CAVEAT);
  assert.ok(!/[\u0000-\u001F\u007F]/.test(parsed.caveat!));

  assert.equal(parsed.sources?.length, RESEARCH_MAX_SOURCES);
  assert.equal(parsed.sources![0]!.ref, 'github.com/asg017/sqlite-vec');
  assert.equal(parsed.sources![0]!.url, 'https://github.com/asg017/sqlite-vec?tab=readme#install');
  assert.equal(parsed.sources![0]!.kind, 'readme');
  assert.equal(parsed.sources![0]!.status, 'partial');
  assert.equal(Array.from(parsed.sources![0]!.note!).length, RESEARCH_MAX_TEXT);
  assert.equal(parsed.sources![1]!.ref, 'docs.trychroma.com');
  assert.equal(parsed.sources![1]!.url, undefined);
  assert.equal(parsed.sources![1]!.kind, undefined);
  assert.equal(parsed.sources![1]!.status, undefined);
  assert.equal(parsed.sources![1]!.note, undefined);

  // Wrong top-level field types do not throw
  const badTypes = parseResearchJson(
    JSON.stringify({
      version: 1,
      plan: 'not-an-array',
      findings: { bad: true },
      caveat: 42,
      sources: 'nope',
    }),
    log,
  );
  assert.deepEqual(badTypes, {});
});

test('mergeResearch prioritizes native plan, enriches observed sources from file, and omits empty data', () => {
  // Nothing -> undefined
  assert.equal(mergeResearch({ observedSources: [] }), undefined);

  const file = parseResearchJson(
    JSON.stringify({
      version: 1,
      plan: [{ text: '文件中的计划', status: 'planned' }],
      findings: ['LanceDB 嵌入在进程里'],
      caveat: '还没测性能，最后的建议以报告为准。',
      sources: [
        {
          ref: 'github.com/asg017/sqlite-vec',
          url: 'https://github.com/asg017/sqlite-vec?from=file',
          kind: 'readme',
          note: '安装',
          status: 'partial',
        },
        {
          ref: 'lancedb.github.io',
          kind: 'doc',
          note: '快速上手',
          status: 'done',
        },
      ],
    }),
  );

  // Native plan wins over file plan; observed sources come first and daemon-observed URL wins over file URL
  const merged = mergeResearch(
    {
      nativePlan: [
        { text: '原生步骤 1', status: 'done' },
        { text: '原生步骤 2', status: 'current' },
      ],
      observedSources: [
        { ref: '@mount/docs/README.md', isLocal: true },
        {
          ref: 'github.com/asg017/sqlite-vec',
          isLocal: false,
          url: 'https://github.com/asg017/sqlite-vec?tab=readme',
        },
        {
          ref: 'github.com/asg017/sqlite-vec',
          isLocal: false,
          url: 'https://github.com/asg017/sqlite-vec?dup=1',
        }, // duplicate
      ],
      file,
    },
    1700000000000,
  );

  assert.ok(merged);
  assert.deepEqual(merged.plan, [
    { text: '原生步骤 1', status: 'done' },
    { text: '原生步骤 2', status: 'current' },
  ]);
  assert.deepEqual(merged.findings, ['LanceDB 嵌入在进程里']);
  assert.equal(merged.caveat, '还没测性能，最后的建议以报告为准。');
  assert.deepEqual(merged.sources, [
    { ref: '@mount/docs/README.md', kind: 'readme' },
    {
      ref: 'github.com/asg017/sqlite-vec',
      url: 'https://github.com/asg017/sqlite-vec?tab=readme',
      kind: 'readme',
      note: '安装',
      status: 'partial',
    },
    {
      ref: 'lancedb.github.io',
      kind: 'doc',
      note: '快速上手',
      status: 'done',
    },
  ]);
  assert.equal(merged.updatedAt, new Date(1700000000000).toISOString());
});

test('ResearchTracker throttles file reads to once per 2s on step end and forces final read on turn end', (tCtx) => {
  const ws = tempDir(tCtx);
  mkdirSync(join(ws, '.quokka'), { recursive: true });
  const filePath = join(ws, '.quokka', 'research.json');

  let clock = 10_000;
  const changes: (TaskResearch | undefined)[] = [];
  const tracker = new ResearchTracker({
    workspacePath: ws,
    now: () => clock,
    onChange: (r) => changes.push(r),
  });

  // Missing file does not start throttle window
  tracker.checkFile();
  assert.equal(changes.length, 0);

  // First write picked up immediately even 100ms later
  clock += 100;
  writeFileSync(filePath, JSON.stringify({ version: 1, findings: ['第一条发现'] }), 'utf8');
  tracker.checkFile();
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0]?.findings, ['第一条发现']);

  // Second write within 2s is skipped on step end
  clock += 500;
  writeFileSync(
    filePath,
    JSON.stringify({ version: 1, findings: ['第一条发现', '第二条发现'] }),
    'utf8',
  );
  utimesSync(filePath, new Date(clock), new Date(clock));
  tracker.checkFile();
  assert.equal(changes.length, 1);

  // Forced check at turn end reads even inside the 2s window
  tracker.checkFile({ force: true });
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1]?.findings, ['第一条发现', '第二条发现']);

  // After 2s with unchanged mtime/size, no redundant emission
  clock += 2500;
  tracker.checkFile();
  assert.equal(changes.length, 2);
});

test('extractObservedSourcesFromTool captures web_fetch and mount reads while skipping ordinary workspace reads', (tCtx) => {
  const ws = tempDir(tCtx);
  assert.deepEqual(
    extractObservedSourcesFromTool(
      'web_fetch',
      { url: 'https://docs.trychroma.com/getting-started?utm=1#top' },
      ws,
    ),
    [
      {
        ref: 'docs.trychroma.com/getting-started',
        isLocal: false,
        url: 'https://docs.trychroma.com/getting-started?utm=1#top',
      },
    ],
  );
  // Ordinary workspace/repo file reads are skipped as execution noise.
  assert.deepEqual(extractObservedSourcesFromTool('read', { path: 'src/index.ts' }, ws), []);
  // Explicit read-only mount paths are observed without exposing host paths.
  assert.deepEqual(extractObservedSourcesFromTool('read', { path: '@mount/specs/api.md' }, ws), [
    { ref: '@mount/specs/api.md', isLocal: true },
  ]);
  assert.deepEqual(extractObservedSourcesFromTool('web_search', { query: 'vector db' }, ws), []);
});

test('task with no native plan, no observed reads, and no research file omits task.research', async (tCtx) => {
  const dir = tempDir(tCtx);
  const pi = fakePiRuntime(join(dir, 'pi-state'), {
    steps: [],
    reply: 'All done without research data.',
  });
  const running = await startDaemon({
    stateDir: join(dir, 'state'),
    runtimes: { pi },
  });
  tCtx.after(() => running.stop());

  const started = running.tasks.start({
    title: '简单任务',
    goal: '直接回复一句话',
    runtime: 'pi',
  });
  const settled = await running.tasks.settled(started.id);
  assert.equal(settled?.status, 'done');
  assert.equal(settled?.research, undefined);

  const apiToken = readFileSync(running.paths.apiToken, 'utf8').trim();
  const res = await fetch(`${running.url}/api/tasks/${started.id}`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Task;
  assert.equal('research' in body, false);
});

test('pi worker writing .quokka/research.json and reading sources pushes task.updated and persists across restart', async (tCtx) => {
  const dir = tempDir(tCtx);
  const stateDir = join(dir, 'state');

  const researchPayload = {
    version: 1,
    plan: [
      { text: '定下三个候选', detail: 'sqlite-vec、LanceDB、Chroma', status: 'done' },
      { text: '正在读 sqlite-vec 的文档', status: 'current' },
      { text: '写对比报告', status: 'planned' },
    ],
    findings: [
      'LanceDB 嵌入在进程里，不用另起服务。',
      'Chroma 上手最快，但持久化默认需要服务进程。',
    ],
    caveat: '还没测性能，最后的建议以报告为准。',
    sources: [
      {
        ref: 'github.com/asg017/sqlite-vec',
        kind: 'readme',
        note: '安装',
        status: 'partial',
      },
      {
        ref: 'lancedb.github.io',
        kind: 'doc',
        note: '快速上手',
        status: 'done',
      },
    ],
  };

  const pi = fakePiRuntime(join(dir, 'pi-state'), {
    steps: [
      {
        toolName: 'write',
        input: { path: 'README.md', content: '# notes\n' },
      },
      {
        toolName: 'read',
        input: { path: 'README.md' },
      },
      {
        toolName: 'web_fetch',
        input: { url: 'https://github.com/asg017/sqlite-vec?tab=readme#install' },
      },
      {
        // Duplicate URL with different query/fragment should dedupe
        toolName: 'web_fetch',
        input: { url: 'https://github.com/asg017/sqlite-vec?ref=2#usage' },
      },
      {
        toolName: 'write',
        input: {
          path: '.quokka/research.json',
          content: JSON.stringify(researchPayload, null, 2),
        },
      },
      {
        // Reading .quokka/research.json itself must NOT show up as a source
        toolName: 'read',
        input: { path: '.quokka/research.json' },
      },
    ],
    reply: '已完成初步调研。',
  });

  const running = await startDaemon({
    stateDir,
    runtimes: { pi },
  });

  const events: Event[] = [];
  const unsubscribe = running.ledger.events.subscribe((ev) => events.push(ev));

  const seenCards = new Set<string>();
  const autoApprove = setInterval(() => {
    for (const card of running.gate.list()) {
      if (!seenCards.has(card.id)) {
        seenCards.add(card.id);
        running.gate.decide(card.id, 'once');
      }
    }
  }, 20);
  tCtx.after(() => clearInterval(autoApprove));

  const started = running.tasks.start({
    title: '调研三种本地向量数据库',
    goal: '比较 sqlite-vec、LanceDB 和 Chroma',
    runtime: 'pi',
  });
  const settled = await running.tasks.settled(started.id);
  clearInterval(autoApprove);
  unsubscribe();

  assert.equal(settled?.status, 'waiting');
  assert.equal(settled?.closure?.stage, 'pending-next');
  assert.ok(settled?.research);
  assert.equal(settled.research.plan?.length, 3);
  assert.equal(settled.research.plan?.[0]?.detail, 'sqlite-vec、LanceDB、Chroma');
  assert.deepEqual(settled.research.findings, researchPayload.findings);
  assert.equal(settled.research.caveat, researchPayload.caveat);
  // Ordinary workspace read (README.md) is skipped; observed web_fetch comes first with URL, followed by file-only sources
  assert.deepEqual(settled.research.sources, [
    {
      ref: 'github.com/asg017/sqlite-vec',
      url: 'https://github.com/asg017/sqlite-vec?tab=readme#install',
      kind: 'readme',
      note: '安装',
      status: 'partial',
    },
    {
      ref: 'lancedb.github.io',
      kind: 'doc',
      note: '快速上手',
      status: 'done',
    },
  ]);

  // Verify `task.updated` event with research was pushed while the task ran
  const researchUpdates = events.filter(
    (ev) =>
      ev.data.type === 'task.updated' &&
      ev.data.task.id === started.id &&
      ev.data.task.research?.findings?.length === 2,
  );
  assert.ok(
    researchUpdates.length >= 1,
    'expected task.updated event after pi wrote research.json',
  );

  // Verify GET /api/tasks and GET /api/tasks/:id expose task.research
  const apiToken = readFileSync(running.paths.apiToken, 'utf8').trim();
  const detailRes = await fetch(`${running.url}/api/tasks/${started.id}`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(detailRes.status, 200);
  assert.deepEqual(((await detailRes.json()) as Task).research, settled.research);

  const listRes = await fetch(`${running.url}/api/tasks`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()) as Task[];
  assert.deepEqual(listed.find((item) => item.id === started.id)?.research, settled.research);

  const ledgerPath = running.paths.ledger;
  await running.stop();

  // Reopen ledger and verify persistence
  const reopened = Ledger.open(ledgerPath);
  tCtx.after(() => reopened.close());
  const loaded = reopened.tasks.get(started.id);
  assert.deepEqual(loaded?.research, settled.research);
  assert.ok(
    reopened.db.prepare('SELECT task_id FROM task_research WHERE task_id = ?').get(started.id),
    'expected research data to be stored in task_research table',
  );
  assert.deepEqual(
    reopened.db.prepare("SELECT key FROM setting WHERE key LIKE 'task.research.%'").all(),
    [],
    'expected no task.research.* rows in setting table',
  );
});

test('ACP worker native plan overrides file plan, pushes immediately, and merges observed tool sources', async (tCtx) => {
  const dir = tempDir(tCtx);
  const fakeAcp = acpRuntime(
    { name: 'agy', command: 'agy', args: [] },
    async (_cfg: AcpRuntime, opts: { cwd: string; prompt: string; hooks: TurnHooks }) => {
      assert.ok(
        opts.prompt.includes('.quokka/research.json'),
        'task prompt should explain .quokka/research.json convention',
      );
      // Write file with a competing plan + findings + source metadata
      mkdirSync(join(opts.cwd, '.quokka'), { recursive: true });
      writeFileSync(
        join(opts.cwd, '.quokka', 'research.json'),
        JSON.stringify({
          version: 1,
          plan: [{ text: '文件里的备用计划（应被原生计划覆盖）', status: 'planned' }],
          findings: ['sqlite-vec 体积很小'],
          caveat: '尚未完成基准测试',
          sources: [
            {
              ref: 'github.com/asg017/sqlite-vec',
              kind: 'readme',
              note: '安装方式',
              status: 'done',
            },
            {
              ref: 'docs.trychroma.com',
              kind: 'doc',
              note: '部署说明',
            },
          ],
        }),
        'utf8',
      );

      // Emit native ACP plan update
      opts.hooks.update({
        sessionUpdate: 'plan',
        entries: [
          { content: '调研候选清单', priority: 'high', status: 'completed' },
          { content: '阅读 sqlite-vec 文档', priority: 'high', status: 'in_progress' },
          { content: '汇总建议', priority: 'medium', status: 'pending' },
        ],
      });

      // Emit ACP fetch tool call (URL with query & fragment) + read tool call
      opts.hooks.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'acp-fetch-1',
        title: 'web_fetch',
        kind: 'fetch',
        status: 'in_progress',
        rawInput: { url: 'https://github.com/asg017/sqlite-vec?tab=readme#install' },
      });
      opts.hooks.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'acp-fetch-1',
        status: 'completed',
      });

      opts.hooks.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'acp-read-1',
        title: 'notes.md',
        kind: 'read',
        status: 'in_progress',
        locations: [{ path: join(opts.cwd, 'notes.md') }],
      });
      opts.hooks.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'acp-read-1',
        status: 'completed',
      });

      return { stopReason: 'end_turn', text: 'ACP research finished.' };
    },
  );

  const running = await startDaemon({
    stateDir: join(dir, 'state'),
    runtimes: { agy: fakeAcp },
  });
  tCtx.after(() => running.stop());

  const events: Event[] = [];
  const unsubscribe = running.ledger.events.subscribe((ev) => events.push(ev));

  const started = running.tasks.start({
    title: 'ACP 调研',
    goal: '用 ACP 调研向量库',
    runtime: 'agy',
  });
  const settled = await running.tasks.settled(started.id);
  unsubscribe();

  assert.equal(settled?.status, 'done');
  assert.ok(settled?.research);
  // Native ACP plan wins over file plan
  assert.deepEqual(settled.research.plan, [
    { text: '调研候选清单', status: 'done' },
    { text: '阅读 sqlite-vec 文档', status: 'current' },
    { text: '汇总建议', status: 'planned' },
  ]);
  assert.deepEqual(settled.research.findings, ['sqlite-vec 体积很小']);
  assert.equal(settled.research.caveat, '尚未完成基准测试');
  // Observed fetch comes first (with full URL, deduped & enriched), ordinary local read notes.md is skipped, then file-only docs.trychroma.com
  assert.deepEqual(settled.research.sources, [
    {
      ref: 'github.com/asg017/sqlite-vec',
      url: 'https://github.com/asg017/sqlite-vec?tab=readme#install',
      kind: 'readme',
      note: '安装方式',
      status: 'done',
    },
    { ref: 'docs.trychroma.com', kind: 'doc', note: '部署说明' },
  ]);

  // Native plan update was pushed as task.updated before task finished
  const planEvents = events.filter(
    (ev) =>
      ev.data.type === 'task.updated' &&
      ev.data.task.id === started.id &&
      ev.data.task.status === 'running' &&
      ev.data.task.research?.plan?.[0]?.text === '调研候选清单',
  );
  assert.ok(planEvents.length >= 1, 'expected immediate task.updated on native ACP plan');
});

test('Codex worker turn/plan/updated and tool events populate plan and observed sources', async (tCtx) => {
  const dir = tempDir(tCtx);
  const mockCodexPath = join(dir, 'mock-codex-research.mjs');
  writeFileSync(
    mockCodexPath,
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let cwd = process.cwd();

function handle(msg) {
  const { id, method, params = {} } = msg;
  if (method === 'initialized' || id === undefined) return;
  if (method === 'initialize') return emit({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex/1.0' } });
  if (method === 'thread/start') {
    if (params.cwd) cwd = params.cwd;
    return emit({ jsonrpc: '2.0', id, result: { thread: { id: 'thr_r1' }, model: 'gpt-6', reasoningEffort: 'medium' } });
  }
  if (method === 'turn/start') {
    if (params.cwd) cwd = params.cwd;
    emit({ jsonrpc: '2.0', id, result: { turn: { id: 'turn_r1' } } });
    emit({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_r1', turn: { id: 'turn_r1' } } });

    // Write .quokka/research.json with a fallback plan, findings, and source metadata
    mkdirSync(join(cwd, '.quokka'), { recursive: true });
    writeFileSync(
      join(cwd, '.quokka', 'research.json'),
      JSON.stringify({
        version: 1,
        plan: [{ text: '文件里的计划不应覆盖 Codex 原生计划', status: 'planned' }],
        findings: ['Codex 观察到的发现'],
        sources: [
          { ref: 'lancedb.github.io/lancedb', kind: 'doc', note: 'Node SDK', status: 'done' }
        ]
      }),
      'utf8',
    );

    // Emit Codex native turn/plan/updated
    emit({
      jsonrpc: '2.0',
      method: 'turn/plan/updated',
      params: {
        threadId: 'thr_r1',
        turnId: 'turn_r1',
        plan: [
          { step: '检索文档', status: 'completed' },
          { step: '分析源码', status: 'inProgress' },
          { step: '输出结论', status: 'pending' }
        ]
      }
    });

    // Emit MCP web_fetch, webSearch openPage, and commandExecution read action
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        item: {
          id: 'mcp-1',
          type: 'mcpToolCall',
          server: 'quokka',
          tool: 'web_fetch',
          arguments: { url: 'https://lancedb.github.io/lancedb/?ref=1#sdk' },
          status: 'completed'
        }
      }
    });
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        item: {
          id: 'ws-1',
          type: 'webSearch',
          query: 'sqlite-vec',
          action: { type: 'openPage', url: 'https://alexgarcia.xyz/sqlite-vec/#intro' },
          status: 'completed'
        }
      }
    });
    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        item: {
          id: 'cmd-1',
          type: 'commandExecution',
          command: 'cat README.md',
          commandActions: [{ type: 'read', path: join(cwd, 'README.md') }],
          status: 'completed',
          aggregatedOutput: '# demo'
        }
      }
    });

    emit({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'msg-1', type: 'agentMessage', text: 'Codex research complete.' } }
    });
    emit({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr_r1', turn: { id: 'turn_r1', status: 'completed' } }
    });
  }
}

const decoder = new StringDecoder('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  for (;;) {
    const idx = buf.indexOf('\\n');
    if (idx < 0) break;
    const line = buf.slice(0, idx).replace(/\\r$/, '');
    buf = buf.slice(idx + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
`,
    'utf8',
  );

  const codex = codexRuntime({
    name: 'codex',
    command: process.execPath,
    args: [mockCodexPath],
    available: () => true,
  });

  const running = await startDaemon({
    stateDir: join(dir, 'state'),
    runtimes: { codex },
  });
  tCtx.after(() => running.stop());

  const events: Event[] = [];
  const unsubscribe = running.ledger.events.subscribe((ev) => events.push(ev));

  const started = running.tasks.start({
    title: 'Codex 调研',
    goal: '用 Codex 调研向量数据库',
    runtime: 'codex',
  });
  const settled = await running.tasks.settled(started.id);
  unsubscribe();

  assert.equal(settled?.status, 'done');
  assert.ok(settled?.research);
  assert.deepEqual(settled.research.plan, [
    { text: '检索文档', status: 'done' },
    { text: '分析源码', status: 'current' },
    { text: '输出结论', status: 'planned' },
  ]);
  assert.deepEqual(settled.research.findings, ['Codex 观察到的发现']);
  assert.deepEqual(settled.research.sources, [
    {
      ref: 'lancedb.github.io/lancedb',
      url: 'https://lancedb.github.io/lancedb/?ref=1#sdk',
      kind: 'doc',
      note: 'Node SDK',
      status: 'done',
    },
    {
      ref: 'alexgarcia.xyz/sqlite-vec',
      url: 'https://alexgarcia.xyz/sqlite-vec/#intro',
      kind: 'web',
    },
  ]);

  const planPushes = events.filter(
    (ev) =>
      ev.data.type === 'task.updated' &&
      ev.data.task.id === started.id &&
      ev.data.task.status === 'running' &&
      ev.data.task.research?.plan?.[1]?.status === 'current',
  );
  assert.ok(planPushes.length >= 1, 'expected immediate task.updated on Codex turn/plan/updated');
});

test('malformed .quokka/research.json never crashes or fails a task', async (tCtx) => {
  const dir = tempDir(tCtx);
  const pi = fakePiRuntime(join(dir, 'pi-state'), {
    steps: [
      {
        toolName: 'write',
        input: { path: '.quokka/research.json', content: '{broken json!!!' },
      },
    ],
    reply: 'Finished despite corrupt research.json',
  });

  const running = await startDaemon({
    stateDir: join(dir, 'state'),
    runtimes: { pi },
  });
  tCtx.after(() => running.stop());

  const started = running.tasks.start({
    title: '坏文件容错测试',
    goal: '写一个格式坏掉的 research.json',
    runtime: 'pi',
  });
  const settled = await running.tasks.settled(started.id);

  assert.equal(settled?.status, 'done');
  assert.equal(settled?.research, undefined);
});

test('.quokka/research.json is excluded from git diff, commits, and pushes on repository tasks', async (tCtx) => {
  const dir = tempDir(tCtx);
  const { origin, repo } = makeGitRepo(tCtx);

  const pi = fakePiRuntime(join(dir, 'pi-state'), {
    steps: [
      {
        toolName: 'read',
        input: { path: 'README.md' },
      },
      {
        toolName: 'write',
        input: {
          path: '.quokka/research.json',
          content: JSON.stringify({
            version: 1,
            plan: [{ text: '修改文档', status: 'done' }],
            findings: ['README 可以补充示例'],
          }),
        },
      },
      {
        toolName: 'write',
        input: { path: 'notes.txt', content: 'real change\n' },
      },
      {
        toolName: 'bash',
        input: { command: 'git commit -m "add notes"' },
      },
    ],
    reply: 'Committed notes.txt without .quokka/.',
  });

  const running = await startDaemon({
    stateDir: join(dir, 'state'),
    runtimes: { pi },
  });
  tCtx.after(() => running.stop());

  // Approve bash commit and git push cards automatically as they appear
  const seenCards = new Set<string>();
  const autoApprove = setInterval(() => {
    for (const card of running.gate.list()) {
      if (!seenCards.has(card.id)) {
        seenCards.add(card.id);
        running.gate.decide(card.id, 'once');
      }
    }
  }, 25);
  tCtx.after(() => clearInterval(autoApprove));

  const started = running.tasks.start({
    title: '仓库任务也能带 research 且不进提交',
    goal: '读 README，记下发现，提交 notes.txt',
    repository: repo,
    runtime: 'pi',
  });
  const pending = await running.tasks.settled(started.id);
  assert.equal(pending?.status, 'waiting');
  assert.equal(pending?.closure?.stage, 'pending-next');
  await running.tasks.push(started.id);
  const settled = await running.tasks.settled(started.id);
  clearInterval(autoApprove);

  assert.equal(settled?.pushState, 'pushed');
  assert.ok(settled?.status === 'done' || settled?.closure?.stage === 'pending-next');
  assert.ok(settled?.research);
  assert.deepEqual(settled.research.findings, ['README 可以补充示例']);
  // Ordinary repository file reads (README.md) are intentionally excluded from research sources.
  assert.equal(settled.research.sources, undefined);

  // Verify `.quokka/` does not appear in git status, workspaceDiff, commit tree, or pushed branch
  assert.ok(settled.workspace && settled.baseCommit && settled.branch);
  const statusOut = git(settled.workspace, 'status', '--porcelain');
  assert.equal(
    statusOut.includes('.quokka'),
    false,
    `unexpected .quokka in git status: ${statusOut}`,
  );

  const diff = await workspaceDiff(settled.workspace, settled.baseCommit);
  assert.equal(
    diff.stat.includes('.quokka'),
    false,
    `unexpected .quokka in diff.stat: ${diff.stat}`,
  );
  assert.equal(diff.patch.includes('.quokka'), false, `unexpected .quokka in diff.patch`);
  assert.ok(diff.stat.includes('notes.txt'));

  const pushedFiles = git(origin, 'ls-tree', '-r', '--name-only', `refs/heads/${settled.branch}`);
  assert.equal(
    pushedFiles.includes('.quokka'),
    false,
    `unexpected .quokka in pushed branch tree: ${pushedFiles}`,
  );
  assert.ok(pushedFiles.includes('notes.txt'));
});

test('TaskStore reads and writes task_research directly and cascades deletion when a task is deleted', (tCtx) => {
  const path = join(tempDir(tCtx), 'task-research-store.sqlite');
  const ledger = Ledger.open(path);
  tCtx.after(() => ledger.close());

  const task = ledger.tasks.create(
    { title: '存储测试', goal: '验证 task_research 表', runtime: 'pi', repository: '' },
    1_700_000_000_000,
  );

  const research1: TaskResearch = {
    plan: [{ text: '收集资料', status: 'current' }],
    findings: ['第一条结论'],
    sources: [{ ref: 'docs.trychroma.com', kind: 'doc', status: 'partial' }],
    updatedAt: '2026-04-10T08:00:00.000Z',
  };
  ledger.tasks.setResearch(
    task.id,
    research1,
    [{ ref: 'docs.trychroma.com', isLocal: false }],
    true,
    1_700_000_010_000,
  );

  // Stored in task_research, never in setting.
  const row1 = ledger.db
    .prepare('SELECT task_id, data, updated_at FROM task_research WHERE task_id = ?')
    .get(task.id) as { task_id: string; data: string; updated_at: string } | undefined;
  assert.ok(row1);
  assert.equal(row1.task_id, task.id);
  assert.equal(row1.updated_at, '2026-04-10T08:00:00.000Z');
  assert.deepEqual(
    ledger.db.prepare("SELECT key FROM setting WHERE key LIKE 'task.research.%'").all(),
    [],
  );
  assert.deepEqual(ledger.tasks.get(task.id)?.research, research1);
  assert.deepEqual(ledger.tasks.list().find((item) => item.id === task.id)?.research, research1);
  assert.deepEqual(ledger.tasks.storedResearch(task.id), {
    v: 1,
    research: research1,
    observed: [{ ref: 'docs.trychroma.com', isLocal: false }],
    hasNativePlan: true,
  });

  // Upsert updates existing row in task_research.
  const research2: TaskResearch = {
    plan: [{ text: '收集资料', status: 'done' }],
    findings: ['第一条结论', '第二条结论'],
    updatedAt: '2026-04-10T09:00:00.000Z',
  };
  ledger.tasks.setResearch(task.id, research2, [], false, 1_700_000_020_000);
  const row2 = ledger.db
    .prepare('SELECT updated_at FROM task_research WHERE task_id = ?')
    .get(task.id) as { updated_at: string } | undefined;
  assert.equal(row2?.updated_at, '2026-04-10T09:00:00.000Z');
  assert.deepEqual(ledger.tasks.get(task.id)?.research, research2);

  // Passing undefined clears the row from task_research.
  ledger.tasks.setResearch(task.id, undefined, [], false, 1_700_000_030_000);
  assert.equal(
    ledger.db.prepare('SELECT task_id FROM task_research WHERE task_id = ?').get(task.id),
    undefined,
  );
  assert.equal(ledger.tasks.get(task.id)?.research, undefined);

  // Re-insert and verify ON DELETE CASCADE removes task_research when the task row is deleted.
  ledger.tasks.setResearch(task.id, research2, [], false, 1_700_000_040_000);
  assert.ok(ledger.db.prepare('SELECT task_id FROM task_research WHERE task_id = ?').get(task.id));
  ledger.db.prepare('DELETE FROM task WHERE id = ?').run(task.id);
  assert.equal(
    ledger.db.prepare('SELECT task_id FROM task_research WHERE task_id = ?').get(task.id),
    undefined,
  );
  assert.equal(ledger.tasks.storedResearch(task.id), undefined);
});
