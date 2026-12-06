import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AssistantState, AuditPage, ModelChoice, Settings } from '@quokka/protocol';
import {
  configureAssistant,
  describeAssistant,
  gatewayKeyPath,
  loadRuntime,
  normalizeGatewayBaseUrl,
} from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

interface CapturedRequest {
  method: string;
  url: string;
  auth: string | undefined;
  body: Record<string, unknown> | undefined;
}

/** Local mock OpenAI-compatible gateway (shaped like Magpie) supporting /v1/models and SSE /v1/chat/completions. */
async function startMockGateway(
  t: TestContext,
  options: {
    requireKey?: string;
    onCompletion?: (
      body: Record<string, unknown>,
      req: CapturedRequest,
    ) => { text?: string; toolCall?: { id: string; name: string; arguments: string } };
  } = {},
) {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Avoid Node http.Server 5s keepAliveTimeout vs undici connection-reuse ECONNRESET races under CI load.
    res.setHeader('connection', 'close');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
    const captured: CapturedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      auth: req.headers.authorization,
      body,
    };
    requests.push(captured);

    if (options.requireKey && captured.auth !== `Bearer ${options.requireKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid gateway key' } }));
      return;
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'deepseek/deepseek-chat',
              name: 'DeepSeek Chat',
              context_window: 64000,
              vision: false,
              reasoning: false,
            },
            {
              id: 'anthropic/claude-sonnet-4-5',
              name: 'Claude Sonnet 4.5',
              context_window: 200000,
              vision: true,
              efforts: ['low', 'medium', 'high'],
            },
            {
              id: 'group/fast',
              name: 'Fast Group',
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const outcome = options.onCompletion?.(body ?? {}, captured) ?? {
        text: '来自网关的回复。',
      };
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: String(body?.['model'] ?? 'group/fast'),
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };
      if (outcome.toolCall) {
        sendChunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: outcome.toolCall.id,
              type: 'function',
              function: {
                name: outcome.toolCall.name,
                arguments: outcome.toolCall.arguments,
              },
            },
          ],
        });
        sendChunk({}, 'tool_calls');
      } else {
        sendChunk({ role: 'assistant', content: outcome.text ?? '' });
        sendChunk({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
  };
}

async function startTestDaemon(t: TestContext) {
  const running = await startDaemon({
    stateDir: join(tempDir(t), 'state'),
    createBrief: false,
    plugins: [],
    gate: { fullAccess: () => ({ available: true }) },
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${running.url}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { running, call };
}

test('normalizeGatewayBaseUrl normalizes presets, preserves custom paths, and rejects bad URLs', () => {
  assert.equal(
    normalizeGatewayBaseUrl('http://127.0.0.1:3425', 'magpie'),
    'http://127.0.0.1:3425/v1',
  );
  assert.equal(
    normalizeGatewayBaseUrl('http://127.0.0.1:3425/v1/', 'magpie'),
    'http://127.0.0.1:3425/v1',
  );
  assert.equal(
    normalizeGatewayBaseUrl('https://gateway.example.com/openai/v1/', 'custom'),
    'https://gateway.example.com/openai/v1',
  );
  assert.equal(
    normalizeGatewayBaseUrl('https://gateway.example.com/', 'custom'),
    'https://gateway.example.com',
  );
  assert.throws(() => normalizeGatewayBaseUrl('ftp://127.0.0.1:3425', 'magpie'));
  assert.throws(() => normalizeGatewayBaseUrl('http://user:pass@127.0.0.1:3425/v1', 'magpie'));
  assert.throws(() => normalizeGatewayBaseUrl('http://127.0.0.1:3425/v1?x=1', 'magpie'));
  assert.throws(() => normalizeGatewayBaseUrl('not-a-url', 'custom'));
});

test('Settings probes Magpie gateway models, saves without a key, and runs assistant + tool calls + Auto judge', async (t) => {
  let completionCalls = 0;
  const gateway = await startMockGateway(t, {
    onCompletion(body) {
      completionCalls++;
      const messages = (body['messages'] as { role: string; content?: unknown }[]) ?? [];
      const sys = messages.find((m) => m.role === 'system');
      // Judge prompt asks for JSON `{ fits, reason }`.
      if (typeof sys?.content === 'string' && sys.content.includes('Answer with one JSON object')) {
        return { text: '{"fits": true, "reason": "符合用户请求"}' };
      }
      // First assistant turn calls get_status; second turn replies with plain text.
      if (!messages.some((m) => m.role === 'tool')) {
        return { toolCall: { id: 'call_1', name: 'get_status', arguments: '{}' } };
      }
      return { text: '已经通过 Magpie 网关查看了状态。' };
    },
  });
  const { running, call } = await startTestDaemon(t);

  // Presets are exposed in GET /settings.
  const initial = (await (await call('/settings')).json()) as Settings;
  assert.deepEqual(
    initial.assistant.gateways.map((g) => g.id),
    ['magpie', 'ollama', 'lmstudio', 'custom'],
  );

  // Probe models using POST /settings/models with a bare origin (auto-appends /v1 for magpie).
  const probeRes = await call('/settings/models', 'POST', {
    provider: 'magpie',
    auth: 'gateway',
    baseUrl: gateway.origin,
  });
  assert.equal(probeRes.status, 200);
  const models = (await probeRes.json()) as ModelChoice[];
  assert.deepEqual(
    models.map((m) => m.id),
    ['deepseek/deepseek-chat', 'anthropic/claude-sonnet-4-5', 'group/fast'],
  );
  assert.deepEqual(models[0]!.thinking, ['off']);
  assert.equal(models[0]!.vision, false);
  assert.deepEqual(models[1]!.thinking, ['off', 'low', 'medium', 'high']);
  assert.equal(models[1]!.vision, true);
  assert.equal(models[2]!.vision, true);
  // Local keyless Magpie requests identify Quokka via magpie-quokka bearer token.
  assert.equal(gateway.requests[0]!.auth, 'Bearer magpie-quokka');

  // Save without an API key; Auto approval mode unlocks automatically.
  const saveRes = await call('/settings/assistant', 'PUT', {
    provider: 'magpie',
    model: 'anthropic/claude-sonnet-4-5',
    auth: 'gateway',
    baseUrl: gateway.origin,
    thinking: 'high',
  });
  assert.equal(saveRes.status, 200);
  const saved = (await saveRes.json()) as Settings;
  assert.equal(saved.assistant.auth, 'gateway');
  assert.equal(saved.assistant.provider, 'magpie');
  assert.equal(saved.assistant.model, 'anthropic/claude-sonnet-4-5');
  assert.equal(saved.assistant.baseUrl, gateway.baseUrl);
  assert.equal(saved.assistant.thinking, 'high');
  assert.equal(saved.assistant.hasKey, true);
  assert.deepEqual(saved.assistant.gatewayKeys, []);
  assert.equal(saved.assistant.gatewayUrls['magpie'], gateway.baseUrl);
  assert.equal(saved.approvals.auto, true);
  assert.equal(saved.approvals.mode, 'auto');

  const view = (await (await call('/assistant')).json()) as AssistantState;
  assert.equal(view.runtime, 'pi · magpie/anthropic/claude-sonnet-4-5');
  assert.equal(view.vision, true);

  // Send a chat message through the real pi-ai openai-completions transport to our mock gateway.
  const msgRes = await call('/assistant/messages', 'POST', { text: '帮我查一下当前状态' });
  assert.equal(msgRes.status, 200);
  for (let i = 0; i < 3000 && running.assistant.view().replying; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(running.assistant.view().replying, false);
  const afterChat = (await (await call('/assistant')).json()) as AssistantState;
  const lastMsg = afterChat.messages.at(-1);
  assert.equal(lastMsg?.role, 'assistant');
  assert.equal(lastMsg?.text, '已经通过 Magpie 网关查看了状态。');
  assert.ok(afterChat.messages.some((m) => m.activity?.some((a) => a.tool === 'get_status')));
  assert.ok(completionCalls >= 2);

  // Verify request wire shape: no `store`, system role (not developer), reasoning_effort forwarded.
  const chatReq = gateway.requests.find((r) => r.url === '/v1/chat/completions');
  assert.ok(chatReq?.body);
  assert.equal(chatReq.auth, 'Bearer magpie-quokka');
  assert.equal('store' in chatReq.body, false);
  assert.equal(chatReq.body['reasoning_effort'], 'high');
  const sentMessages = chatReq.body['messages'] as { role: string }[];
  assert.equal(sentMessages[0]!.role, 'system');

  // Verify Auto approval judge also works over the gateway without sending reasoning_effort.
  const judgeResult = await running.gate.request(
    {
      taskId: 'assistant',
      actor: 'assistant',
      runtime: 'pi · magpie/anthropic/claude-sonnet-4-5',
      tool: 'test.write',
      effect: 'local-write',
      what: '写入文件',
      where: 'README.md',
      preview: 'hello',
      reversible: true,
      intent: '请帮我写入 README.md',
      readOutside: false,
    },
    { watched: true },
  );
  assert.equal(judgeResult.run, true);
  assert.equal(judgeResult.decidedBy, 'approval-model');
  const judgeReq = gateway.requests.at(-1);
  assert.equal(judgeReq?.url, '/v1/chat/completions');
  assert.equal(judgeReq?.body?.['reasoning_effort'], undefined);
});

test('custom gateway supports write-only key, probing with unsaved key, clearing key, and key removal on forget', async (t) => {
  const secret = 'mgp-secret-key-987654';
  const gateway = await startMockGateway(t, { requireKey: secret });
  const { running, call } = await startTestDaemon(t);

  // Probing without key gets 400 with gateway HTTP error.
  const noKeyProbe = await call('/settings/models', 'POST', {
    provider: 'custom',
    auth: 'gateway',
    baseUrl: gateway.baseUrl,
  });
  assert.equal(noKeyProbe.status, 400);

  // Probing with unsaved key in POST body succeeds without storing the key.
  const withKeyProbe = await call('/settings/models', 'POST', {
    provider: 'custom',
    auth: 'gateway',
    baseUrl: gateway.baseUrl,
    key: secret,
  });
  assert.equal(withKeyProbe.status, 200);
  assert.equal(existsSync(gatewayKeyPath(running.paths.secrets, 'custom')), false);

  // Custom requires a baseUrl on first save.
  const missingUrl = await call('/settings/assistant', 'PUT', {
    provider: 'custom',
    model: 'group/fast',
    auth: 'gateway',
  });
  assert.equal(missingUrl.status, 400);

  // Save custom gateway with key; key is kept write-only and omitted from settings and audit.
  const savedRes = await call('/settings/assistant', 'PUT', {
    provider: 'custom',
    model: 'group/fast',
    auth: 'gateway',
    baseUrl: gateway.baseUrl,
    key: secret,
  });
  assert.equal(savedRes.status, 200);
  const saved = (await savedRes.json()) as Settings;
  assert.deepEqual(saved.assistant.gatewayKeys, ['custom']);
  assert.equal(
    readFileSync(gatewayKeyPath(running.paths.secrets, 'custom'), 'utf8').trim(),
    secret,
  );
  assert.ok(!JSON.stringify(saved).includes(secret));
  const audit = (await (await call('/audit')).json()) as AuditPage;
  assert.ok(!JSON.stringify(audit).includes(secret));

  // Clear stored gateway key explicitly.
  const clearedRes = await call('/settings/assistant', 'PUT', {
    provider: 'custom',
    model: 'group/fast',
    auth: 'gateway',
    clearKey: true,
  });
  assert.equal(clearedRes.status, 200);
  const cleared = (await clearedRes.json()) as Settings;
  assert.deepEqual(cleared.assistant.gatewayKeys, []);
  assert.equal(existsSync(gatewayKeyPath(running.paths.secrets, 'custom')), false);

  // Re-store key, switch to magpie, then forget the last custom model -> custom key is removed.
  await call('/settings/assistant', 'PUT', {
    provider: 'custom',
    model: 'group/fast',
    auth: 'gateway',
    key: secret,
  });
  assert.equal(existsSync(gatewayKeyPath(running.paths.secrets, 'custom')), true);
  await call('/settings/assistant', 'PUT', {
    provider: 'magpie',
    model: 'group/fast',
    auth: 'gateway',
  });
  const forgot = await call(
    '/settings/assistant/saved?provider=custom&model=group%2Ffast&auth=gateway',
    'DELETE',
  );
  assert.equal(forgot.status, 200);
  assert.equal(existsSync(gatewayKeyPath(running.paths.secrets, 'custom')), false);
});

test('quokka assistant CLI configures Magpie gateway with empty stdin and --base-url', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const res = spawnSync(
    process.execPath,
    [
      cli,
      'assistant',
      '--state',
      stateDir,
      '--provider',
      'magpie',
      '--model',
      'group/fast',
      '--base-url',
      'http://127.0.0.1:3425',
    ],
    { input: '', encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pi · magpie\/group\/fast/);
  assert.match(res.stdout, /http:\/\/127\.0\.0\.1:3425\/v1/);

  const ledger = Ledger.open(join(stateDir, 'ledger.sqlite'));
  t.after(() => ledger.close());
  const runtime = await loadRuntime(ledger, join(stateDir, 'secrets'));
  assert.ok(runtime);
  assert.equal(runtime.model.id, 'group/fast');
  assert.equal(runtime.model.baseUrl, 'http://127.0.0.1:3425/v1');
  assert.equal(runtime.apiKey, 'magpie-quokka');
  assert.match(
    describeAssistant(ledger, join(stateDir, 'secrets')),
    /http:\/\/127\.0\.0\.1:3425\/v1/,
  );

  // Reconfigure via configureAssistant keeps existing gateway URL when omitted.
  await configureAssistant(ledger, join(stateDir, 'secrets'), {
    provider: 'magpie',
    model: 'deepseek/deepseek-chat',
    auth: 'gateway',
  });
  const next = await loadRuntime(ledger, join(stateDir, 'secrets'));
  assert.equal(next?.model.baseUrl, 'http://127.0.0.1:3425/v1');
});
