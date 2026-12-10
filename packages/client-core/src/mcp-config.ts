// Shared custom MCP form helpers across Web, Desktop, and Mobile:
// - `parseMcpServersJson`: accepts standard `mcpServers` / `servers` / single-entry JSON snippets
//   copied from Claude Desktop, Cursor, Windsurf, or VS Code so users can review every field
//   before adding (DESIGN 1.3).
// - `parseArgsText` / `formatArgsText`: shell-like argument quoting for stdio commands.
// - `parseEnvText` / `formatEnvText`: multi-line KEY=VALUE env var editing.
// - `STDIO_MCP_TEMPLATES`: curated quick-fill presets (always added as non-official custom plugins).

export type ParsedMcpEntry =
  | {
      name: string;
      transport: 'stdio';
      command: string;
      args: string[];
      cwd?: string;
      env: Record<string, string>;
    }
  | {
      name: string;
      transport: 'http';
      url: string;
      auth: 'oauth' | 'bearer' | 'none';
    };

export type ParseMcpServersResult = { ok: true; entries: ParsedMcpEntry[] } | { ok: false };

export interface StdioMcpTemplate {
  id: 'playwright' | 'sqlite' | 'filesystem';
  labelKey:
    | 'settings.plugins.templatePlaywright'
    | 'settings.plugins.templateSqlite'
    | 'settings.plugins.templateFilesystem';
  command: string;
  args: readonly string[];
}

export const STDIO_MCP_TEMPLATES: readonly StdioMcpTemplate[] = [
  {
    id: 'playwright',
    labelKey: 'settings.plugins.templatePlaywright',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
  },
  {
    id: 'sqlite',
    labelKey: 'settings.plugins.templateSqlite',
    command: 'uvx',
    args: ['mcp-server-sqlite', '--db-path', '/path/to/database.db'],
  },
  {
    id: 'filesystem',
    labelKey: 'settings.plugins.templateFilesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/folder'],
  },
];

/** Split a command-argument line respecting single quotes, double quotes, and backslash escapes. */
export function parseArgsText(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let tokenStarted = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === '\\' && i + 1 < raw.length && /["\\]/.test(raw[i + 1]!)) {
        current += raw[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      current += raw[++i]!;
      tokenStarted = true;
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(current);
  return args;
}

/** Format argument array back into a readable single-line string, quoting entries with spaces. */
export function formatArgsText(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg === '') return '""';
      if (/[\s"']/.test(arg)) {
        return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

/** Parse multi-line `KEY=VALUE` text into a string map, ignoring blank lines and `#` comments. */
export function parseEnvText(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1);
    if (key) out[key] = value;
  }
  return out;
}

export function formatEnvText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseEntryObject(name: string, obj: Record<string, unknown>): ParsedMcpEntry | undefined {
  const command = typeof obj['command'] === 'string' ? obj['command'].trim() : '';
  if (command) {
    const rawArgs = obj['args'];
    const args: string[] = [];
    if (Array.isArray(rawArgs)) {
      for (const item of rawArgs) {
        if (typeof item !== 'string') return undefined;
        args.push(item);
      }
    } else if (rawArgs !== undefined) {
      return undefined;
    }
    const cwd = typeof obj['cwd'] === 'string' && obj['cwd'].trim() ? obj['cwd'].trim() : undefined;
    const env: Record<string, string> = {};
    if (isPlainRecord(obj['env'])) {
      for (const [key, value] of Object.entries(obj['env'])) {
        if (typeof value === 'string') env[key] = value;
      }
    }
    return {
      name: name.slice(0, 60),
      transport: 'stdio',
      command,
      args,
      ...(cwd ? { cwd } : {}),
      env,
    };
  }

  const rawUrl =
    typeof obj['url'] === 'string'
      ? obj['url'].trim()
      : typeof obj['serverUrl'] === 'string'
        ? obj['serverUrl'].trim()
        : '';
  if (rawUrl) {
    let auth: 'oauth' | 'bearer' | 'none' = 'oauth';
    if (obj['auth'] === 'oauth' || obj['auth'] === 'bearer' || obj['auth'] === 'none') {
      auth = obj['auth'];
    } else if (isPlainRecord(obj['headers'])) {
      const hasAuthHeader = Object.keys(obj['headers']).some(
        (key) => key.toLowerCase() === 'authorization',
      );
      if (hasAuthHeader) auth = 'bearer';
    }
    return {
      name: name.slice(0, 60),
      transport: 'http',
      url: rawUrl,
      auth,
    };
  }
  return undefined;
}

/**
 * Parse a pasted JSON snippet in `mcpServers`, `servers`, keyed map, or single-server format.
 * Returns normalized entries for pre-filling the Add Custom MCP form.
 */
export function parseMcpServersJson(raw: string): ParseMcpServersResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Allow pasting a single `"name": { ... }` property fragment from inside `mcpServers`.
    try {
      parsed = JSON.parse(`{${trimmed.replace(/,\s*$/, '')}}`);
    } catch {
      return { ok: false };
    }
  }
  if (!isPlainRecord(parsed)) return { ok: false };

  const single = parseEntryObject('', parsed);
  if (single) return { ok: true, entries: [single] };

  const container = isPlainRecord(parsed['mcpServers'])
    ? parsed['mcpServers']
    : isPlainRecord(parsed['servers'])
      ? parsed['servers']
      : parsed;

  const entries: ParsedMcpEntry[] = [];
  for (const [key, value] of Object.entries(container)) {
    if (!isPlainRecord(value)) continue;
    const entry = parseEntryObject(key.trim(), value);
    if (entry) entries.push(entry);
  }
  return entries.length > 0 ? { ok: true, entries } : { ok: false };
}
