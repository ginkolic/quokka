import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatArgsText,
  formatEnvText,
  parseArgsText,
  parseEnvText,
  parseMcpServersJson,
} from '../src/mcp-config.ts';

test('parseArgsText and formatArgsText preserve quoted paths and escapes', () => {
  const args = parseArgsText(
    `-y @modelcontextprotocol/server-filesystem "/Users/me/My Notes" 'two words'`,
  );
  assert.deepEqual(args, [
    '-y',
    '@modelcontextprotocol/server-filesystem',
    '/Users/me/My Notes',
    'two words',
  ]);
  const formatted = formatArgsText(args);
  assert.deepEqual(parseArgsText(formatted), args);
});

test('parseEnvText and formatEnvText ignore comments and preserve = inside values', () => {
  const parsed = parseEnvText('# comment\nAPI_KEY=abc=123\n\nOBSIDIAN_VAULT=/Users/me/Vault\n');
  assert.deepEqual(parsed, {
    API_KEY: 'abc=123',
    OBSIDIAN_VAULT: '/Users/me/Vault',
  });
  assert.deepEqual(parseEnvText(formatEnvText(parsed)), parsed);
});

test('parseMcpServersJson handles mcpServers, servers, fragments, and single objects', () => {
  const claude = parseMcpServersJson(
    JSON.stringify({
      mcpServers: {
        playwright: {
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest'],
          env: { HEADLESS: '1' },
        },
        docs: {
          url: 'https://docs.example.com/mcp',
          headers: { Authorization: 'Bearer tok' },
        },
      },
    }),
  );
  assert.equal(claude.ok, true);
  if (!claude.ok) return;
  assert.equal(claude.entries.length, 2);
  assert.deepEqual(claude.entries[0], {
    name: 'playwright',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: { HEADLESS: '1' },
  });
  assert.deepEqual(claude.entries[1], {
    name: 'docs',
    transport: 'http',
    url: 'https://docs.example.com/mcp',
    auth: 'bearer',
  });

  const vscode = parseMcpServersJson(
    JSON.stringify({
      servers: {
        sqlite: { command: 'uvx', args: ['mcp-server-sqlite', '--db-path', '/tmp/a.db'] },
      },
    }),
  );
  assert.equal(vscode.ok, true);
  if (vscode.ok) assert.equal(vscode.entries[0]!.name, 'sqlite');

  const fragment = parseMcpServersJson(
    '"notes": { "command": "node", "args": ["/opt/notes-mcp.js"] },',
  );
  assert.equal(fragment.ok, true);
  if (fragment.ok) {
    assert.equal(fragment.entries[0]!.name, 'notes');
    assert.equal(fragment.entries[0]!.transport, 'stdio');
  }

  const single = parseMcpServersJson('{"url":"https://mcp.example.com/mcp"}');
  assert.equal(single.ok, true);
  if (single.ok) {
    assert.equal(single.entries[0]!.transport, 'http');
    assert.equal(single.entries[0]!.name, '');
  }

  assert.deepEqual(parseMcpServersJson('not json'), { ok: false });
  assert.deepEqual(parseMcpServersJson('{"foo":"bar"}'), { ok: false });
});
