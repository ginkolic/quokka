// Settings → Devices: paired devices, the pairing in progress and the remote connections. Allowing
// or denying a device, removing one and turning the connection on or off are the user's own
// presses: no card, but each goes through the gate and into the audit trail. The main assistant
// has no tool for any of this.
import type { IncomingHttpHeaders } from 'node:http';
import type {
  Connector,
  ConnectorName,
  Device,
  DeviceKind,
  DevicesSetup,
  OpenedPairing,
  PairResult,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { SettingsError, userChange } from '../settings/control.ts';
import { deviceName } from './store.ts';
import type { RemoteConnector } from './tailscale.ts';

/** Pairing links opened per client IP per minute before turning away. */
const REDEEMS_PER_MINUTE = 10;
/** Claim polls per client IP per minute (normal UI polls every 2s = 30/min). */
const CLAIMS_PER_MINUTE = 90;
/** Cap distinct tracked IP buckets to bound memory under public scans. */
const MAX_RATE_KEYS = 2000;
/** The connection's state is read again when Settings is read, at most this often. */
const REFRESH_MS = 15_000;
const SECRET_MAX = 100;

export class TooManyTries extends Error {}

export class DevicesControl {
  private readonly ledger: Ledger;
  private readonly gate: ApprovalGate;
  private readonly connectors: RemoteConnector[];
  private readonly removed = new Set<(id: string) => void>();
  private readonly redeems = new Map<string, number[]>();
  private readonly claims = new Map<string, number[]>();
  private refreshedAt = 0;
  private refreshing: Promise<void> | undefined;
  /** The connection's state was read once; a client read Settings. */
  private read = false;
  private viewed = false;

  constructor(options: { ledger: Ledger; gate: ApprovalGate; connectors: RemoteConnector[] }) {
    this.ledger = options.ledger;
    this.gate = options.gate;
    this.connectors = options.connectors;
  }

  /**
   * The connection a remote request came through, for where a device was last seen: the one whose
   * origin it was sent to, else the one whose headers it carries.
   */
  viaOf(host: string | undefined, headers: IncomingHttpHeaders): string {
    const named = this.connectors.find((c) => c.origin() === `https://${host}`);
    if (named) return named.name;
    if (headers['cf-connecting-ip'] !== undefined) return 'cloudflare';
    if (headers['tailscale-user-login'] !== undefined) return 'tailscale';
    return 'remote';
  }

  /** Stop what the connections run, as the daemon stops. */
  async close(): Promise<void> {
    await Promise.all(this.connectors.map((c) => c.close?.()));
  }

  /**
   * Read the connection's state now, and tell clients when it changed from what one may have seen:
   * the first read at start is news only to a client that read Settings before it finished.
   */
  refresh(): Promise<void> {
    this.refreshedAt = Date.now();
    return (this.refreshing ??= (async () => {
      const before = JSON.stringify(this.states());
      try {
        await Promise.all(this.connectors.map((c) => c.refresh()));
      } finally {
        this.refreshing = undefined;
      }
      const changed = JSON.stringify(this.states()) !== before;
      const seen = this.read || this.viewed;
      this.read = true;
      if (changed && seen && this.ledger.db.isOpen)
        this.ledger.events.append({ type: 'settings.changed' });
    })());
  }

  view(thisDevice?: string): DevicesSetup {
    this.viewed = true;
    if (Date.now() - this.refreshedAt >= REFRESH_MS)
      void this.refresh().catch((err: unknown) => console.error(err));
    const pairing = this.ledger.devices.pairing();
    return {
      devices: this.ledger.devices.list(),
      ...(thisDevice === undefined ? {} : { thisDevice }),
      ...(pairing ? { pairing } : {}),
      connections: this.states(),
    };
  }

  private states(): Connector[] {
    return this.connectors.map((c) => c.state());
  }

  /** The https origins devices reach the daemon by, through every connection that is on. */
  remoteOrigins(): string[] {
    return this.connectors.flatMap((c) => c.origin() ?? []);
  }

  /** The device a credential belongs to. */
  authenticate(token: string, via: string): string | undefined {
    return this.ledger.devices.authenticate(token, via);
  }

  /** Called with a device's id once it is removed, to end what it has open. */
  onRemoved(listener: (id: string) => void): () => void {
    this.removed.add(listener);
    return () => this.removed.delete(listener);
  }

  /**
   * The link goes through the requested active connection, or the first one that answers
   * (Tailscale before Cloudflare).
   */
  openPairing(via?: ConnectorName): OpenedPairing {
    const through = via
      ? this.connectors.find((c) => c.name === via && c.state().status === 'on' && c.origin())
      : this.connectors.find((c) => c.state().status === 'on' && c.origin());
    const origin = through?.origin();
    if (!through || !origin) throw new SettingsError(409, t('devices.needsConnection'));
    const opened = this.ledger.devices.open();
    return {
      id: opened.id,
      expiresAt: opened.expiresAt,
      url: `${origin}/pair#${opened.secret}`,
      via: through.name,
    };
  }

  /**
   * Dev-only helper for pairing a local emulator over loopback (`adb reverse`) without setting up
   * a remote HTTPS tunnel. Only reachable when `QUOKKA_DEV_LOCAL_PAIRING=1` is explicitly enabled.
   */
  openLocalPairing(origin: string): { id: string; expiresAt: string; url: string } {
    const opened = this.ledger.devices.open();
    return {
      id: opened.id,
      expiresAt: opened.expiresAt,
      url: `${origin}/pair#${opened.secret}`,
    };
  }

  closePairing(thisDevice?: string): DevicesSetup {
    this.ledger.devices.close();
    return this.view(thisDevice);
  }

  async decide(allow: boolean, thisDevice?: string): Promise<DevicesSetup> {
    const waiting = this.ledger.devices.pairing();
    if (waiting?.status !== 'waiting') throw new SettingsError(409, t('devices.noneWaiting'));
    const name = waiting.deviceName ?? t('devices.unnamed');
    const what = t(allow ? 'devices.op.allow' : 'devices.op.deny', { name });
    await userChange(
      this.gate,
      { tool: 'devices.pairing', what, where: t('devices.where'), preview: what },
      () => {
        if (this.ledger.devices.decide(allow) === undefined)
          throw new SettingsError(409, t('devices.noneWaiting'));
      },
    );
    return this.view(thisDevice);
  }

  async issueSshDevice(body: unknown): Promise<{ device: Device; token: string }> {
    const raw = (body ?? {}) as Record<string, unknown>;
    const kindRaw = raw['kind'] ?? 'desktop';
    if (kindRaw !== 'desktop' && kindRaw !== 'browser' && kindRaw !== 'app') {
      throw new UserError(t('api.badBody'));
    }
    const kind: DeviceKind = kindRaw;
    const name = deviceName(raw['name']);
    const what = t('devices.op.issueSsh', { name });
    let issued!: { device: Device; token: string };
    await userChange(
      this.gate,
      { tool: 'devices.ssh', what, where: t('devices.where'), preview: what },
      () => {
        issued = this.ledger.devices.issue(name, kind, 'ssh');
      },
    );
    return issued;
  }

  async remove(id: string, thisDevice?: string): Promise<DevicesSetup> {
    const device = this.ledger.devices.get(id);
    if (!device) throw new SettingsError(404, t('devices.notFound'));
    const what = t('devices.op.remove', { name: device.name });
    await userChange(
      this.gate,
      { tool: 'devices.remove', what, where: t('devices.where'), preview: what },
      () => void this.ledger.devices.remove(id),
    );
    for (const listener of this.removed) listener(id);
    return this.view(thisDevice === id ? undefined : thisDevice);
  }

  async setConnection(name: string, body: unknown, thisDevice?: string): Promise<DevicesSetup> {
    const connector = this.connectors.find((c) => c.name === name);
    if (!connector) throw new SettingsError(404, t('devices.noConnection'));
    const change = (body ?? {}) as Record<string, unknown>;
    const on = change['on'];
    if (typeof on !== 'boolean') throw new UserError(t('api.badBody'));
    const input = on ? (connector.parse?.(change) ?? {}) : {};
    const what = t(`devices.op.${connector.name}${on ? 'On' : 'Off'}`);
    const hostname = input.hostname ?? connector.state().hostname;
    // What was typed, never the token itself.
    const preview =
      on && hostname
        ? t(input.token ? 'devices.op.cloudflareWithToken' : 'devices.op.cloudflareTo', {
            hostname,
          })
        : what;
    await userChange(
      this.gate,
      { tool: 'devices.connection', what, where: t('devices.where'), preview },
      async () => {
        const after = await connector.set(on, input);
        this.refreshedAt = Date.now();
        if (!on) this.ledger.devices.close();
        this.ledger.events.append({ type: 'settings.changed' });
        if (after.status === 'failed') throw new Error(after.reason);
      },
    ).catch((err: unknown) => {
      // The state says what went wrong; the page shows it there.
      if (err instanceof SettingsError || err instanceof UserError) throw err;
    });
    return this.view(thisDevice);
  }

  /** Per-key sliding-window rate limit so one scanner IP cannot lock out the user's phone. */
  private checkRate(buckets: Map<string, number[]>, key: string, limit: number, now: number): void {
    const recent = (buckets.get(key) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= limit) {
      buckets.set(key, recent);
      throw new TooManyTries();
    }
    if (buckets.size >= MAX_RATE_KEYS && !buckets.has(key)) {
      for (const [k, times] of buckets) {
        if (times.every((at) => now - at >= 60_000)) buckets.delete(k);
      }
      if (buckets.size >= MAX_RATE_KEYS) buckets.clear();
    }
    recent.push(now);
    buckets.set(key, recent);
  }

  /** A device opened a pairing link. Undefined for a wrong or expired secret. */
  redeem(body: unknown, clientKey = 'local', now = Date.now()): { claim: string } | undefined {
    this.checkRate(this.redeems, clientKey, REDEEMS_PER_MINUTE, now);
    const { secret, name, kind } = (body ?? {}) as Record<string, unknown>;
    if (
      typeof secret !== 'string' ||
      secret.length > SECRET_MAX ||
      (kind !== 'browser' && kind !== 'app' && kind !== 'desktop')
    )
      throw new UserError(t('api.badBody'));
    return this.ledger.devices.redeem(secret, name, kind, now);
  }

  claim(body: unknown, clientKey = 'local', now = Date.now()): PairResult {
    this.checkRate(this.claims, clientKey, CLAIMS_PER_MINUTE, now);
    const claim = ((body ?? {}) as Record<string, unknown>)['claim'];
    if (typeof claim !== 'string' || claim.length > SECRET_MAX)
      throw new UserError(t('api.badBody'));
    return this.ledger.devices.claim(claim, now);
  }
}
