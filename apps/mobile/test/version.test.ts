import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatMobileVersion } from '../src/lib/version.ts';

test('formatMobileVersion combines normalized version with 7-char commit SHA', () => {
  assert.equal(
    formatMobileVersion({
      runtimeVersion: '0.1.0',
      commit: 'DB8A17E3AC623168B3994B29C3848BB3828B3628',
    }),
    'v0.1.0 · db8a17e',
  );
  assert.equal(
    formatMobileVersion({
      runtimeVersion: 'v0.2.3',
      commit: '0f1115d',
    }),
    'v0.2.3 · 0f1115d',
  );
});

test('formatMobileVersion falls back to appVersion, envVersion, and default v0.1.0', () => {
  assert.equal(
    formatMobileVersion({ runtimeVersion: '', appVersion: '0.3.0', envVersion: '0.1.0' }),
    'v0.3.0',
  );
  assert.equal(formatMobileVersion({ envVersion: 'V0.4.1' }), 'v0.4.1');
  assert.equal(formatMobileVersion({}), 'v0.1.0');
});

test('formatMobileVersion falls back to short updateId only on non-embedded OTA launches', () => {
  assert.equal(
    formatMobileVersion({
      runtimeVersion: '0.1.0',
      updateId: 'a1b2c3d4-e5f6-4789-abcd-0123456789ef',
      isEmbeddedLaunch: false,
    }),
    'v0.1.0 · a1b2c3d',
  );
  assert.equal(
    formatMobileVersion({
      runtimeVersion: '0.1.0',
      updateId: 'a1b2c3d4-e5f6-4789-abcd-0123456789ef',
      isEmbeddedLaunch: true,
    }),
    'v0.1.0',
  );
});

test('formatMobileVersion ignores malformed commit values', () => {
  assert.equal(
    formatMobileVersion({
      runtimeVersion: '0.1.0',
      commit: 'not-a-sha',
      isEmbeddedLaunch: true,
    }),
    'v0.1.0',
  );
  assert.equal(
    formatMobileVersion({
      runtimeVersion: '0.1.0',
      commit: 'abc',
      updateId: '99887766-5544-3322-1100-aabbccddeeff',
      isEmbeddedLaunch: false,
    }),
    'v0.1.0 · 9988776',
  );
});
