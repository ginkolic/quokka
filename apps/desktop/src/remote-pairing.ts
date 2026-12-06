// Pairs the desktop app with a remote Quokka server using the shared pairing link protocol
// (`https://<host>/pair#<secret>`, DeviceKind = 'desktop').
import { parsePairingUrl } from '@quokka/client-core';
import type { PairResult } from '@quokka/protocol';
import { t } from '@quokka/strings';

export type JsonFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type RemotePairingOutcome =
  | {
      status: 'allowed';
      origin: string;
      deviceName: string;
      deviceId?: string;
      token: string;
    }
  | {
      status: 'denied' | 'expired' | 'cancelled';
    }
  | {
      status: 'error';
      message: string;
    };

export interface RemotePairingOptions {
  rawUrl: string;
  deviceName: string;
  allowHttp?: boolean;
  pollMs?: number;
  signal?: AbortSignal;
  fetch?: JsonFetchLike;
  onWaiting?: (origin: string) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function problemMessage(
  res: { status: number; json(): Promise<unknown> },
  fallback: string,
): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown };
    if (typeof body?.message === 'string' && body.message.trim()) return body.message;
  } catch {
    // Non-JSON response body.
  }
  return fallback;
}

/**
 * Redeem a remote pairing link as a `desktop` device and poll `/api/pair/claim` until the user
 * allows or denies it on the remote host (or the caller cancels).
 */
export async function pairWithRemoteServer(
  options: RemotePairingOptions,
): Promise<RemotePairingOutcome> {
  const parsed = parsePairingUrl(options.rawUrl, options.allowHttp ? { allowHttp: true } : {});
  if (!parsed) {
    return { status: 'error', message: t('desktop.connection.badLink') };
  }

  const fetchFn: JsonFetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const pollMs = options.pollMs ?? 2_000;
  const name = options.deviceName.trim().slice(0, 60) || 'Quokka Desktop';

  let claim: string;
  try {
    const res = await fetchFn(`${parsed.origin}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: parsed.secret, name, kind: 'desktop' }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!res.ok) {
      return {
        status: 'error',
        message: await problemMessage(res, t('desktop.connection.failed')),
      };
    }
    const body = (await res.json()) as { claim?: unknown };
    if (typeof body?.claim !== 'string' || !body.claim) {
      return { status: 'error', message: t('desktop.connection.badLink') };
    }
    claim = body.claim;
  } catch {
    if (options.signal?.aborted) return { status: 'cancelled' };
    return { status: 'error', message: t('desktop.connection.failed') };
  }

  options.onWaiting?.(parsed.origin);

  while (!options.signal?.aborted) {
    try {
      const res = await fetchFn(`${parsed.origin}/api/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claim }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) {
        return {
          status: 'error',
          message: await problemMessage(res, t('desktop.connection.failed')),
        };
      }
      const result = (await res.json()) as PairResult;
      if (result.status === 'allowed' && result.token) {
        return {
          status: 'allowed',
          origin: parsed.origin,
          deviceName: result.device?.name ?? name,
          ...(result.device?.id ? { deviceId: result.device.id } : {}),
          token: result.token,
        };
      }
      if (result.status === 'denied') return { status: 'denied' };
      if (result.status === 'expired') return { status: 'expired' };
    } catch {
      if (options.signal?.aborted) return { status: 'cancelled' };
      return { status: 'error', message: t('desktop.connection.failed') };
    }
    await sleep(pollMs, options.signal);
  }

  return { status: 'cancelled' };
}
