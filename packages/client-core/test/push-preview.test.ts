import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Approval } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { approvalAnswerLabel, parsePushPreview } from '../src/index.ts';

const STAT = [
  ' src/date.test.ts | 24 ++++++++++++++++--------',
  ' package.json     | 11 +++++++----',
  ' 2 files changed, 23 insertions(+), 12 deletions(-)',
].join('\n');

test('a push preview reads with or without its commits', () => {
  const bare = parsePushPreview(`git push origin fix-ci\n\n${STAT}`);
  assert.ok(bare);
  assert.equal(bare.command, 'git push origin fix-ci');
  assert.deepEqual(bare.commits, []);
  assert.equal(bare.totalAdded, 23);
  assert.equal(bare.totalRemoved, 12);
  assert.deepEqual(
    bare.files.map((file) => [file.folder, file.name]),
    [
      ['src/', 'date.test.ts'],
      ['', 'package.json'],
    ],
  );
  assert.ok(bare.files[0]!.addPx > bare.files[0]!.removePx);

  const full = parsePushPreview(
    `git push origin fix-ci\n\n7f3c2a1 pin the tests to UTC\n8a1b2c3 update snapshots\n\n${STAT}`,
  );
  assert.deepEqual(full?.commits, ['7f3c2a1 pin the tests to UTC', '8a1b2c3 update snapshots']);
  assert.equal(full?.files.length, 2);
});

test('a push preview keeps binary files', () => {
  const push = parsePushPreview(
    'git push origin art\n\nabc1234 add logo\n\n logo.png | Bin 0 -> 512 bytes\n a.txt | 1 +\n 2 files changed, 1 insertion(+)',
  );
  assert.deepEqual(
    push?.files.map((file) => file.path),
    ['logo.png', 'a.txt'],
  );
});

test('anything not fully understood is left to show as it is', () => {
  assert.equal(parsePushPreview('echo hello'), undefined);
  assert.equal(parsePushPreview(`## acme/web\ngit push origin a\n\n${STAT}`), undefined);
  assert.equal(
    parsePushPreview(
      `git push origin a\n\n${STAT.replace(' package.json     | 11', ' package.json 11')}`,
    ),
    undefined,
  );
});

test('the main answer names what a confirm-floor card does', () => {
  const card = (confirmFloor: boolean, effect: string) =>
    approvalAnswerLabel({ confirmFloor, effect } as Approval);
  assert.equal(card(false, 'public'), t('approval.approveOnce'));
  assert.equal(card(true, 'public'), t('approval.confirm.public'));
  assert.equal(card(true, 'sends-as-user'), t('approval.confirm.sendsAsUser'));
  assert.equal(card(true, 'money'), t('approval.confirm.money'));
  assert.equal(card(true, 'irreversible'), t('approval.confirm'));
});
