import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { UserError } from '@quokka/plugin-sdk';
import {
  createPkcePair,
  discoverOAuth,
  refreshMcpOAuthToken,
  runMcpOAuthFlow,
} from '../src/mcp/oauth.ts';

test('createPkcePair generates a valid S256 verifier/challenge pair', () => {
  const { verifier, challenge } = createPkcePair();
  assert.ok(verifier.length >= 43);
  const expected = createHash('sha256')
    .update(verifier)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  assert.equal(challenge, expected);
});

test('MCP OAuth 2.1 flow discovers metadata, runs DCR, verifies PKCE S256, and refreshes tokens', async () => {
  const mcpUrl = 'https://mcp.demo.test/mcp';
  let registeredRedirect = '';
  let capturedChallenge = '';
  let refreshedWith = '';

  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === mcpUrl) {
      return new Response('unauthorized', {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer resource_metadata="https://mcp.demo.test/.well-known/oauth-protected-resource/mcp"',
        },
      });
    }
    if (url === 'https://mcp.demo.test/.well-known/oauth-protected-resource/mcp') {
      return new Response(
        JSON.stringify({
          resource: mcpUrl,
          authorization_servers: ['https://auth.demo.test'],
          scopes_supported: ['read', 'write'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://auth.demo.test/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          authorization_endpoint: 'https://auth.demo.test/authorize',
          token_endpoint: 'https://auth.demo.test/token',
          registration_endpoint: 'https://auth.demo.test/register',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://auth.demo.test/register') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { redirect_uris: string[] };
      registeredRedirect = body.redirect_uris[0] ?? '';
      return new Response(JSON.stringify({ client_id: 'dcr-client-1' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://auth.demo.test/token') {
      const params = new URLSearchParams(String(init?.body ?? ''));
      if (params.get('grant_type') === 'authorization_code') {
        assert.equal(params.get('client_id'), 'dcr-client-1');
        assert.equal(params.get('code'), 'auth-code-xyz');
        assert.equal(params.get('redirect_uri'), registeredRedirect);
        const verifier = params.get('code_verifier') ?? '';
        const computed = createHash('sha256')
          .update(verifier)
          .digest('base64')
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/g, '');
        assert.equal(computed, capturedChallenge);
        return new Response(
          JSON.stringify({
            access_token: 'tok-1',
            refresh_token: 'ref-1',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (params.get('grant_type') === 'refresh_token') {
        refreshedWith = params.get('refresh_token') ?? '';
        return new Response(
          JSON.stringify({
            access_token: 'tok-2',
            refresh_token: 'ref-2',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }
    return new Response('not found', { status: 404 });
  };

  const meta = await discoverOAuth(mcpUrl, { fetch: mockFetch });
  assert.equal(meta?.authorizationEndpoint, 'https://auth.demo.test/authorize');
  assert.equal(meta?.registrationEndpoint, 'https://auth.demo.test/register');

  const controller = new AbortController();
  const bundle = await runMcpOAuthFlow({
    serviceName: 'Demo',
    endpoint: mcpUrl,
    signal: controller.signal,
    fetch: mockFetch,
    show: ({ url }) => {
      const parsed = new URL(url);
      capturedChallenge = parsed.searchParams.get('code_challenge') ?? '';
      const state = parsed.searchParams.get('state') ?? '';
      const redirectUri = parsed.searchParams.get('redirect_uri') ?? '';
      // First send a bad state (must be rejected with 400 and not settle the flow), then send the valid callback.
      void (async () => {
        const bad = await fetch(`${redirectUri}?code=bad&state=wrong-state`);
        assert.equal(bad.status, 400);
        const ok = await fetch(
          `${redirectUri}?code=auth-code-xyz&state=${encodeURIComponent(state)}`,
        );
        assert.equal(ok.status, 200);
      })();
    },
  });

  assert.equal(bundle.accessToken, 'tok-1');
  assert.equal(bundle.refreshToken, 'ref-1');
  assert.equal(bundle.clientId, 'dcr-client-1');

  const refreshed = await refreshMcpOAuthToken(bundle, { fetch: mockFetch });
  assert.equal(refreshedWith, 'ref-1');
  assert.equal(refreshed?.accessToken, 'tok-2');
  assert.equal(refreshed?.refreshToken, 'ref-2');
});

test('MCP OAuth 2.1 surfaces access_denied as a plain UserError', async () => {
  const mockFetch = async (input: string | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return new Response(
        JSON.stringify({
          authorization_endpoint: 'https://auth.demo.test/authorize',
          token_endpoint: 'https://auth.demo.test/token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  await assert.rejects(
    () =>
      runMcpOAuthFlow({
        serviceName: 'Linear',
        endpoint: 'https://auth.demo.test/mcp',
        clientId: 'static-client',
        signal: new AbortController().signal,
        fetch: mockFetch,
        show: ({ url }) => {
          const parsed = new URL(url);
          const redirectUri = parsed.searchParams.get('redirect_uri') ?? '';
          const state = parsed.searchParams.get('state') ?? '';
          void fetch(`${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`);
        },
      }),
    UserError,
  );
});
