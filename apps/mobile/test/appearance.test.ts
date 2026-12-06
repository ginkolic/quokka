import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MOBILE_APPEARANCE,
  parseMobileAppearance,
  serializeMobileAppearance,
} from '../src/lib/appearance-codec.ts';

test('parseMobileAppearance falls back to defaults for empty or invalid input', () => {
  assert.deepEqual(parseMobileAppearance(null), DEFAULT_MOBILE_APPEARANCE);
  assert.deepEqual(parseMobileAppearance(''), DEFAULT_MOBILE_APPEARANCE);
  assert.deepEqual(parseMobileAppearance('{not json'), DEFAULT_MOBILE_APPEARANCE);
  assert.deepEqual(
    parseMobileAppearance(JSON.stringify({ theme: 'sepia', fontSize: 'xl' })),
    DEFAULT_MOBILE_APPEARANCE,
  );
});

test('parseMobileAppearance round-trips valid preferences', () => {
  const saved = { theme: 'dark', fontSize: 'large' } as const;
  assert.deepEqual(parseMobileAppearance(serializeMobileAppearance(saved)), saved);
  assert.deepEqual(parseMobileAppearance(JSON.stringify({ theme: 'light', fontSize: 'bad' })), {
    theme: 'light',
    fontSize: 'standard',
  });
});
