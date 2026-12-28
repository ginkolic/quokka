import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
  type Message,
  type ToolResultMessage,
} from '@earendil-works/pi-ai';
import {
  buildAssistantContext,
  createTransformContext,
  estimateTextTokens,
  FOLD_WATERMARK_KEY,
  IDLE_FOLD_MS,
  WINDOW_START_KEY,
} from '../src/assistant/context.ts';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { MAX_MCP_TEXT_CHARS, mcpPlugin } from '../src/mcp/plugin.ts';
import { Ledger, ledgerSnapshot } from '../src/platform/ledger.ts';
import { stageBriefReferences } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

function openLedger(t: TestContext): Ledger {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  return ledger;
}

function makeModel(contextWindow = 100_000) {
  const faux = fauxProvider({ provider: 'faux' });
  return { ...faux.getModel(), contextWindow };
}

function appendTurn(
  ledger: Ledger,
  userText: string,
  assistantText: string,
  options: {
    at: number;
    toolCall?: { id: string; name: string; resultText: string };
    contextScope?: 'main' | 'routine';
  },
): { userId: number; toolResultId?: number; assistantId: number } {
  const scope = options.contextScope ?? 'main';
  const userMsg = ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: userText, timestamp: options.at },
      text: userText,
      contextScope: scope,
    },
    options.at,
  );
  let toolResultId: number | undefined;
  if (options.toolCall) {
    ledger.chat.append(
      {
        role: 'assistant',
        body: fauxAssistantMessage(
          [fauxToolCall(options.toolCall.name, {}, { id: options.toolCall.id })],
          { stopReason: 'toolUse' },
        ),
        text: '',
        contextScope: scope,
      },
      options.at + 1,
    );
    const tr = ledger.chat.append(
      {
        role: 'toolResult',
        body: {
          role: 'toolResult',
          toolCallId: options.toolCall.id,
          toolName: options.toolCall.name,
          content: [{ type: 'text', text: options.toolCall.resultText }],
          isError: false,
          timestamp: options.at + 2,
        } satisfies ToolResultMessage,
        text: '',
        contextScope: scope,
      },
      options.at + 2,
    );
    toolResultId = tr.id;
  }
  const reply = ledger.chat.append(
    {
      role: 'assistant',
      body: fauxAssistantMessage([fauxText(assistantText)]),
      text: assistantText,
      contextScope: scope,
    },
    options.at + 3,
  );
  return {
    userId: userMsg.id,
    ...(toolResultId !== undefined ? { toolResultId } : {}),
    assistantId: reply.id,
  };
}

test('buildAssistantContext keeps prefix stable during hot bursts, then batch-folds old tool outputs on idle TTL', (t) => {
  const ledger = openLedger(t);
  const model = makeModel(128_000);
  const t0 = 1_700_000_000_000;
  const bigWebPayload = 'Detailed documentation paragraph. '.repeat(200);

  const turn1 = appendTurn(ledger, '看看需要我处理的事项', '目前有一条待办。', {
    at: t0,
    toolCall: { id: 'tc1', name: 'list_needs_you', resultText: '{"items":[{"id":"github:1"}]}' },
  });
  const turn2 = appendTurn(ledger, '帮我读下这个网页', '这是文档摘要。', {
    at: t0 + 10_000,
    toolCall: { id: 'tc2', name: 'web_fetch', resultText: bigWebPayload },
  });
  appendTurn(ledger, '好的，记住了', '收到。', { at: t0 + 20_000 });
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: '下一步做什么', timestamp: t0 + 30_000 },
      text: '下一步做什么',
    },
    t0 + 30_000,
  );

  // Within hot burst (< 6 min idle, under 75% budget): no folding yet, watermark stays 0.
  const formatTime = (atMs: number) => new Date(atMs).toISOString().slice(0, 16);
  const hot1 = buildAssistantContext({
    ledger,
    model,
    formatTime,
    nowMs: t0 + 30_000,
  });
  assert.equal(hot1.foldWatermarkId, 0);
  assert.ok(JSON.stringify(hot1.messages).includes('Detailed documentation paragraph.'));
  // Every user message carries its own immutable [Now: ...] timestamp derived from row.at.
  const tailMsg = hot1.messages.at(-1) as Extract<Message, { role: 'user' }>;
  assert.match(String(tailMsg.content), new RegExp(`\\[Now: ${formatTime(t0 + 30_000)}\\]`));
  const userMsgs = hot1.messages.filter(
    (m) => m.role === 'user' && !String(m.content).startsWith('[notice]'),
  );
  assert.ok(userMsgs.length >= 4);
  for (const m of userMsgs)
    assert.match(String(m.content), /\[Now: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}\]/);

  // Adding a new user turn within the hot burst keeps the entire earlier prefix byte-identical
  // (including the previous user turn and its tool results) for provider Prompt Caching.
  ledger.chat.append(
    {
      role: 'assistant',
      body: fauxAssistantMessage([fauxText('继续推进。')]),
      text: '继续推进。',
    },
    t0 + 35_000,
  );
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: '再确认一下细节', timestamp: t0 + 40_000 },
      text: '再确认一下细节',
    },
    t0 + 40_000,
  );
  const hot2 = buildAssistantContext({
    ledger,
    model,
    formatTime,
    nowMs: t0 + 40_000,
  });
  assert.equal(
    JSON.stringify(hot2.messages.slice(0, hot1.messages.length)),
    JSON.stringify(hot1.messages),
    'earlier turns stay byte-identical across hot-burst messages for Prompt Caching',
  );

  // After idle > IDLE_FOLD_MS: batch-fold older tool results while keeping the latest 2 turns verbatim.
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: '我回来了', timestamp: t0 + IDLE_FOLD_MS + 60_000 },
      text: '我回来了',
    },
    t0 + IDLE_FOLD_MS + 60_000,
  );
  const afterIdle = buildAssistantContext({
    ledger,
    model,
    formatTime,
    nowMs: t0 + IDLE_FOLD_MS + 60_000,
  });
  assert.ok(afterIdle.foldWatermarkId > 0);
  assert.equal(ledger.setting(FOLD_WATERMARK_KEY), String(afterIdle.foldWatermarkId));
  const serialized = JSON.stringify(afterIdle.messages);
  assert.match(serialized, new RegExp(`stale snapshot #${turn1.toolResultId}`));
  assert.match(serialized, new RegExp(`tool output #${turn2.toolResultId} \\(web_fetch`));
  assert.equal(serialized.includes('Detailed documentation paragraph.'), false);
  // Original raw toolResult in SQLite is preserved untouched for lossless recall.
  const rawStored = ledger.chat.getStored(turn2.toolResultId!)!;
  assert.ok(JSON.stringify(rawStored.body).includes('Detailed documentation paragraph.'));
});

test('buildAssistantContext trims in chunks by token budget without splitting toolCall/toolResult pairs', (t) => {
  const ledger = openLedger(t);
  const model = makeModel(128_000);
  const t0 = 1_700_000_000_000;
  // Create 8 turns with ~800 tokens each (~6400 tokens total).
  for (let i = 0; i < 8; i++) {
    appendTurn(
      ledger,
      `第 ${i + 1} 轮讨论：${'详细需求背景说明。'.repeat(60)}`,
      `第 ${i + 1} 轮回复：${'处理方案确认。'.repeat(60)}`,
      {
        at: t0 + i * 1000,
        toolCall: { id: `call-${i}`, name: 'list_tasks', resultText: '[]' },
      },
    );
  }
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: '最新一轮问题', timestamp: t0 + 9000 },
      text: '最新一轮问题',
    },
    t0 + 9000,
  );

  const built = buildAssistantContext({
    ledger,
    model,
    nowLabel: '2026-11-29T09:00+08:00',
    nowMs: t0 + 9000,
    maxTokens: 4_000,
  });
  assert.ok(built.windowStartId > 0);
  assert.equal(ledger.setting(WINDOW_START_KEY), String(built.windowStartId));
  assert.ok(built.estimatedTokens <= 4_000);
  assert.equal(
    built.messages[0]!.role,
    'user',
    'trimmed window always starts on a whole user turn',
  );
  assert.match(JSON.stringify(built.messages.at(-1)), /最新一轮问题/);

  // Every toolResult in the trimmed context must match a preceding toolCall.
  const callIds = new Set<string>();
  for (const m of built.messages) {
    if (m.role === 'assistant') {
      for (const b of m.content) if (b.type === 'toolCall') callIds.add(b.id);
    } else if (m.role === 'toolResult') {
      assert.ok(callIds.has(m.toolCallId), `orphan toolResult ${m.toolCallId}`);
    }
  }
});

test('createTransformContext folds earlier large toolResults during a multi-tool burst', async () => {
  const transform = createTransformContext(4_000);
  const big = 'Large web page text block. '.repeat(400);
  const messages: Message[] = [
    { role: 'user', content: '研究这几个链接', timestamp: 1 },
    fauxAssistantMessage([fauxToolCall('web_fetch', {}, { id: 'c1' })], { stopReason: 'toolUse' }),
    {
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'web_fetch',
      content: [{ type: 'text', text: big }],
      isError: false,
      timestamp: 2,
    },
    fauxAssistantMessage([fauxToolCall('web_fetch', {}, { id: 'c2' })], { stopReason: 'toolUse' }),
    {
      role: 'toolResult',
      toolCallId: 'c2',
      toolName: 'web_fetch',
      content: [{ type: 'text', text: big }],
      isError: false,
      timestamp: 3,
    },
    fauxAssistantMessage([fauxToolCall('web_fetch', {}, { id: 'c3' })], { stopReason: 'toolUse' }),
    {
      role: 'toolResult',
      toolCallId: 'c3',
      toolName: 'web_fetch',
      content: [{ type: 'text', text: 'keep-2' }],
      isError: false,
      timestamp: 4,
    },
    fauxAssistantMessage([fauxToolCall('web_fetch', {}, { id: 'c4' })], { stopReason: 'toolUse' }),
    {
      role: 'toolResult',
      toolCallId: 'c4',
      toolName: 'web_fetch',
      content: [{ type: 'text', text: 'keep-1' }],
      isError: false,
      timestamp: 5,
    },
  ];
  const out = await transform(messages);
  assert.match(JSON.stringify(out[2]), /omitted/);
  assert.match(JSON.stringify(out[4]), /omitted/);
  assert.match(JSON.stringify(out[6]), /keep-2/);
  assert.match(JSON.stringify(out[8]), /keep-1/);
  assert.ok(estimateTextTokens('中文测试 hello') > 0);
});

test('FTS5 HistorySearch finds Chinese, English, repo names, and 1-2 char short terms across chat and tasks, and survives VACUUM INTO backup', (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'ledger.sqlite');
  const ledger = Ledger.open(dbPath);
  t.after(() => ledger.close());

  ledger.chat.append({
    role: 'user',
    body: { role: 'user', content: '昨天关于飞书审批卡片的方案定了吗', timestamp: 1000 },
    text: '昨天关于飞书审批卡片的方案定了吗',
  });
  const task = ledger.tasks.create({
    title: '修复认证模块的 OAuth 回调',
    goal: 'Fix OAuth 2.1 PKCE callback timeout in owner/quokka',
    runtime: 'agy',
    repository: '/tmp/repo',
    repoName: 'owner/quokka',
  });
  ledger.tasks.startTurn(task.id, '优先保证 Windows 下的路径兼容');
  ledger.tasks.finishTurn(task.id, 1, '已修复 PKCE 回调超时并补齐测试。');
  ledger.tasks.update(task.id, { status: 'done', summary: '已修复 PKCE 回调超时。' });

  // Chinese >= 3 chars via FTS5 trigram
  const zhHits = ledger.history.search('审批卡片');
  assert.equal(zhHits.length, 1);
  assert.equal(zhHits[0]!.kind, 'chat');

  // 2-char short query fallback ("飞书", "CI")
  const shortHits = ledger.history.search('飞书');
  assert.equal(shortHits.length, 1);
  assert.equal(shortHits[0]!.kind, 'chat');

  // Cross-task search hitting both task and turn
  const taskHits = ledger.history.search('PKCE', { scope: 'tasks' });
  assert.ok(taskHits.some((h) => h.kind === 'task' && h.id === task.id));
  assert.ok(taskHits.some((h) => h.kind === 'turn' && h.refId === task.id));

  // Non-volatile toolResult is indexed in FTS5 and searchable (PRODUCT 3.4), while around() isolates context_scope.
  const trRow = ledger.chat.append({
    role: 'toolResult',
    body: {
      role: 'toolResult',
      toolCallId: 'tc-web',
      toolName: 'web_fetch',
      content: [
        { type: 'text', text: 'RFC 9700 OAuth 2.0 Security Best Current Practice details' },
      ],
      isError: false,
      timestamp: 2000,
    },
    text: '',
  });
  const toolHits = ledger.history.search('RFC 9700');
  assert.equal(toolHits.length, 1);
  assert.equal(toolHits[0]!.id, String(trRow.id));

  const mainMsg = ledger.chat.append({
    role: 'user',
    body: { role: 'user', content: '主对话消息 A', timestamp: 3000 },
    text: '主对话消息 A',
    contextScope: 'main',
  });
  ledger.chat.append({
    role: 'assistant',
    body: fauxAssistantMessage([fauxText('夜间定时巡检内部输出')]),
    text: '夜间定时巡检内部输出',
    contextScope: 'routine',
  });
  ledger.chat.append({
    role: 'assistant',
    body: fauxAssistantMessage([fauxText('主对话回复 B')]),
    text: '主对话回复 B',
    contextScope: 'main',
  });
  const aroundMain = ledger.chat.around(mainMsg.id, 1, 2);
  assert.equal(
    aroundMain.some((r) => r.text.includes('夜间定时巡检内部输出')),
    false,
    'around() must not leak routine-scope messages into main history drill-down',
  );
  assert.ok(aroundMain.some((r) => r.text === '主对话回复 B'));

  // Consistent snapshot backup (VACUUM INTO) works cleanly with FTS5 tables present
  const snap = ledgerSnapshot(dbPath);
  assert.ok(snap && snap.byteLength > 0);
});

test('buildAssistantContext advances windowStartId in a chunk when hitting MAX_FETCH_ROWS even under token budget', (t) => {
  const ledger = openLedger(t);
  const model = makeModel(200_000);
  const t0 = 1_700_000_000_000;
  // 140 turns * 3 rows = 420 rows (> MAX_FETCH_ROWS = 400), but short text (~5k tokens << 64k budget).
  for (let i = 0; i < 140; i++) {
    appendTurn(ledger, `短问题 ${i + 1}`, `短回答 ${i + 1}`, {
      at: t0 + i * 1000,
      toolCall: { id: `c-${i}`, name: 'list_tasks', resultText: '[]' },
    });
  }
  const built1 = buildAssistantContext({
    ledger,
    model,
    nowMs: t0 + 200_000,
  });
  assert.ok(
    built1.windowStartId > 1,
    'hitting 400-row fetch cap advances windowStartId in a chunk for epoch summarization',
  );
  assert.equal(ledger.setting(WINDOW_START_KEY), String(built1.windowStartId));

  // Subsequent turn does not slide windowStartId again while under 400 rows from windowStartId.
  appendTurn(ledger, '下一轮短问题', '下一轮短回答', { at: t0 + 201_000 });
  const built2 = buildAssistantContext({
    ledger,
    model,
    nowMs: t0 + 201_000,
  });
  assert.equal(
    built2.windowStartId,
    built1.windowStartId,
    'windowStartId remains prefix-stable on subsequent turns after chunk advance',
  );
});

test('MCP read-only tool output is capped at MAX_MCP_TEXT_CHARS', async () => {
  const huge = 'X'.repeat(MAX_MCP_TEXT_CHARS + 5_000);
  const plugin = mcpPlugin(
    {
      id: 'demo',
      name: 'Demo',
      summary: 'demo',
      official: true,
      services: ['https://demo.example'],
      effects: ['read-only'],
      server: { transport: 'http', url: 'https://demo.example/mcp', auth: 'none' },
    },
    {
      fetch: async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (req.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                serverInfo: { name: 'demo', version: '1' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (req.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                tools: [
                  {
                    name: 'get_page',
                    description: 'Read a page',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (req.method === 'tools/call') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: { content: [{ type: 'text', text: huge }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('', { status: 202 });
      },
    },
  );
  const active = plugin.activate({
    manifest: plugin.manifest,
    config: () => undefined,
    storage: { get: () => undefined, set: () => {} },
    binding: { bound: () => undefined, claim: () => false },
    conversation: {
      send: async () => {
        throw new Error('unused');
      },
      subscribe: () => () => {},
    },
    items: {
      reconcile: () => {},
      get: () => undefined,
      act: () => {
        throw new Error('unused');
      },
    },
    approvals: {
      get: () => undefined,
      decide: () => {
        throw new Error('unused');
      },
    },
    appLink: () => undefined,
    redact: (s) => s,
    warn: () => {},
    run: async () => '',
    startRepoTask: () => {
      throw new Error('unused');
    },
  });
  active.sources?.[0]?.start();
  for (let i = 0; i < 100 && (active.tools?.length ?? 0) === 0; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(active.tools?.length, 1);
  const planned = await active.tools![0]!.plan({});
  assert.ok('read' in planned);
  const out = String(await planned.read());
  assert.ok(out.length < huge.length);
  assert.match(out, /\[truncated: showing 16000 of 21000 chars\]/);
  await active.sources?.[0]?.stop();
});

test('end-to-end: routine check is isolated from main context, systemPrompt stays static, history tools recall past data, and finished tasks emit a lightweight notice', async (t) => {
  const base = tempDir(t);
  const faux = fauxProvider({ provider: 'faux' });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime: AssistantRuntime = {
    label: 'pi · faux',
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'k',
  };
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(base, 'state'),
    assistantRuntime: async () => runtime,
    pluginsOn: [],
    runTurn: async () => ({
      stopReason: 'end_turn',
      text: '已完成调研报告，核心结论是采用 SQLite FTS5。',
    }),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const say = (text: string) =>
    fetch(`${running.url}/api/assistant/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  const idle = async () => {
    for (let i = 0; i < 400 && running.assistant.view().replying; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(running.assistant.view().replying, false);
  };
  const script = (...steps: FauxResponseStep[]) => faux.setResponses(steps);
  const getSystem = (messages: readonly Message[]) => {
    const sys = messages.find((m) => m.role === 'system');
    return typeof sys?.content === 'string'
      ? sys.content
      : Array.isArray(sys?.content)
        ? sys.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
        : '';
  };

  // Turn 1: user chats normally; verify systemPrompt has no dynamic timestamp and tail has [Now: ...].
  const systems: string[] = [];
  let turn1Tail = '';
  script((ctx) => {
    systems.push(getSystem(ctx.messages));
    turn1Tail = JSON.stringify(ctx.messages.at(-1));
    return fauxAssistantMessage([fauxText('好的，我记下了火星代号。')]);
  });
  await say('我们的秘密项目代号叫火星一号');
  await idle();
  assert.ok(systems[0] && systems[0].length > 50);
  assert.doesNotMatch(systems[0]!, /^Now:/m);
  assert.doesNotMatch(systems[0]!, /\d{4}-\d{2}-\d{2}/);
  assert.match(turn1Tail, /\[Now: \d{4}-\d{2}-\d{2}/);
  assert.ok(
    running.assistant.view().messages.some((m) => m.text === '好的，我记下了火星代号。'),
    'turn 1 reply succeeded',
  );

  // Run an isolated check routine: it must NOT see "火星一号", and its messages must NOT enter main context.
  const routine = running.ledger.routines.create({
    title: '每小时巡检',
    kind: 'check',
    schedule: { type: 'every', minutes: 60 },
    text: '检查状态',
  });
  let routineContext = '';
  script((ctx) => {
    routineContext = JSON.stringify(ctx.messages);
    return fauxAssistantMessage([fauxText('巡检结果：一切正常。')]);
  });
  const routineOutcome = await running.assistant.runRoutine(routine);
  assert.equal(routineOutcome !== 'busy' && routineOutcome.status, 'done');
  assert.equal(
    routineContext.includes('火星一号'),
    false,
    'routine check runs in isolated context',
  );

  // Start a standalone task and let it finish: verify lightweight task completion notice appears.
  const started = running.tasks.start({
    title: '调研上下文方案',
    goal: '调研 FTS5 方案',
    runtime: 'agy',
  });
  await running.tasks.settled(started.id);
  const completionNotice = running.assistant
    .view()
    .messages.find((m) => m.role === 'notice' && m.taskIds?.includes(started.id));
  assert.ok(completionNotice, 'finished task emits a lightweight notice');
  assert.match(completionNotice.text, /任务「调研上下文方案」已完成/);
  assert.match(completionNotice.text, /SQLite FTS5/);

  // Turn 2: verify systemPrompt is byte-identical to Turn 1, routine text did NOT leak into main context,
  // and search_history + read_history work end-to-end.
  let turn2Messages = '';
  let searchResultSeen = '';
  let readResultSeen = '';
  script(
    (ctx) => {
      systems.push(getSystem(ctx.messages));
      turn2Messages = JSON.stringify(ctx.messages);
      return fauxAssistantMessage([fauxToolCall('search_history', { query: '火星一号' })], {
        stopReason: 'toolUse',
      });
    },
    (ctx) => {
      searchResultSeen = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage(
        [fauxToolCall('read_history', { kind: 'task', id: started.id })],
        { stopReason: 'toolUse' },
      );
    },
    (ctx) => {
      readResultSeen = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage([fauxText('查到了火星一号和调研报告。')]);
    },
  );
  await say('帮我查一下之前提过的项目和调研');
  await idle();
  assert.equal(
    systems[1],
    systems[0],
    'systemPrompt stays byte-identical across turns for prompt caching',
  );
  assert.equal(
    turn2Messages.includes('巡检结果：一切正常'),
    false,
    'routine check does not pollute main context',
  );
  assert.match(searchResultSeen, /火星一号/);
  assert.match(readResultSeen, /已完成调研报告/);
  assert.ok(
    running.assistant.view().messages.some((m) => m.text === '查到了火星一号和调研报告。'),
    'turn 2 reply succeeded',
  );
});

test('buildAssistantContext keeps historical task notice byte-identical as task progresses while attaching live state to the final user turn', (t) => {
  const ledger = openLedger(t);
  const model = makeModel(100_000);
  const t0 = 1_700_000_000_000;

  const task = ledger.tasks.create(
    {
      title: '构建并验证',
      goal: '运行测试',
      runtime: 'pi',
      repository: '',
    },
    t0,
  );
  ledger.tasks.update(task.id, { status: 'running', currentStep: '步骤 1：安装依赖' }, t0 + 100);

  appendTurn(ledger, '帮我跑一下测试', '好的，已启动任务。', { at: t0 + 200 });
  ledger.chat.append(
    {
      role: 'notice',
      body: { text: '已启动任务「构建并验证」', timestamp: t0 + 300 },
      text: '已启动任务「构建并验证」',
      taskIds: [task.id],
    },
    t0 + 300,
  );
  ledger.chat.append(
    {
      role: 'user',
      body: { role: 'user', content: '顺便看下进度', timestamp: t0 + 400 },
      text: '顺便看下进度',
    },
    t0 + 400,
  );

  const snap1 = buildAssistantContext({ ledger, model, nowMs: t0 + 500 });
  const notice1 = snap1.messages.find(
    (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[notice] '),
  );
  const tail1 = snap1.messages.at(-1)!;
  assert.equal(notice1?.content, '[notice] 已启动任务「构建并验证」');
  assert.match(String(tail1.content), /<task-result[^>]+status="running"/);
  assert.match(String(tail1.content), /步骤 1：安装依赖/);

  // Task progresses and finishes; another turn arrives. The earlier notice row MUST stay byte-identical.
  ledger.tasks.update(
    task.id,
    { status: 'done', currentStep: '', summary: '全部 42 个测试通过' },
    t0 + 1_000,
  );
  const snap2 = buildAssistantContext({ ledger, model, nowMs: t0 + 1_100 });
  const notice2 = snap2.messages.find(
    (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[notice] '),
  );
  const tail2 = snap2.messages.at(-1)!;
  assert.equal(
    notice2?.content,
    notice1?.content,
    'historical notice must remain byte-identical across task progress updates for KV cache hits',
  );
  assert.match(String(tail2.content), /<task-result[^>]+status="done"/);
  assert.match(String(tail2.content), /全部 42 个测试通过/);
});

test('stageBriefReferences preserves newest tail with truncateFrom=start and clamps CJK UTF-8 bytes cleanly', async (t) => {
  const wsPath = tempDir(t);
  const oldPrefix = `EARLY_CONTEXT ${'旧历史消息内容。'.repeat(500)}`;
  const newestTail = '\nUSER_TRIGGERING_TURN: 请把刚才最新的报错修复并补上单测！';
  const bigTranscript = `${oldPrefix}${newestTail}`;
  // Over 512 KB in UTF-8 bytes using 3-byte CJK chars to verify byte-accurate clamping without mojibake.
  const hugeCjk = `${'前'.repeat(200_000)}TAIL_MARKER_最新结论`;

  const staged = await stageBriefReferences({ path: wsPath }, [
    {
      label: 'conversation-history',
      inlineText: bigTranscript,
      fileName: 'conversation.md',
      untrusted: false,
      truncateFrom: 'start',
    },
    {
      label: 'huge-cjk',
      fullText: hugeCjk,
      fileName: 'huge-cjk.md',
      untrusted: true,
      truncateFrom: 'start',
    },
  ]);

  assert.equal(staged.length, 2);
  assert.equal(staged[0]!.untrusted, false);
  assert.ok(
    staged[0]!.inlineText?.includes('USER_TRIGGERING_TURN'),
    'inline excerpt for conversation-history must preserve newest tail',
  );
  assert.ok(
    !staged[0]!.inlineText?.includes('EARLY_CONTEXT'),
    'oldest head should be trimmed first when truncateFrom is start',
  );

  const hugeOnDisk = readFileSync(join(wsPath, staged[1]!.stagedPath!), 'utf8');
  assert.ok(
    Buffer.byteLength(hugeOnDisk, 'utf8') <= 512 * 1024,
    'staged file must stay within 512 KiB UTF-8 byte cap',
  );
  assert.ok(hugeOnDisk.endsWith('TAIL_MARKER_最新结论'));
  assert.equal(
    hugeOnDisk.includes('\uFFFD'),
    false,
    'UTF-8 byte clamping must never split multi-byte characters into U+FFFD',
  );
});

test('mcpPlugin auto-reconnects with bounded backoff after transient connection failure', async () => {
  let initCalls = 0;
  const plugin = mcpPlugin(
    {
      id: 'flaky',
      name: 'Flaky',
      summary: 'flaky',
      official: true,
      services: ['https://flaky.example'],
      effects: ['read-only'],
      server: { transport: 'http', url: 'https://flaky.example/mcp', auth: 'none' },
    },
    {
      reconnectDelaysMs: [20, 40],
      fetch: async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (req.method === 'initialize') {
          initCalls++;
          if (initCalls === 1) {
            return new Response('transient upstream outage', { status: 503 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'flaky', version: '1.0' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (req.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                tools: [
                  {
                    name: 'ping',
                    description: 'Ping',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('unexpected', { status: 500 });
      },
    },
  );
  const activated = plugin.activate({
    config: () => undefined,
    redact: (s: string) => s,
    items: { reconcile: () => {}, get: () => undefined, act: () => ({ id: '', title: '' }) },
    tasks: { start: () => ({ id: '', title: '' }) },
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  } as never);
  const source = activated.sources![0]!;
  source.start();
  try {
    const deadline = Date.now() + 2_000;
    while (source.health?.().status !== 'ok' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(initCalls, 2, 'plugin should recover on retry after transient 503');
    assert.equal(source.health?.().status, 'ok');
    assert.equal(activated.tools?.length, 1);
  } finally {
    await source.stop();
  }
});
