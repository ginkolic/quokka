import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generate } from '../scripts/generate.ts';
import { EFFECT_KINDS, type EffectKind } from '../src/index.ts';

test('the committed generated files match main.tsp', { timeout: 120_000 }, async () => {
  for (const [path, content] of Object.entries(await generate()))
    assert.equal(
      readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n'),
      content.replaceAll('\r\n', '\n'),
      `${path} is out of date: run pnpm --filter @quokka/protocol generate`,
    );
});

test('the runtime list of effect kinds is exactly the spec enum', () => {
  const kinds: readonly EffectKind[] = EFFECT_KINDS;
  assert.deepEqual([...kinds].sort(), [
    'external-write',
    'irreversible',
    'local-write',
    'money',
    'public',
    'read-only',
    'sends-as-user',
  ]);
  assert.equal(new Set(kinds).size, kinds.length);
});
