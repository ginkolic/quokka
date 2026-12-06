// Persists the desktop app's active connection target (local daemon, paired remote server, or
// OpenSSH-tunneled remote server). Remote device credentials are always encrypted via Electron's
// safeStorage (DPAPI / Keychain / Secret Service) and never written to disk in plaintext.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { t } from '@quokka/strings';
import { validatePort, validateSshHost } from './ssh-config.ts';

export interface SecretCrypto {
  isAvailable(): boolean;
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export type ConnectionProfile =
  | { mode: 'local' }
  | {
      mode: 'remote';
      /** Remote daemon origin such as https://desk.tail1234.ts.net (no trailing slash). */
      origin: string;
      deviceName: string;
      deviceId?: string;
      /** Decrypted device bearer token kept in memory only. */
      token: string;
    }
  | {
      mode: 'ssh';
      /** OpenSSH destination alias from ~/.ssh/config or user@hostname. */
      host: string;
      /** Optional SSH port override; omitted uses ~/.ssh/config or 22. */
      sshPort?: number;
      /** Remote Quokka daemon loopback port (default 4747). */
      remotePort: number;
      deviceName: string;
      deviceId?: string;
      /** Decrypted `qkd_` device bearer token kept in memory only. */
      token: string;
    };

interface StoredProfile {
  mode: 'local' | 'remote' | 'ssh';
  origin?: string;
  host?: string;
  sshPort?: number;
  remotePort?: number;
  deviceName?: string;
  deviceId?: string;
  encryptedToken?: string;
}

export class ProfileStore {
  private readonly filePath: string;
  private readonly crypto: SecretCrypto;

  constructor(filePath: string, crypto: SecretCrypto) {
    this.filePath = filePath;
    this.crypto = crypto;
  }

  /** Load the saved profile; falls back to local mode on missing/corrupt/undecryptable data. */
  load(): ConnectionProfile {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredProfile>;
      if (raw?.mode === 'ssh') {
        const host = validateSshHost(raw.host);
        const remotePort = validatePort(raw.remotePort);
        const sshPort = raw.sshPort === undefined ? undefined : validatePort(raw.sshPort);
        if (
          !host ||
          !remotePort ||
          (raw.sshPort !== undefined && !sshPort) ||
          typeof raw.deviceName !== 'string' ||
          typeof raw.encryptedToken !== 'string' ||
          !this.crypto.isAvailable()
        ) {
          return { mode: 'local' };
        }
        const token = this.crypto.decrypt(raw.encryptedToken);
        if (!token) return { mode: 'local' };
        return {
          mode: 'ssh',
          host,
          ...(sshPort !== undefined ? { sshPort } : {}),
          remotePort,
          deviceName: raw.deviceName,
          ...(typeof raw.deviceId === 'string' ? { deviceId: raw.deviceId } : {}),
          token,
        };
      }
      if (raw?.mode !== 'remote') return { mode: 'local' };
      if (
        typeof raw.origin !== 'string' ||
        typeof raw.deviceName !== 'string' ||
        typeof raw.encryptedToken !== 'string' ||
        !this.crypto.isAvailable()
      ) {
        return { mode: 'local' };
      }
      const parsedOrigin = new URL(raw.origin).origin;
      const token = this.crypto.decrypt(raw.encryptedToken);
      if (!token) return { mode: 'local' };
      return {
        mode: 'remote',
        origin: parsedOrigin,
        deviceName: raw.deviceName,
        ...(typeof raw.deviceId === 'string' ? { deviceId: raw.deviceId } : {}),
        token,
      };
    } catch {
      return { mode: 'local' };
    }
  }

  /** Save the active connection profile. Refuses to store a remote token without OS encryption. */
  save(profile: ConnectionProfile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    if (profile.mode === 'local') {
      const stored: StoredProfile = { mode: 'local' };
      writeFileSync(this.filePath, JSON.stringify(stored, null, 2));
      return;
    }
    if (!this.crypto.isAvailable()) {
      throw new Error(t('desktop.connection.cryptoUnavailable'));
    }
    if (profile.mode === 'ssh') {
      const host = validateSshHost(profile.host);
      const remotePort = validatePort(profile.remotePort);
      const sshPort = profile.sshPort === undefined ? undefined : validatePort(profile.sshPort);
      if (!host || !remotePort || (profile.sshPort !== undefined && !sshPort)) {
        throw new Error(t('desktop.connection.sshBadHost'));
      }
      const stored: StoredProfile = {
        mode: 'ssh',
        host,
        ...(sshPort !== undefined ? { sshPort } : {}),
        remotePort,
        deviceName: profile.deviceName,
        ...(profile.deviceId ? { deviceId: profile.deviceId } : {}),
        encryptedToken: this.crypto.encrypt(profile.token),
      };
      writeFileSync(this.filePath, JSON.stringify(stored, null, 2));
      return;
    }
    const stored: StoredProfile = {
      mode: 'remote',
      origin: new URL(profile.origin).origin,
      deviceName: profile.deviceName,
      ...(profile.deviceId ? { deviceId: profile.deviceId } : {}),
      encryptedToken: this.crypto.encrypt(profile.token),
    };
    writeFileSync(this.filePath, JSON.stringify(stored, null, 2));
  }

  /** Clear any saved remote credential and revert to local mode. */
  resetToLocal(): void {
    this.save({ mode: 'local' });
  }
}
