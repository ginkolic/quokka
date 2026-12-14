import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskRepository } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  groupRepoChanges,
  initialRepoEdits,
  isLastWritable,
  parsePushRepos,
  repoChangesLine,
  repoChoices,
  summarizeRepoEdits,
  toggleRepoAccess,
  toggleRepoRemoved,
} from '../src/index.ts';

const proposed: TaskRepository[] = [
  { name: 'acme/web', source: 'provider', access: 'write' },
  { name: 'api', source: 'local', access: 'write' },
  { name: 'acme/docs', source: 'provider', access: 'readonly' },
];

test('a card as proposed sends nothing; edits send the kept repositories in order', () => {
  const edits = initialRepoEdits(proposed);
  assert.equal(repoChoices(edits, proposed), undefined);
  const changed = toggleRepoRemoved(toggleRepoAccess(edits, 1), 2);
  assert.deepEqual(repoChoices(changed, proposed), [
    { name: 'acme/web', access: 'write' },
    { name: 'api', access: 'readonly' },
  ]);
  assert.deepEqual(summarizeRepoEdits(changed), { write: 1, readonly: 1, removed: 1 });
});

test('the last repository left to change can be neither removed nor made read-only', () => {
  let edits = toggleRepoRemoved(initialRepoEdits(proposed), 1);
  assert.ok(isLastWritable(edits, 0));
  assert.deepEqual(toggleRepoAccess(edits, 0), edits);
  assert.deepEqual(toggleRepoRemoved(edits, 0), edits);
  edits = toggleRepoRemoved(edits, 1);
  assert.equal(isLastWritable(edits, 0), false, 'bringing one back frees the first');
});

test('a push on several repositories lists each with its command; one repository does not', () => {
  const preview = [
    '## acme/web',
    'git push origin quokka/pay',
    'abc fix: pay',
    ' src/pay.ts | 3 ++-',
    ' 1 file changed, 2 insertions(+), 1 deletion(-)',
    '',
    '## api',
    'git push origin HEAD:refs/for/main',
  ].join('\n');
  assert.deepEqual(parsePushRepos(preview), [
    {
      name: 'acme/web',
      command: 'git push origin quokka/pay',
      summary: '1 file changed, 2 insertions(+), 1 deletion(-)',
    },
    { name: 'api', command: 'git push origin HEAD:refs/for/main' },
  ]);
  assert.deepEqual(parsePushRepos('git push origin quokka/pay\n src/a.ts | 1 +'), []);
  assert.deepEqual(parsePushRepos('## acme/web\ngit push origin x'), []);
});

test('changed files are split by repository folder; unchanged repositories are listed apart', () => {
  const { changed, unchanged } = groupRepoChanges(
    [
      { ...proposed[0]!, folder: 'web' },
      { ...proposed[1]!, folder: 'api' },
      { ...proposed[2]!, folder: 'docs' },
    ],
    [
      { path: 'web/src/a.ts', added: 2, removed: 1 },
      { path: 'web/README.md', added: 1, removed: 0 },
      { path: 'api/main.go', added: 0, removed: 4 },
    ],
  );
  assert.deepEqual(
    changed.map((c) => [c.repo.name, c.files.map((f) => f.path), c.added, c.removed]),
    [
      ['acme/web', ['src/a.ts', 'README.md'], 3, 1],
      ['api', ['main.go'], 0, 4],
    ],
  );
  assert.deepEqual(
    unchanged.map((r) => r.name),
    ['acme/docs'],
  );
});

test('changes that were never read are said to be so, not counted as none', () => {
  assert.equal(repoChangesLine({}, 2), t('task.repos.changedCount', { count: 2 }));
  assert.equal(repoChangesLine({}, 0), t('task.repos.changedCount', { count: 0 }));
  assert.equal(repoChangesLine({}, undefined), t('task.repos.changesUnread'));
  assert.equal(
    repoChangesLine({ workspaceState: 'cleaned' }, undefined),
    t('task.repos.changesGone'),
  );
});
