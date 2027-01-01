import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { parseCliArgs } from '../src/cli.ts';
import { startDaemon } from '../src/daemon.ts';
import {
  computeLlmPrefixHashes,
  loadTraceConfig,
  localDateStamp,
  pruneTraces,
  readTraceConfigFromToml,
  sanitizeTraceValue,
  TraceRecorder,
} from '../src/platform/trace.ts';
import {
  analyzePromptCache,
  buildSpanTree,
  exportTraceBundle,
  findTraceSpans,
  formatCacheReport,
  formatTraceList,
  formatTraceTree,
  loadSpanPayload,
  loadWireFrames,
  parseSinceDuration,
  readTraceSpans,
  summarizeTraces,
} from '../src/platform/trace-reader.ts';
import { tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const runCli = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args]);

describe('local interaction traces', { concurrency: true }, () => {
  test('config.toml [trace] parsing and environment overrides', (t) => {
    const dir = tempDir(t);
    const configPath = join(dir, 'config.toml');
    writeFileSync(
      configPath,
      [
        '# top comment',
        '[other]',
        'level = "off"',
        '',
        '[trace]',
        'level = "payload" # inline comment',
        'spans_keep_days = 14',
        'payloads_keep_days = 5',
        'max_mb = 500',
      ].join('\n'),
    );

    const parsedToml = readTraceConfigFromToml(readFileSync(configPath, 'utf8'));
    assert.equal(parsedToml.level, 'payload');
    assert.equal(parsedToml.spansKeepDays, 14);
    assert.equal(parsedToml.payloadsKeepDays, 5);
    assert.equal(parsedToml.maxBytes, 500 * 1024 * 1024);

    // File values apply when env is empty.
    const fromFile = loadTraceConfig(configPath, {});
    assert.equal(fromFile.level, 'payload');
    assert.equal(fromFile.spansKeepDays, 14);
    assert.equal(fromFile.payloadsKeepDays, 5);
    assert.equal(fromFile.maxBytes, 500 * 1024 * 1024);

    // Env vars override config.toml.
    const fromEnv = loadTraceConfig(configPath, {
      QUOKKA_TRACE: 'wire',
      QUOKKA_TRACE_DAYS: '3',
      QUOKKA_TRACE_PAYLOAD_DAYS: '2',
      QUOKKA_TRACE_MAX_MB: '64',
    });
    assert.equal(fromEnv.level, 'wire');
    assert.equal(fromEnv.spansKeepDays, 3);
    assert.equal(fromEnv.payloadsKeepDays, 2);
    assert.equal(fromEnv.maxBytes, 64 * 1024 * 1024);

    // Missing file falls back to safe default `meta`.
    const defaults = loadTraceConfig(join(dir, 'missing.toml'), {});
    assert.equal(defaults.level, 'meta');
    assert.equal(defaults.spansKeepDays, 7);
    assert.equal(defaults.payloadsKeepDays, 3);
  });

  test('redaction strips secrets, sensitive keys, and base64 image pixels', () => {
    const cleaned = sanitizeTraceValue({
      authorization: 'Bearer super-secret-value',
      apiKey: 'sk-1234567890abcdef',
      nested: {
        token: 'qkd_abcdef123456',
        note: 'Header Authorization: Bearer abc123 and key sk-abcdef12345678',
      },
      imageBlock: {
        type: 'image',
        mimeType: 'image/png',
        data: 'A'.repeat(200),
      },
    }) as Record<string, unknown>;

    assert.equal(cleaned['authorization'], '[REDACTED]');
    assert.equal(cleaned['apiKey'], '[REDACTED]');
    const nested = cleaned['nested'] as Record<string, unknown>;
    assert.equal(nested['token'], '[REDACTED]');
    assert.doesNotMatch(String(nested['note']), /abc123|sk-abcdef12345678/);
    const img = cleaned['imageBlock'] as Record<string, unknown>;
    assert.match(String(img['data']), /^\[image: image\/png, 200 base64 chars\]$/);
  });

  test('tiered recording (off / meta / payload / wire) and wire delta coalescing', async (t) => {
    const dir = tempDir(t);

    // Level `off` writes nothing at all.
    const offDir = join(dir, 'off');
    const offRec = new TraceRecorder({
      tracesDir: offDir,
      config: { level: 'off', spansKeepDays: 7, payloadsKeepDays: 3, maxBytes: 10_000_000 },
    });
    await offRec.withSpan({ kind: 'assistant.turn', name: 'main' }, (s) => {
      s.end({ payload: { prompt: 'hello' } });
    });
    assert.equal(existsSync(offDir), false);

    // Level `meta` writes span JSONL without payload or wire files.
    const metaDir = join(dir, 'meta');
    const metaRec = new TraceRecorder({
      tracesDir: metaDir,
      config: { level: 'meta', spansKeepDays: 7, payloadsKeepDays: 3, maxBytes: 10_000_000 },
    });
    const metaSpan = metaRec.startSpan({ kind: 'assistant.llm', name: 'main#1' });
    metaSpan.end({ payload: { systemPrompt: 'secret-free prompt' } });
    assert.equal(metaRec.openWireLog('tsk_1', 1, 'claude'), undefined);
    const metaSpans = readTraceSpans(metaDir);
    assert.equal(metaSpans.length, 1);
    assert.equal(metaSpans[0]!.payloadRef, undefined);
    assert.equal(existsSync(join(metaDir, 'payloads')), false);

    // Level `wire` writes spans, payloads (0o600), and coalesced wire frames.
    const wireDir = join(dir, 'wire');
    const wireRec = new TraceRecorder({
      tracesDir: wireDir,
      config: { level: 'wire', spansKeepDays: 7, payloadsKeepDays: 3, maxBytes: 10_000_000 },
    });
    const wireLog = wireRec.openWireLog('tsk_wire', 1, 'claude');
    assert.ok(wireLog);
    wireLog.record({ dir: 'out', type: 'user', data: { prompt: 'hi', apiKey: 'sk-1234567890' } });
    wireLog.record({
      dir: 'in',
      type: 'stream_event:text_delta',
      data: {},
      deltaKey: '0:text',
      deltaText: 'Hel',
    });
    wireLog.record({
      dir: 'in',
      type: 'stream_event:text_delta',
      data: {},
      deltaKey: '0:text',
      deltaText: 'lo ',
    });
    wireLog.record({
      dir: 'in',
      type: 'stream_event:text_delta',
      data: {},
      deltaKey: '0:text',
      deltaText: 'world',
    });
    wireLog.record({ dir: 'in', type: 'result', data: { ok: true } });
    wireLog.close();

    const wSpan = wireRec.startSpan({
      kind: 'worker.turn',
      name: 'claude',
      refs: { taskId: 'tsk_wire', turnNum: 1 },
    });
    wSpan.setWireRef(wireLog.relPath);
    wSpan.end({ payload: { prompt: 'run tests', token: 'qkd_secret123456' } });

    const wireSpans = readTraceSpans(wireDir);
    assert.equal(wireSpans.length, 1);
    assert.ok(wireSpans[0]!.payloadRef);
    assert.equal(wireSpans[0]!.wireRef, wireLog.relPath);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(wireDir, wireSpans[0]!.payloadRef!)).mode & 0o777, 0o600);
      assert.equal(statSync(join(wireDir, wireLog.relPath)).mode & 0o777, 0o600);
    }

    const loadedPayload = loadSpanPayload(wireDir, wireSpans[0]!.payloadRef!) as Record<
      string,
      unknown
    >;
    assert.equal(loadedPayload['token'], '[REDACTED]');

    const frames = loadWireFrames(wireDir, wireLog.relPath);
    assert.equal(frames.length, 3, 'adjacent text deltas coalesce into a single frame');
    assert.equal((frames[0]!.data as Record<string, unknown>)['apiKey'], '[REDACTED]');
    assert.equal(frames[1]!.data, 'Hello world');
    assert.equal(frames[1]!.coalesced, 3);
    assert.equal(frames[2]!.type, 'result');
  });

  test('pruneTraces removes expired files and enforces maxBytes cap keeping today spans', (t) => {
    const dir = tempDir(t);
    const tracesDir = join(dir, 'traces');
    mkdirSync(join(tracesDir, 'payloads'), { recursive: true });
    mkdirSync(join(tracesDir, 'wire'), { recursive: true });

    const now = new Date(2027, 0, 15, 12, 0, 0).getTime();
    const oldMs = now - 10 * 24 * 60 * 60_000;
    const midMs = now - 2 * 24 * 60 * 60_000;
    const todayName = `spans-${localDateStamp(now)}.jsonl`;
    const oldSpanName = `spans-${localDateStamp(oldMs)}.jsonl`;

    writeFileSync(join(tracesDir, todayName), '{"v":1}\n');
    writeFileSync(join(tracesDir, oldSpanName), '{"v":1}\n');
    utimesSync(join(tracesDir, oldSpanName), oldMs / 1000, oldMs / 1000);

    // Expired payload (10 days old) + large recent wire file (2 MB) to trigger maxBytes eviction.
    const oldPayload = join(tracesDir, 'payloads', 'sp_old.json');
    writeFileSync(oldPayload, '{}');
    utimesSync(oldPayload, oldMs / 1000, oldMs / 1000);

    const bigWire = join(tracesDir, 'wire', 'big.jsonl');
    writeFileSync(bigWire, 'x'.repeat(1_500_000));
    utimesSync(bigWire, midMs / 1000, midMs / 1000);

    const recentPayload = join(tracesDir, 'payloads', 'sp_recent.json');
    writeFileSync(recentPayload, 'y'.repeat(1_000));
    utimesSync(recentPayload, now / 1000, now / 1000);

    const result = pruneTraces(tracesDir, {
      spansKeepDays: 7,
      payloadsKeepDays: 3,
      maxBytes: 1024 * 1024, // 1 MB cap
      now,
    });

    assert.ok(result.removedFiles >= 3);
    assert.equal(existsSync(join(tracesDir, oldSpanName)), false);
    assert.equal(existsSync(oldPayload), false);
    assert.equal(existsSync(bigWire), false, 'oversized wire file evicted under maxBytes');
    assert.equal(existsSync(join(tracesDir, todayName)), true, 'today spans preserved');
    assert.equal(existsSync(recentPayload), true, 'small recent payload kept under cap');
  });

  test('analyzePromptCache attributes cold, hit, tools, system, and fold changes', (t) => {
    const dir = tempDir(t);
    const rec = new TraceRecorder({
      tracesDir: dir,
      config: { level: 'meta', spansKeepDays: 7, payloadsKeepDays: 3, maxBytes: 10_000_000 },
    });

    const baseTime = 1_767_280_000_000;
    const h1 = computeLlmPrefixHashes(
      'sys-v1',
      [{ name: 'read' }],
      [{ role: 'user', content: 'hi' }],
    );
    const h2 = computeLlmPrefixHashes(
      'sys-v1',
      [{ name: 'read' }],
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'yo' },
        { role: 'user', content: 'next' },
      ],
    );
    const h3 = computeLlmPrefixHashes(
      'sys-v1',
      [{ name: 'read' }, { name: 'extra_tool' }],
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'yo' },
        { role: 'user', content: 'next' },
      ],
    );
    const h4 = computeLlmPrefixHashes(
      'sys-v2',
      [{ name: 'read' }, { name: 'extra_tool' }],
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'yo' },
        { role: 'user', content: 'next' },
      ],
    );

    const recordTurn = (
      offset: number,
      hashes: ReturnType<typeof computeLlmPrefixHashes>,
      usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
      foldAdvanced = false,
    ) => {
      const turn = rec.startSpan({
        kind: 'assistant.turn',
        name: 'main',
        startAt: baseTime + offset,
      });
      rec.recordInstant({
        kind: 'assistant.context',
        name: 'main',
        traceId: turn.traceId,
        parentSpanId: turn.spanId,
        startAt: baseTime + offset + 1,
        meta: { foldAdvanced, windowAdvanced: false },
      });
      rec.recordInstant({
        kind: 'assistant.llm',
        name: 'main#1',
        traceId: turn.traceId,
        parentSpanId: turn.spanId,
        startAt: baseTime + offset + 5,
        durationMs: 250,
        usage: { ...usage, total: usage.input + usage.cacheRead + usage.cacheWrite + usage.output },
        meta: { scope: 'main', model: 'test-model', ttftMs: 42, ...hashes },
      });
      turn.end({ endAt: baseTime + offset + 300 });
    };

    recordTurn(0, h1, { input: 2000, cacheRead: 0, cacheWrite: 2000, output: 100 });
    recordTurn(1000, h2, { input: 200, cacheRead: 2000, cacheWrite: 0, output: 100 });
    recordTurn(2000, h3, { input: 2300, cacheRead: 0, cacheWrite: 2300, output: 100 });
    recordTurn(3000, h4, { input: 2400, cacheRead: 0, cacheWrite: 2400, output: 100 }, true);

    const spans = readTraceSpans(dir);
    const rows = analyzePromptCache(spans);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0]!.changed, ['cold']);
    assert.deepEqual(rows[1]!.changed, []);
    assert.ok(rows[1]!.cacheHitRatio! > 0.9);
    assert.deepEqual(rows[2]!.changed, ['tools']);
    assert.deepEqual(rows[3]!.changed, ['system', 'fold']);
    assert.match(formatCacheReport(rows), /system,fold/);
  });

  test('end-to-end Router -> Approval Judge -> Worker -> MCP Gateway -> Closure Judge trace & CLI', async (t) => {
    const base = tempDir(t);
    const stateDir = join(base, 'state');

    const mainFaux = fauxProvider({ provider: 'faux-main' });
    const mainModels = createModels();
    mainModels.setProvider(mainFaux.provider);
    const mainRuntime: AssistantRuntime = {
      label: 'pi · faux-main',
      thinking: 'off',
      models: mainModels,
      model: mainFaux.getModel(),
      apiKey: 'sk-main-secret-key-1234',
    };

    const fastFaux = fauxProvider({ provider: 'faux-fast' });
    const fastModels = createModels();
    fastModels.setProvider(fastFaux.provider);
    const fastRuntime: AssistantRuntime = {
      label: 'pi · faux-fast',
      thinking: 'off',
      models: fastModels,
      model: fastFaux.getModel(),
      apiKey: 'sk-fast-secret-key-1234',
    };

    // Script:
    // 1. Main assistant calls `start_task` (standalone task)
    // 2. Approval Judge (on fastRuntime) returns fits=true
    // 3. Main assistant replies after `start_task` returns
    // 4. Closure Judge (on fastRuntime) returns settled
    mainFaux.setResponses([
      fauxAssistantMessage([
        fauxToolCall('start_task', {
          title: '检查示例任务',
          goal: '帮我统计并核对一次示例结果',
        }),
      ]),
      fauxAssistantMessage(fauxText('已经启动任务并交由执行器处理。')),
    ]);
    fastFaux.setResponses([
      fauxAssistantMessage(fauxText('{"fits": true, "reason": "用户明确要求启动该任务"}')),
      fauxAssistantMessage(fauxText('{"verdict": "settled"}')),
    ]);

    const daemon = await startDaemon({
      stateDir,
      createBrief: false,
      trace: 'wire',
      assistantRuntime: async () => mainRuntime,
      fastRuntime: async () => fastRuntime,
      runtimes: {
        mock: {
          name: 'mock',
          async run(turn) {
            turn.onSessionState?.('fresh');
            turn.onSessionId?.('sess_mock_1');
            turn.onRuntimeMeta?.({ model: 'mock-coder-1' });
            turn.onWireFrame?.({
              dir: 'out',
              type: 'prompt',
              data: { text: turn.prompt.slice(0, 60) },
            });
            turn.onWireFrame?.({
              dir: 'in',
              type: 'delta',
              data: {},
              deltaKey: 'text',
              deltaText: 'Part1 ',
            });
            turn.onWireFrame?.({
              dir: 'in',
              type: 'delta',
              data: {},
              deltaKey: 'text',
              deltaText: 'Part2',
            });
            turn.onDelta?.({ itemId: 'm1', kind: 'text', delta: 'Part1 Part2' });
            turn.step({
              id: 's1',
              kind: 'tool',
              category: 'read',
              title: 'Read files',
              status: 'done',
            });
            // Exercise loopback MCP Gateway inside worker turn.
            if (turn.mcpGateway) {
              const res = await fetch(turn.mcpGateway.url, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${turn.mcpGateway.token}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/call',
                  params: { name: 'quokka_list_skills', arguments: {} },
                }),
              });
              assert.equal(res.status, 200);
            }
            turn.onUsage?.({ input: 500, output: 120, cacheRead: 100 });
            return { stopReason: 'end_turn', text: '统计已完成，共 3 条记录。' };
          },
        },
      },
      defaultRuntime: 'mock',
      skills: { externalDirs: [] },
    });
    t.after(() => daemon.stop());

    // Switch approval mode to Auto so the Approval Judge runs.
    daemon.gate.setMode('auto');

    await daemon.assistant.send('帮我开一个任务检查示例数据');
    for (let i = 0; i < 400 && daemon.assistant.view().replying; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(daemon.assistant.view().replying, false);

    // Wait for the started worker task + closure judge to settle.
    const list = daemon.ledger.tasks.list();
    assert.equal(list.length, 1);
    const task = list[0]!;
    await daemon.tasks.settled(task.id);
    // Allow inbox event `task_ended` to settle briefly.
    await new Promise((r) => setTimeout(r, 150));

    const spans = readTraceSpans(daemon.paths.traces);
    const kinds = new Set(spans.map((s) => s.kind));
    for (const expected of [
      'assistant.turn',
      'assistant.context',
      'assistant.llm',
      'assistant.tool',
      'gate.decision',
      'judge.approval',
      'task.lifecycle',
      'task.prepare',
      'worker.turn',
      'mcp.gateway',
      'judge.closure',
    ] as const) {
      assert.ok(
        kinds.has(expected),
        `expected span kind ${expected}, got ${[...kinds].join(', ')}`,
      );
    }

    // Verify full cross-layer trace correlation under a single traceId!
    const found = findTraceSpans(daemon.paths.traces, task.id);
    assert.equal(
      found.traceIds.length,
      1,
      'Router, Gate, Judge, Worker, MCP, Closure share 1 traceId',
    );
    const traceId = found.traceIds[0]!;
    const byKind = (k: string) => found.spans.filter((s) => s.kind === k);

    const turnSpan = byKind('assistant.turn')[0]!;
    const llmSpans = byKind('assistant.llm');
    const gateSpan = byKind('gate.decision').find((s) => s.name === 'assistant.start_task')!;
    const judgeSpan = byKind('judge.approval')[0]!;
    const lifecycleSpan = byKind('task.lifecycle')[0]!;
    const workerSpan = byKind('worker.turn')[0]!;
    const mcpSpan = byKind('mcp.gateway')[0]!;
    const closureSpan = byKind('judge.closure')[0]!;

    assert.equal(turnSpan.traceId, traceId);
    assert.equal(llmSpans.length, 2);
    assert.ok(typeof llmSpans[0]!.meta?.['systemHash'] === 'string');
    assert.ok(typeof llmSpans[0]!.meta?.['toolsHash'] === 'string');
    assert.ok(typeof llmSpans[0]!.meta?.['prefixHash'] === 'string');
    assert.ok(llmSpans[0]!.payloadRef);

    // Causal parent links: judge.approval -> gate.decision; mcp.gateway -> worker.turn -> task.lifecycle
    assert.equal(judgeSpan.parentSpanId, gateSpan.spanId);
    assert.equal(judgeSpan.meta?.['fits'], true);
    assert.ok(judgeSpan.payloadRef);
    const judgePayload = loadSpanPayload(daemon.paths.traces, judgeSpan.payloadRef!) as Record<
      string,
      unknown
    >;
    assert.match(String(judgePayload['userPrompt']), /assistant\.start_task/);

    assert.equal(workerSpan.parentSpanId, lifecycleSpan.spanId);
    assert.equal(workerSpan.meta?.['model'], 'mock-coder-1');
    assert.equal(workerSpan.meta?.['sessionState'], 'fresh');
    assert.ok(workerSpan.payloadRef);
    assert.ok(workerSpan.wireRef);
    const workerFrames = loadWireFrames(daemon.paths.traces, workerSpan.wireRef!);
    assert.equal(workerFrames.length, 2, 'prompt + coalesced delta');
    assert.equal(workerFrames[1]!.data, 'Part1 Part2');
    assert.equal(workerFrames[1]!.coalesced, 2);

    assert.equal(mcpSpan.parentSpanId, workerSpan.spanId);
    assert.equal(mcpSpan.name, 'quokka_list_skills');
    assert.equal(closureSpan.parentSpanId, lifecycleSpan.spanId);
    assert.equal(closureSpan.meta?.['verdict'], 'settled');

    // Tree and summaries format cleanly.
    const summaries = summarizeTraces(spans);
    assert.ok(summaries.length >= 1);
    assert.match(formatTraceList(summaries), new RegExp(traceId));
    assert.ok(buildSpanTree(found.spans).length >= 1);
    const renderedTree = formatTraceTree(daemon.paths.traces, found.spans, {
      showPayload: true,
      showWire: true,
    });
    assert.match(renderedTree, /\[judge\.approval\]/);
    assert.match(renderedTree, /\[mcp\.gateway\]/);
    assert.match(renderedTree, /Part1 Part2/);

    // Verify real CLI commands against the state directory.
    const listOut = (await runCli('trace', 'list', '--state', stateDir, '--since', '1h')).stdout;
    assert.match(listOut, new RegExp(traceId));

    const showOut = (
      await runCli('trace', 'show', task.id, '--state', stateDir, '--payload', '--wire')
    ).stdout;
    assert.match(showOut, /\[worker\.turn\] mock/);
    assert.match(showOut, /quokka_list_skills/);

    const cacheOut = (await runCli('trace', 'cache', '--state', stateDir)).stdout;
    assert.match(cacheOut, /HIT%/);
    assert.match(cacheOut, /cold/);

    const exportFile = join(base, 'exported-trace.json');
    const expOut = (await runCli('trace', 'export', task.id, '-o', exportFile, '--state', stateDir))
      .stdout;
    assert.match(expOut, /已导出/);
    const bundle = JSON.parse(readFileSync(exportFile, 'utf8')) as ReturnType<
      typeof exportTraceBundle
    >;
    assert.ok(bundle);
    assert.equal(bundle.traceIds[0], traceId);
    assert.ok(Object.keys(bundle.payloads).length >= 3);
    assert.ok(Object.keys(bundle.wire).length >= 1);
  });

  test('parseCliArgs validates quokka trace subcommands and flags', () => {
    assert.equal(parseSinceDuration('30m'), 30 * 60_000);
    assert.equal(parseSinceDuration('24h'), 24 * 60 * 60_000);
    assert.equal(parseSinceDuration('7d'), 7 * 24 * 60 * 60_000);
    assert.equal(parseSinceDuration('bad'), undefined);

    assert.equal(parseCliArgs(['trace']).traceAction, 'list');
    assert.equal(
      parseCliArgs(['trace', 'list', '--since', '24h', '--failed', '--limit', '10']).traceLimit,
      10,
    );
    assert.equal(
      parseCliArgs(['trace', 'show', 'tr_abc', '--payload', '--wire']).traceTarget,
      'tr_abc',
    );
    assert.equal(parseCliArgs(['trace', 'cache', '--scope', 'main', '--json']).traceScope, 'main');
    const exp = parseCliArgs(['trace', 'export', 'tsk_1', '-o', '/tmp/t.json', '--meta-only']);
    assert.equal(exp.traceAction, 'export');
    assert.equal(exp.traceMetaOnly, true);

    for (const bad of [
      ['trace', 'show'],
      ['trace', 'export', 'tsk_1'],
      ['trace', 'list', '--payload'],
      ['trace', 'cache', '--task', 'tsk_1'],
      ['trace', 'unknown'],
      ['stop', '--since', '1h'],
    ]) {
      assert.throws(() => parseCliArgs(bad), /用法：quokka/, bad.join(' '));
    }
    assert.throws(() => parseCliArgs(['trace', 'list', '--limit', '0']), /limit/);
  });
});
