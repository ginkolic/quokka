// Paired devices and the pairing in progress, in the ledger. A device's credential and a pairing's
// secret and claim are random; only their SHA-256 is stored, so a copy of the ledger lets no one
// in. Every change a client should see appends `settings.changed` in the same transaction.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Device, DeviceKind, Pairing } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';

/** How long a pairing link works, and how long an allowed device has to collect its credential. */
export const PAIRING_TTL_MS = 5 * 60_000;
/** Wrong secrets before the open pairing closes. */
export const PAIRING_TRIES = 5;
/** Last seen is written at most this often per device. */
const SEEN_EVERY_MS = 60_000;
const NAME_MAX = 60;
/** Device credentials say what they are, so a leaked one is recognized. */
const TOKEN_PREFIX = 'qkd_';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const random = (bytes: number) => randomBytes(bytes).toString('base64url');
const iso = (ms: number) => new Date(ms).toISOString();

interface DeviceRow {
  id: string;
  name: string;
  kind: DeviceKind;
  paired_at: number;
  last_seen_at: number | null;
  last_via: string | null;
}

interface PairingRow {
  id: string;
  secret_hash: string;
  status: 'open' | 'waiting' | 'allowed' | 'denied' | 'used' | 'closed';
  claim_hash: string | null;
  device_name: string | null;
  device_kind: DeviceKind | null;
  tries: number;
  expires_at: number;
}

const toDevice = (row: DeviceRow): Device => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  pairedAt: iso(row.paired_at),
  ...(row.last_seen_at === null ? {} : { lastSeenAt: iso(row.last_seen_at) }),
  ...(row.last_via === null ? {} : { lastVia: row.last_via }),
});

/** A name a device gave itself: one line, no control characters, at most 60 characters. */
export function deviceName(name: unknown): string {
  const clean =
    typeof name === 'string'
      ? name
          .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  return [...clean].slice(0, NAME_MAX).join('') || t('devices.unnamed');
}

export type ClaimResult =
  | { status: 'waiting' | 'denied' | 'expired' }
  | { status: 'allowed'; device: Device; token: string };

export class DeviceStore {
  private readonly ledger: Ledger;
  /** When each device's last seen was written, to write it at most once a minute. */
  private readonly seen = new Map<string, { at: number; via: string }>();

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Newest first. */
  list(): Device[] {
    const rows = this.ledger.db
      .prepare('SELECT * FROM device ORDER BY paired_at DESC, id')
      .all() as unknown as DeviceRow[];
    return rows.map(toDevice);
  }

  get(id: string): Device | undefined {
    const row = this.ledger.db.prepare('SELECT * FROM device WHERE id = ?').get(id) as
      DeviceRow | undefined;
    return row && toDevice(row);
  }

  /** The device a credential belongs to, noting when and through what it was seen. */
  authenticate(token: string, via: string, now = Date.now()): string | undefined {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return undefined;
    const row = this.ledger.db
      .prepare('SELECT id FROM device WHERE credential_hash = ?')
      .get(hash(token)) as { id: string } | undefined;
    if (!row) return undefined;
    const last = this.seen.get(row.id);
    if (!last || last.via !== via || now - last.at >= SEEN_EVERY_MS) {
      this.seen.set(row.id, { at: now, via });
      this.ledger.db
        .prepare('UPDATE device SET last_seen_at = ?, last_via = ? WHERE id = ?')
        .run(now, via, row.id);
    }
    return row.id;
  }

  /**
   * Issue a dedicated device credential directly for a locally authenticated channel (such as
   * an OpenSSH session owned by the same OS user), recording its initial transport in `last_via`.
   */
  issue(
    name: unknown,
    kind: DeviceKind,
    via: string,
    now = Date.now(),
  ): { device: Device; token: string } {
    return this.ledger.atomic(() => {
      const token = TOKEN_PREFIX + random(32);
      const id = randomUUID();
      this.ledger.db
        .prepare(
          `INSERT INTO device (id, name, kind, credential_hash, paired_at, last_via)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, deviceName(name), kind, hash(token), now, via);
      this.ledger.events.append({ type: 'settings.changed' });
      return { device: this.get(id)!, token };
    });
  }

  /** Remove a device; its credential stops working. The device as it was, or undefined. */
  remove(id: string): Device | undefined {
    return this.ledger.atomic(() => {
      const device = this.get(id);
      if (!device) return undefined;
      this.ledger.db.prepare('DELETE FROM device WHERE id = ?').run(id);
      this.seen.delete(id);
      this.ledger.events.append({ type: 'settings.changed' });
      return device;
    });
  }

  /** The pairing in progress, if any: open or waiting, and not expired. */
  pairing(now = Date.now()): Pairing | undefined {
    const row = this.current(now);
    if (!row || (row.status !== 'open' && row.status !== 'waiting')) return undefined;
    return {
      id: row.id,
      status: row.status,
      expiresAt: iso(row.expires_at),
      ...(row.status === 'waiting' && row.device_name ? { deviceName: row.device_name } : {}),
    };
  }

  /** Open a pairing, closing any other. The secret is returned here only. */
  open(now = Date.now()): { id: string; secret: string; expiresAt: string } {
    const id = randomUUID();
    const secret = random(16);
    const expires = now + PAIRING_TTL_MS;
    this.ledger.atomic(() => {
      this.closeAll();
      this.ledger.db
        .prepare(
          `INSERT INTO pairing (id, secret_hash, status, created_at, expires_at)
           VALUES (?, ?, 'open', ?, ?)`,
        )
        .run(id, hash(secret), now, expires);
      this.ledger.events.append({ type: 'settings.changed' });
    });
    return { id, secret, expiresAt: iso(expires) };
  }

  /** Close the pairing in progress, if any. */
  close(): void {
    this.ledger.atomic(() => {
      if (this.closeAll() > 0) this.ledger.events.append({ type: 'settings.changed' });
    });
  }

  /**
   * A device opened the link. With the right secret, the pairing waits to be allowed and the device
   * gets a claim to ask with; a wrong one counts against the pairing, which closes after five.
   */
  redeem(
    secret: string,
    name: unknown,
    kind: DeviceKind,
    now = Date.now(),
  ): { claim: string } | undefined {
    return this.ledger.atomic(() => {
      const row = this.current(now);
      if (!row || row.status !== 'open') return undefined;
      const given = Buffer.from(hash(secret));
      const expected = Buffer.from(row.secret_hash);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        const tries = row.tries + 1;
        this.ledger.db
          .prepare('UPDATE pairing SET tries = ?, status = ? WHERE id = ?')
          .run(tries, tries >= PAIRING_TRIES ? 'closed' : 'open', row.id);
        if (tries >= PAIRING_TRIES) this.ledger.events.append({ type: 'settings.changed' });
        return undefined;
      }
      const claim = random(16);
      this.ledger.db
        .prepare(
          `UPDATE pairing SET status = 'waiting', claim_hash = ?, device_name = ?, device_kind = ?
           WHERE id = ?`,
        )
        .run(hash(claim), deviceName(name), kind, row.id);
      this.ledger.events.append({ type: 'settings.changed' });
      return { claim };
    });
  }

  /**
   * Answer the waiting device. Allowing gives it five more minutes to collect its credential.
   * The device's name, or undefined when none is waiting.
   */
  decide(allow: boolean, now = Date.now()): string | undefined {
    return this.ledger.atomic(() => {
      const row = this.current(now);
      if (!row || row.status !== 'waiting') return undefined;
      this.ledger.db
        .prepare('UPDATE pairing SET status = ?, expires_at = ? WHERE id = ?')
        .run(allow ? 'allowed' : 'denied', allow ? now + PAIRING_TTL_MS : row.expires_at, row.id);
      this.ledger.events.append({ type: 'settings.changed' });
      return row.device_name ?? t('devices.unnamed');
    });
  }

  /** The device asks whether it was allowed. Once allowed, it gets its credential, once. */
  claim(claim: string, now = Date.now()): ClaimResult {
    return this.ledger.atomic(() => {
      const row = this.ledger.db
        .prepare('SELECT * FROM pairing WHERE claim_hash = ?')
        .get(hash(claim)) as PairingRow | undefined;
      if (!row) return { status: 'expired' };
      if (row.status === 'denied') return { status: 'denied' };
      if (row.expires_at <= now || (row.status !== 'waiting' && row.status !== 'allowed'))
        return { status: 'expired' };
      if (row.status === 'waiting') return { status: 'waiting' };
      const token = TOKEN_PREFIX + random(32);
      const id = randomUUID();
      this.ledger.db
        .prepare(
          `INSERT INTO device (id, name, kind, credential_hash, paired_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          row.device_name ?? t('devices.unnamed'),
          row.device_kind ?? 'browser',
          hash(token),
          now,
        );
      this.ledger.db
        .prepare(`UPDATE pairing SET status = 'used', device_id = ? WHERE id = ?`)
        .run(id, row.id);
      this.ledger.events.append({ type: 'settings.changed' });
      return { status: 'allowed', device: this.get(id)!, token };
    });
  }

  /** The newest pairing that has not expired, in any state. */
  private current(now: number): PairingRow | undefined {
    return this.ledger.db
      .prepare(
        `SELECT * FROM pairing WHERE status IN ('open', 'waiting', 'allowed') AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(now) as PairingRow | undefined;
  }

  private closeAll(): number {
    const result = this.ledger.db
      .prepare(
        `UPDATE pairing SET status = 'closed' WHERE status IN ('open', 'waiting', 'allowed')`,
      )
      .run();
    return Number(result.changes);
  }
}
