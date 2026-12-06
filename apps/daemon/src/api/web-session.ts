// How a browser signs in to the daemon. Whoever can read secrets/api-token (the CLI, the desktop
// app) makes a sign-in link that works for ten minutes; opening it sets an HttpOnly session cookie
// and moves on to the app, so the token itself never reaches page scripts. The session value is
// derived from the API token: replacing the token signs every browser out.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const SIGN_IN_TTL_MS = 10 * 60_000;
const MAX_AGE_S = 365 * 24 * 60 * 60;

const mac = (token: string, purpose: string) =>
  createHmac('sha256', token).update(purpose).digest('base64url');

const equal = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The path of a sign-in link, relative to the daemon's origin. */
export function signInPath(token: string, now = Date.now()): string {
  const expires = now + SIGN_IN_TTL_MS;
  return `/api/session?expires=${expires}&sig=${mac(token, `sign-in:${expires}`)}`;
}

export function validSignIn(
  token: string,
  expires: string | null,
  sig: string | null,
  now = Date.now(),
): boolean {
  if (!expires || !sig || !/^\d{1,15}$/.test(expires)) return false;
  const at = Number(expires);
  if (at <= now || at > now + SIGN_IN_TTL_MS) return false;
  return equal(sig, mac(token, `sign-in:${expires}`));
}

/** Cookies are not kept apart by port, so each daemon's cookie names its own. */
const cookieName = (port: number) => `quokka_session_${port}`;

export function sessionCookie(token: string, port: number): string {
  return `${cookieName(port)}=${mac(token, 'web-session')}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE_S}`;
}

/** A cookie's value from the request, or undefined. */
export function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

export function hasSession(req: IncomingMessage, token: string, port: number): boolean {
  const value = cookie(req, cookieName(port));
  return value !== undefined && equal(value, mac(token, 'web-session'));
}
