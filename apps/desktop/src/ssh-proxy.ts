// Local loopback HTTP/SSE proxy sitting between the Electron BrowserWindow and an active OpenSSH
// port-forwarding tunnel.
// - Keeps the BrowserWindow on a stable 127.0.0.1:<proxyPort> origin across SSH tunnel reconnects
// - Injects `Authorization: Bearer <qkd_token>` and `X-Quokka-Via: ssh` in the main process so
//   device credentials never enter renderer JS
// - Rewrites upstream `Host` and `Origin` to match the remote daemon's loopback port so the remote
//   daemon's DNS-rebinding guards stay intact without exposing the daemon beyond 127.0.0.1
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface SshLocalProxyOptions {
  /** Port the remote Quokka daemon listens on (e.g. 4747). */
  remotePort: number;
  /** Dedicated `qkd_` device credential kept in main-process memory only. */
  token: string;
  /** Returns the local loopback port of the current SSH tunnel, or undefined while reconnecting. */
  getTargetPort: () => number | undefined;
  /** Invoked once when an upstream `/api/*` request returns 401 (device revoked). */
  onUnauthorized?: () => void;
}

export interface SshLocalProxy {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'origin',
  'authorization',
  'cookie',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'tailscale-user-login',
  'cf-connecting-ip',
]);

const STRIP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'set-cookie',
]);

function filterRequestHeaders(
  incoming: IncomingHttpHeaders,
  remotePort: number,
  token: string,
  hasOrigin: boolean,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (STRIP_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  out['host'] = `127.0.0.1:${remotePort}`;
  if (hasOrigin) {
    out['origin'] = `http://127.0.0.1:${remotePort}`;
  }
  out['authorization'] = `Bearer ${token}`;
  out['x-quokka-via'] = 'ssh';
  return out;
}

function filterResponseHeaders(incoming: IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Start a loopback-only HTTP/SSE proxy bound to an ephemeral port on 127.0.0.1. */
export async function startSshLocalProxy(options: SshLocalProxyOptions): Promise<SshLocalProxy> {
  let proxyPort = 0;
  let unauthorizedFired = false;
  const activeUpstream = new Set<ClientRequest>();
  const sockets = new Set<Socket>();

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const allowedHosts = new Set([`127.0.0.1:${proxyPort}`, `localhost:${proxyPort}`]);
    const allowedOrigins = new Set([
      `http://127.0.0.1:${proxyPort}`,
      `http://localhost:${proxyPort}`,
    ]);
    const host = req.headers.host;
    if (!host || !allowedHosts.has(host)) {
      writeJson(res, 400, { message: 'Bad Host' });
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      writeJson(res, 400, { message: 'Bad Origin' });
      return;
    }

    const targetPort = options.getTargetPort();
    if (!targetPort) {
      writeJson(res, 503, { message: 'SSH tunnel reconnecting' });
      return;
    }

    const path = req.url ?? '/';
    const headers = filterRequestHeaders(
      req.headers,
      options.remotePort,
      options.token,
      origin !== undefined,
    );

    const upstream = httpRequest(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: req.method ?? 'GET',
        path,
        headers,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502;
        if (status === 401 && path.startsWith('/api/') && !unauthorizedFired) {
          unauthorizedFired = true;
          options.onUnauthorized?.();
        }
        const resHeaders = filterResponseHeaders(upstreamRes.headers);
        const contentType = String(upstreamRes.headers['content-type'] ?? '');
        const isSse = contentType.includes('text/event-stream');
        if (isSse) {
          resHeaders['cache-control'] = 'no-cache';
          resHeaders['x-accel-buffering'] = 'no';
        }
        res.writeHead(status, resHeaders);
        if (isSse) res.flushHeaders();
        upstreamRes.pipe(res);
      },
    );

    activeUpstream.add(upstream);
    const cleanup = () => {
      activeUpstream.delete(upstream);
    };
    upstream.on('close', cleanup);
    upstream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        writeJson(res, 503, { message: 'SSH tunnel unavailable' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    // When the renderer or EventSource closes a stream, abort the upstream request immediately so
    // the remote daemon does not leak an SSE subscriber.
    res.on('close', () => {
      if (!res.writableEnded) {
        upstream.destroy();
      }
    });

    req.pipe(upstream);
  };

  const server: Server = createServer(handleRequest);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo;
      proxyPort = addr.port;
      resolve();
    });
  });

  let closing: Promise<void> | undefined;
  return {
    get port() {
      return proxyPort;
    },
    get url() {
      return `http://127.0.0.1:${proxyPort}`;
    },
    close() {
      return (closing ??= new Promise<void>((resolve) => {
        for (const upstream of activeUpstream) upstream.destroy();
        activeUpstream.clear();
        server.close(() => resolve());
        server.closeAllConnections?.();
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }));
    },
  };
}
