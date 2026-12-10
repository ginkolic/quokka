// User-added custom MCP servers — remote Streamable HTTP or local stdio command (PRODUCT 7).
// Metadata is stored in the SQLite ledger (`plugins.custom`), while stdio env secrets live only
// in owner-only `secrets/plugin-<id>-env.json`. Always treated as non-official (`official: false`)
// so every tool starts at external-write regardless of annotations, and removable at any time.
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, isAbsolute } from 'node:path';
import { validateMcpServerConfig } from '@earendil-works/pi-mcp';
import type { Plugin } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import { isBlockedEnvKey, isValidEnvKey, mcpPlugin, type McpPluginOptions } from '../mcp/plugin.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';

export const CUSTOM_MCP_KEY = 'plugins.custom';
export const MAX_CUSTOM_MCP = 20;
const NAME_MAX = 60;
const URL_MAX = 2048;
const COMMAND_MAX = 512;
const MAX_ARGS = 64;
const ARG_MAX = 2048;
const CWD_MAX = 1024;
const MAX_ENV_KEYS = 32;
const ENV_VALUE_MAX = 2048;

export interface CustomHttpMcpRecord {
  id: string;
  name: string;
  transport: 'http';
  url: string;
  auth: 'oauth' | 'bearer' | 'none';
}

export interface CustomStdioMcpRecord {
  id: string;
  name: string;
  transport: 'stdio';
  command: string;
  args?: string[];
  cwd?: string;
  /** Declared secret env var names (values live only in owner-only `secrets/plugin-<id>-env.json`). */
  envKeys?: string[];
}

export type CustomMcpRecord = CustomHttpMcpRecord | CustomStdioMcpRecord;

export interface ParsedCustomMcpSubmission {
  record: CustomMcpRecord;
  /** Secret env vars to write into `secrets/plugin-<id>-env.json` (never stored in SQLite). */
  secretEnv?: Record<string, string>;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipKind = isIP(host);
  if (ipKind === 4) {
    const parts = host.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipKind === 6) {
    if (host === '::1' || host === '::') return true;
    if (/^(?:fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) return true;
    if (host.startsWith('64:ff9b:') || host.startsWith('2002:')) return true;
    if (host.startsWith('::ffff:')) {
      const rest = host.slice(7);
      if (isIP(rest) === 4) return isBlockedHost(rest);
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
      if (hex) {
        const hi = parseInt(hex[1]!, 16);
        const lo = parseInt(hex[2]!, 16);
        return isBlockedHost(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
      return true;
    }
  }
  return false;
}

export function loadCustomMcpRecords(ledger: Ledger): CustomMcpRecord[] {
  const raw = ledger.setting(CUSTOM_MCP_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: CustomMcpRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r['id'] !== 'string' || typeof r['name'] !== 'string') continue;
      if (r['transport'] === 'stdio') {
        if (typeof r['command'] !== 'string' || !r['command']) continue;
        const args =
          Array.isArray(r['args']) && r['args'].every((a) => typeof a === 'string')
            ? (r['args'] as string[])
            : undefined;
        const cwd = typeof r['cwd'] === 'string' && r['cwd'] ? r['cwd'] : undefined;
        const envKeys =
          Array.isArray(r['envKeys']) && r['envKeys'].every((k) => typeof k === 'string')
            ? (r['envKeys'] as string[])
            : undefined;
        out.push({
          id: r['id'],
          name: r['name'],
          transport: 'stdio',
          command: r['command'],
          ...(args && args.length > 0 ? { args } : {}),
          ...(cwd ? { cwd } : {}),
          ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
        });
        continue;
      }
      if (
        (r['transport'] === undefined || r['transport'] === 'http') &&
        typeof r['url'] === 'string' &&
        (r['auth'] === 'oauth' || r['auth'] === 'bearer' || r['auth'] === 'none')
      ) {
        out.push({
          id: r['id'],
          name: r['name'],
          transport: 'http',
          url: r['url'],
          auth: r['auth'],
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomMcpRecords(ledger: Ledger, records: CustomMcpRecord[]): void {
  if (records.length === 0) {
    ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(CUSTOM_MCP_KEY);
  } else {
    ledger.setSetting(CUSTOM_MCP_KEY, JSON.stringify(records));
  }
}

function makePluginId(name: string, hint: string, taken: Set<string>): string {
  const slugSource = `${name} ${hint}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  const base = slugSource ? `custom-${slugSource}` : 'custom-mcp';
  for (let i = 0; i < 10; i++) {
    const suffix = randomBytes(2).toString('hex');
    const candidate = `${base.slice(0, 27)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `custom-${randomBytes(6).toString('hex')}`;
}

function sameStdioSpec(
  a: Pick<CustomStdioMcpRecord, 'command' | 'args' | 'cwd'>,
  b: Pick<CustomStdioMcpRecord, 'command' | 'args' | 'cwd'>,
): boolean {
  if (a.command !== b.command) return false;
  if ((a.cwd ?? '') !== (b.cwd ?? '')) return false;
  const argsA = a.args ?? [];
  const argsB = b.args ?? [];
  if (argsA.length !== argsB.length) return false;
  return argsA.every((item, idx) => item === argsB[idx]);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function parseCustomMcpSubmission(
  body: unknown,
  existing: CustomMcpRecord[],
  takenIds: Set<string>,
  options: { allowHttpLoopback?: boolean } = {},
): ParsedCustomMcpSubmission {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new UserError(t('api.badBody'));
  }
  if (existing.length >= MAX_CUSTOM_MCP) {
    throw new UserError(t('plugin.custom.tooMany', { max: MAX_CUSTOM_MCP }));
  }
  const input = body as Record<string, unknown>;
  const name = typeof input['name'] === 'string' ? input['name'].trim() : '';
  if (!name || name.length > NAME_MAX) {
    throw new UserError(t('plugin.custom.badName'));
  }

  const rawTransport = input['transport'];
  const transport =
    rawTransport === 'stdio'
      ? 'stdio'
      : rawTransport === undefined || rawTransport === 'http'
        ? 'http'
        : undefined;
  if (!transport) {
    throw new UserError(t('api.badBody'));
  }

  if (transport === 'stdio') {
    const command = typeof input['command'] === 'string' ? input['command'].trim() : '';
    if (!command || command.length > COMMAND_MAX || hasControlChars(command)) {
      throw new UserError(t('plugin.custom.badCommand'));
    }

    let args: string[] | undefined;
    if (input['args'] !== undefined) {
      if (!Array.isArray(input['args']) || input['args'].length > MAX_ARGS) {
        throw new UserError(t('plugin.custom.badArgs'));
      }
      const cleaned: string[] = [];
      for (const item of input['args']) {
        if (typeof item !== 'string' || item.length > ARG_MAX || item.includes('\0')) {
          throw new UserError(t('plugin.custom.badArgs'));
        }
        cleaned.push(item);
      }
      if (cleaned.length > 0) args = cleaned;
    }

    let cwd: string | undefined;
    if (input['cwd'] !== undefined && input['cwd'] !== '') {
      if (typeof input['cwd'] !== 'string') {
        throw new UserError(t('plugin.custom.badCwd'));
      }
      const trimmedCwd = input['cwd'].trim();
      if (trimmedCwd) {
        if (trimmedCwd.length > CWD_MAX || hasControlChars(trimmedCwd) || !isAbsolute(trimmedCwd)) {
          throw new UserError(t('plugin.custom.badCwd'));
        }
        try {
          if (!statSync(trimmedCwd).isDirectory()) {
            throw new UserError(t('plugin.custom.badCwd'));
          }
        } catch (err) {
          if (err instanceof UserError) throw err;
          throw new UserError(t('plugin.custom.badCwd'));
        }
        cwd = trimmedCwd;
      }
    }

    let secretEnv: Record<string, string> | undefined;
    if (input['env'] !== undefined) {
      if (!input['env'] || typeof input['env'] !== 'object' || Array.isArray(input['env'])) {
        throw new UserError(t('plugin.custom.badEnv'));
      }
      const entries = Object.entries(input['env'] as Record<string, unknown>);
      if (entries.length > MAX_ENV_KEYS) {
        throw new UserError(t('plugin.custom.badEnv'));
      }
      const cleanedEnv: Record<string, string> = {};
      for (const [key, value] of entries) {
        if (
          !isValidEnvKey(key) ||
          isBlockedEnvKey(key) ||
          typeof value !== 'string' ||
          value.length > ENV_VALUE_MAX ||
          value.includes('\0')
        ) {
          throw new UserError(t('plugin.custom.badEnv'));
        }
        cleanedEnv[key] = value;
      }
      if (Object.keys(cleanedEnv).length > 0) secretEnv = cleanedEnv;
    }

    const piChecked = validateMcpServerConfig('custom', {
      type: 'stdio',
      command,
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(secretEnv ? { env: secretEnv } : {}),
    });
    if (piChecked.kind !== 'stdio') {
      throw new UserError(t('plugin.custom.badCommand'));
    }

    if (
      existing.some(
        (item) =>
          item.transport === 'stdio' &&
          sameStdioSpec(item, {
            command,
            ...(args ? { args } : {}),
            ...(cwd ? { cwd } : {}),
          }),
      )
    ) {
      throw new UserError(t('plugin.custom.duplicateStdio'));
    }

    const id = makePluginId(name, basename(command), takenIds);
    const envKeys = secretEnv ? Object.keys(secretEnv) : undefined;
    const record: CustomStdioMcpRecord = {
      id,
      name,
      transport: 'stdio',
      command,
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(envKeys ? { envKeys } : {}),
    };
    return { record, ...(secretEnv ? { secretEnv } : {}) };
  }

  const rawUrl = typeof input['url'] === 'string' ? input['url'].trim() : '';
  if (!rawUrl || rawUrl.length > URL_MAX) {
    throw new UserError(t('plugin.custom.badUrl'));
  }
  const auth = input['auth'];
  if (auth !== 'oauth' && auth !== 'bearer' && auth !== 'none') {
    throw new UserError(t('api.badBody'));
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UserError(t('plugin.custom.badUrl'));
  }

  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  const okLoopback =
    options.allowHttpLoopback === true && parsed.protocol === 'http:' && isLoopback;
  if (parsed.protocol !== 'https:' && !okLoopback) {
    throw new UserError(t('plugin.custom.badUrl'));
  }
  if (parsed.username || parsed.password) {
    throw new UserError(t('plugin.custom.badUrl'));
  }
  if (!okLoopback && isBlockedHost(parsed.hostname)) {
    throw new UserError(t('plugin.custom.blockedHost'));
  }

  const normalizedUrl = parsed.toString();
  if (existing.some((item) => item.transport === 'http' && item.url === normalizedUrl)) {
    throw new UserError(t('plugin.custom.duplicate'));
  }

  const id = makePluginId(name, parsed.hostname, takenIds);
  return {
    record: { id, name, transport: 'http', url: normalizedUrl, auth },
  };
}

export function parseCustomMcpInput(
  body: unknown,
  existing: CustomMcpRecord[],
  takenIds: Set<string>,
  options: { allowHttpLoopback?: boolean } = {},
): CustomMcpRecord {
  return parseCustomMcpSubmission(body, existing, takenIds, options).record;
}

export function customMcpAuditTarget(record: CustomMcpRecord): {
  where: string;
  preview: string;
} {
  if (record.transport === 'stdio') {
    const cmdLine = [record.command, ...(record.args ?? [])].join(' ');
    const envNote =
      record.envKeys && record.envKeys.length > 0 ? ` · env: ${record.envKeys.join(', ')}` : '';
    return {
      where: basename(record.command),
      preview: `${record.name} · ${cmdLine}${envNote}`,
    };
  }
  const host = new URL(record.url).host;
  return {
    where: host,
    preview: `${record.name} · ${record.url}`,
  };
}

export function customMcpPlugin(record: CustomMcpRecord, options: McpPluginOptions = {}): Plugin {
  if (record.transport === 'stdio') {
    const rawCommand = [record.command, ...(record.args ?? [])].join(' ');
    const commandLabel = rawCommand.length > 80 ? `${rawCommand.slice(0, 77)}…` : rawCommand;
    return mcpPlugin(
      {
        id: record.id,
        name: record.name,
        summary: t('plugin.custom.stdioSummary', { command: commandLabel }),
        // Custom local MCP servers are never part of the official catalog (PRODUCT 5).
        official: false,
        services: [],
        effects: ['external-write'],
        server: {
          transport: 'stdio',
          command: record.command,
          ...(record.args ? { args: record.args } : {}),
          ...(record.cwd ? { cwd: record.cwd } : {}),
        },
      },
      options,
    );
  }
  const host = new URL(record.url).host;
  return mcpPlugin(
    {
      id: record.id,
      name: record.name,
      summary: t('plugin.custom.summary', { host }),
      // Custom remote MCP servers are never part of the official catalog (PRODUCT 5).
      official: false,
      services: [host],
      effects: ['external-write'],
      server: {
        transport: 'http',
        url: record.url,
        auth: record.auth,
      },
    },
    options,
  );
}
