// The main assistant's web tools: read-only web search and public page reading.
// Both go through the approval gate for auditability and return untrusted content marked as data.
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { UserError, type PluginTool } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import { fetchPage, parsePublicUrl, type FetchFn, type LookupFn } from './fetch.ts';
import { runSearch, type SearchConfig } from './search.ts';

const QUERY_MAX = 400;
const DEFAULT_LIMIT = 5;
const LIMIT_MAX = 10;

const searchParams = obj({
  query: str({ description: 'What to search for on the web.' }),
  limit: opt(int({ description: 'How many results to return (1 to 10; 5 by default).' })),
});

const fetchParams = obj({
  url: str({ description: 'The public http or https URL to read.' }),
});

export interface WebToolDeps {
  config: () => SearchConfig;
  fetch?: FetchFn;
  lookup?: LookupFn;
  redact: (text: string) => string;
  timeoutMs?: number;
}

const cut = (value: string, max: number) => {
  const s = value.trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

function hostOf(raw: unknown): string {
  if (typeof raw !== 'string') return t('web.aPage');
  try {
    return new URL(raw.trim()).hostname || t('web.aPage');
  } catch {
    return t('web.aPage');
  }
}

const SEARCH_PROVIDER_WHERE = {
  auto: 'plugin.web.providerAuto',
  tavily: 'plugin.web.providerTavily',
  brave: 'plugin.web.providerBrave',
  searxng: 'plugin.web.providerSearxng',
} as const;

function searchWhere(provider: SearchConfig['provider']): string {
  const key = SEARCH_PROVIDER_WHERE[provider];
  return key ? t(key) : provider;
}

export function webTools(deps: WebToolDeps): PluginTool[] {
  return [
    {
      name: 'web_search',
      description:
        'Search the public web for up-to-date information (such as weather, news, documentation or releases). Returns titles, URLs and snippets.',
      parameters: searchParams,
      plan: (args) => {
        const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
        if (!query) throw new UserError(t('web.emptyQuery'));
        if (query.length > QUERY_MAX) throw new UserError(t('web.longQuery', { max: QUERY_MAX }));
        const rawLimit =
          typeof args['limit'] === 'number' ? Math.trunc(args['limit']) : DEFAULT_LIMIT;
        const limit = Math.min(Math.max(rawLimit, 1), LIMIT_MAX);
        const cfg = deps.config();
        return {
          op: {
            tool: 'web.search',
            effect: 'read-only',
            what: t('web.op.search', { query: cut(query, 80) }),
            where: searchWhere(cfg.provider),
            preview: query,
            reversible: true,
          },
          read: async () => {
            try {
              return await runSearch(query, limit, cfg, {
                ...(deps.fetch ? { fetch: deps.fetch } : {}),
                ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
              });
            } catch (err) {
              if (err instanceof UserError) throw err;
              throw new UserError(
                t('web.searchFailed', { detail: deps.redact((err as Error).message) }),
                { cause: err },
              );
            }
          },
        };
      },
      activity: (args) => {
        const query = typeof args['query'] === 'string' ? cut(args['query'], 40) : '';
        return t('web.act.search', { query: query || t('web.aQuery') });
      },
    },
    {
      name: 'web_fetch',
      description:
        'Read the text content of a public http or https web page. Use this on URLs returned by web_search or explicitly provided by the user.',
      parameters: fetchParams,
      plan: (args) => {
        const rawUrl = typeof args['url'] === 'string' ? args['url'].trim() : '';
        const parsed = parsePublicUrl(rawUrl);
        return {
          op: {
            tool: 'web.fetch',
            effect: 'read-only',
            what: t('web.op.fetch', { target: parsed.hostname }),
            where: parsed.hostname,
            preview: parsed.toString(),
            reversible: true,
          },
          read: async () => {
            try {
              return await fetchPage(parsed.toString(), {
                ...(deps.fetch ? { fetch: deps.fetch } : {}),
                ...(deps.lookup ? { lookup: deps.lookup } : {}),
                ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
              });
            } catch (err) {
              if (err instanceof UserError) throw err;
              throw new UserError(t('web.fetchFailed', { target: parsed.hostname }), {
                cause: err,
              });
            }
          },
        };
      },
      activity: (args) => t('web.act.fetch', { target: hostOf(args['url']) }),
    },
  ];
}
