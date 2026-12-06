import assert from 'node:assert/strict';
import { test } from 'node:test';
import { t } from '../src/index.ts';
import { zhCN } from '../src/zh-CN.ts';

test('placeholders are filled and plain strings come back unchanged', () => {
  assert.ok(t('stateLock.held', { root: '/srv/state' }).includes(' /srv/state '));
  assert.ok(!t('stateLock.held', { root: '/srv/state' }).includes('{'));
  assert.equal(t('stateLock.stopTimeout'), zhCN['stateLock.stopTimeout']);
});

test('keys are namespaced and no text is empty', () => {
  for (const [key, text] of Object.entries(zhCN)) {
    assert.match(key, /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/);
    assert.ok(text.trim().length > 0, key);
  }
});
