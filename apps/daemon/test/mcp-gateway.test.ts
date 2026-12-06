import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Plugin } from '@quokka/plugin-sdk';
import { startDaemon } from '../src/daemon.ts';
import {
  ensurePiGateExtension,
  PI_GATE_TOKEN_ENV,
  PI_MCP_TOKEN_ENV,
  PI_MCP_TOOLS_ENV,
  PI_MCP_URL_ENV,
} from '../src/tasks/pi-gate-extension.ts';
import type { WorkerRuntime, WorkerTurn } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

function makeEchoPlugin(): { plugin: Plugin; writes: string[] } {
  const writes: string[] = [];
  const plugin: Plugin = {
    manifest: {
      id: 'demo',
      name: 'Demo',
      summary: 'Demo plugin for MCP gateway tests',
      programs: [],
      services: ['demo.local'],
      effects: ['read-only', 'external-write', 'sends-as-user'],
    },
    activate: () => ({
      tools: [
        {
          name: 'demo_read',
          description: 'Read a demo value',
          parameters: {
            type: 'object',
            properties: { key: { type: 'string' } },
            required: ['key'],
          },
          activity: () => '读取了 demo',
          plan: (params) => ({
            op: {
              tool: 'demo.read',
              effect: 'read-only',
              what: '读取 demo 数据',
              where: String(params['key'] ?? ''),
              preview: String(params['key'] ?? ''),
              reversible: true,
              why: '测试读取',
            },
            read: async () => ({ key: params['key'], value: 'secret-backed-result' }),
          }),
        },
        {
          name: 'demo_write',
          description: 'Write to an external demo target',
          parameters: {
            type: 'object',
            properties: { body: { type: 'string' } },
            required: ['body'],
          },
          activity: () => '写入了 demo',
          plan: (params) => ({
            op: {
              tool: 'demo.write',
              effect: 'external-write',
              what: '写入 demo',
              where: 'demo/target',
              preview: String(params['body'] ?? ''),
              reversible: false,
              why: '测试外部写入',
            },
            run: async () => {
              writes.push(String(params['body'] ?? ''));
              return { said: 'written' };
            },
          }),
        },
        {
          name: 'demo_send',
          description: 'Send a message as the user (confirm floor)',
          parameters: {
            type: 'object',
            properties: { message: { type: 'string' } },
            required: ['message'],
          },
          activity: () => '发送了消息',
          plan: (params) => ({
            op: {
              tool: 'demo.send',
              effect: 'sends-as-user',
              what: '以你的名义发送 demo 消息',
              where: 'demo/chat',
              preview: String(params['message'] ?? ''),
              reversible: false,
              why: '测试确认底线',
            },
            run: async () => {
              writes.push(`sent:${String(params['message'] ?? '')}`);
              return { said: 'sent' };
            },
          }),
        },
      ],
    }),
  };
  return { plugin, writes };
}

async function rpc(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(params ? { params } : {}),
    }),
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    },
  };
}

test('Daemon MCP Gateway exposes enabled plugins and skills with per-task tokens, enforces ApprovalGate + confirm floor + loopback-only, and revokes on turn end', async (t) => {
  const base = tempDir(t);
  const { plugin, writes } = makeEchoPlugin();

  let capturedGateway: WorkerTurn['mcpGateway'];
  let releaseWorker!: () => void;
  const workerHolding = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  let workerStarted!: () => void;
  const workerReady = new Promise<void>((resolve) => {
    workerStarted = resolve;
  });

  const fakeRuntime: WorkerRuntime = {
    name: 'fake',
    run: async (turn) => {
      capturedGateway = turn.mcpGateway;
      workerStarted();
      turn.signal.addEventListener('abort', releaseWorker, { once: true });
      await workerHolding;
      return { stopReason: 'end_turn', text: 'Finished task.' };
    },
  };

  const daemon = await startDaemon({
    stateDir: join(base, 'state'),
    createBrief: false,
    plugins: [plugin],
    pluginsOn: ['demo'],
    runtimes: { fake: fakeRuntime },
    defaultRuntime: 'fake',
    skills: { externalDirs: [] },
    gate: { fullAccess: () => ({ available: true }) },
  });
  t.after(() => daemon.stop());

  daemon.gate.setMode('ask');
  daemon.skills.install({
    id: 'triage',
    name: 'Triage Guide',
    description: 'How to triage incoming issues.',
    content: '# Triage\nCheck severity first.',
  });

  // Start a standalone task so TaskRunner grants an ephemeral MCP gateway token.
  const started = daemon.tasks.start({
    title: 'Use MCP gateway',
    goal: 'Query demo plugin and skills',
    runtime: 'fake',
  });
  await workerReady;
  assert.ok(capturedGateway, 'TaskRunner must pass mcpGateway to WorkerTurn');
  const { url, token } = capturedGateway!;

  // 1. Security checks: missing/wrong token -> 401; remote proxied request -> 404.
  const unauth = await rpc(url, 'bad-token', 'tools/list');
  assert.equal(unauth.status, 401);
  const proxied = await rpc(url, token, 'tools/list', undefined, {
    'x-forwarded-for': '203.0.113.9',
  });
  assert.equal(proxied.status, 404);

  // 2. initialize + tools/list include enabled plugin tools and skill tools.
  const init = await rpc(url, token, 'initialize');
  assert.equal(init.status, 200);
  assert.equal((init.body.result?.['serverInfo'] as { name: string }).name, 'quokka');

  const listed = await rpc(url, token, 'tools/list');
  assert.equal(listed.status, 200);
  const toolNames = ((listed.body.result?.['tools'] as { name: string }[]) ?? []).map(
    (x) => x.name,
  );
  assert.ok(toolNames.includes('demo_read'));
  assert.ok(toolNames.includes('demo_write'));
  assert.ok(toolNames.includes('demo_send'));
  assert.ok(toolNames.includes('quokka_list_skills'));
  assert.ok(toolNames.includes('quokka_read_skill'));

  // 3. Read-only plugin tool & skill tools work immediately and record worker audit.
  const readRes = await rpc(url, token, 'tools/call', {
    name: 'demo_read',
    arguments: { key: 'alpha' },
  });
  assert.equal(readRes.status, 200);
  const readText = (readRes.body.result?.['content'] as { text: string }[])[0]!.text;
  assert.match(readText, /secret-backed-result/);

  const skillRes = await rpc(url, token, 'tools/call', {
    name: 'quokka_read_skill',
    arguments: { id: 'triage' },
  });
  assert.equal(skillRes.status, 200);
  assert.match(
    (skillRes.body.result?.['content'] as { text: string }[])[0]!.text,
    /Check severity first/,
  );

  // 4. Write tool in Ask mode raises an approval card, sets task waiting, and obeys deny/approve.
  const deniedPromise = rpc(url, token, 'tools/call', {
    name: 'demo_write',
    arguments: { body: 'should-not-run' },
  });
  for (let i = 0; i < 100 && daemon.gate.list().length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const denyCard = daemon.gate.list()[0]!;
  assert.equal(denyCard.taskId, started.id);
  assert.equal(daemon.ledger.tasks.get(started.id)?.status, 'waiting');
  daemon.gate.decide(denyCard.id, 'deny');
  const denied = await deniedPromise;
  assert.equal(denied.body.result?.['isError'], true);
  assert.equal(writes.length, 0);
  assert.equal(daemon.ledger.tasks.get(started.id)?.status, 'running');

  // Approve a write call.
  const approvedPromise = rpc(url, token, 'tools/call', {
    name: 'demo_write',
    arguments: { body: 'approved-payload' },
  });
  for (let i = 0; i < 100 && daemon.gate.list().length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  daemon.gate.decide(daemon.gate.list()[0]!.id, 'once');
  const approved = await approvedPromise;
  assert.equal(approved.body.result?.['isError'], undefined);
  assert.deepEqual(writes, ['approved-payload']);

  // 5. Confirm floor (sends-as-user) STILL asks even when mode is Full access.
  daemon.gate.setMode('full');
  const sendPromise = rpc(url, token, 'tools/call', {
    name: 'demo_send',
    arguments: { message: 'hello world' },
  });
  for (let i = 0; i < 100 && daemon.gate.list().length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const floorCard = daemon.gate.list()[0]!;
  assert.equal(floorCard.confirmFloor, true);
  daemon.gate.decide(floorCard.id, 'once');
  const sent = await sendPromise;
  assert.equal(sent.body.result?.['isError'], undefined);
  assert.deepEqual(writes, ['approved-payload', 'sent:hello world']);

  // 6. Verify audit trail recorded worker:fake calls under this taskId.
  const auditRows = daemon.ledger.audit.list({ taskId: started.id });
  assert.ok(auditRows.some((r) => r.actor === 'worker:fake' && r.tool === 'demo.read'));
  assert.ok(auditRows.some((r) => r.actor === 'worker:fake' && r.tool === 'demo.write'));
  assert.ok(auditRows.some((r) => r.actor === 'worker:fake' && r.tool === 'demo.send'));

  // 7. Release worker -> turn ends -> token is immediately revoked (401).
  releaseWorker();
  for (let i = 0; i < 200; i++) {
    if (daemon.ledger.tasks.get(started.id)?.status === 'done') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(daemon.ledger.tasks.get(started.id)?.status, 'done');
  const afterEnd = await rpc(url, token, 'tools/list');
  assert.equal(afterEnd.status, 401);
});

test('pi-gate-extension strips MCP env secrets, bridges Quokka MCP tools via registerTool, and skips double gating only for bridged tools', async (t) => {
  const base = tempDir(t);
  const { plugin } = makeEchoPlugin();

  const daemon = await startDaemon({
    stateDir: join(base, 'state'),
    createBrief: false,
    plugins: [plugin],
    pluginsOn: ['demo'],
    skills: { externalDirs: [] },
  });
  t.after(() => daemon.stop());

  const ac = new AbortController();
  const grant = daemon.mcpGateway.grantTask({
    taskId: 'pi-task-1',
    runtime: 'pi',
    watched: true,
    signal: ac.signal,
  })!;
  t.after(() => grant.revoke());

  const extPath = ensurePiGateExtension(join(base, 'ext'));
  process.env[PI_GATE_TOKEN_ENV] = 'gate-tok-123';
  process.env[PI_MCP_URL_ENV] = grant.url;
  process.env[PI_MCP_TOKEN_ENV] = grant.token;
  process.env[PI_MCP_TOOLS_ENV] = JSON.stringify(grant.tools);

  const mod = (await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`)) as {
    default: (pi: unknown) => void;
  };
  // Extension MUST immediately scrub tokens from process.env upon import.
  assert.equal(process.env[PI_GATE_TOKEN_ENV], undefined);
  assert.equal(process.env[PI_MCP_TOKEN_ENV], undefined);
  assert.equal(process.env[PI_MCP_URL_ENV], undefined);
  assert.equal(process.env[PI_MCP_TOOLS_ENV], undefined);

  const registered = new Map<
    string,
    {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    }
  >();
  let toolCallHandler:
    | ((event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>)
    | undefined;
  mod.default({
    registerTool: (def: {
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    }) => {
      registered.set(def.name, def);
    },
    on: (
      name: string,
      fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>,
    ) => {
      if (name === 'tool_call') toolCallHandler = fn;
    },
  });

  assert.ok(registered.has('demo_read'));
  assert.ok(registered.has('quokka_list_skills'));

  // pi has no built-in approval mechanism, so the bridge extension does not register a blocking
  // `tool_call` gate hook for native pi tools (bridged MCP tools remain gated by the Daemon MCP Gateway).
  assert.equal(toolCallHandler, undefined);

  // Executing the bridged tool hits the live Daemon MCP Gateway and returns real output.
  const out = (await registered.get('demo_read')!.execute('c1', { key: 'pi-key' })) as {
    content: { text: string }[];
  };
  assert.match(out.content[0]!.text, /secret-backed-result/);
});
