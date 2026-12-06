// OpenSSH tunnel manager and remote SSH device credential issuance for Quokka Desktop.
// - Uses the user's own system `ssh` binary (~/.ssh/config, ssh-agent, ProxyJump)
// - Enforces BatchMode=yes and never disables StrictHostKeyChecking
// - Never stores SSH passwords or private keys
// - Avoids ControlMaster so behavior is identical on Windows, macOS, and Linux
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { t } from '@quokka/strings';
import { validatePort, validateSshHost } from './ssh-config.ts';
import { startSshLocalProxy, type SshLocalProxy } from './ssh-proxy.ts';

export const DEFAULT_REMOTE_DAEMON_PORT = 4747;
const TUNNEL_READY_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 6_000;
const ISSUE_TIMEOUT_MS = 20_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000] as const;

export interface SshTarget {
  host: string;
  sshPort?: number;
  remotePort: number;
}

export interface SshTunnel {
  readonly localPort: number;
  readonly remotePort: number;
  readonly host: string;
  onUnexpectedExit(listener: (code: number | null, stderr: string) => void): void;
  stop(): Promise<void>;
}

export interface SshTunnelOpenOptions extends SshTarget {
  sshCommand?: string;
  /** Optional prefix arguments prepended before OpenSSH flags (used by tests with Node mock scripts). */
  sshArgsPrefix?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  healthTimeoutMs?: number;
  checkHealth?: (localPort: number, remotePort: number, signal?: AbortSignal) => Promise<boolean>;
  onUnexpectedExit?: (code: number | null, stderr: string) => void;
}

export type SshTunnelOpenResult =
  | { ok: true; tunnel: SshTunnel }
  | {
      ok: false;
      code:
        | 'cancelled'
        | 'bad_input'
        | 'ssh_missing'
        | 'host_key'
        | 'auth_failed'
        | 'unreachable'
        | 'daemon_not_running'
        | 'failed';
      message: string;
    };

export type IssueSshCredentialResult =
  | { ok: true; deviceId: string; deviceName: string; token: string }
  | {
      ok: false;
      code:
        | 'cancelled'
        | 'ssh_missing'
        | 'host_key'
        | 'auth_failed'
        | 'unreachable'
        | 'daemon_not_running'
        | 'cli_missing'
        | 'cli_outdated'
        | 'failed';
      message: string;
    };

export interface SshSessionOptions extends SshTarget {
  token: string;
  sshCommand?: string;
  sshArgsPrefix?: string[];
  env?: NodeJS.ProcessEnv;
  checkHealth?: (localPort: number, remotePort: number, signal?: AbortSignal) => Promise<boolean>;
  onUnauthorized?: () => void;
  onReconnectExhausted?: (message: string) => void;
}

export interface ManagedSshSession {
  readonly url: string;
  readonly host: string;
  readonly sshPort?: number;
  readonly remotePort: number;
  /** Force a health check / tunnel rebuild (e.g. after system wake from sleep). */
  ensureConnected(): Promise<boolean>;
  stop(): Promise<void>;
}

/** Allocate a free loopback TCP port on 127.0.0.1. */
export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** Classify OpenSSH stderr / spawn errors into actionable Chinese user messages. */
export function classifySshError(
  stderr: string,
  host: string,
  spawnErrCode?: string,
): {
  code: 'ssh_missing' | 'host_key' | 'auth_failed' | 'unreachable' | 'failed';
  message: string;
} {
  if (spawnErrCode === 'ENOENT') {
    return { code: 'ssh_missing', message: t('desktop.connection.sshMissing') };
  }
  if (
    /host key verification failed|are you sure you want to continue connecting|remote host identification has changed|offending .* key/i.test(
      stderr,
    )
  ) {
    return { code: 'host_key', message: t('desktop.connection.sshHostKey', { host }) };
  }
  if (
    /permission denied|publickey|authentication failed|no more authentication methods|passphrase/i.test(
      stderr,
    )
  ) {
    return { code: 'auth_failed', message: t('desktop.connection.sshAuthFailed') };
  }
  if (
    /could not resolve hostname|name or service not known|nodename nor servname|connection refused|connection timed out|operation timed out|no route to host|network is unreachable|connection closed by/i.test(
      stderr,
    )
  ) {
    return { code: 'unreachable', message: t('desktop.connection.sshUnreachable', { host }) };
  }
  return { code: 'failed', message: t('desktop.connection.sshFailed', { host }) };
}

/** Check `GET /api/health` through the local forwarded port with the remote daemon's Host header. */
export function checkRemoteDaemonHealth(
  localPort: number,
  remotePort: number,
  signal?: AbortSignal,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: localPort,
        path: '/api/health',
        method: 'GET',
        headers: { host: `127.0.0.1:${remotePort}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(false);
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              instance?: unknown;
            };
            finish(typeof parsed?.instance === 'string');
          } catch {
            finish(false);
          }
        });
        res.on('error', () => finish(false));
      },
    );
    const onAbort = () => {
      req.destroy();
      finish(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, timeoutMs);
    timer.unref();
    req.on('error', () => finish(false));
    req.end();
  });
}

function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    child.once('error', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      finish();
    }, 2_000);
    timer.unref();
  });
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

/** Build standard non-interactive OpenSSH options shared by tunnel and credential issuance. */
export function buildBaseSshArgs(sshPort?: number): string[] {
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ConnectTimeout=10',
    ...(sshPort !== undefined ? ['-p', String(sshPort)] : []),
  ];
}

/**
 * Open an OpenSSH local port-forwarding tunnel (`-N -L`) and verify that a Quokka daemon answers
 * `/api/health` on the remote port.
 */
export async function openSshTunnel(options: SshTunnelOpenOptions): Promise<SshTunnelOpenResult> {
  const host = validateSshHost(options.host);
  if (!host) {
    return { ok: false, code: 'bad_input', message: t('desktop.connection.sshBadHost') };
  }
  const remotePort = validatePort(options.remotePort);
  const sshPort = options.sshPort === undefined ? undefined : validatePort(options.sshPort);
  if (!remotePort || (options.sshPort !== undefined && !sshPort)) {
    return { ok: false, code: 'bad_input', message: t('desktop.connection.sshBadPort') };
  }
  if (options.signal?.aborted) {
    return { ok: false, code: 'cancelled', message: '' };
  }

  const localPort = await allocateLoopbackPort();
  const args = [
    ...(options.sshArgsPrefix ?? []),
    '-N',
    ...buildBaseSshArgs(sshPort),
    '-o',
    'ExitOnForwardFailure=yes',
    '-L',
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    '--',
    host,
  ];
  const child = spawn(options.sshCommand ?? 'ssh', args, {
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  let spawnErrCode: string | undefined;
  let exited = false;
  let intentionalStop = false;
  const exitListeners = new Set<(code: number | null, stderr: string) => void>();
  if (options.onUnexpectedExit) exitListeners.add(options.onUnexpectedExit);

  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8192);
  });
  child.on('error', (err: NodeJS.ErrnoException) => {
    spawnErrCode = err.code;
    exited = true;
  });
  child.on('exit', (code) => {
    exited = true;
    if (!intentionalStop) {
      for (const listener of exitListeners) listener(code, stderr);
    }
  });

  const abortTunnel = async () => {
    intentionalStop = true;
    await stopChildProcess(child);
  };

  const healthCheck =
    options.checkHealth ??
    ((lp, rp, sig) => checkRemoteDaemonHealth(lp, rp, sig, options.healthTimeoutMs));
  const deadline = Date.now() + (options.readyTimeoutMs ?? TUNNEL_READY_TIMEOUT_MS);

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      await abortTunnel();
      return { ok: false, code: 'cancelled', message: '' };
    }
    if (exited) {
      const classified = classifySshError(stderr, host, spawnErrCode);
      return { ok: false, ...classified };
    }
    const healthy = await healthCheck(localPort, remotePort, options.signal);
    if (healthy) {
      return {
        ok: true,
        tunnel: {
          localPort,
          remotePort,
          host,
          onUnexpectedExit(listener) {
            exitListeners.add(listener);
          },
          stop: abortTunnel,
        },
      };
    }
    // If ssh logged a remote-port connect failure while staying alive, fail fast instead of
    // waiting out the full timeout: SSH succeeded, but nothing listens on the remote daemon port.
    if (
      !exited &&
      /connect_to 127\.0\.0\.1 port \d+: failed|administratively prohibited|open failed/i.test(
        stderr,
      )
    ) {
      await abortTunnel();
      return {
        ok: false,
        code: 'daemon_not_running',
        message: t('desktop.connection.sshDaemonNotRunning', { port: remotePort }),
      };
    }
    await sleep(250, options.signal);
  }

  await abortTunnel();
  if (exited || spawnErrCode) {
    const classified = classifySshError(stderr, host, spawnErrCode);
    return { ok: false, ...classified };
  }
  return {
    ok: false,
    code: 'daemon_not_running',
    message: t('desktop.connection.sshDaemonNotRunning', { port: remotePort }),
  };
}

/**
 * Remote POSIX shell command that locates `quokka` across common user PATH directories (needed
 * because non-interactive SSH skips ~/.bashrc / ~/.zshrc) and invokes `devices issue-ssh --json`,
 * reading the device name from stdin so no user text is ever interpolated into the remote shell.
 */
function buildRemoteIssueScript(remotePort: number): string {
  return [
    'PATH="$HOME/.local/bin:$HOME/.pnpm:$HOME/.local/share/pnpm:$HOME/.volta/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'if [ -d "$HOME/.nvm/versions/node" ]; then for d in "$HOME/.nvm/versions/node"/*/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done; fi',
    'if ! command -v quokka >/dev/null 2>&1; then echo "__QUOKKA_CLI_MISSING__" >&2; exit 127; fi',
    `exec quokka devices issue-ssh --port ${remotePort} --stdin --json`,
  ].join('; ');
}

/**
 * Run a one-shot non-interactive SSH command on the remote host to issue a dedicated `qkd_`
 * device credential through the running remote daemon's audited `devices issue-ssh` CLI.
 */
export async function issueRemoteSshCredential(options: {
  host: string;
  sshPort?: number;
  remotePort: number;
  deviceName: string;
  sshCommand?: string;
  sshArgsPrefix?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<IssueSshCredentialResult> {
  const host = validateSshHost(options.host);
  const remotePort = validatePort(options.remotePort);
  const sshPort = options.sshPort === undefined ? undefined : validatePort(options.sshPort);
  if (!host || !remotePort || (options.sshPort !== undefined && !sshPort)) {
    return { ok: false, code: 'failed', message: t('desktop.connection.sshBadHost') };
  }
  if (options.signal?.aborted) {
    return { ok: false, code: 'cancelled', message: '' };
  }

  const args = [
    ...(options.sshArgsPrefix ?? []),
    ...buildBaseSshArgs(sshPort),
    '--',
    host,
    buildRemoteIssueScript(remotePort),
  ];
  const child = spawn(options.sshCommand ?? 'ssh', args, {
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let spawnErrCode: string | undefined;
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    void stopChildProcess(child);
  }, options.timeoutMs ?? ISSUE_TIMEOUT_MS);
  timer.unref();

  const onAbort = () => {
    void stopChildProcess(child);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout?.on('data', (chunk: Buffer) => {
    stdout = (stdout + chunk.toString('utf8')).slice(-16_384);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-16_384);
  });

  const payload = JSON.stringify({
    name: options.deviceName.trim().slice(0, 60) || 'Quokka Desktop',
    kind: 'desktop',
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnErrCode = err.code;
      resolve(null);
    });
    child.on('close', (code) => resolve(code));
    child.stdin?.on('error', () => {
      // Remote ssh closed stdin early; close event carries the real error.
    });
    child.stdin?.end(payload);
  });

  clearTimeout(timer);
  options.signal?.removeEventListener('abort', onAbort);

  if (options.signal?.aborted) {
    return { ok: false, code: 'cancelled', message: '' };
  }
  if (spawnErrCode) {
    return { ok: false, ...classifySshError(stderr, host, spawnErrCode) };
  }
  if (timedOut) {
    return {
      ok: false,
      code: 'unreachable',
      message: t('desktop.connection.sshUnreachable', { host }),
    };
  }
  if (stderr.includes('__QUOKKA_CLI_MISSING__') || exitCode === 127) {
    return { ok: false, code: 'cli_missing', message: t('desktop.connection.sshCliMissing') };
  }
  if (exitCode !== 0) {
    const usagePrefix = t('cli.usage').split('\n')[0]?.slice(0, 10) ?? '';
    if ((usagePrefix && stderr.includes(usagePrefix)) || /usage:/i.test(stderr)) {
      return { ok: false, code: 'cli_outdated', message: t('desktop.connection.sshCliOutdated') };
    }
    if (stderr.includes(t('cli.notRunning'))) {
      return {
        ok: false,
        code: 'daemon_not_running',
        message: t('desktop.connection.sshDaemonNotRunning', { port: remotePort }),
      };
    }
    return { ok: false, ...classifySshError(stderr, host) };
  }

  // Parse the last non-empty JSON line in case the remote login profile printed a banner.
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]!) as {
        device?: { id?: unknown; name?: unknown };
        token?: unknown;
      };
      if (
        typeof parsed?.token === 'string' &&
        parsed.token.startsWith('qkd_') &&
        typeof parsed?.device?.id === 'string'
      ) {
        return {
          ok: true,
          deviceId: parsed.device.id,
          deviceName:
            typeof parsed.device.name === 'string' && parsed.device.name.trim()
              ? parsed.device.name
              : options.deviceName,
          token: parsed.token,
        };
      }
    } catch {
      // Keep scanning upward.
    }
  }
  return { ok: false, code: 'failed', message: t('desktop.connection.sshFailed', { host }) };
}

/**
 * Start a managed SSH session that pairs a stable local HTTP/SSE proxy with an auto-reconnecting
 * OpenSSH tunnel. An already-open `initialTunnel` can be handed over to avoid re-establishing SSH
 * after initial pairing.
 */
export async function startSshSession(
  options: SshSessionOptions,
  initialTunnel?: SshTunnel,
): Promise<ManagedSshSession> {
  let stopped = false;
  let currentTunnel: SshTunnel | undefined = initialTunnel;
  let reconnecting: Promise<boolean> | undefined;
  let proxy: SshLocalProxy | undefined;
  const abortController = new AbortController();

  const attachTunnel = (tunnel: SshTunnel) => {
    currentTunnel = tunnel;
    tunnel.onUnexpectedExit(() => {
      if (stopped || currentTunnel !== tunnel) return;
      currentTunnel = undefined;
      void reconnectLoop();
    });
  };

  const openFresh = () =>
    openSshTunnel({
      host: options.host,
      ...(options.sshPort !== undefined ? { sshPort: options.sshPort } : {}),
      remotePort: options.remotePort,
      ...(options.sshCommand ? { sshCommand: options.sshCommand } : {}),
      ...(options.sshArgsPrefix ? { sshArgsPrefix: options.sshArgsPrefix } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.checkHealth ? { checkHealth: options.checkHealth } : {}),
      signal: abortController.signal,
    });

  const reconnectLoop = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(false);
    return (reconnecting ??= (async () => {
      let lastError = t('desktop.connection.sshFailed', { host: options.host });
      for (const delayMs of RECONNECT_DELAYS_MS) {
        if (stopped) return false;
        await sleep(delayMs, abortController.signal);
        if (stopped) return false;
        const result = await openFresh();
        if (result.ok) {
          attachTunnel(result.tunnel);
          return true;
        }
        if (result.code === 'cancelled') return false;
        lastError = result.message;
      }
      if (!stopped) {
        options.onReconnectExhausted?.(lastError);
      }
      return false;
    })().finally(() => {
      reconnecting = undefined;
    }));
  };

  if (initialTunnel) {
    attachTunnel(initialTunnel);
  } else {
    const opened = await openFresh();
    if (!opened.ok) {
      throw new Error(opened.message || t('desktop.connection.sshFailed', { host: options.host }));
    }
    attachTunnel(opened.tunnel);
  }

  proxy = await startSshLocalProxy({
    remotePort: options.remotePort,
    token: options.token,
    getTargetPort: () => currentTunnel?.localPort,
    ...(options.onUnauthorized ? { onUnauthorized: options.onUnauthorized } : {}),
  });

  return {
    url: proxy.url,
    host: options.host,
    ...(options.sshPort !== undefined ? { sshPort: options.sshPort } : {}),
    remotePort: options.remotePort,
    async ensureConnected(): Promise<boolean> {
      if (stopped) return false;
      if (currentTunnel) {
        const check = options.checkHealth ?? checkRemoteDaemonHealth;
        const ok = await check(currentTunnel.localPort, options.remotePort, abortController.signal);
        if (ok) return true;
        const stale = currentTunnel;
        currentTunnel = undefined;
        await stale.stop();
      }
      const opened = await openFresh();
      if (opened.ok) {
        attachTunnel(opened.tunnel);
        return true;
      }
      return reconnectLoop();
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      abortController.abort();
      const tunnel = currentTunnel;
      currentTunnel = undefined;
      await Promise.all([tunnel?.stop(), proxy?.close()]);
    },
  };
}
