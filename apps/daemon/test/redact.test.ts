// Ported from ginkolic/devbot@24976df test/channels-render.test.ts (the redact tests).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../src/shared/redact.ts';

test('common provider tokens, authorization schemes and URL credentials are removed', () => {
  const secrets = [
    'sk-proj-abcdefghijklmnop',
    'sk-ant-api03-abcdefghijklmnop',
    'ghp_abcdefghijklmnop',
    'github_pat_abcdefghijklmnop',
    'xoxb-12345678-abcdefghi',
    'AKIA1234567890ABCDEF',
    'AIza' + 'a'.repeat(35),
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature',
  ];
  for (const secret of secrets)
    assert.equal(redact(`before ${secret} after`), 'before [REDACTED] after', secret);
  assert.equal(redact('Authorization: Bearer secret\nnext'), 'Authorization: [REDACTED]\nnext');
  assert.equal(redact('authorization: Basic dXNlcjpwYXNz'), 'authorization: [REDACTED]');
  assert.equal(
    redact('https://u%40ser:p%40ss@example.com/path'),
    'https://[REDACTED]@example.com/path',
  );
  assert.equal(
    redact('postgres://user:password@localhost/db'),
    'postgres://[REDACTED]@localhost/db',
  );
  assert.equal(
    redact('api_key="private"&access_token=private&ok=1'),
    'api_key="[REDACTED]"&access_token=[REDACTED]&ok=1',
  );
  assert.equal(redact('普通文字 https://example.com/path'), '普通文字 https://example.com/path');
});

test('standalone bearer tokens and space-separated command credentials are removed', () => {
  for (const [input, expected] of [
    ['Bearer private-token next', 'Bearer [REDACTED] next'],
    ['bearer "private-token"', 'bearer "[REDACTED]"'],
    ['curl -u user:private https://example.com', 'curl -u [REDACTED] https://example.com'],
    [
      "curl --user 'user:private' https://example.com",
      "curl --user '[REDACTED]' https://example.com",
    ],
    ['curl --user=user:private', 'curl --user=[REDACTED]'],
    ['tool --password private next', 'tool --password [REDACTED] next'],
    ['tool --password "private with spaces" next', 'tool --password "[REDACTED]" next'],
    ['tool --password=private', 'tool --password=[REDACTED]'],
  ])
    assert.equal(redact(input!), expected, input);
  assert.equal(
    redact('curl --user-agent quokka https://example.com'),
    'curl --user-agent quokka https://example.com',
  );
});

test('private keys go from the first BEGIN to the next END, and unclosed ones cost no extra time', () => {
  const begin = '-----BEGIN PRIVATE KEY-----';
  const end = '-----END PRIVATE KEY-----';
  assert.equal(
    redact(`a ${begin}x${begin}y${end} b ${begin}z${end} c`),
    'a [REDACTED] b [REDACTED] c',
  );
  const unclosed = begin.repeat(40_000);
  const started = performance.now();
  assert.equal(redact(unclosed), unclosed);
  assert.ok(performance.now() - started < 1_000);
});
