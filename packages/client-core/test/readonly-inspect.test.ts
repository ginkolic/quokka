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
  taskMandateLabel,
} from '../src/index.ts';

test('taskMandateLabel and taskBoundaryMessage cover all three mandates cleanly (#249)', () => {
  assert.equal(taskMandateLabel({ mandate: 'readonly-compute' }), '只读 · 无外网');
  assert.equal(taskMandateLabel({ mandate: 'readonly-inspect' }), '不改你的代码');
  assert.equal(taskMandateLabel({ mandate: 'workspace-write' }), '工作区可写');
  assert.equal(taskMandateLabel({}), '工作区可写');

  assert.match(taskBoundaryMessage({ mandate: 'readonly-compute' }), /只读沙箱/);
  assert.equal(
    taskBoundaryMessage({ mandate: 'readonly-inspect', repository: 'ginkolic/quokka' }),
    '在仓库副本里查看，不建分支；结论直接写在回复里。',
  );
  assert.equal(
    taskBoundaryMessage({ mandate: 'readonly-inspect' }),
    '在独立目录里查资料；结论直接写在回复里。',
  );
  assert.match(
    taskBoundaryMessage({ mandate: 'workspace-write', repository: 'ginkolic/quokka' }),
    /推送分支/,
  );
});

test('runtimeLimitNote applies to agy and codex under inspect and write, not readonly-compute or pi', () => {
  assert.equal(runtimeLimitNote({ runtime: 'agy', mandate: 'readonly-compute' }), undefined);
  assert.equal(runtimeLimitNote({ runtime: 'pi', mandate: 'readonly-inspect' }), undefined);
  assert.equal(runtimeLimitNote({ runtime: 'pi', mandate: 'workspace-write' }), undefined);
  assert.match(runtimeLimitNote({ runtime: 'agy', mandate: 'readonly-inspect' }) ?? '', /agy/);
  assert.match(runtimeLimitNote({ runtime: 'codex', mandate: 'readonly-inspect' }) ?? '', /codex/);
  assert.match(runtimeLimitNote({ runtime: 'codex', mandate: 'workspace-write' }) ?? '', /codex/);
});

test('shouldShowWorkspaceRow hides clean read-only scratchpads and shows dirty/exported/write workspaces', () => {
  assert.equal(
    shouldShowWorkspaceRow({ mandate: 'readonly-inspect', workspaceState: 'active' }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceRow({ mandate: 'readonly-compute', workspaceState: 'cleaned' }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceRow({ mandate: 'readonly-inspect', workspaceState: 'kept-dirty' }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceRow(
      { mandate: 'readonly-inspect', workspaceState: 'active' },
      { hasChanges: true },
    ),
    true,
  );
  assert.equal(
    shouldShowWorkspaceRow(
      { mandate: 'readonly-compute', workspaceState: 'active' },
      { hasFiles: true },
    ),
    true,
  );
  assert.equal(
    shouldShowWorkspaceRow({ mandate: 'workspace-write', workspaceState: 'active' }),
    true,
  );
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

test('composerPlaceholder and canContinueTaskResult handle reclaimed read-only tasks', () => {
  assert.equal(
    composerPlaceholder({
      status: 'done',
      mandate: 'readonly-inspect',
      repository: 'ginkolic/quokka',
      workspaceState: 'cleaned',
    }),
    '接着问，会读仓库最新的代码',
  );
  assert.equal(
    composerPlaceholder({
      status: 'done',
      mandate: 'readonly-inspect',
      repository: 'ginkolic/quokka',
      workspaceState: 'active',
    }),
    '让它接着做，会开新的一轮',
  );
  assert.equal(
    canContinueTaskResult({
      mandate: 'readonly-inspect',
      workspaceState: 'cleaned',
      canRunAgain: true,
    }),
    true,
  );
  assert.equal(
    composerPlaceholder({
      status: 'done',
      mandate: 'workspace-write',
      repository: 'ginkolic/quokka',
      workspaceState: 'cleaned',
    }),
    '接着问，会读仓库最新的代码',
  );
  assert.equal(
    canContinueTaskResult({
      mandate: 'workspace-write',
      repository: 'ginkolic/quokka',
      workspaceState: 'cleaned',
      canRunAgain: true,
    }),
    true,
  );
  assert.equal(
    canContinueTaskResult({
      mandate: 'workspace-write',
      workspaceState: 'cleaned',
      canRunAgain: true,
    }),
    false,
  );
});
