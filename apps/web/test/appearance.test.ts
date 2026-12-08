import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  initAppearance,
  parseAppearance,
  updateAppearance,
} from '../src/lib/appearance.ts';
import { routeOf, settingsPath } from '../src/lib/router.ts';

test('parseAppearance falls back to defaults for empty or invalid input', () => {
  assert.deepEqual(parseAppearance(null), DEFAULT_APPEARANCE);
  assert.deepEqual(parseAppearance(''), DEFAULT_APPEARANCE);
  assert.deepEqual(parseAppearance('{bad json'), DEFAULT_APPEARANCE);
  assert.deepEqual(
    parseAppearance(JSON.stringify({ theme: 'neon', fontSize: 'huge', readingWidth: 'full' })),
    DEFAULT_APPEARANCE,
  );
});

test('parseAppearance preserves valid fields and defaults invalid ones individually', () => {
  assert.deepEqual(
    parseAppearance(JSON.stringify({ theme: 'dark', fontSize: 'large', readingWidth: 'wide' })),
    { theme: 'dark', fontSize: 'large', readingWidth: 'wide' },
  );
  assert.deepEqual(parseAppearance(JSON.stringify({ theme: 'light', fontSize: 'bogus' })), {
    theme: 'light',
    fontSize: 'standard',
    readingWidth: 'standard',
  });
});

test('router resolves /settings/appearance into unified general settings', () => {
  assert.equal(settingsPath('appearance'), '/settings/general');
  assert.deepEqual(routeOf('/settings/appearance'), {
    place: 'settings',
    settingsSection: 'general',
  });
});

test('initAppearance hydrates from Electron main process without overwriting on fresh origin', async () => {
  const store = new Map<string, string>();
  const setCalls: unknown[] = [];
  const themeCalls: unknown[] = [];
  const attrs = new Map<string, string>();

  const prevWindow = (globalThis as Record<string, unknown>)['window'];
  const prevDocument = (globalThis as Record<string, unknown>)['document'];

  (globalThis as Record<string, unknown>)['window'] = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    addEventListener: () => {},
    quokkaDesktop: {
      getAppearance: async () => ({
        appearance: { theme: 'dark', fontSize: 'large', readingWidth: 'wide' },
        persisted: true,
      }),
      setAppearance: async (patch: unknown) => {
        setCalls.push(patch);
        return patch;
      },
      setThemeSource: async (source: unknown) => {
        themeCalls.push(source);
        return source;
      },
    },
  };
  (globalThis as Record<string, unknown>)['document'] = {
    documentElement: {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    },
    querySelector: () => null,
  };

  try {
    initAppearance();
    // Fresh ephemeral SSH origin must never clobber Electron's persisted theme on boot.
    assert.equal(setCalls.length, 0);
    assert.equal(themeCalls.length, 0);

    await new Promise((r) => setTimeout(r, 0));
    assert.equal(attrs.get('data-theme'), 'dark');
    assert.equal(attrs.get('data-font-size'), 'large');
    assert.equal(attrs.get('data-reading-width'), 'wide');
    assert.deepEqual(JSON.parse(store.get(APPEARANCE_STORAGE_KEY) ?? '{}'), {
      theme: 'dark',
      fontSize: 'large',
      readingWidth: 'wide',
    });

    updateAppearance({ theme: 'light' });
    assert.deepEqual(setCalls, [{ theme: 'light', fontSize: 'large', readingWidth: 'wide' }]);
    assert.equal(attrs.get('data-theme'), 'light');
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>)['window'];
    else (globalThis as Record<string, unknown>)['window'] = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>)['document'];
    else (globalThis as Record<string, unknown>)['document'] = prevDocument;
  }
});
