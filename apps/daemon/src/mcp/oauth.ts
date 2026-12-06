// MCP OAuth 2.1 authorization flow (RFC 9728 Protected Resource Metadata, RFC 8414 Authorization
// Server Metadata, RFC 7591 Dynamic Client Registration, and RFC 7636 PKCE S256).
// Runs a short-lived loopback-only callback server on 127.0.0.1 and hands the authorization URL
// to Settings via Plugin.setup.
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UserError } from '@quokka/plugin-sdk';
import { t } from '@quokka/strings';
import type { FetchLike } from './client.ts';

const OAUTH_TIMEOUT_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;

export interface OAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  resource?: string;
  scopesSupported?: string[];
}

export interface OAuthTokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource?: string;
}

export interface DiscoverOAuthOptions {
  fetch?: FetchLike;
  /** Allows http://127.0.0.1 endpoints in tests. Production requires https://. */
  allowHttpLoopback?: boolean;
}

export interface RunOAuthOptions extends DiscoverOAuthOptions {
  /** Human-readable plugin name for error messages. */
  serviceName: string;
  /** The MCP Server URL, e.g. https://mcp.linear.app/mcp */
  endpoint: string;
  /** Optional pre-configured client ID when the server does not support DCR. */
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  signal: AbortSignal;
  show: (link: { url: string; expiresInMs: number }) => void;
  /** Custom timeout in ms; defaults to 10 minutes. */
  timeoutMs?: number;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function assertAllowedUrl(raw: string, allowHttpLoopback: boolean): URL {
  const url = new URL(raw);
  if (url.protocol === 'https:') return url;
  if (
    allowHttpLoopback &&
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  ) {
    return url;
  }
  throw new Error(`Unsupported OAuth URL scheme: ${url.protocol}`);
}

/** Extract `resource_metadata="..."` from a WWW-Authenticate header, if present. */
export function parseResourceMetadataHeader(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /resource_metadata="([^"]+)"/i.exec(header);
  return match?.[1];
}

async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  allowHttpLoopback: boolean,
): Promise<Record<string, unknown> | undefined> {
  try {
    assertAllowedUrl(url, allowHttpLoopback);
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as unknown;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Discover OAuth 2.1 endpoints for an MCP server following RFC 9728 and RFC 8414.
 */
export async function discoverOAuth(
  endpoint: string,
  options: DiscoverOAuthOptions = {},
): Promise<OAuthMetadata | undefined> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const allowLoopback = options.allowHttpLoopback === true;
  const target = assertAllowedUrl(endpoint, allowLoopback);

  let resourceMetadataUrl: string | undefined;
  // Step 1: Probe the MCP endpoint to see if it advertises WWW-Authenticate resource_metadata.
  try {
    const probe = await fetchImpl(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (probe.status === 401) {
      resourceMetadataUrl = parseResourceMetadataHeader(probe.headers.get('www-authenticate'));
    }
  } catch {
    // Fall through to well-known discovery.
  }

  // Step 2: Protected Resource Metadata (RFC 9728).
  const pathSuffix = target.pathname === '/' ? '' : target.pathname.replace(/\/+$/, '');
  const prmCandidates = [
    ...(resourceMetadataUrl ? [resourceMetadataUrl] : []),
    `${target.origin}/.well-known/oauth-protected-resource${pathSuffix}`,
    `${target.origin}/.well-known/oauth-protected-resource`,
  ];

  let authServerOrigin = target.origin;
  let resource = target.toString();
  let scopesSupported: string[] | undefined;

  for (const candidate of prmCandidates) {
    const prm = await fetchJson(fetchImpl, candidate, allowLoopback);
    if (!prm) continue;
    if (typeof prm['resource'] === 'string') resource = prm['resource'];
    if (Array.isArray(prm['scopes_supported'])) {
      scopesSupported = prm['scopes_supported'].filter((s): s is string => typeof s === 'string');
    }
    if (
      Array.isArray(prm['authorization_servers']) &&
      typeof prm['authorization_servers'][0] === 'string'
    ) {
      authServerOrigin = prm['authorization_servers'][0];
    }
    break;
  }

  // Step 3: Authorization Server Metadata (RFC 8414 / OIDC Discovery).
  const asUrl = assertAllowedUrl(authServerOrigin, allowLoopback);
  const asPath = asUrl.pathname === '/' ? '' : asUrl.pathname.replace(/\/+$/, '');
  const asCandidates = [
    `${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
    `${asUrl.origin}/.well-known/oauth-authorization-server`,
    `${asUrl.origin}/.well-known/openid-configuration${asPath}`,
    `${asUrl.origin}/.well-known/openid-configuration`,
  ];

  for (const candidate of asCandidates) {
    const meta = await fetchJson(fetchImpl, candidate, allowLoopback);
    if (!meta) continue;
    const authorizationEndpoint = meta['authorization_endpoint'];
    const tokenEndpoint = meta['token_endpoint'];
    if (typeof authorizationEndpoint !== 'string' || typeof tokenEndpoint !== 'string') continue;
    assertAllowedUrl(authorizationEndpoint, allowLoopback);
    assertAllowedUrl(tokenEndpoint, allowLoopback);
    const registrationEndpoint =
      typeof meta['registration_endpoint'] === 'string' ? meta['registration_endpoint'] : undefined;
    if (registrationEndpoint) assertAllowedUrl(registrationEndpoint, allowLoopback);
    if (!scopesSupported && Array.isArray(meta['scopes_supported'])) {
      scopesSupported = meta['scopes_supported'].filter((s): s is string => typeof s === 'string');
    }
    return {
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      resource,
      ...(scopesSupported ? { scopesSupported } : {}),
    };
  }

  return undefined;
}

/** RFC 7591 Dynamic Client Registration for a public native/loopback client. */
export async function registerOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  options: DiscoverOAuthOptions = {},
): Promise<{ clientId: string; clientSecret?: string }> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  assertAllowedUrl(registrationEndpoint, options.allowHttpLoopback === true);
  const res = await fetchImpl(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Quokka',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`DCR HTTP ${res.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }
  const body = (await res.json()) as Record<string, unknown>;
  if (typeof body['client_id'] !== 'string' || !body['client_id']) {
    throw new Error('DCR response missing client_id');
  }
  return {
    clientId: body['client_id'],
    ...(typeof body['client_secret'] === 'string' && body['client_secret']
      ? { clientSecret: body['client_secret'] }
      : {}),
  };
}

function callbackHtml(title: string, body: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    `<title>${esc(title)} · Quokka</title>`,
    '<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;color:#1C1C1A;background:#FAFAF9;line-height:1.6}h1{font-size:20px;margin:0 0 8px}p{color:#55544F;margin:0}</style>',
    `</head><body><h1>${esc(title)}</h1><p>${esc(body)}</p></body></html>`,
  ].join('');
}

/** Run the full OAuth 2.1 browser flow with a temporary 127.0.0.1 callback listener. */
export async function runMcpOAuthFlow(options: RunOAuthOptions): Promise<OAuthTokenBundle> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const allowLoopback = options.allowHttpLoopback === true;
  const timeoutMs = options.timeoutMs ?? OAUTH_TIMEOUT_MS;

  const metadata = await discoverOAuth(options.endpoint, {
    fetch: fetchImpl,
    allowHttpLoopback: allowLoopback,
  });
  if (!metadata) {
    throw new UserError(t('mcp.setup.noOAuth', { name: options.serviceName }));
  }

  const state = base64Url(randomBytes(24));
  const pkce = createPkcePair();

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const returnedState = reqUrl.searchParams.get('state');
    const error = reqUrl.searchParams.get('error');
    const code = reqUrl.searchParams.get('code');

    if (error) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(callbackHtml(t('mcp.setup.callbackFailedTitle'), t('mcp.setup.callbackFailedBody')));
      if (error === 'access_denied') {
        rejectCode(new UserError(t('mcp.setup.denied', { name: options.serviceName })));
      } else {
        const desc = reqUrl.searchParams.get('error_description') ?? error;
        rejectCode(
          new UserError(t('mcp.setup.failed', { name: options.serviceName, detail: desc })),
        );
      }
      return;
    }

    if (returnedState !== state || !code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(callbackHtml(t('mcp.setup.callbackFailedTitle'), t('mcp.setup.callbackFailedBody')));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(callbackHtml(t('mcp.setup.callbackDoneTitle'), t('mcp.setup.callbackDoneBody')));
    resolveCode(code);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const onAbort = () => rejectCode(new Error('abort'));
  options.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    rejectCode(new UserError(t('mcp.setup.expired')));
  }, timeoutMs);

  try {
    let clientId = options.clientId;
    let clientSecret = options.clientSecret;
    if (!clientId) {
      if (!metadata.registrationEndpoint) {
        throw new UserError(t('mcp.setup.noDcr', { name: options.serviceName }));
      }
      const registered = await registerOAuthClient(metadata.registrationEndpoint, redirectUri, {
        fetch: fetchImpl,
        allowHttpLoopback: allowLoopback,
      });
      clientId = registered.clientId;
      clientSecret = registered.clientSecret;
    }

    const authUrl = new URL(metadata.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    if (metadata.resource) authUrl.searchParams.set('resource', metadata.resource);
    const scopes = options.scopes?.length ? options.scopes : metadata.scopesSupported;
    if (scopes && scopes.length > 0) authUrl.searchParams.set('scope', scopes.join(' '));

    options.show({ url: authUrl.toString(), expiresInMs: timeoutMs });

    const code = await codePromise;

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: pkce.verifier,
    });
    if (clientSecret) form.set('client_secret', clientSecret);
    if (metadata.resource) form.set('resource', metadata.resource);

    const tokenRes = await fetchImpl(metadata.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      const detail = await tokenRes.text().catch(() => '');
      throw new UserError(
        t('mcp.setup.failed', {
          name: options.serviceName,
          detail: `HTTP ${tokenRes.status}${detail ? ` ${detail.slice(0, 120)}` : ''}`,
        }),
      );
    }
    const tokenJson = (await tokenRes.json()) as Record<string, unknown>;
    if (typeof tokenJson['access_token'] !== 'string' || !tokenJson['access_token']) {
      throw new UserError(
        t('mcp.setup.failed', { name: options.serviceName, detail: 'missing access_token' }),
      );
    }
    const expiresIn =
      typeof tokenJson['expires_in'] === 'number' && Number.isFinite(tokenJson['expires_in'])
        ? tokenJson['expires_in']
        : undefined;
    return {
      accessToken: tokenJson['access_token'],
      ...(typeof tokenJson['refresh_token'] === 'string' && tokenJson['refresh_token']
        ? { refreshToken: tokenJson['refresh_token'] }
        : {}),
      ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
      tokenEndpoint: metadata.tokenEndpoint,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      ...(metadata.resource ? { resource: metadata.resource } : {}),
    };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
    server.close();
    server.closeAllConnections();
  }
}

/** Refresh an OAuth 2.1 access token using its refresh_token. */
export async function refreshMcpOAuthToken(
  bundle: OAuthTokenBundle,
  options: DiscoverOAuthOptions = {},
): Promise<OAuthTokenBundle | undefined> {
  if (!bundle.refreshToken) return undefined;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  assertAllowedUrl(bundle.tokenEndpoint, options.allowHttpLoopback === true);

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: bundle.refreshToken,
    client_id: bundle.clientId,
  });
  if (bundle.clientSecret) form.set('client_secret', bundle.clientSecret);
  if (bundle.resource) form.set('resource', bundle.resource);

  const res = await fetchImpl(bundle.tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return undefined;
  const json = (await res.json()) as Record<string, unknown>;
  if (typeof json['access_token'] !== 'string' || !json['access_token']) return undefined;
  const expiresIn =
    typeof json['expires_in'] === 'number' && Number.isFinite(json['expires_in'])
      ? json['expires_in']
      : undefined;
  return {
    ...bundle,
    accessToken: json['access_token'],
    ...(typeof json['refresh_token'] === 'string' && json['refresh_token']
      ? { refreshToken: json['refresh_token'] }
      : {}),
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
  };
}
