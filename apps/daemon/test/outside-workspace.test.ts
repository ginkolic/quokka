// #205: a worker step that names a path outside its task's workspace is marked in the task's
// record and in the audit trail. Runtimes with their own sandbox (agy, Codex) may do such reads
// without asking, so the mark is how the person sees them. The gate's decisions do not change.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger } from '../src/platform/ledger.ts';
import { namedPaths, reachesOutside } from '../src/tasks/outside-workspace.ts';
import { tempDir } from './helpers.ts';

const win = process.platform === 'win32';

test('a command naming a file in the home folder reaches outside the workspace', (t) => {
  const root = tempDir(t);
  const home = join(root, 'home');
  const workspace = join(root, 'ws');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  const outside = join(home, '.gemini', 'antigravity', 'settings.json');
  // The step from the issue: agy reading its own config with Select-String, its title cut short.
  assert.equal(
    reachesOutside(workspace, [`运行 · Select-String -Path '${outside.slice(0, 30)}…'`], home),
    true,
  );
  assert.equal(reachesOutside(workspace, [`cat "${outside}"`], home), true);
  // JSON-escaped input, as a running step's detail carries it.
  assert.equal(
    reachesOutside(workspace, [JSON.stringify({ command: `type ${outside}` })], home),
    true,
  );
  assert.equal(reachesOutside(workspace, ['cat ~/.ssh/config'], home), true);
  assert.equal(
    reachesOutside(workspace, [String.raw`Get-Content $env:USERPROFILE\.npmrc`], home),
    true,
  );
  assert.equal(reachesOutside(workspace, [String.raw`dir %APPDATA%\Code`], home), true);
});

test('workspace paths, relative paths, flags and URLs are not outside', (t) => {
  const root = tempDir(t);
  const home = join(root, 'home');
  const workspace = join(root, 'ws');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  const insideFile = join(workspace, 'src', 'a.ts');
  assert.equal(reachesOutside(workspace, [`cat "${insideFile}"`], home), false);
  assert.equal(reachesOutside(workspace, ['pnpm test -- src/a.test.ts'], home), false);
  assert.equal(reachesOutside(workspace, ['cmd /c dir /s'], home), false);
  assert.equal(reachesOutside(workspace, ['curl https://example.com/a/b'], home), false);
  assert.equal(reachesOutside(workspace, ['ls > /dev/null'], home), false);
  assert.equal(reachesOutside(workspace, ["sed -i 's/foo/bar/g' src/a.ts"], home), false);
  assert.equal(reachesOutside(workspace, ['cat /etc/hosts'], home), true);
  assert.equal(reachesOutside(workspace, [undefined, ''], home), false);
});

test('a workspace inside the home folder is not outside when named through ~', (t) => {
  const home = tempDir(t);
  const workspace = join(home, '.quokka', 'ws', 'one');
  mkdirSync(workspace, { recursive: true });
  assert.equal(reachesOutside(workspace, ['cat ~/.quokka/ws/one/README.md'], home), false);
  assert.equal(reachesOutside(workspace, ['cat ~/.quokka/ws/two/README.md'], home), true);
});

test('Windows drive paths are found in commands and JSON', { skip: !win }, () => {
  assert.deepEqual(namedPaths(String.raw`Select-String -Path 'C:\Users\x\.gemini\a.json'`), [
    String.raw`C:\Users\x\.gemini\a.json`,
  ]);
  assert.deepEqual(namedPaths(String.raw`{"path":"D:\repo\x.ts"}`), [String.raw`D:\repo\x.ts`]);
});

test('steps and audit entries keep the outside-workspace mark', (t) => {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const task = ledger.tasks.create({ title: 'x', goal: 'y', runtime: 'agy', repository: '/r' });
  ledger.tasks.step(task.id, {
    externalId: 'call-1',
    kind: 'tool',
    title: 'Select-String',
    status: 'running',
    outsideWorkspace: true,
  });
  // The settled update carries output, not input, and must not clear the mark.
  ledger.tasks.step(task.id, {
    externalId: 'call-1',
    kind: 'tool',
    title: '',
    status: 'done',
    detail: 'out',
  });
  ledger.tasks.step(task.id, { externalId: 'call-2', kind: 'tool', title: 'ls', status: 'done' });
  const [first, second] = ledger.tasks.steps(task.id);
  assert.equal(first!.outsideWorkspace, true);
  assert.equal(first!.status, 'done');
  assert.equal(second!.outsideWorkspace, undefined);

  const base = {
    taskId: task.id,
    actor: 'worker:agy',
    tool: 'acp.execute',
    effect: 'local-write' as const,
    what: 'Select-String',
    decision: 'allowed' as const,
    decidedBy: 'mode' as const,
    reason: 'workspace' as const,
  };
  const outside = ledger.audit.record({ ...base, outsideWorkspace: true });
  const within = ledger.audit.record(base);
  assert.equal(ledger.audit.get(outside)!.outsideWorkspace, true);
  assert.equal(ledger.audit.get(within)!.outsideWorkspace, undefined);
  assert.equal(
    ledger.audit.list({ taskId: task.id }).find((row) => row.id === outside)!.outsideWorkspace,
    true,
  );
});
