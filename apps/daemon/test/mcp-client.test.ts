import assert from 'node:assert/strict';
import test from 'node:test';
import {
  McpAuthError,
  McpClient,
  isMcpInputSchemaDeclarable,
  normalizeMcpInputSchema,
} from '../src/mcp/client.ts';

test('normalizeMcpInputSchema and isMcpInputSchemaDeclarable sanitize MCP tool schemas', () => {
  const normalized = normalizeMcpInputSchema({ type: 'object' });
  assert.deepEqual(normalized, { type: 'object', properties: {} });
  assert.equal(isMcpInputSchemaDeclarable(normalized), true);
  assert.equal(
    isMcpInputSchemaDeclarable({
      type: 'object',
      properties: { $vectorSearch: { type: 'string' } },
    }),
    false,
  );
});

test('stdio MCP client handshakes, paginates tools/list, calls tools, isolates env, and tracks notifications', async () => {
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
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'mock-stdio', version: '1.0' }
          }
        }) + '\\n');
      } else if (msg.method === 'tools/list') {
        const cursor = msg.params && msg.params.cursor;
        const result = !cursor
          ? { tools: [{ name: 'list_items', description: 'List items', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }], nextCursor: 'p2' }
          : { tools: [{ name: 'echo_env', description: 'Echo env', inputSchema: { type: 'object', properties: { key: { type: 'string' } } } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
      } else if (msg.method === 'tools/call') {
        const key = msg.params.arguments && msg.params.arguments.key;
        if (key === '__notify__') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\\n');
        }
        const val = key ? (process.env[key] || '<unset>') : 'ok';
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: val }] }
        }) + '\\n');
      }
    });
  `;
  process.env['QUOKKA_SECRET_SHOULD_NOT_LEAK'] = 'top-secret';
  const client = new McpClient({
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', script],
    env: { DECLARED_VAR: 'hello-mcp' },
  });
  let toolsChanged = 0;
  client.onToolsChanged(() => {
    toolsChanged++;
  });
  try {
    const info = await client.connect();
    assert.equal(info.name, 'mock-stdio');

    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['list_items', 'echo_env'],
    );
    // Schema missing `properties` is normalized automatically.
    assert.deepEqual(tools[0]!.inputSchema, { type: 'object', properties: {} });
    assert.equal(tools[0]!.annotations?.readOnlyHint, true);

    const declared = await client.callTool('echo_env', { key: 'DECLARED_VAR' });
    assert.equal(declared.content[0]?.text, 'hello-mcp');

    const leaked = await client.callTool('echo_env', { key: 'QUOKKA_SECRET_SHOULD_NOT_LEAK' });
    assert.equal(leaked.content[0]?.text, '<unset>');

    await client.callTool('echo_env', { key: '__notify__' });
    assert.equal(toolsChanged, 1);
  } finally {
    delete process.env['QUOKKA_SECRET_SHOULD_NOT_LEAK'];
    await client.close();
  }
});

test('stdio MCP client surfaces stderr tail when server exits before handshake', async () => {
  const client = new McpClient({
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.stderr.write("missing-config-file\\n"); process.exit(1);'],
  });
  await assert.rejects(
    () => client.connect(),
    (err: unknown) => err instanceof Error && err.message.includes('missing-config-file'),
  );
  await client.close();
});

test('Streamable HTTP MCP client supports JSON, SSE, Mcp-Session-Id, DELETE teardown, and 401 token refresh', async () => {
  let token = 'expired-token';
  let refreshed = 0;
  let deletedSession: string | null = null;
  let seenSession: string | null = null;

  const client = new McpClient({
    transport: 'http',
    url: 'https://mcp.example.test/mcp',
    getToken: () => token,
    refreshToken: async () => {
      refreshed++;
      token = 'fresh-token';
      return token;
    },
    fetch: async (_input, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'DELETE') {
        deletedSession = headers.get('mcp-session-id');
        return new Response(null, { status: 204 });
      }
      if (headers.get('authorization') !== 'Bearer fresh-token') {
        return new Response('unauthorized', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
          },
        });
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
              serverInfo: { name: 'mock-http', version: '2.0' },
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-42' },
          },
        );
      }
      if (body.method === 'notifications/initialized') {
        seenSession = headers.get('mcp-session-id');
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        seenSession = headers.get('mcp-session-id');
        const sse = [
          ': keepalive',
          '',
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
          '',
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'search_docs',
                  description: 'Search docs',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          })}`,
          '',
        ].join('\n');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const info = await client.connect();
  assert.equal(info.name, 'mock-http');
  assert.equal(refreshed, 1);

  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0]!.name, 'search_docs');
  assert.equal(seenSession, 'sess-42');

  await client.close();
  assert.equal(deletedSession, 'sess-42');
});

test('Streamable HTTP MCP client throws McpAuthError when 401 cannot be refreshed', async () => {
  const client = new McpClient({
    transport: 'http',
    url: 'https://mcp.example.test/mcp',
    fetch: async () => new Response('nope', { status: 401 }),
  });
  await assert.rejects(() => client.connect(), McpAuthError);
});
