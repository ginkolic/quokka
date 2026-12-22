// Compression for JSON answers and the web app's files: on a phone or through a tunnel the size of
// an answer is most of the wait. Event streams, downloads and images never come through here.
import type { ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);

/** Smaller bodies fit in a packet or two, so compressing them gains nothing. */
export const COMPRESS_MIN_BYTES = 1024;

/** Whether an Accept-Encoding header allows gzip. */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const codings = new Map<string, boolean>();
  for (const part of String(header ?? '').split(',')) {
    const [name = '', ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    const q = params.find((p) => p.startsWith('q='));
    if (name) codings.set(name, q === undefined || Number(q.slice(2)) > 0);
  }
  return codings.get('gzip') ?? codings.get('*') ?? false;
}

/**
 * Answer with `body`, compressed off the main thread when the client accepts it and it is large
 * enough. `compress` lets a caller keep the compressed bytes for the next request.
 */
export function sendCompressible(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Buffer,
  compress: (body: Buffer) => Promise<Buffer> = (bytes) => gzipAsync(bytes),
): void {
  const plain = (extra: Record<string, string> = {}) =>
    void res
      .writeHead(status, { ...headers, ...extra, 'Content-Length': String(body.length) })
      .end(body);
  if (body.length < COMPRESS_MIN_BYTES) return plain();
  const vary = { Vary: 'Accept-Encoding' };
  if (!acceptsGzip(res.req.headers['accept-encoding'])) return plain(vary);
  compress(body).then(
    (packed) =>
      void res
        .writeHead(status, {
          ...headers,
          ...vary,
          'Content-Encoding': 'gzip',
          'Content-Length': String(packed.length),
        })
        .end(packed),
    (err: unknown) => {
      console.error(err);
      plain(vary);
    },
  );
}
