// Issue #211: Settings → Devices showed 还没连接过 for a device that had connected minutes ago.
// The settings snapshot is read on connect and on `settings.changed` only, and a device being
// seen changes neither, so the section reads the list again on open and every minute while open.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DevicesSetup } from '@quokka/protocol';
import { createServer, type ViteDevServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
type DevicesModule = typeof import('../src/pages/settings-devices.tsx');

const setup = (lastSeenAt?: string): DevicesSetup =>
  ({
    connections: [],
    devices: [
      {
        id: 'd1',
        name: '23127PN0CC',
        kind: 'app',
        pairedAt: '2026-12-04T08:00:00Z',
        ...(lastSeenAt ? { lastSeenAt, lastVia: 'tailscale' } : {}),
      },
    ],
  }) as unknown as DevicesSetup;

describe('#211 device last seen stays current', () => {
  let server: ViteDevServer;
  let mod: DevicesModule;
  before(async () => {
    server = await createServer({
      root: webRoot,
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
    mod = (await server.ssrLoadModule('/src/pages/settings-devices.tsx')) as DevicesModule;
  });
  after(async () => {
    await server.close();
  });

  test('reads the list at once and again every minute until stopped', async () => {
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      const fresh = setup('2026-12-04T09:30:00Z');
      let reads = 0;
      const got: DevicesSetup[] = [];
      const stop = mod.watchDevices(
        async () => {
          reads++;
          return { ok: true, value: fresh };
        },
        (value) => got.push(value),
      );
      assert.equal(reads, 1, 'reads as soon as the section opens');
      await Promise.resolve();
      assert.deepEqual(got, [fresh]);
      mock.timers.tick(mod.DEVICES_REFRESH_MS);
      assert.equal(reads, 2, 'reads again a minute later');
      stop();
      mock.timers.tick(mod.DEVICES_REFRESH_MS * 3);
      assert.equal(reads, 2, 'stops reading once the section closes');
    } finally {
      mock.timers.reset();
    }
  });

  test('drops a read that lands after the section closed, and failed reads', async () => {
    let finish!: (v: { ok: true; value: DevicesSetup }) => void;
    const got: DevicesSetup[] = [];
    const stop = mod.watchDevices(
      () => new Promise((resolve) => (finish = resolve)),
      (value) => got.push(value),
    );
    stop();
    finish({ ok: true, value: setup('2026-12-04T09:30:00Z') });
    await Promise.resolve();
    assert.equal(got.length, 0);

    const got2: DevicesSetup[] = [];
    const stop2 = mod.watchDevices(
      async (): Promise<{ ok: true; value: DevicesSetup } | { ok: false }> => ({ ok: false }),
      (value) => got2.push(value),
    );
    await Promise.resolve();
    stop2();
    assert.deepEqual(got2, []);
  });

  test('a read beats the snapshot it started from, a newer snapshot beats the read', () => {
    const stale = setup();
    const read = setup('2026-12-04T09:30:00Z');
    assert.equal(mod.pickDevices(stale, undefined), stale);
    assert.equal(mod.pickDevices(stale, { base: stale, value: read }), read);
    const newer = setup('2026-12-04T09:31:00Z');
    assert.equal(mod.pickDevices(newer, { base: stale, value: read }), newer);
  });

  test('the Devices section renders from the fresh list, not the raw snapshot', () => {
    const source = readFileSync(`${webRoot}src/pages/settings-devices.tsx`, 'utf8');
    assert.match(
      source,
      /export function DevicesSection\(\{ setup: snapshot \}[^)]*\) \{\n\s+const setup = useFreshDevices\(snapshot\);/,
    );
  });
});
