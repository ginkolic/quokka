// Unit tests for M2 modules: encrypted remote ProfileStore, DeviceKind='desktop' remote pairing,
// cross-platform launch-at-login, and GitHub Releases version checking.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  formatLinuxDesktopEntry,
  getAutoStart,
  linuxAutostartFile,
  setAutoStart,
  type LoginItemAdapter,
} from '../src/login-item.ts';
import { ProfileStore, type SecretCrypto } from '../src/profile-store.ts';
import { pairWithRemoteServer } from '../src/remote-pairing.ts';
import { checkLatestRelease, compareSemver } from '../src/updater.ts';

function fakeCrypto(available = true): SecretCrypto {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8').toString('base64'),
    decrypt: (cipher) => {
      const decoded = Buffer.from(cipher, 'base64').toString('utf8');
      if (!decoded.startsWith('enc:')) throw new Error('corrupt');
      return decoded.slice(4);
    },
  };
}

test('ProfileStore encrypts remote tokens on disk, refuses plaintext, and resets cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'profile.json');

  const store = new ProfileStore(file, fakeCrypto(true));
  assert.deepEqual(store.load(), { mode: 'local' });

  store.save({
    mode: 'remote',
    origin: 'https://desk.tail1234.ts.net/',
    deviceName: 'My Laptop · Windows',
    deviceId: 'dev-1',
    token: 'qkd_super_secret_token',
  });

  // Plaintext token must never appear on disk.
  const rawDisk = readFileSync(file, 'utf8');
  assert.equal(rawDisk.includes('qkd_super_secret_token'), false);

  assert.deepEqual(store.load(), {
    mode: 'remote',
    origin: 'https://desk.tail1234.ts.net',
    deviceName: 'My Laptop · Windows',
    deviceId: 'dev-1',
    token: 'qkd_super_secret_token',
  });

  store.resetToLocal();
  assert.deepEqual(store.load(), { mode: 'local' });

  const noCrypto = new ProfileStore(file, fakeCrypto(false));
  assert.throws(
    () =>
      noCrypto.save({
        mode: 'remote',
        origin: 'https://desk.tail1234.ts.net',
        deviceName: 'PC',
        token: 'qkd_123',
      }),
    /密钥存储不可用/,
  );
});

test('pairWithRemoteServer pairs with kind=desktop and handles waiting, allowed, denied, and bad links', async () => {
  const bad = await pairWithRemoteServer({
    rawUrl: 'http://insecure.example/pair#abc',
    deviceName: 'Workstation',
  });
  assert.equal(bad.status, 'error');

  let redeemBody: Record<string, unknown> | undefined;
  let claims = 0;
  let waitedOrigin: string | undefined;
  const ok = await pairWithRemoteServer({
    rawUrl: 'https://desk.tail1234.ts.net/pair#secret_xyz',
    deviceName: 'Workstation · Windows',
    pollMs: 5,
    onWaiting: (origin) => {
      waitedOrigin = origin;
    },
    fetch: async (url, init) => {
      if (url.endsWith('/api/pair')) {
        redeemBody = JSON.parse(init.body) as Record<string, unknown>;
        return { ok: true, status: 200, json: async () => ({ claim: 'claim-1' }) };
      }
      claims++;
      if (claims === 1) {
        return { ok: true, status: 200, json: async () => ({ status: 'waiting' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'allowed',
          device: { id: 'dev-99', name: 'Workstation · Windows', kind: 'desktop' },
          token: 'qkd_desktop_token',
        }),
      };
    },
  });

  assert.equal(waitedOrigin, 'https://desk.tail1234.ts.net');
  assert.equal(redeemBody?.['kind'], 'desktop');
  assert.equal(redeemBody?.['secret'], 'secret_xyz');
  assert.deepEqual(ok, {
    status: 'allowed',
    origin: 'https://desk.tail1234.ts.net',
    deviceName: 'Workstation · Windows',
    deviceId: 'dev-99',
    token: 'qkd_desktop_token',
  });

  const denied = await pairWithRemoteServer({
    rawUrl: 'https://desk.tail1234.ts.net/pair#secret_xyz',
    deviceName: 'Workstation',
    pollMs: 5,
    fetch: async (url) =>
      url.endsWith('/api/pair')
        ? { ok: true, status: 200, json: async () => ({ claim: 'c2' }) }
        : { ok: true, status: 200, json: async () => ({ status: 'denied' }) },
  });
  assert.equal(denied.status, 'denied');
});

test('launch-at-login configures --hidden on Windows/macOS and manages .desktop on Linux', (t) => {
  let state = false;
  let lastArgs: string[] | undefined;
  const adapter: LoginItemAdapter = {
    getLoginItemSettings: () => ({ openAtLogin: state }),
    setLoginItemSettings: (settings) => {
      state = settings.openAtLogin;
      lastArgs = settings.args;
    },
  };

  assert.equal(getAutoStart('win32', adapter), false);
  assert.equal(setAutoStart(true, 'win32', adapter, 'C:\\Quokka\\Quokka.exe'), true);
  assert.deepEqual(lastArgs, ['--hidden']);
  assert.equal(setAutoStart(false, 'win32', adapter, 'C:\\Quokka\\Quokka.exe'), false);
  assert.deepEqual(lastArgs, []);

  const fakeHome = mkdtempSync(join(tmpdir(), 'quokka-linux-home-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  assert.equal(getAutoStart('linux', adapter, fakeHome), false);
  setAutoStart(true, 'linux', adapter, '/opt/Quokka/quokka', fakeHome);
  const desktopFile = linuxAutostartFile(fakeHome);
  assert.equal(existsSync(desktopFile), true);
  assert.equal(readFileSync(desktopFile, 'utf8'), formatLinuxDesktopEntry('/opt/Quokka/quokka'));
  setAutoStart(false, 'linux', adapter, '/opt/Quokka/quokka', fakeHome);
  assert.equal(existsSync(desktopFile), false);
});

test('checkLatestRelease compares semver tags and handles 404 or newer GitHub releases', async () => {
  assert.ok(compareSemver('0.2.0', '0.1.9') > 0);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.ok(compareSemver('0.1.0', '0.2.0') < 0);

  const available = await checkLatestRelease('0.1.0', {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.2.0',
        html_url: 'https://github.com/ginkolic/quokka/releases/tag/v0.2.0',
      }),
    }),
  });
  assert.deepEqual(available, {
    status: 'available',
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    releaseUrl: 'https://github.com/ginkolic/quokka/releases/tag/v0.2.0',
    canInstall: false,
  });

  const upToDate = await checkLatestRelease('0.2.0', {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.2.0',
        html_url: 'https://github.com/ginkolic/quokka/releases/tag/v0.2.0',
      }),
    }),
  });
  assert.equal(upToDate.status, 'up-to-date');

  const noReleaseYet = await checkLatestRelease('0.0.0', {
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  assert.equal(noReleaseYet.status, 'up-to-date');
});
