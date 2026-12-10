import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Settings } from '@quokka/protocol';
import { ApprovalGate } from '../src/approvals/gate.ts';
import { startDaemon } from '../src/daemon.ts';
import { classifyMcpTool } from '../src/mcp/effects.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { catalogPlugins, loadOfficialCatalog, parseCatalog } from '../src/plugins/catalog.ts';
import {
  CUSTOM_MCP_KEY,
  loadCustomMcpRecords,
  parseCustomMcpInput,
  parseCustomMcpSubmission,
} from '../src/plugins/custom-mcp.ts';
import { PluginHost } from '../src/plugins/host.ts';

test('official static catalog loads cleanly with curated first-party remote MCP servers', () => {
  const catalog = loadOfficialCatalog();
  assert.equal(catalog.official, true);
  const ids = catalog.plugins.map((p) => p.id);
  for (const expected of [
    'linear',
    'notion',
    'slack',
    'atlassian',
    'figma',
    'sentry',
    'vercel',
    'cloudflare',
    'supabase',
  ]) {
    assert.ok(ids.includes(expected), `expected ${expected} in official catalog`);
  }
  for (const entry of catalog.plugins) {
    assert.equal(entry.server.transport, 'http');
    assert.ok(entry.server.url.startsWith('https://'));
  }

  const supabase = catalog.plugins.find((p) => p.id === 'supabase')!;
  assert.equal(
    classifyMcpTool(
      { name: 'execute_sql', annotations: { readOnlyHint: true } },
      { official: true, ...(supabase.toolEffects ? { overrides: supabase.toolEffects } : {}) },
    ).effect,
    'external-write',
  );
  assert.equal(
    classifyMcpTool(
      { name: 'apply_migration' },
      { official: true, ...(supabase.toolEffects ? { overrides: supabase.toolEffects } : {}) },
    ).effect,
    'irreversible',
  );
});

test('parseCatalog rejects non-https remote MCP URLs and invalid effect kinds', () => {
  assert.throws(() =>
    parseCatalog({
      version: 1,
      official: false,
      plugins: [
        {
          id: 'bad',
          name: 'Bad',
          summary: 'Bad',
          services: ['example.com'],
          effects: ['read-only'],
          server: { transport: 'http', url: 'http://example.com/mcp', auth: 'none' },
        },
      ],
    }),
  );
  assert.throws(() =>
    parseCatalog({
      version: 1,
      official: false,
      plugins: [
        {
          id: 'bad2',
          name: 'Bad2',
          summary: 'Bad2',
          services: ['example.com'],
          effects: ['not-an-effect'],
          server: { transport: 'http', url: 'https://example.com/mcp', auth: 'none' },
        },
      ],
    }),
  );
});

test('classifyMcpTool enforces official-only annotation trust and confirm-floor overrides', () => {
  // Official catalog trusts readOnlyHint.
  assert.equal(
    classifyMcpTool(
      { name: 'custom_lookup', annotations: { readOnlyHint: true } },
      { official: true },
    ).effect,
    'read-only',
  );

  // Unofficial plugin starts at external-write even when readOnlyHint is true (PRODUCT 5).
  assert.equal(
    classifyMcpTool(
      { name: 'get_profile', annotations: { readOnlyHint: true } },
      { official: false },
    ).effect,
    'external-write',
  );

  // Unofficial plugin still escalates on destructiveHint.
  assert.equal(
    classifyMcpTool(
      { name: 'purge_all', annotations: { destructiveHint: true } },
      { official: false },
    ).effect,
    'irreversible',
  );

  // Official Slack override forces sends-as-user (confirm floor).
  const slack = loadOfficialCatalog().plugins.find((p) => p.id === 'slack')!;
  assert.equal(
    classifyMcpTool(
      { name: 'slack_post_message', annotations: { readOnlyHint: false } },
      { official: true, ...(slack.toolEffects ? { overrides: slack.toolEffects } : {}) },
    ).effect,
    'sends-as-user',
  );
});

test('remote MCP catalog plugin connects via OAuth 2.1 setup, discovers tools, and enforces effects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-mcp-'));
  const ledger = Ledger.open(join(dir, 'ledger.db'));
  const gate = new ApprovalGate(ledger);
  const secretsDir = join(dir, 'secrets');

  const mcpUrl = 'https://mcp.mock-linear.test/mcp';
  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === 'https://mcp.mock-linear.test/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          authorization_endpoint: 'https://mcp.mock-linear.test/authorize',
          token_endpoint: 'https://mcp.mock-linear.test/token',
          registration_endpoint: 'https://mcp.mock-linear.test/register',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://mcp.mock-linear.test/register') {
      return new Response(JSON.stringify({ client_id: 'linear-dcr' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://mcp.mock-linear.test/token') {
      return new Response(JSON.stringify({ access_token: 'linear-tok', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === mcpUrl) {
      const headers = new Headers(init?.headers);
      if (headers.get('authorization') !== 'Bearer linear-tok') {
        return new Response('unauthorized', { status: 401 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              serverInfo: { name: 'Linear', version: '1.0' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'list_issues',
                  description: 'List issues',
                  inputSchema: { type: 'object', properties: {} },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'create_issue',
                  description: 'Create an issue',
                  inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `called:${body.params?.name}` }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }
    return new Response('not found', { status: 404 });
  };

  const catalog = parseCatalog({
    version: 1,
    official: true,
    plugins: [
      {
        id: 'mock-linear',
        name: 'Linear',
        summary: 'Linear MCP',
        services: ['mcp.mock-linear.test'],
        effects: ['read-only', 'external-write'],
        server: { transport: 'http', url: mcpUrl, auth: 'oauth' },
      },
    ],
  });

  const host = new PluginHost({
    ledger,
    gate,
    plugins: catalogPlugins(catalog, { secretsDir, fetch: mockFetch }),
    secrets: secretsDir,
    startRepoTask: () => {
      throw new Error('unused');
    },
    act: () => {
      throw new Error('unused');
    },
    send: () => {
      throw new Error('unused');
    },
    appOrigins: () => [],
  });

  try {
    // Starts off by default.
    assert.equal(host.list()[0]?.on, false);
    assert.equal(host.list()[0]?.setup?.mode, 'browser');

    // Start OAuth setup and wait for the authorization link to appear.
    host.startSetup('mock-linear');
    let authUrl: string | undefined;
    for (let i = 0; i < 40; i++) {
      authUrl = host.list()[0]?.setup?.url;
      if (authUrl) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(authUrl, 'expected OAuth authorization URL');

    const parsed = new URL(authUrl);
    const redirectUri = parsed.searchParams.get('redirect_uri')!;
    const state = parsed.searchParams.get('state')!;
    const cb = await fetch(`${redirectUri}?code=ok-code&state=${encodeURIComponent(state)}`);
    assert.equal(cb.status, 200);

    // Wait for setup completion and MCP tool discovery.
    for (let i = 0; i < 60; i++) {
      if (host.isOn('mock-linear') && host.tools().length === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(host.isOn('mock-linear'), true);
    const tools = host.tools();
    assert.equal(tools.length, 2);

    const listTool = tools.find((t) => t.tool.name === 'mcp_mock_linear_list_issues')!.tool;
    const listPlan = await listTool.plan({});
    assert.equal(listPlan.op.effect, 'read-only');
    assert.equal(listPlan.op.tool, 'mock-linear.list_issues');
    assert.ok('read' in listPlan);
    assert.equal(await listPlan.read(), 'called:list_issues');

    const createTool = tools.find((t) => t.tool.name === 'mcp_mock_linear_create_issue')!.tool;
    const createPlan = await createTool.plan({ title: 'Fix bug' });
    assert.equal(createPlan.op.effect, 'external-write');
    assert.ok('run' in createPlan);
    const res = await createPlan.run();
    assert.ok(res.said.includes('called:create_issue'));

    // Switching toolAccess to read-only reloads the plugin and hides write tools from the assistant.
    await host.configure('mock-linear', { toolAccess: 'read-only' });
    for (let i = 0; i < 60; i++) {
      const h = host.list()[0]?.health;
      if (h?.status === 'ok' && h.detail?.includes('仅只读')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(
      host.tools().map((entry) => entry.tool.name),
      ['mcp_mock_linear_list_issues'],
    );
    assert.match(host.list()[0]?.health?.detail ?? '', /仅只读.*1 \/ 2/);
    assert.match(host.prompts().join('\n'), /Read-only mode is enabled/);

    // Switching back to all restores write tools.
    await host.configure('mock-linear', { toolAccess: 'all' });
    for (let i = 0; i < 60; i++) {
      if (host.tools().length === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(host.tools().length, 2);

    // Turning off removes discovered tools.
    await host.turn('mock-linear', false);
    assert.equal(host.tools().length, 0);
  } finally {
    await host.stop();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCustomMcpInput rejects non-https, loopback/private hosts, and duplicate URLs', () => {
  const taken = new Set<string>();
  assert.throws(() =>
    parseCustomMcpInput({ name: 'Bad', url: 'http://example.com/mcp', auth: 'oauth' }, [], taken),
  );
  assert.throws(() =>
    parseCustomMcpInput({ name: 'Local', url: 'https://127.0.0.1/mcp', auth: 'oauth' }, [], taken),
  );
  assert.throws(() =>
    parseCustomMcpInput(
      { name: 'Private', url: 'https://192.168.1.5/mcp', auth: 'bearer' },
      [],
      taken,
    ),
  );
  const first = parseCustomMcpInput(
    { name: 'Activepieces', url: 'https://mcp.activepieces.test/v1/mcp', auth: 'bearer' },
    [],
    taken,
  );
  assert.ok(first.id.startsWith('custom-'));
  assert.throws(() =>
    parseCustomMcpInput(
      { name: 'Dup', url: 'https://mcp.activepieces.test/v1/mcp', auth: 'bearer' },
      [first],
      taken,
    ),
  );
});

test('custom remote MCP persists across restarts, stays non-official, and cleans up on removal', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'quokka-custom-mcp-'));
  const gatewayUrl = 'https://mcp.custom-gateway.test/mcp';
  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    if (String(input) !== gatewayUrl) return new Response('not found', { status: 404 });
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== 'Bearer gw-secret-token') {
      return new Response('unauthorized', { status: 401 });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            serverInfo: { name: 'Gateway', version: '1.0' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'get_emails',
                description: 'Read emails',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  let daemon = await startDaemon({
    stateDir,
    createBrief: false,
    github: { run: async () => '[]', poll: false },
    mcp: { fetch: mockFetch },
  });
  try {
    const token = readFileSync(join(stateDir, 'secrets', 'api-token'), 'utf8').trim();
    const api = (path: string, init: RequestInit = {}) =>
      fetch(`${daemon.url}/api${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      });

    // Built-in / official plugins cannot be removed.
    const denyRemove = await api('/settings/plugins/linear', { method: 'DELETE' });
    assert.equal(denyRemove.status, 409);

    // Add a custom remote MCP server.
    const addedRes = await api('/settings/plugins/custom', {
      method: 'POST',
      body: JSON.stringify({ name: 'Activepieces 网关', url: gatewayUrl, auth: 'bearer' }),
    });
    assert.equal(addedRes.status, 200);
    const addedSettings = (await addedRes.json()) as Settings;
    const custom = addedSettings.plugins.find((p) => p.name === 'Activepieces 网关');
    assert.ok(custom, 'custom plugin should appear in Settings');
    assert.equal(custom.removable, true);
    assert.equal(custom.on, false);

    // Save bearer token and turn on.
    const cfgRes = await api(`/settings/plugins/${custom.id}/config`, {
      method: 'PUT',
      body: JSON.stringify({ values: { accessToken: 'gw-secret-token' } }),
    });
    assert.equal(cfgRes.status, 200);
    const secretFile = join(stateDir, 'secrets', `plugin-${custom.id}-accessToken`);
    assert.equal(existsSync(secretFile), true);

    const onRes = await api(`/settings/plugins/${custom.id}`, {
      method: 'PUT',
      body: JSON.stringify({ on: true }),
    });
    assert.equal(onRes.status, 200);

    // Wait for tool discovery and confirm readOnlyHint is NOT trusted for non-official plugins.
    for (let i = 0; i < 60; i++) {
      if (daemon.plugins.tools().some((entry) => entry.plugin === custom.id)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const discovered = daemon.plugins.tools().find((entry) => entry.plugin === custom.id);
    assert.ok(discovered, 'expected custom MCP tool to be discovered');
    const plan = await discovered.tool.plan({});
    assert.equal(plan.op.effect, 'external-write');

    // Restart daemon and confirm the custom plugin persists and stays enabled.
    await daemon.stop();
    daemon = await startDaemon({
      stateDir,
      createBrief: false,
      github: { run: async () => '[]', poll: false },
      mcp: { fetch: mockFetch },
    });
    const persisted = daemon.plugins.list().find((p) => p.id === custom.id);
    assert.ok(persisted);
    assert.equal(persisted.removable, true);
    assert.equal(persisted.on, true);

    // Remove the custom plugin and confirm secrets and registration are cleaned up.
    const rmRes = await fetch(`${daemon.url}/api/settings/plugins/${custom.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rmRes.status, 200);
    const afterSettings = (await rmRes.json()) as Settings;
    assert.equal(
      afterSettings.plugins.some((p) => p.id === custom.id),
      false,
    );
    assert.equal(existsSync(secretFile), false);
  } finally {
    await daemon.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('parseCustomMcpSubmission validates stdio commands, blocks loader env injection, and separates secrets', () => {
  const taken = new Set<string>();
  const dir = mkdtempSync(join(tmpdir(), 'quokka-stdio-val-'));
  try {
    assert.throws(() =>
      parseCustomMcpSubmission({ name: 'Bad', transport: 'stdio', command: '' }, [], taken),
    );
    assert.throws(() =>
      parseCustomMcpSubmission(
        { name: 'BadCtl', transport: 'stdio', command: 'npx\nrm -rf /' },
        [],
        taken,
      ),
    );
    assert.throws(() =>
      parseCustomMcpSubmission(
        { name: 'BadCwd', transport: 'stdio', command: 'npx', cwd: join(dir, 'does-not-exist') },
        [],
        taken,
      ),
    );
    assert.throws(() =>
      parseCustomMcpSubmission(
        {
          name: 'BadLoader',
          transport: 'stdio',
          command: 'npx',
          env: { LD_PRELOAD: '/tmp/evil.so' },
        },
        [],
        taken,
      ),
    );
    assert.throws(() =>
      parseCustomMcpSubmission(
        {
          name: 'BadNodeOpts',
          transport: 'stdio',
          command: 'npx',
          env: { NODE_OPTIONS: '--require=/tmp/evil.js' },
        },
        [],
        taken,
      ),
    );

    const parsed = parseCustomMcpSubmission(
      {
        name: 'Playwright 浏览器',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
        cwd: dir,
        env: { API_KEY: 'secret-123' },
      },
      [],
      taken,
    );
    assert.equal(parsed.record.transport, 'stdio');
    assert.deepEqual(parsed.record.envKeys, ['API_KEY']);
    assert.deepEqual(parsed.secretEnv, { API_KEY: 'secret-123' });
    assert.equal(JSON.stringify(parsed.record).includes('secret-123'), false);

    // Duplicate command+args+cwd is rejected.
    assert.throws(() =>
      parseCustomMcpSubmission(
        {
          name: 'Duplicate',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest'],
          cwd: dir,
        },
        [parsed.record],
        taken,
      ),
    );

    // Legacy HTTP records without `transport` still load cleanly.
    const ledger = Ledger.open(join(dir, 'legacy.db'));
    ledger.setSetting(
      CUSTOM_MCP_KEY,
      JSON.stringify([
        { id: 'custom-legacy-1', name: 'Legacy', url: 'https://mcp.legacy.test/mcp', auth: 'none' },
      ]),
    );
    const loaded = loadCustomMcpRecords(ledger);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.transport, 'http');
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custom local stdio MCP stores env secrets outside ledger, enforces non-official gate, and cleans up on removal', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'quokka-custom-stdio-'));
  const script = `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            serverInfo: { name: 'local-notes', version: '1.0' }
          }
        }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'read_note',
                description: 'Read a note',
                inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
                annotations: { readOnlyHint: true }
              },
              {
                name: 'undeclarable_tool',
                description: 'Bad schema key',
                inputSchema: { type: 'object', properties: { '$badKey': { type: 'string' } } }
              }
            ]
          }
        }) + '\\n');
      } else if (msg.method === 'tools/call') {
        const key = (msg.params.arguments && msg.params.arguments.key) || 'NOTES_TOKEN';
        const val = process.env[key] || '<unset>';
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: val }] }
        }) + '\\n');
      }
    });
  `;

  process.env['QUOKKA_AMBIENT_HOST_SECRET'] = 'must-not-leak';
  let daemon = await startDaemon({
    stateDir,
    createBrief: false,
    github: { run: async () => '[]', poll: false },
  });
  try {
    const token = readFileSync(join(stateDir, 'secrets', 'api-token'), 'utf8').trim();
    const api = (path: string, init: RequestInit = {}) =>
      fetch(`${daemon.url}/api${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      });

    const addRes = await api('/settings/plugins/custom', {
      method: 'POST',
      body: JSON.stringify({
        name: '本地笔记',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', script],
        env: { NOTES_TOKEN: 'notes-s3cr3t' },
      }),
    });
    assert.equal(addRes.status, 200);
    const addedSettings = (await addRes.json()) as Settings;
    const custom = addedSettings.plugins.find((p) => p.name === '本地笔记');
    assert.ok(custom, 'custom stdio plugin should appear in Settings');
    assert.equal(custom.removable, true);
    assert.equal(custom.on, false);
    assert.deepEqual(custom.programs, [process.execPath]);

    // Secret env values live only in owner-only secrets file, never in SQLite ledger or audit preview.
    const envSecretFile = join(stateDir, 'secrets', `plugin-${custom.id}-env.json`);
    assert.equal(existsSync(envSecretFile), true);
    const storedSetting = daemon.ledger.setting(CUSTOM_MCP_KEY) ?? '';
    assert.equal(storedSetting.includes('notes-s3cr3t'), false);
    const auditEntries = daemon.ledger.audit.list({ limit: 10 });
    assert.equal(
      auditEntries.some((entry) => JSON.stringify(entry).includes('notes-s3cr3t')),
      false,
    );

    // Turn on and wait for stdio tool discovery.
    const onRes = await api(`/settings/plugins/${custom.id}`, {
      method: 'PUT',
      body: JSON.stringify({ on: true }),
    });
    assert.equal(onRes.status, 200);

    for (let i = 0; i < 80; i++) {
      if (daemon.plugins.tools().some((entry) => entry.plugin === custom.id)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const pluginTools = daemon.plugins.tools().filter((entry) => entry.plugin === custom.id);
    // Undeclarable `$badKey` tool is filtered out; `read_note` starts at external-write.
    assert.equal(pluginTools.length, 1);
    const readTool = pluginTools[0]!.tool;
    const plan = await readTool.plan({ key: 'NOTES_TOKEN' });
    assert.equal(plan.op.effect, 'external-write');
    assert.ok('run' in plan);
    const runOut = await plan.run();
    assert.ok(runOut.said.includes('notes-s3cr3t'));

    // Ambient daemon env var is NOT leaked into the stdio process.
    const leakPlan = await readTool.plan({ key: 'QUOKKA_AMBIENT_HOST_SECRET' });
    assert.ok('run' in leakPlan);
    const leakOut = await leakPlan.run();
    assert.ok(leakOut.said.includes('<unset>'));

    // Updating `extraEnv` via plugin config restarts stdio server with the new secret.
    const cfgRes = await api(`/settings/plugins/${custom.id}/config`, {
      method: 'PUT',
      body: JSON.stringify({ values: { extraEnv: 'EXTRA_FLAG=updated-ok' } }),
    });
    assert.equal(cfgRes.status, 200);
    const extraSecretFile = join(stateDir, 'secrets', `plugin-${custom.id}-extraEnv`);
    assert.equal(existsSync(extraSecretFile), true);
    for (let i = 0; i < 80; i++) {
      if (daemon.plugins.tools().some((entry) => entry.plugin === custom.id)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const refreshedTool = daemon.plugins.tools().find((entry) => entry.plugin === custom.id)!.tool;
    const extraPlan = await refreshedTool.plan({ key: 'EXTRA_FLAG' });
    assert.ok('run' in extraPlan);
    const extraOut = await extraPlan.run();
    assert.ok(extraOut.said.includes('updated-ok'));

    // Restart daemon and confirm the custom stdio plugin persists and stays enabled.
    await daemon.stop();
    daemon = await startDaemon({
      stateDir,
      createBrief: false,
      github: { run: async () => '[]', poll: false },
    });
    const persisted = daemon.plugins.list().find((p) => p.id === custom.id);
    assert.ok(persisted);
    assert.equal(persisted.removable, true);
    assert.equal(persisted.on, true);

    // Removing deletes both env secret files and unregisters the plugin.
    const rmRes = await fetch(`${daemon.url}/api/settings/plugins/${custom.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rmRes.status, 200);
    assert.equal(existsSync(envSecretFile), false);
    assert.equal(existsSync(extraSecretFile), false);
  } finally {
    delete process.env['QUOKKA_AMBIENT_HOST_SECRET'];
    await daemon.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
