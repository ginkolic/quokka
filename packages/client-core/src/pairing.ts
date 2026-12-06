// Pairing link parsing shared by mobile QR scanner and manual paste (PRODUCT 6).
const SECRET_MAX = 100;

export interface ParsedPairingUrl {
  /** Origin such as https://desk.tail1234.ts.net (no trailing slash). */
  origin: string;
  /** The one-time secret carried in the URL fragment so it never hits server logs. */
  secret: string;
}

/**
 * Parse a pairing URL (`https://<host>/pair#<secret>`). Rejects non-HTTPS links unless `allowHttp`
 * is set (for local development), wrong paths, or missing/malformed secrets.
 */
export function parsePairingUrl(
  raw: string,
  options: { allowHttp?: boolean } = {},
): ParsedPairingUrl | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  const allowedProtocol =
    url.protocol === 'https:' || (Boolean(options.allowHttp) && url.protocol === 'http:');
  if (!allowedProtocol) return undefined;
  if (url.pathname !== '/pair') return undefined;
  const secret = url.hash.slice(1);
  if (!secret || secret.length > SECRET_MAX || !/^[A-Za-z0-9_-]+$/.test(secret)) return undefined;
  return { origin: url.origin, secret };
}
