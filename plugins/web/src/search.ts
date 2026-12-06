// Web search providers for the bundled web plugin.
// Out of the box (`auto`), searches run without API keys via Exa's public MCP endpoint, falling
// back to Bing and DuckDuckGo HTML when needed. Users can also pick Tavily, Brave Search, or a
// self-hosted SearXNG instance in Settings.
import { UserError } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import { DEFAULT_TIMEOUT_MS, decodeEntities, readLimitedText, type FetchFn } from './fetch.ts';

export type SearchProvider = 'auto' | 'tavily' | 'brave' | 'searxng';

export interface SearchItem {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchResult {
  provider: string;
  query: string;
  results: SearchItem[];
  answer?: string;
  /** Raw text when an upstream returns markdown/text without structured URLs. */
  summary?: string;
}

export interface SearchConfig {
  provider: SearchProvider;
  apiKey?: string;
  searxngUrl?: string;
}

export interface SearchDeps {
  fetch?: FetchFn;
  timeoutMs?: number;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SNIPPET_MAX = 800;
const SUMMARY_MAX = 8000;

const clean = (value: string, max = SNIPPET_MAX): string => {
  const s = value.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const stripTags = (html: string): string =>
  decodeEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

export function isSearchProvider(value: string | undefined): value is SearchProvider {
  return value === 'auto' || value === 'tavily' || value === 'brave' || value === 'searxng';
}

/** Parse Exa MCP plain text output into structured items when standard Title/URL blocks appear. */
export function parseExaText(
  text: string,
  limit: number,
): { results: SearchItem[]; summary?: string } {
  const blocks = text.split(/\n(?=Title:\s)/);
  const results: SearchItem[] = [];
  for (const block of blocks) {
    const titleLine = block.split(/\r?\n/).find((line) => line.startsWith('Title:'));
    const title = titleLine?.slice('Title:'.length).trim() || undefined;
    const url = /^URL:[ \t]*(https?:\/\/\S+)$/m.exec(block)?.[1]?.trim();
    if (!title || !url) continue;
    const textMatch = /^(?:Text|Highlights|Summary):\s*([\s\S]*)$/im.exec(block);
    const snippet = clean(textMatch?.[1] ?? '');
    results.push({ title: clean(title, 200), url, snippet });
    if (results.length >= limit) break;
  }
  if (results.length > 0) return { results };
  const trimmed = text.trim();
  return trimmed ? { results: [], summary: trimmed.slice(0, SUMMARY_MAX) } : { results: [] };
}

/** Parse an MCP-over-HTTP response body, which may be JSON or text/event-stream (SSE). */
function parseMcpEnvelope(raw: string, contentType: string): unknown {
  if (contentType.includes('text/event-stream') || /^data:/m.test(raw)) {
    const messages: unknown[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        messages.push(JSON.parse(payload));
      } catch {
        // Ignore keepalive or partial SSE lines.
      }
    }
    return (
      messages.find((m) => typeof m === 'object' && m !== null && 'result' in m) ?? messages[0]
    );
  }
  return JSON.parse(raw);
}

/** Exa's public keyless MCP endpoint (https://mcp.exa.ai/mcp). */
export async function searchExa(
  query: string,
  limit: number,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const response = await fetchFn('https://mcp.exa.ai/mcp', {
    method: 'POST',
    signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': 'QuokkaWeb/1.0',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: { query, numResults: limit },
      },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Exa HTTP ${response.status}`);
  }
  const contentType = response.headers.get('content-type') ?? '';
  const { text: raw } = await readLimitedText(response);
  const envelope = parseMcpEnvelope(raw, contentType) as
    | {
        error?: { message?: string };
        result?: { isError?: boolean; content?: { type?: string; text?: string }[] };
      }
    | undefined;
  if (!envelope || envelope.error)
    throw new Error(envelope?.error?.message ?? 'Exa returned invalid response');
  if (envelope.result?.isError) throw new Error('Exa tool returned an error');
  const joined = (envelope.result?.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text!)
    .join('\n\n');
  const parsed = parseExaText(joined, limit);
  if (parsed.results.length === 0 && !parsed.summary) throw new Error('Exa returned no results');
  return {
    provider: 'exa',
    query,
    results: parsed.results,
    ...(parsed.summary ? { summary: parsed.summary } : {}),
  };
}

/** Decode Bing's click-tracking redirect URL (`bing.com/ck/a?...&u=a1<base64url>`) when present. */
function unwrapBingUrl(href: string): string {
  try {
    const parsed = new URL(href, 'https://www.bing.com');
    const isBingHost = parsed.hostname === 'bing.com' || parsed.hostname.endsWith('.bing.com');
    if (isBingHost && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u');
      if (encoded && encoded.startsWith('a1')) {
        const decoded = Buffer.from(encoded.slice(2), 'base64url').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    return parsed.toString();
  } catch {
    return href;
  }
}

/** Keyless Bing web search fallback (works without proxy in many regions including China). */
export async function searchBing(
  query: string,
  limit: number,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const url = new URL('https://www.bing.com/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.min(Math.max(limit, 1), 10)));
  const response = await fetchFn(url.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    headers: {
      'user-agent': USER_AGENT,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Bing HTTP ${response.status}`);
  }
  const { text: html } = await readLimitedText(response);
  const results: SearchItem[] = [];
  const blockRe = /<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(html)) !== null && results.length < limit) {
    const block = match[1]!;
    const linkMatch = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(
      block,
    );
    if (!linkMatch) continue;
    const target = unwrapBingUrl(decodeEntities(linkMatch[1]!));
    if (!/^https?:\/\//i.test(target)) continue;
    const title = clean(stripTags(linkMatch[2]!), 200);
    const snippetMatch =
      /<div\b[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(
        block,
      ) ?? /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = snippetMatch ? clean(stripTags(snippetMatch[1]!)) : '';
    if (title) results.push({ title, url: target, snippet });
  }
  if (results.length === 0) throw new Error('Bing returned no parseable results');
  return { provider: 'bing', query, results };
}

/** Decode DuckDuckGo's `/l/?uddg=...` redirect URL when present. */
function unwrapDdgUrl(href: string): string {
  try {
    const parsed = new URL(href, 'https://html.duckduckgo.com');
    const target = parsed.searchParams.get('uddg');
    if (target && /^https?:\/\//i.test(target)) return target;
    return parsed.toString();
  } catch {
    return href;
  }
}

/** Keyless DuckDuckGo HTML search fallback. */
export async function searchDuckDuckGo(
  query: string,
  limit: number,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const url = new URL('https://html.duckduckgo.com/html/');
  url.searchParams.set('q', query);
  const response = await fetchFn(url.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    headers: {
      'user-agent': USER_AGENT,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`DuckDuckGo HTTP ${response.status}`);
  }
  const { text: html } = await readLimitedText(response);
  const results: SearchItem[] = [];
  const linkRe =
    /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;
  const links: { url: string; title: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(html)) !== null && links.length < limit) {
    const target = unwrapDdgUrl(decodeEntities(match[1]!));
    const title = clean(stripTags(match[2]!), 200);
    if (title && /^https?:\/\//i.test(target)) links.push({ url: target, title });
  }
  const snippets: string[] = [];
  while ((match = snippetRe.exec(html)) !== null && snippets.length < links.length) {
    snippets.push(clean(stripTags(match[1]!)));
  }
  for (let i = 0; i < links.length; i++) {
    results.push({ ...links[i]!, snippet: snippets[i] ?? '' });
  }
  if (results.length === 0) throw new Error('DuckDuckGo returned no parseable results');
  return { provider: 'duckduckgo', query, results };
}

/** Tavily Search API (requires user-configured API key). */
export async function searchTavily(
  query: string,
  limit: number,
  apiKey: string,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const response = await fetchFn('https://api.tavily.com/search', {
    method: 'POST',
    signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query,
      max_results: limit,
      search_depth: 'basic',
      include_answer: true,
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Tavily HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    answer?: string;
    results?: { title?: string; url?: string; content?: string }[];
  };
  const results = (payload.results ?? [])
    .filter((r) => typeof r.title === 'string' && typeof r.url === 'string')
    .slice(0, limit)
    .map((r) => ({
      title: clean(r.title!, 200),
      url: r.url!,
      snippet: clean(r.content ?? ''),
    }));
  const answer = typeof payload.answer === 'string' ? clean(payload.answer, 2000) : undefined;
  return { provider: 'tavily', query, results, ...(answer ? { answer } : {}) };
}

/** Brave Web Search API (requires user-configured API key). */
export async function searchBrave(
  query: string,
  limit: number,
  apiKey: string,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.min(Math.max(limit, 1), 20)));
  const response = await fetchFn(url.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    headers: {
      accept: 'application/json',
      'x-subscription-token': apiKey,
    },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Brave HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    web?: { results?: { title?: string; url?: string; description?: string }[] };
  };
  const results = (payload.web?.results ?? [])
    .filter((r) => typeof r.title === 'string' && typeof r.url === 'string')
    .slice(0, limit)
    .map((r) => ({
      title: clean(r.title!, 200),
      url: r.url!,
      snippet: clean(r.description ?? ''),
    }));
  return { provider: 'brave', query, results };
}

/** Self-hosted SearXNG JSON API (user explicitly configures its base URL, which may be local). */
export async function searchSearxng(
  query: string,
  limit: number,
  baseUrl: string,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  let target: URL;
  try {
    target = new URL('/search', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  } catch {
    throw new UserError(t('web.badSearxngUrl'));
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:')
    throw new UserError(t('web.badSearxngUrl'));
  target.searchParams.set('q', query);
  target.searchParams.set('format', 'json');

  const fetchFn = deps.fetch ?? globalThis.fetch;
  const response = await fetchFn(target.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`SearXNG HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    answers?: unknown[];
    results?: { title?: string; url?: string; content?: string }[];
  };
  const results = (payload.results ?? [])
    .filter((r) => typeof r.title === 'string' && typeof r.url === 'string')
    .slice(0, limit)
    .map((r) => ({
      title: clean(r.title!, 200),
      url: r.url!,
      snippet: clean(r.content ?? ''),
    }));
  const firstAnswer = (payload.answers ?? []).find(
    (a): a is string => typeof a === 'string' && a.trim().length > 0,
  );
  return {
    provider: 'searxng',
    query,
    results,
    ...(firstAnswer ? { answer: clean(firstAnswer, 2000) } : {}),
  };
}

/** Run web search according to the configured provider, with zero-config fallback in `auto` mode. */
export async function runSearch(
  query: string,
  limit: number,
  config: SearchConfig,
  deps: SearchDeps = {},
): Promise<SearchResult> {
  if (config.provider === 'tavily') {
    if (!config.apiKey) throw new UserError(t('web.needsApiKey', { provider: 'Tavily' }));
    return searchTavily(query, limit, config.apiKey, deps);
  }
  if (config.provider === 'brave') {
    if (!config.apiKey) throw new UserError(t('web.needsApiKey', { provider: 'Brave Search' }));
    return searchBrave(query, limit, config.apiKey, deps);
  }
  if (config.provider === 'searxng') {
    if (!config.searxngUrl) throw new UserError(t('web.needsSearxngUrl'));
    return searchSearxng(query, limit, config.searxngUrl, deps);
  }
  const attempts: (() => Promise<SearchResult>)[] = [
    () => searchExa(query, limit, deps),
    () => searchBing(query, limit, deps),
    () => searchDuckDuckGo(query, limit, deps),
  ];
  let lastError: unknown;
  let fallbackResult: SearchResult | undefined;
  for (const attempt of attempts) {
    try {
      const result = await attempt();
      const hasContent =
        Boolean(result.summary || result.answer) ||
        result.results.some((item) => item.snippet.length > 0);
      if (hasContent) return result;
      fallbackResult ??= result;
    } catch (err) {
      lastError = err;
    }
  }
  if (fallbackResult) return fallbackResult;
  throw lastError instanceof Error ? lastError : new Error('All search providers failed');
}
