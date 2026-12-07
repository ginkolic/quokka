// User-added custom remote MCP servers (PRODUCT 7).
// Stored in the SQLite ledger (`plugins.custom`), always treated as non-official (`official: false`)
// so every tool starts at external-write regardless of annotations, and removable at any time.
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Plugin } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import { mcpPlugin, type McpPluginOptions } from '../mcp/plugin.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';

export const CUSTOM_MCP_KEY = 'plugins.custom';
export const MAX_CUSTOM_MCP = 20;
const NAME_MAX = 60;
const URL_MAX = 2048;

export interface CustomMcpRecord {
  id: string;
  name: string;
  url: string;
  auth: 'oauth' | 'bearer' | 'none';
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
      if (
        typeof r['id'] === 'string' &&
        typeof r['name'] === 'string' &&
        typeof r['url'] === 'string' &&
        (r['auth'] === 'oauth' || r['auth'] === 'bearer' || r['auth'] === 'none')
      ) {
        out.push({ id: r['id'], name: r['name'], url: r['url'], auth: r['auth'] });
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

function makePluginId(name: string, host: string, taken: Set<string>): string {
  const slugSource = `${name} ${host}`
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

export function parseCustomMcpInput(
  body: unknown,
  existing: CustomMcpRecord[],
  takenIds: Set<string>,
  options: { allowHttpLoopback?: boolean } = {},
): CustomMcpRecord {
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
  if (existing.some((item) => item.url === normalizedUrl)) {
    throw new UserError(t('plugin.custom.duplicate'));
  }

  const id = makePluginId(name, parsed.hostname, takenIds);
  return { id, name, url: normalizedUrl, auth };
}

export function customMcpPlugin(record: CustomMcpRecord, options: McpPluginOptions = {}): Plugin {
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
