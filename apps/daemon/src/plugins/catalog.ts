// Static plugin catalog loader (PRODUCT 7).
// The official catalog ships with the app as a static JSON file (never a hosted service of ours).
// Entries declare what they reach, their effect kinds, and (for official entries) audited tool
// effect overrides. All user-facing copy resolves through the string catalog.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from '@quokka/plugin-sdk';
import { EFFECT_KINDS, type EffectKind } from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';
import {
  mcpPlugin,
  type McpHttpSpec,
  type McpPluginOptions,
  type McpPluginSpec,
  type McpStdioSpec,
} from '../mcp/plugin.ts';

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VALID_EFFECTS = new Set<string>(EFFECT_KINDS);

export interface CatalogEntry {
  id: string;
  /** String catalog key for the display name (preferred for official entries). */
  nameKey?: StringKey;
  /** Plain fallback name for third-party catalogs. */
  name?: string;
  summaryKey?: StringKey;
  summary?: string;
  services: string[];
  effects: EffectKind[];
  toolEffects?: Record<string, EffectKind>;
  prompt?: string;
  server: McpHttpSpec | McpStdioSpec;
}

export interface CatalogDocument {
  version: 1;
  official: boolean;
  plugins: CatalogEntry[];
}

const DEFAULT_CATALOG_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../catalog/official.json',
);

function assertEffectKind(value: unknown, context: string): EffectKind {
  if (typeof value !== 'string' || !VALID_EFFECTS.has(value)) {
    throw new Error(`${context}: invalid effect kind ${String(value)}`);
  }
  return value as EffectKind;
}

/** Parse and validate a static catalog JSON document. */
export function parseCatalog(
  raw: unknown,
  options: { allowHttpLoopback?: boolean } = {},
): CatalogDocument {
  if (!raw || typeof raw !== 'object') throw new Error('catalog must be an object');
  const doc = raw as Record<string, unknown>;
  if (doc['version'] !== 1)
    throw new Error(`unsupported catalog version: ${String(doc['version'])}`);
  const official = doc['official'] === true;
  if (!Array.isArray(doc['plugins'])) throw new Error('catalog.plugins must be an array');

  const seen = new Set<string>();
  const plugins: CatalogEntry[] = [];

  for (const item of doc['plugins']) {
    if (!item || typeof item !== 'object') throw new Error('catalog entry must be an object');
    const entry = item as Record<string, unknown>;
    const id = entry['id'];
    if (typeof id !== 'string' || !ID_RE.test(id))
      throw new Error(`bad catalog plugin id: ${String(id)}`);
    if (seen.has(id)) throw new Error(`duplicate catalog plugin id: ${id}`);
    seen.add(id);

    const nameKey =
      typeof entry['nameKey'] === 'string' ? (entry['nameKey'] as StringKey) : undefined;
    const name = typeof entry['name'] === 'string' ? entry['name'] : undefined;
    if (!nameKey && !name) throw new Error(`catalog ${id}: missing name or nameKey`);

    const summaryKey =
      typeof entry['summaryKey'] === 'string' ? (entry['summaryKey'] as StringKey) : undefined;
    const summary = typeof entry['summary'] === 'string' ? entry['summary'] : undefined;
    if (!summaryKey && !summary) throw new Error(`catalog ${id}: missing summary or summaryKey`);

    if (
      !Array.isArray(entry['services']) ||
      !entry['services'].every((s) => typeof s === 'string')
    ) {
      throw new Error(`catalog ${id}: services must be string[]`);
    }
    if (!Array.isArray(entry['effects'])) {
      throw new Error(`catalog ${id}: effects must be EffectKind[]`);
    }
    const effects = entry['effects'].map((e) => assertEffectKind(e, `catalog ${id}`));

    let toolEffects: Record<string, EffectKind> | undefined;
    if (entry['toolEffects'] !== undefined) {
      if (
        !entry['toolEffects'] ||
        typeof entry['toolEffects'] !== 'object' ||
        Array.isArray(entry['toolEffects'])
      ) {
        throw new Error(`catalog ${id}: toolEffects must be a record`);
      }
      toolEffects = {};
      for (const [k, v] of Object.entries(entry['toolEffects'] as Record<string, unknown>)) {
        toolEffects[k] = assertEffectKind(v, `catalog ${id}.toolEffects.${k}`);
      }
    }

    const rawServer = entry['server'];
    if (!rawServer || typeof rawServer !== 'object') {
      throw new Error(`catalog ${id}: missing server`);
    }
    const srv = rawServer as Record<string, unknown>;
    let server: McpHttpSpec | McpStdioSpec;
    if (srv['transport'] === 'http') {
      if (typeof srv['url'] !== 'string') throw new Error(`catalog ${id}: missing server.url`);
      const parsedUrl = new URL(srv['url']);
      const okLoopback =
        options.allowHttpLoopback === true &&
        parsedUrl.protocol === 'http:' &&
        (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
      if (parsedUrl.protocol !== 'https:' && !okLoopback) {
        throw new Error(`catalog ${id}: remote MCP endpoint must use https://`);
      }
      const auth = srv['auth'];
      if (auth !== 'oauth' && auth !== 'bearer' && auth !== 'none') {
        throw new Error(`catalog ${id}: invalid server.auth ${String(auth)}`);
      }
      server = {
        transport: 'http',
        url: srv['url'],
        auth,
        ...(Array.isArray(srv['scopes']) && srv['scopes'].every((s) => typeof s === 'string')
          ? { scopes: srv['scopes'] }
          : {}),
        ...(typeof srv['clientId'] === 'string' && srv['clientId']
          ? { clientId: srv['clientId'] }
          : {}),
      };
    } else if (srv['transport'] === 'stdio') {
      if (typeof srv['command'] !== 'string' || !srv['command']) {
        throw new Error(`catalog ${id}: missing server.command`);
      }
      server = {
        transport: 'stdio',
        command: srv['command'],
        ...(Array.isArray(srv['args']) && srv['args'].every((s) => typeof s === 'string')
          ? { args: srv['args'] }
          : {}),
        ...(srv['env'] && typeof srv['env'] === 'object' && !Array.isArray(srv['env'])
          ? { env: srv['env'] as Record<string, string> }
          : {}),
      };
    } else {
      throw new Error(`catalog ${id}: unsupported transport ${String(srv['transport'])}`);
    }

    plugins.push({
      id,
      ...(nameKey ? { nameKey } : {}),
      ...(name ? { name } : {}),
      ...(summaryKey ? { summaryKey } : {}),
      ...(summary ? { summary } : {}),
      services: entry['services'] as string[],
      effects,
      ...(toolEffects ? { toolEffects } : {}),
      ...(typeof entry['prompt'] === 'string' ? { prompt: entry['prompt'] } : {}),
      server,
    });
  }

  return { version: 1, official, plugins };
}

function resolveCatalogPath(explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = process.env['QUOKKA_CATALOG_PATH']?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync(DEFAULT_CATALOG_PATH)) return DEFAULT_CATALOG_PATH;
  const besideBundle = join(dirname(fileURLToPath(import.meta.url)), 'catalog', 'official.json');
  if (existsSync(besideBundle)) return besideBundle;
  return DEFAULT_CATALOG_PATH;
}

/** Load and validate the bundled official static catalog. */
export function loadOfficialCatalog(path?: string): CatalogDocument {
  const raw = JSON.parse(readFileSync(resolveCatalogPath(path), 'utf8')) as unknown;
  return parseCatalog(raw);
}

const resolveString = (key: StringKey): string => (t as (k: StringKey) => string)(key);

/** Materialize catalog entries as Quokka Plugin instances. */
export function catalogPlugins(catalog: CatalogDocument, options: McpPluginOptions = {}): Plugin[] {
  return catalog.plugins.map((entry) => {
    const spec: McpPluginSpec = {
      id: entry.id,
      name: entry.nameKey ? resolveString(entry.nameKey) : (entry.name ?? entry.id),
      summary: entry.summaryKey ? resolveString(entry.summaryKey) : (entry.summary ?? ''),
      official: catalog.official,
      services: entry.services,
      effects: entry.effects,
      ...(entry.toolEffects ? { toolEffects: entry.toolEffects } : {}),
      ...(entry.prompt ? { prompt: entry.prompt } : {}),
      server: entry.server,
    };
    return mcpPlugin(spec, options);
  });
}
