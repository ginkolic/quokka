// The built web app (apps/web/dist), served at /. The files hold no secrets, so they need no
// sign-in; the app then signs in to the API with its session cookie.
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { t } from '@quokka/strings';
import { sendCompressible } from './compress.ts';

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../../../web/dist', import.meta.url));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

/** Pages only load what they ship with, talk only to this daemon, and are never framed. */
const CSP = [
  "default-src 'self'",
  "img-src 'self' https: data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

const HEADERS = {
  'Content-Security-Policy': CSP,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * Serve a GET for `pathname` from `root`. A path without an extension is a route inside the app
 * and gets index.html.
 */
export function serveWebFile(res: ServerResponse, root: string, pathname: string): void {
  const index = join(root, 'index.html');
  if (!existsSync(index)) {
    res.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(t('web.notBuilt'));
    return;
  }
  let file = index;
  if (extname(pathname)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      decoded = '\0';
    }
    const candidate = resolve(root, '.' + decoded);
    const inside = candidate.startsWith(resolve(root) + sep);
    if (!inside || decoded.includes('\0') || !isFile(candidate)) {
      res.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(t('api.notFound'));
      return;
    }
    file = candidate;
  }
  const hashed = file !== index && pathname.startsWith('/assets/');
  const headers = {
    ...HEADERS,
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  const bytes = readFileSync(file);
  if (!COMPRESSIBLE.has(extname(file))) {
    res.writeHead(200, headers).end(bytes);
    return;
  }
  sendCompressible(res, 200, headers, bytes, (body) =>
    hashed ? packedOnce(file, body) : gzipAsync(body),
  );
}

const gzipAsync = promisify(gzip);
/** Images and fonts are compressed already. */
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.txt']);
/** Compressed files under /assets/, whose names change with their content, kept while we run. */
const packed = new Map<string, Promise<Buffer>>();

function packedOnce(file: string, body: Buffer): Promise<Buffer> {
  let found = packed.get(file);
  if (!found) {
    found = gzipAsync(body, { level: 9 });
    packed.set(file, found);
    found.catch(() => packed.delete(file));
  }
  return found;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
