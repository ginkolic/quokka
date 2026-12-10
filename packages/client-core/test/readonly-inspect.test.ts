import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canContinueTaskResult,
  composerPlaceholder,
  defaultDiffPreviewMode,
  isProseFile,
  plainGoalPreview,
  runtimeLimitNote,
  shouldShowWorkspaceRow,
  taskBoundaryMessage,
} from '../src/index.ts';

test('taskBoundaryMessage covers repository and standalone tasks cleanly (#249)', () => {
  assert.match(taskBoundaryMessage({ repository: 'ginkolic/quokka' }), /推送分支/);
  assert.match(taskBoundaryMessage({}), /独立工作区/);
});

test('runtimeLimitNote applies to agy and codex, not pi', () => {
  assert.equal(runtimeLimitNote({ runtime: 'pi' }), undefined);
  assert.match(runtimeLimitNote({ runtime: 'agy' }) ?? '', /agy/);
  assert.match(runtimeLimitNote({ runtime: 'codex' }) ?? '', /codex/);
});

test('shouldShowWorkspaceRow hides clean detached workspaces and shows branched/dirty/exported ones', () => {
  assert.equal(shouldShowWorkspaceRow({ workspaceState: 'active' }), false);
  assert.equal(shouldShowWorkspaceRow({ workspaceState: 'cleaned' }), false);
  assert.equal(shouldShowWorkspaceRow({ workspaceState: 'kept-dirty' }), true);
  assert.equal(shouldShowWorkspaceRow({ workspaceState: 'active' }, { hasChanges: true }), true);
  assert.equal(shouldShowWorkspaceRow({ workspaceState: 'active' }, { hasFiles: true }), true);
  assert.equal(shouldShowWorkspaceRow({ branch: 'quokka/fix', workspaceState: 'active' }), true);
});

test('plainGoalPreview strips Markdown syntax for single-line collapsed disclosure', () => {
  const md = [
    '## 评估要点',
    '- **主助手** 工具隔离 (`apps/daemon/src/assistant/tools.ts`)',
    '1) 查看 [PRODUCT](https://example.com/product) 与 `gate.ts`',
  ].join('\n');
  assert.equal(
    plainGoalPreview(md),
    '评估要点 主助手 工具隔离 (apps/daemon/src/assistant/tools.ts) 查看 PRODUCT 与 gate.ts',
  );
});

test('isProseFile and defaultDiffPreviewMode handle prose wrapping and added Markdown preview', () => {
  assert.equal(isProseFile('docs/guide.md'), true);
  assert.equal(isProseFile('docs/guide.MDX'), true);
  assert.equal(isProseFile('notes.txt'), true);
  assert.equal(isProseFile('README.rst'), true);
  assert.equal(isProseFile('src/runner.ts'), false);
  assert.equal(isProseFile('Makefile'), false);

  assert.equal(defaultDiffPreviewMode({ path: 'docs/report.md', status: 'added' }), true);
  assert.equal(defaultDiffPreviewMode({ path: 'docs/report.MARKDOWN', status: 'added' }), true);
  assert.equal(defaultDiffPreviewMode({ path: 'docs/report.md', status: 'modified' }), false);
  assert.equal(defaultDiffPreviewMode({ path: 'docs/report.md', status: 'deleted' }), false);
  assert.equal(defaultDiffPreviewMode({ path: 'src/app.ts', status: 'added' }), false);
});

test('composerPlaceholder and canContinueTaskResult handle reclaimed detached repo tasks', () => {
  assert.equal(
    composerPlaceholder({
      status: 'done',
      repository: 'ginkolic/quokka',
      workspaceState: 'cleaned',
    }),
    '接着问，会读仓库最新的代码',
  );
  assert.equal(
    composerPlaceholder({
      status: 'done',
      repository: 'ginkolic/quokka',
      workspaceState: 'active',
    }),
    '让它接着做，会开新的一轮',
  );
  assert.equal(
    canContinueTaskResult({
      repository: 'ginkolic/quokka',
      workspaceState: 'cleaned',
      canRunAgain: true,
    }),
    true,
  );
  assert.equal(
    canContinueTaskResult({
      workspaceState: 'cleaned',
      canRunAgain: true,
    }),
    false,
  );
});
