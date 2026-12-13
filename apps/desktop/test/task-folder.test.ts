import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { taskFolder } from '../src/task-folder.ts';

test('taskFolder only finds a real folder Quokka made for a task', (t) => {
  const state = mkdtempSync(join(tmpdir(), 'qk-folder-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const workspaces = join(state, 'workspaces');
  mkdirSync(join(workspaces, 'task-1'), { recursive: true });
  writeFileSync(join(workspaces, 'a-file'), '');
  assert.equal(taskFolder(state, 'task-1'), join(workspaces, 'task-1'));
  for (const bad of ['gone', 'a-file', '..', '.', '', 'task-1/..', '/etc', 'a\\b', 7, undefined])
    assert.equal(taskFolder(state, bad), undefined, String(bad));
  try {
    symlinkSync(tmpdir(), join(workspaces, 'link'));
  } catch {
    return; // Windows without Developer Mode may disallow links.
  }
  assert.equal(taskFolder(state, 'link'), undefined);
});
