// Issue #205: agy read files outside the task workspace and nothing showed it. Steps and audit
// entries that named a path outside the workspace carry a "工作区外" mark, are never folded away
// with workspace I/O, and the task page says what the runtime's own sandbox cannot enforce.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AuditEntry, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
type AuditModule = typeof import('../src/pages/settings-audit.tsx');
type PartsModule = typeof import('../src/components/task-detail-parts.tsx');
type UiModule = typeof import('../src/components/ui.tsx');

const entry = (id: number, overrides: Partial<AuditEntry> = {}): AuditEntry => ({
  id,
  at: '2026-12-04T08:30:00Z',
  taskId: 'task-1',
  actor: 'worker:agy',
  tool: 'acp.execute',
  what: 'Select-String',
  effect: 'local-write',
  decision: 'allowed',
  decidedBy: 'mode',
  allowReason: 'workspace',
  ...overrides,
});

describe('#205 reads outside the workspace are visible', () => {
  let server: ViteDevServer;
  let audit: AuditModule;
  let parts: PartsModule;
  let ui: UiModule;
  before(async () => {
    server = await createServer({
      root: webRoot,
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
    audit = (await server.ssrLoadModule('/src/pages/settings-audit.tsx')) as AuditModule;
    parts = (await server.ssrLoadModule('/src/components/task-detail-parts.tsx')) as PartsModule;
    ui = (await server.ssrLoadModule('/src/components/ui.tsx')) as UiModule;
  });
  after(async () => {
    await server.close();
  });

  test('an outside step is not folded into workspace I/O', () => {
    const outside = entry(1, { outsideWorkspace: true });
    const within = entry(2);
    const byModel = entry(3, { allowReason: 'approval-model', decidedBy: 'approval-model' });
    const result = audit.partitionGroupEntries([outside, within, byModel]);
    assert.deepEqual(
      result.workspace.map((e) => e.id),
      [2],
    );
    assert.deepEqual(
      result.other.map((e) => e.id),
      [1],
    );
    assert.deepEqual(
      result.autoNonWorkspace.map((e) => e.id),
      [3],
    );
  });

  test('the mark is a word, with a fuller name for screen readers', () => {
    const html = renderToStaticMarkup(createElement(ui.OutsideWorkspaceTag));
    assert.ok(html.includes(t('task.outsideWorkspace')));
    assert.ok(html.includes(t('task.outsideWorkspaceLabel')));
    assert.ok(html.includes('bg-surface-sunken'));
  });

  test('agy and Codex say their sandbox does not ask before reading outside', () => {
    const task = (runtime: string, mandate: Task['mandate'] = 'workspace-write') =>
      ({ runtime, mandate }) as Pick<Task, 'runtime' | 'mandate'>;
    assert.equal(
      parts.runtimeLimitNote(task('agy')),
      t('task.p4.boundaryOwnSandbox', { runtime: 'agy' }),
    );
    assert.ok(parts.runtimeLimitNote(task('codex')));
    assert.equal(parts.runtimeLimitNote(task('pi')), undefined);
    assert.equal(parts.runtimeLimitNote(task('builtin', 'readonly-compute')), undefined);
  });
});
