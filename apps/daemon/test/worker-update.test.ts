import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Settings, WorkerModelCatalog, WorkerUpdateResult } from '@quokka/protocol';
import { startDaemon } from '../src/daemon.ts';
import { readApiToken } from '../src/platform/state.ts';
import { parseCliVersion } from '../src/tasks/cli.ts';
import { codexRuntime } from '../src/tasks/codex-worker.ts';
import { piCliRuntime } from '../src/tasks/pi-cli-worker.ts';
import type { WorkerRuntime } from '../src/tasks/worker.ts';
import { tempDir } from './helpers.ts';

const idleRun: WorkerRuntime['run'] = async () => ({ stopReason: 'end_turn', text: '' });

test('parseCliVersion extracts semver across CLI formats and skips warnings', () => {
  assert.equal(parseCliVersion('1.6.1\n'), '1.6.1');
  assert.equal(parseCliVersion('codex-cli 0.169.0\n'), '0.169.0');
  assert.equal(parseCliVersion('v2.3.4-beta.1\n'), '2.3.4-beta.1');
  assert.equal(
    parseCliVersion('Warning: Extension package "foo" deprecated\n\x1b[32m1.7.0\x1b[0m\n'),
    '1.7.0',
  );
  assert.equal(parseCliVersion('Error: command failed\n'), undefined);
  assert.equal(parseCliVersion('   \n'), undefined);
});

test('piCliRuntime and codexRuntime probe version and invoke official update commands', async (t) => {
  const dir = tempDir(t);
  const piState = join(dir, 'pi-version.txt');
  const piArgsLog = join(dir, 'pi-args.json');
  writeFileSync(piState, '1.6.1', 'utf8');
  const fakePi = join(dir, 'fake-pi.mjs');
  writeFileSync(
    fakePi,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('Warning: sample extension warning');
  console.log(readFileSync(${JSON.stringify(piState)}, 'utf8').trim());
  process.exit(0);
}
if (args[0] === 'update') {
  writeFileSync(${JSON.stringify(piArgsLog)}, JSON.stringify(args), 'utf8');
  writeFileSync(${JSON.stringify(piState)}, '1.7.0', 'utf8');
  console.log('Updated pi to 1.7.0');
  process.exit(0);
}
process.exit(2);
`,
    'utf8',
  );

  const pi = piCliRuntime({
    command: process.execPath,
    args: [fakePi],
    available: () => true,
  });
  assert.equal(await pi.version?.(), '1.6.1');
  const piUpdate = await pi.update?.();
  assert.equal(piUpdate?.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(piArgsLog, 'utf8')), [
    'update',
    '--self',
    '--no-approve',
  ]);
  assert.equal(await pi.version?.(), '1.7.0');

  const codexState = join(dir, 'codex-version.txt');
  const codexArgsLog = join(dir, 'codex-args.json');
  writeFileSync(codexState, '0.169.0', 'utf8');
  const fakeCodex = join(dir, 'fake-codex.mjs');
  writeFileSync(
    fakeCodex,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli ' + readFileSync(${JSON.stringify(codexState)}, 'utf8').trim());
  process.exit(0);
}
if (args[0] === 'update') {
  writeFileSync(${JSON.stringify(codexArgsLog)}, JSON.stringify(args), 'utf8');
  writeFileSync(${JSON.stringify(codexState)}, '0.172.0', 'utf8');
  console.log('Updated codex to 0.172.0');
  process.exit(0);
}
process.exit(2);
`,
    'utf8',
  );

  const codex = codexRuntime({
    command: process.execPath,
    args: [fakeCodex],
    available: () => true,
  });
  assert.equal(await codex.version?.(), '0.169.0');
  const codexUpdate = await codex.update?.();
  assert.equal(codexUpdate?.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(codexArgsLog, 'utf8')), ['update']);
  assert.equal(await codex.version?.(), '0.172.0');
});

test('Settings probes worker versions asynchronously and updates CLIs with audit and cache refresh', async (t) => {
  let piVer = '1.6.1';
  let modelProbes = 0;
  let releaseUpdate: (() => void) | undefined;
  let blockNextUpdate = false;
  let failNextUpdate = false;

  const piRuntime: WorkerRuntime = {
    name: 'pi',
    version: async () => piVer,
    update: async () => {
      if (blockNextUpdate) {
        blockNextUpdate = false;
        await new Promise<void>((resolve) => {
          releaseUpdate = resolve;
        });
      }
      if (failNextUpdate) {
        failNextUpdate = false;
        return { ok: false, detail: 'network unreachable' };
      }
      piVer = '1.7.0';
      return { ok: true, detail: 'Updated to 1.7.0' };
    },
    listModels: async (): Promise<WorkerModelCatalog> => {
      modelProbes += 1;
      return { runtime: 'pi', supported: true, models: [] };
    },
    run: idleRun,
  };

  const staticRuntime: WorkerRuntime = {
    name: 'custom',
    version: async () => '0.1.0',
    run: idleRun,
  };

  const unavailableRuntime: WorkerRuntime = {
    name: 'codex',
    unavailable: () => 'codex not installed',
    update: async () => ({ ok: true }),
    run: idleRun,
  };

  const running = await startDaemon({
    stateDir: tempDir(t),
    createBrief: false,
    runtimes: { pi: piRuntime, custom: staticRuntime, codex: unavailableRuntime },
    plugins: [],
    judge: null,
  });
  t.after(() => running.stop());

  const token = readApiToken(running.paths);
  const call = (path: string, method = 'GET') =>
    fetch(`${running.url}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    });

  // First read triggers background version probe; poll briefly until cached version arrives.
  await call('/settings');
  let settings!: Settings;
  for (let i = 0; i < 20; i++) {
    settings = (await (await call('/settings')).json()) as Settings;
    if (settings.workers.runtimes.find((r) => r.name === 'pi')?.version === '1.6.1') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  const piChoice = settings.workers.runtimes.find((r) => r.name === 'pi')!;
  assert.equal(piChoice.version, '1.6.1');
  assert.equal(piChoice.updatable, true);
  assert.equal(settings.workers.runtimes.find((r) => r.name === 'custom')?.updatable, undefined);
  assert.equal(settings.workers.runtimes.find((r) => r.name === 'codex')?.version, undefined);

  // Warm model cache before updating.
  assert.equal((await call('/settings/workers/pi/models')).status, 200);
  assert.equal(modelProbes, 1);

  // Guard checks: unknown (404), unavailable (409), unsupported (409).
  assert.equal((await call('/settings/workers/nope/update', 'POST')).status, 404);
  assert.equal((await call('/settings/workers/codex/update', 'POST')).status, 409);
  assert.equal((await call('/settings/workers/custom/update', 'POST')).status, 409);

  // Concurrent update is rejected with 409.
  blockNextUpdate = true;
  const firstReq = call('/settings/workers/pi/update', 'POST');
  for (let i = 0; i < 20 && !releaseUpdate; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(releaseUpdate);
  const during = (await (await call('/settings')).json()) as Settings;
  const piDuring = during.workers.runtimes.find((r) => r.name === 'pi');
  assert.equal(piDuring?.updating, true);
  assert.ok(piDuring?.updatingSince && !Number.isNaN(Date.parse(piDuring.updatingSince)));
  const concurrent = await call('/settings/workers/pi/update', 'POST');
  assert.equal(concurrent.status, 409);
  releaseUpdate!();

  const updatedRes = await firstReq;
  assert.equal(updatedRes.status, 200);
  const updated = (await updatedRes.json()) as WorkerUpdateResult;
  assert.equal(updated.runtime, 'pi');
  assert.equal(updated.previousVersion, '1.6.1');
  assert.equal(updated.version, '1.7.0');
  assert.equal(updated.updated, true);
  assert.ok(updated.message.includes('1.6.1') && updated.message.includes('1.7.0'));

  // Cached version updated immediately and model cache was invalidated.
  const after = (await (await call('/settings')).json()) as Settings;
  const piAfter = after.workers.runtimes.find((r) => r.name === 'pi');
  assert.equal(piAfter?.version, '1.7.0');
  assert.equal(piAfter?.updating, undefined);
  assert.equal(piAfter?.updatingSince, undefined);
  assert.equal((await call('/settings/workers/pi/models')).status, 200);
  assert.equal(modelProbes, 2);

  // Audit trail recorded the user-initiated update.
  const auditEntry = running.ledger.audit.list({})[0]!;
  assert.equal(auditEntry.what, '更新 pi CLI');
  assert.equal(auditEntry.outcome, 'done');

  // Running update again when already latest reports up-to-date.
  const second = (await (
    await call('/settings/workers/pi/update', 'POST')
  ).json()) as WorkerUpdateResult;
  assert.equal(second.updated, false);
  assert.equal(second.version, '1.7.0');
  assert.ok(second.message.includes('1.7.0'));

  // Failed update returns 400 with readable message and settles audit as failed.
  failNextUpdate = true;
  const failed = await call('/settings/workers/pi/update', 'POST');
  assert.equal(failed.status, 400);
  const failedAudit = running.ledger.audit.list({})[0]!;
  assert.equal(failedAudit.outcome, 'failed');
});
