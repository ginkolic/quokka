// Manages the local Quokka daemon lifecycle for the desktop shell:
// 1. Probes whether a Quokka daemon for the same state directory is already listening on the default
//    loopback port; if so, attaches without taking ownership (and never stops it on quit).
// 2. Otherwise forks the bundled daemon inside an Electron utilityProcess, waits for readiness,
//    and stops cleanly on quit.
import { defaultStateDir, readApiToken, statePaths } from '@quokka/daemon/state';
import { signInPath } from '@quokka/daemon/web-session';
import type {
  DaemonMode,
  DaemonToParentMessage,
  ParentToDaemonMessage,
} from './daemon-protocol.ts';

export const DEFAULT_DAEMON_PORT = 4747;
const PROBE_TIMEOUT_MS = 1_500;
const STARTUP_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;

export interface UtilityProcessLike {
  postMessage(message: ParentToDaemonMessage): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  off?(event: 'message', listener: (message: unknown) => void): this;
  off?(event: 'exit', listener: (code: number) => void): this;
}

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

export interface ManagedDaemon {
  readonly mode: DaemonMode;
  readonly stateDir: string;
  readonly url: string;
  readonly signInUrl: string;
  readonly port: number;
  readonly apiToken: string | undefined;
  stop(): Promise<void>;
}

export interface StartDesktopDaemonOptions {
  /** Absolute path to the bundled daemon-entry script (dist/daemon/daemon.mjs). */
  daemonScript: string;
  /** Built web app root served by the managed daemon. */
  webRoot?: string;
  /** Bundled official plugin catalog path. */
  catalogPath?: string;
  /** State directory; defaults to ~/.quokka. */
  stateDir?: string;
  /** Preferred loopback port; defaults to 4747. */
  port?: number;
  /** Process environment forwarded to the managed daemon. */
  env?: NodeJS.ProcessEnv;
  /** Startup timeout in milliseconds. */
  startupTimeoutMs?: number;
  /** Graceful stop timeout in milliseconds. */
  stopTimeoutMs?: number;
  /** Injectable utilityProcess.fork adapter for unit tests. */
  forkUtility: (scriptPath: string, env: NodeJS.ProcessEnv) => UtilityProcessLike;
  /** Injectable fetch implementation for unit tests. */
  fetch?: FetchLike;
  /** Injectable token reader for unit tests. */
  readToken?: (stateDir: string) => string | undefined;
  /** Called if a managed daemon exits unexpectedly after becoming ready. */
  onUnexpectedExit?: (code: number) => void;
}

type ProbeResult =
  | { kind: 'quokka'; url: string; signInUrl: string; port: number; token: string }
  | { kind: 'occupied' }
  | { kind: 'free' };

function defaultReadToken(stateDir: string): string | undefined {
  try {
    return readApiToken(statePaths(stateDir));
  } catch {
    return undefined;
  }
}

/** Check whether 127.0.0.1:<port> is free, occupied by another app, or our own running daemon. */
export async function probeExistingDaemon(
  port: number,
  stateDir: string,
  fetchFn: FetchLike = fetch,
  readToken: (dir: string) => string | undefined = defaultReadToken,
): Promise<ProbeResult> {
  const url = `http://127.0.0.1:${port}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  timer.unref();
  try {
    const health = await fetchFn(`${url}/api/health`, { signal: controller.signal });
    if (!health.ok) return { kind: 'occupied' };
    const token = readToken(stateDir);
    if (!token) return { kind: 'occupied' };
    // Verify the listening daemon owns the exact same state directory by testing its API token.
    const authed = await fetchFn(`${url}/api/needs-you`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!authed.ok) return { kind: 'occupied' };
    return {
      kind: 'quokka',
      url,
      signInUrl: url + signInPath(token),
      port,
      token,
    };
  } catch {
    return { kind: 'free' };
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `targetUrl` belongs to the same origin as `daemonUrl`. */
export function isAllowedOrigin(targetUrl: string, daemonUrl: string): boolean {
  try {
    return new URL(targetUrl).origin === new URL(daemonUrl).origin;
  } catch {
    return false;
  }
}

/** Only open http, https, or mailto links in the user's external browser/mail client. */
export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const protocol = new URL(rawUrl).protocol;
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** Attach to an already-running local daemon, or spawn and supervise a managed one. */
export async function startDesktopDaemon(
  options: StartDesktopDaemonOptions,
): Promise<ManagedDaemon> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const preferredPort = options.port ?? DEFAULT_DAEMON_PORT;
  const fetchFn = options.fetch ?? fetch;
  const readToken = options.readToken ?? defaultReadToken;

  if (preferredPort > 0) {
    const existing = await probeExistingDaemon(preferredPort, stateDir, fetchFn, readToken);
    if (existing.kind === 'quokka') {
      return {
        mode: 'attached',
        stateDir,
        url: existing.url,
        signInUrl: existing.signInUrl,
        port: existing.port,
        apiToken: existing.token,
        stop: async () => {
          // Never stop an external daemon the user started outside the desktop app.
        },
      };
    }
    // If another unrelated program occupies the preferred port, let the managed daemon pick an
    // ephemeral loopback port so the desktop app still launches cleanly.
    const spawnPort = existing.kind === 'occupied' ? 0 : preferredPort;
    return spawnManagedDaemon({ ...options, stateDir, port: spawnPort, readToken });
  }

  return spawnManagedDaemon({ ...options, stateDir, port: 0, readToken });
}

function spawnManagedDaemon(
  options: StartDesktopDaemonOptions & {
    stateDir: string;
    port: number;
    readToken: (dir: string) => string | undefined;
  },
): Promise<ManagedDaemon> {
  const startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS;

  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    QUOKKA_STATE_DIR: options.stateDir,
    QUOKKA_PORT: String(options.port),
    ...(options.webRoot ? { QUOKKA_WEB_ROOT: options.webRoot } : {}),
    ...(options.catalogPath ? { QUOKKA_CATALOG_PATH: options.catalogPath } : {}),
  };

  const child = options.forkUtility(options.daemonScript, env);

  return new Promise<ManagedDaemon>((resolve, reject) => {
    let ready = false;
    let settled = false;
    let stopping = false;
    let exited = false;
    let exitWaiters: Array<() => void> = [];

    const finishExit = () => {
      exited = true;
      for (const wake of exitWaiters) wake();
      exitWaiters = [];
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopping = true;
      child.kill();
      reject(new Error('Daemon startup timed out'));
    }, startupTimeoutMs);
    timer.unref();

    child.on('message', (raw) => {
      const msg = raw as Partial<DaemonToParentMessage> | undefined;
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'ready' && !settled) {
        if (
          typeof msg.url !== 'string' ||
          typeof msg.signInUrl !== 'string' ||
          typeof msg.port !== 'number'
        ) {
          return;
        }
        clearTimeout(timer);
        settled = true;
        ready = true;
        let stopPromise: Promise<void> | undefined;
        resolve({
          mode: 'managed',
          stateDir: options.stateDir,
          url: msg.url,
          signInUrl: msg.signInUrl,
          port: msg.port,
          apiToken: options.readToken(options.stateDir),
          stop: () =>
            (stopPromise ??= new Promise<void>((done) => {
              if (exited) return done();
              stopping = true;
              const killTimer = setTimeout(() => {
                if (!exited) child.kill();
                done();
              }, stopTimeoutMs);
              killTimer.unref();
              exitWaiters.push(() => {
                clearTimeout(killTimer);
                done();
              });
              try {
                child.postMessage({ type: 'stop' });
              } catch {
                child.kill();
              }
            })),
        });
      } else if (msg.type === 'error' && !settled) {
        clearTimeout(timer);
        settled = true;
        stopping = true;
        reject(new Error(typeof msg.message === 'string' ? msg.message : 'Daemon failed to start'));
      } else if (msg.type === 'stopped') {
        finishExit();
      }
    });

    child.on('exit', (code) => {
      finishExit();
      if (!settled) {
        clearTimeout(timer);
        settled = true;
        reject(new Error(`Daemon exited before ready (code ${code})`));
        return;
      }
      if (ready && !stopping) {
        options.onUnexpectedExit?.(code);
      }
    });
  });
}
