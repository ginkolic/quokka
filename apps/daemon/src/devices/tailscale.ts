// Tailscale Serve as the way devices reach the daemon from elsewhere. Quokka keeps
// listening on 127.0.0.1; Tailscale, signed in by the user, forwards https://<machine>.<tailnet>.ts.net
// to it, with a real certificate, over WireGuard between the user's own devices. We only run the
// user's `tailscale` CLI: what it reports, and turning Serve on or off for port 443 when the user
// presses the button. Port 443 serving something else is left alone.
import { execFile } from 'node:child_process';
import type { Connector } from '@quokka/protocol';
import { t } from '@quokka/strings';

/** Runs the tailscale CLI; rejects with code ENOENT when it is not installed. */
export type RunTailscale = (args: string[]) => Promise<string>;

export const runTailscale: RunTailscale = (args) =>
  new Promise((resolve, reject) => {
    execFile(
      'tailscale',
      args,
      { timeout: 15_000, windowsHide: true, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        if (err) {
          const failed = err as NodeJS.ErrnoException & { stderr?: string };
          failed.stderr = String(stderr);
          return reject(failed);
        }
        resolve(String(stdout));
      },
    );
  });

/** Whether https://<host>/api/health answers as this daemon. */
export type CheckReach = (url: string, instance: string, timeoutMs?: number) => Promise<boolean>;

export const checkReach: CheckReach = async (url, instance, timeoutMs = 20_000) => {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await response.json()) as { instance?: unknown };
    return response.ok && body.instance === instance;
  } catch {
    return false;
  }
};

interface Status {
  BackendState?: string;
  Self?: { DNSName?: string };
  CertDomains?: string[] | null;
}

interface ServeStatus {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
}

/** What the user typed with the switch, for a connector that needs more than on or off. */
export interface ConnectionInput {
  hostname?: string;
  /** Empty removes a saved one. */
  token?: string;
}

export interface RemoteConnector {
  readonly name: Connector['name'];
  /** As last read; `refresh` reads it again. */
  state(): Connector;
  /**
   * The https origin requests through it arrive for, while it is turned on: even before it is
   * reachable, so the check through it can get in.
   */
  origin(): string | undefined;
  refresh(): Promise<Connector>;
  /** What else the switch carries, from a request's body; throws a UserError for what it can't take. */
  parse?(body: Record<string, unknown>): ConnectionInput;
  /**
   * Turn it on or off. Resolves with the state after, which says what went wrong, if anything;
   * rejects with a UserError for input it cannot take.
   */
  set(on: boolean, input?: ConnectionInput): Promise<Connector>;
  /** Stop what it runs, as the daemon stops. */
  close?(): Promise<void>;
}

export class TailscaleServe implements RemoteConnector {
  readonly name = 'tailscale';
  private readonly run: RunTailscale;
  private readonly check: CheckReach;
  private readonly port: () => number;
  private readonly instance: string;
  private current: Connector = { name: 'tailscale', status: 'off', public: false };

  constructor(options: {
    /** The daemon's port, once it listens. */
    port: () => number;
    /** The daemon's instance id, which /api/health answers with. */
    instance: string;
    run?: RunTailscale;
    check?: CheckReach;
  }) {
    this.port = options.port;
    this.instance = options.instance;
    this.run = options.run ?? runTailscale;
    this.check = options.check ?? checkReach;
  }

  state(): Connector {
    return this.current;
  }

  origin(): string | undefined {
    return this.current.status === 'on' ? this.current.url : undefined;
  }

  async refresh(): Promise<Connector> {
    this.current = await this.read();
    return this.current;
  }

  async set(on: boolean): Promise<Connector> {
    const before = await this.refresh();
    if (on && before.status === 'off') {
      const target = `http://127.0.0.1:${this.port()}`;
      const args = ['serve', '--bg', '--https=443', target];
      if (!(await this.runOrExplain(args))) return this.current;
      const after = await this.refresh();
      if (after.status === 'on' && after.url && !(await this.check(after.url, this.instance)))
        this.current = { ...after, reason: t('devices.tailscale.unreachable') };
      return this.current;
    }
    if (!on && before.status === 'on') {
      if (!(await this.runOrExplain(['serve', '--https=443', 'off']))) return this.current;
      return this.refresh();
    }
    return before;
  }

  /** Run a change; when it fails, say which command to run by hand. */
  private async runOrExplain(args: string[]): Promise<boolean> {
    try {
      await this.run(args);
      return true;
    } catch {
      this.current = {
        ...this.current,
        status: 'failed',
        reason: t('devices.tailscale.commandFailed', { command: `tailscale ${args.join(' ')}` }),
      };
      return false;
    }
  }

  private async read(): Promise<Connector> {
    const base = { name: 'tailscale' as const, public: false };
    let status: Status;
    try {
      status = JSON.parse(await this.run(['status', '--json'])) as Status;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...base, status: 'missing' };
      return { ...base, status: 'stopped' };
    }
    if (status.BackendState !== 'Running') return { ...base, status: 'stopped' };
    const dns = status.Self?.DNSName?.replace(/\.$/, '');
    if (!dns) return { ...base, status: 'stopped' };
    const url = `https://${dns}`;
    if (!(status.CertDomains ?? []).includes(dns)) return { ...base, status: 'noHttps' };
    let serve: ServeStatus;
    try {
      const text = (await this.run(['serve', 'status', '--json'])).trim();
      serve = (text ? JSON.parse(text) : {}) as ServeStatus;
    } catch {
      return { ...base, status: 'failed', reason: t('devices.tailscale.unreadable') };
    }
    const site = serve.Web?.[`${dns}:443`];
    if (!site) return { ...base, status: 'off' };
    const proxy = site.Handlers?.['/']?.Proxy ?? '';
    const port = this.port();
    const ours = [
      `http://127.0.0.1:${port}`,
      `127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `localhost:${port}`,
    ].includes(proxy.replace(/\/$/, ''));
    if (!ours) return { ...base, status: 'busy' };
    return { ...base, status: 'on', url, public: serve.AllowFunnel?.[`${dns}:443`] === true };
  }
}
