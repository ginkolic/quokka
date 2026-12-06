// Safe HTTP(S) fetching and HTML-to-text extraction for the web plugin.
// Guards against SSRF by validating both literal IPs and DNS lookups against private, loopback,
// link-local, multicast and cloud-metadata ranges on every redirect hop.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { UserError } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';

export type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type LookupFn = (hostname: string) => Promise<readonly string[]>;

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_URL_LENGTH = 2048;
export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_CHARS = 16_000;
const MAX_REDIRECTS = 5;

const USER_AGENT = 'Mozilla/5.0 (compatible; QuokkaWeb/1.0; +https://github.com/quokka)';

const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal', 'metadata.goog']);

export const defaultLookup: LookupFn = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
};

/** Whether an IPv4 address belongs to a private, loopback, link-local, or reserved range. */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Alibaba metadata)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

/** Expand an IPv6 address into 8 16-bit groups, or undefined if invalid. */
function parseIpv6(raw: string): number[] | undefined {
  const withoutZone = raw.split('%')[0]!.toLowerCase();
  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  const lastColon = withoutZone.lastIndexOf(':');
  const tail = lastColon >= 0 ? withoutZone.slice(lastColon + 1) : '';
  let normalized = withoutZone;
  if (tail.includes('.')) {
    const v4 = tail.split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return undefined;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    normalized = `${withoutZone.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 0) return undefined;
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return undefined;
  const groups = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN));
  return groups.some(Number.isNaN) ? undefined : groups;
}

/** Whether an IPv4 or IPv6 address is non-public and must be blocked by SSRF checks. */
export function isPrivateIp(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, '').split('%')[0]!;
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind !== 6) return true;
  const g = parseIpv6(ip);
  if (!g) return true;
  const allZero = g.every((n) => n === 0);
  if (allZero) return true; // ::
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 (documentation)
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    return isPrivateIpv4(v4);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    return isPrivateIpv4(v4);
  }
  return false;
}

/** Validate a URL for public web access (http/https only, no credentials, length limit). */
export function parsePublicUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) throw new UserError(t('web.badUrl'));
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UserError(t('web.badUrl'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UserError(t('web.badUrl'));
  if (url.username || url.password) throw new UserError(t('web.badUrl'));
  return url;
}

/** Reject private/loopback/metadata hostnames and resolved IP addresses. */
export async function assertPublicHost(url: URL, lookup: LookupFn = defaultLookup): Promise<void> {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new UserError(t('web.blockedHost'));
  }
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0) {
    if (isPrivateIp(bare)) throw new UserError(t('web.blockedHost'));
    return;
  }
  let addresses: readonly string[];
  try {
    addresses = await lookup(bare);
  } catch {
    throw new UserError(t('web.fetchFailed', { target: url.hostname }));
  }
  if (addresses.length === 0 || addresses.some((ip) => isPrivateIp(ip)))
    throw new UserError(t('web.blockedHost'));
}

/** Read a response body up to `maxBytes` bytes as UTF-8 text. */
export async function readLimitedText(
  response: Response,
  maxBytes = MAX_BYTES,
): Promise<{ text: string; truncatedBytes: boolean }> {
  if (!response.body) return { text: '', truncatedBytes: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncatedBytes = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const keep = maxBytes - total;
        if (keep > 0) chunks.push(value.subarray(0, keep));
        truncatedBytes = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(merged), truncatedBytes };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (code.startsWith('#')) {
      const cp = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Extract a readable title and plain text from HTML. */
export function htmlToText(html: string): { title?: string; text: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch
    ? decodeEntities(titleMatch[1]!.replace(/<[^>]+>/g, ''))
        .replace(/\s+/g, ' ')
        .trim()
    : undefined;

  let body = html;
  const mainMatch =
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body) ??
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(body) ??
    /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(body);
  if (mainMatch) body = mainMatch[1]!;

  const extractBody = (raw: string, stripChrome: boolean): string => {
    const chrome = stripChrome
      ? raw
          .replace(
            /<(nav|footer|select|optgroup|option|datalist|details-menu|menu)\b[^>]*>[\s\S]*?<\/\1>/gi,
            ' ',
          )
          .replace(/<option\b[^>]*>[^<]*/gi, ' ')
      : raw;
    return decodeEntities(
      chrome
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript|svg|iframe|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<(br|hr)\b[^>]*\/?>/gi, '\n')
        .replace(
          /<\/(p|div|section|article|header|footer|aside|nav|li|tr|h[1-6]|blockquote|pre)>/gi,
          '\n',
        )
        .replace(/<(li)\b[^>]*>/gi, '\n- ')
        .replace(/<(td|th)\b[^>]*>/gi, ' | ')
        .replace(/<[^>]+>/g, ''),
    )
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const text = extractBody(body, true) || extractBody(body, false);

  return { ...(title ? { title } : {}), text };
}

export interface FetchedPage {
  url: string;
  title?: string;
  contentType: string;
  content: string;
  truncated: boolean;
}

const TEXT_TYPES =
  /^(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript|rss\+xml|atom\+xml))/i;

/** Fetch a public web page with SSRF validation across redirects and extract readable text. */
export async function fetchPage(
  rawUrl: string,
  options: {
    fetch?: FetchFn;
    lookup?: LookupFn;
    timeoutMs?: number;
    maxChars?: number;
  } = {},
): Promise<FetchedPage> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = options.maxChars ?? MAX_TEXT_CHARS;

  let current = parsePublicUrl(rawUrl);
  let response: Response | undefined;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(current, lookup);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      response = await fetchFn(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
    } catch {
      throw new UserError(t('web.fetchFailed', { target: current.hostname }));
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new UserError(t('web.fetchFailed', { target: current.hostname }));
      if (hop === MAX_REDIRECTS) throw new UserError(t('web.tooManyRedirects'));
      try {
        current = parsePublicUrl(new URL(location, current).toString());
      } catch {
        throw new UserError(t('web.badUrl'));
      }
      continue;
    }
    break;
  }

  if (!response) throw new UserError(t('web.fetchFailed', { target: current.hostname }));
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new UserError(t('web.httpError', { target: current.hostname, status: response.status }));
  }

  const contentType = (response.headers.get('content-type') ?? 'text/plain')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  if (!TEXT_TYPES.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw new UserError(t('web.unsupportedType', { type: contentType || 'unknown' }));
  }

  const { text: raw, truncatedBytes } = await readLimitedText(response);
  const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml';
  const extracted = isHtml ? htmlToText(raw) : { text: raw.trim() };
  const cut = extracted.text.length > maxChars;
  const content = cut ? extracted.text.slice(0, maxChars) : extracted.text;

  return {
    url: current.toString(),
    ...(extracted.title ? { title: extracted.title } : {}),
    contentType,
    content,
    truncated: cut || truncatedBytes,
  };
}
