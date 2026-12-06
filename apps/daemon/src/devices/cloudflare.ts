// Cloudflare Tunnel as a second way devices reach the daemon from elsewhere. Quokka keeps
// listening on 127.0.0.1; the user creates a named tunnel in their own Cloudflare account and routes
// a hostname to http://127.0.0.1:<port>. Cloudflare terminates TLS, so it can read everything the
// tunnel carries, and the hostname is reachable from the whole internet: Settings says both, and the
// tunnel stays off until the user turns it on. With a tunnel token saved, Quokka runs
// `cloudflared tunnel run` itself; without one, the user runs cloudflared (as a service, say). Quick
// tunnels (trycloudflare.com) are refused: their hostname changes on every start.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Connector } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { writeSecret } from '../platform/secret-file.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import {
  checkReach,
  type CheckReach,
  type ConnectionInput,
  type RemoteConnector,
} from './tailscale.ts';

/** Max automatic reconnect attempts after a previously healthy tunnel drops. */
const MAX_RECONNECTS = 5;
const RECONNECT_BASE_MS = 2_000;
const POLL_CHECK_TIMEOUT_MS = 4_000;

/** How cloudflared is started: the program and the arguments before ours. */
export interface CloudflaredCommand {
  file: string;
  args: string[];
}

export const CLOUDFLARED: CloudflaredCommand = { file: 'cloudflared', args: [] };

/** What the user chose; the token is kept apart, as a secret file. */
export interface CloudflareSettings {
  on: boolean;
  hostname?: string;
}

export interface CloudflareStore {
  read(): CloudflareSettings;
  write(settings: CloudflareSettings): void;
  token(): string | undefined;
  /** Undefined removes it. */
  setToken(token: string | undefined): void;
}

const SETTING = 'remote.cloudflare';

/** The settings in the ledger, the token in the secrets directory. */
export function ledgerStore(ledger: Ledger, secrets: string): CloudflareStore {
  const tokenPath = join(secrets, 'cloudflare-token');
  return {
    read() {
      try {
        const saved = JSON.parse(ledger.setting(SETTING) ?? '{}') as Record<string, unknown>;
        return {
          on: saved['on'] === true,
          ...(typeof saved['hostname'] === 'string' ? { hostname: saved['hostname'] } : {}),
        };
      } catch {
        return { on: false };
      }
    },
    write(settings) {
      ledger.setSetting(SETTING, JSON.stringify(settings));
    },
    token() {
      try {
        return readFileSync(tokenPath, 'utf8').trim() || undefined;
      } catch {
        return undefined;
      }
    },
    setToken(token) {
      if (token === undefined) rmSync(tokenPath, { force: true });
      else writeSecret(tokenPath, `${token}\n`);
    },
  };
}

const HOSTNAME =
  /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.[a-z][a-z0-9-]*[a-z0-9]$/;
const TOKEN = /^[A-Za-z0-9+/=_-]{32,4096}$/;

/** The hostname the user typed, as a bare lowercase name; a pasted https:// URL is fine. */
export function parseHostname(text: unknown): string {
  if (typeof text !== 'string' || text.length > 300) throw new UserError(t('api.badBody'));
  const host = text
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  if (!HOSTNAME.test(host)) throw new UserError(t('devices.cloudflare.badHostname'));
  if (host === 'trycloudflare.com' || host.endsWith('.trycloudflare.com'))
    throw new UserError(t('devices.cloudflare.quickTunnel'));
  return host;
}

/** A tunnel token as Cloudflare shows it; empty means remove the saved one. */
export function parseToken(text: unknown): string {
  if (typeof text !== 'string' || text.length > 5000) throw new UserError(t('api.badBody'));
  const token = text.trim();
  if (token !== '' && !TOKEN.test(token)) throw new UserError(t('devices.cloudflare.badToken'));
  return token;
}

/** Whether cloudflared is installed: it answers `--version`. */
export function detectCloudflared(command: CloudflaredCommand): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      command.file,
      [...command.args, '--version'],
      { timeout: 10_000, windowsHide: true },
      (err) => resolve((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT'),
    );
  });
}

type Observed = Pick<Connector, 'status' | 'public' | 'url' | 'reason'>;

export class CloudflareTunnel implements RemoteConnector {
  readonly name = 'cloudflare';
  private readonly store: CloudflareStore;
  private readonly command: CloudflaredCommand;
  private readonly check: CheckReach;
  private readonly instance: string;
  private readonly port: () => number;
  private readonly connectMs: number;
  private readonly pollMs: number;
  private readonly onExit: (() => void) | undefined;
  private settings: CloudflareSettings;
  /** The cloudflared Quokka runs, while it runs. */
  private child: ChildProcess | undefined;
  /** The one it ran ended on its own; it is not started again until the user turns it on. */
  private exited = false;
  /** Whether the current tunnel configuration ever reached `on` (enables auto-reconnect on drop). */
  private everConnected = false;
  private reconnects = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private exitDetail: string | undefined;
  /** As last read; the rest of the state comes from the settings. */
  private current: Observed = { status: 'off', public: false };

  constructor(options: {
    /** The daemon's port, once it listens. */
    port: () => number;
    /** The daemon's instance id, which /api/health answers with. */
    instance: string;
    store: CloudflareStore;
    command?: CloudflaredCommand;
    check?: CheckReach;
    /** How long turning on waits for a tunnel it started to answer; 20 seconds by default. */
    connectMs?: number;
    pollMs?: number;
    /** Called when the cloudflared it runs ends on its own. */
    onExit?: () => void;
  }) {
    this.instance = options.instance;
    this.port = options.port;
    this.store = options.store;
    this.command = options.command ?? CLOUDFLARED;
    this.check = options.check ?? checkReach;
    this.connectMs = options.connectMs ?? 20_000;
    this.pollMs = options.pollMs ?? 1_000;
    this.onExit = options.onExit;
    this.settings = this.store.read();
  }

  state(): Connector {
    const { hostname } = this.settings;
    return {
      name: 'cloudflare',
      ...this.current,
      ...(hostname ? { hostname } : {}),
      hasToken: this.store.token() !== undefined,
      target: `http://127.0.0.1:${this.port()}`,
    };
  }

  origin(): string | undefined {
    const { on, hostname } = this.settings;
    return on && hostname ? `https://${hostname}` : undefined;
  }

  parse(body: Record<string, unknown>): ConnectionInput {
    return {
      ...(body['hostname'] === undefined ? {} : { hostname: parseHostname(body['hostname']) }),
      ...(body['token'] === undefined ? {} : { token: parseToken(body['token']) }),
    };
  }

  /** Read it again; a tunnel this read started gets a moment to connect, at start for one. */
  async refresh(): Promise<Connector> {
    const running = this.child !== undefined;
    this.current = await this.read();
    if (!running && this.child) await this.waitForTunnel();
    return this.state();
  }

  async set(on: boolean, input: ConnectionInput = {}): Promise<Connector> {
    if (!on) {
      this.stop();
      this.exited = false;
      this.everConnected = false;
      this.reconnects = 0;
      this.exitDetail = undefined;
      this.save({ ...this.settings, on: false });
      return this.refresh();
    }
    const hostname = input.hostname ?? this.settings.hostname;
    if (!hostname) throw new UserError(t('devices.cloudflare.needsHostname'));
    if (input.token !== undefined) this.store.setToken(input.token || undefined);
    // A fresh start, with what may be a new hostname or token.
    this.stop();
    this.exited = false;
    this.everConnected = false;
    this.reconnects = 0;
    this.exitDetail = undefined;
    this.save({ on: true, hostname });
    return this.refresh();
  }

  /** Read again until the tunnel it runs answers, ends, or takes too long. */
  private async waitForTunnel(): Promise<void> {
    const deadline = Date.now() + this.connectMs;
    while (this.current.status === 'stopped' && this.child && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
      const remaining = Math.max(500, deadline - Date.now());
      this.current = await this.read(Math.min(POLL_CHECK_TIMEOUT_MS, remaining));
    }
  }

  async close(): Promise<void> {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const child = this.child;
    if (!child) return;
    const ended = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      setTimeout(resolve, 5_000).unref();
    });
    this.stop();
    await ended;
  }

  private save(settings: CloudflareSettings): void {
    this.settings = settings;
    this.store.write(settings);
  }

  private async read(timeoutMs?: number): Promise<Observed> {
    const { on, hostname } = this.settings;
    const hasToken = this.store.token() !== undefined;
    const installed = this.child !== undefined || (await detectCloudflared(this.command));
    if (!on || !hostname) return { status: installed ? 'off' : 'missing', public: false };
    // Turned on: the hostname takes requests from anywhere, whether or not the tunnel answers yet.
    if (hasToken) {
      if (!installed) return { status: 'missing', public: true };
      if (this.exited)
        return {
          status: 'failed',
          public: true,
          reason: this.exitDetail
            ? t('devices.cloudflare.exitedDetail', { detail: this.exitDetail })
            : t('devices.cloudflare.exited'),
        };
      this.launch();
    }
    const url = `https://${hostname}`;
    if (await this.check(url, this.instance, timeoutMs)) {
      this.everConnected = true;
      this.reconnects = 0;
      return { status: 'on', public: true, url };
    }
    return {
      public: true,
      status: 'stopped',
      reason: t(hasToken ? 'devices.cloudflare.connecting' : 'devices.cloudflare.notRunning'),
    };
  }

  /** Start cloudflared with the saved token, unless it runs. The token goes in its environment. */
  private launch(): void {
    const token = this.store.token();
    if (this.child || !token) return;
    const child = spawn(
      this.command.file,
      [...this.command.args, 'tunnel', '--no-autoupdate', 'run'],
      {
        env: { ...process.env, TUNNEL_TOKEN: token },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + String(chunk)).slice(-2000);
    });
    this.child = child;
    const ended = () => {
      if (this.child !== child) return;
      this.child = undefined;
      const lastLine = redact(
        stderr
          .trim()
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .at(-1) ?? '',
      ).slice(0, 200);
      this.exitDetail = lastLine || undefined;
      // If the tunnel previously worked and dropped (e.g. sleep/network glitch), auto-reconnect with backoff.
      if (this.everConnected && this.settings.on && this.reconnects < MAX_RECONNECTS) {
        const delay = RECONNECT_BASE_MS * 2 ** this.reconnects++;
        this.current = {
          status: 'stopped',
          public: true,
          reason: t('devices.cloudflare.connecting'),
        };
        this.onExit?.();
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          if (!this.settings.on || this.child) return;
          void this.refresh().then(() => this.onExit?.());
        }, delay);
        this.reconnectTimer.unref?.();
        return;
      }
      this.exited = true;
      this.current = {
        status: 'failed',
        public: true,
        reason: this.exitDetail
          ? t('devices.cloudflare.exitedDetail', { detail: this.exitDetail })
          : t('devices.cloudflare.exited'),
      };
      this.onExit?.();
    };
    child.once('exit', ended);
    child.once('error', ended);
  }

  private stop(): void {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }
}
