import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AssistantState, AuditPage, Event, ModelChoice, Settings } from '@quokka/protocol';
import type { Operation } from '../src/approvals/gate.ts';
import { fastModelSpec, keyPath, loadFastRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import { tempDir } from './helpers.ts';

async function daemon(t: TestContext) {
  const running = await startDaemon({
    createBrief: false,
    stateDir: join(tempDir(t), 'state'),
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(running.url + '/api' + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const events = async () =>
    ((await (await call('/events')).json()) as Event[]).map((e) => e.data.type);
  return { running, call, events };
}

const push: Operation = {
  taskId: 'task-1',
  runtime: 'agy',
  actor: 'worker:agy',
  tool: 'git.push',
  effect: 'external-write',
  what: 'Push branch fix-ci to origin',
  where: 'github.com/owner/repo',
  preview: 'git push origin fix-ci',
  reversible: true,
};

test('Settings starts empty: no model, Ask, no grants', async (t) => {
  const { call } = await daemon(t);
  const settings = (await (await call('/settings')).json()) as Settings;
  assert.equal(settings.assistant.provider, undefined);
  assert.equal(settings.assistant.hasKey, false);
  assert.ok(settings.assistant.providers.includes('openrouter'));
  assert.deepEqual(settings.approvals, { mode: 'ask', auto: false });
  // Auto judges with the main assistant's model, which is not set up yet.
  assert.equal((await call('/settings/approval-mode', 'PUT', { mode: 'auto' })).status, 409);
  assert.deepEqual(settings.grants, []);
});

test('the assistant is set up from Settings; the key is kept but never returned or recorded', async (t) => {
  const { running, call, events } = await daemon(t);
  const models = (await (await call('/settings/models?provider=deepseek')).json()) as ModelChoice[];
  assert.ok(models.length > 0);
  const model = models[0]!.id;
  // Each choice says which thinking levels it supports; a level is saved as the lowest by default.
  const lowest = models[0]!.thinking[0]!;
  assert.ok(lowest);
  assert.equal((await call('/settings/models?provider=nope')).status, 400);
  // No key yet, so one must be given; invalid submissions are rejected before writing audit rows.
  const noKey = await call('/settings/assistant', 'PUT', { provider: 'deepseek', model });
  assert.equal(noKey.status, 400);
  assert.equal(
    (await call('/settings/assistant', 'PUT', { provider: 'deepseek', model: 'nope', key: 'k' }))
      .status,
    400,
  );
  assert.equal(running.ledger.audit.list({}).length, 0);
  const secret = 'sk-test-0123456789abcdef';
  const saved = await call('/settings/assistant', 'PUT', {
    provider: 'deepseek',
    model,
    key: secret,
  });
  assert.equal(saved.status, 200);
  const settings = (await saved.json()) as Settings;
  assert.deepEqual(settings.assistant, {
    provider: 'deepseek',
    model,
    thinking: lowest,
    hasKey: true,
    keys: ['deepseek'],
    signedIn: [],
    saved: [{ provider: 'deepseek', model, thinking: lowest }],
    providers: settings.assistant.providers,
    subscriptions: settings.assistant.subscriptions,
    gateways: settings.assistant.gateways,
    gatewayUrls: {},
    gatewayKeys: [],
    vision: false,
  });
  // Explicit vision override persists on SavedModel and can be reset with null.
  const enabledVision = (await (
    await call('/settings/assistant', 'PUT', { provider: 'deepseek', model, vision: true })
  ).json()) as Settings;
  assert.equal(enabledVision.assistant.vision, true);
  assert.equal(enabledVision.assistant.saved[0]!.vision, true);
  const resetVision = (await (
    await call('/settings/assistant', 'PUT', { provider: 'deepseek', model, vision: null })
  ).json()) as Settings;
  assert.equal(resetVision.assistant.vision, false);
  assert.equal(resetVision.assistant.saved[0]!.vision, undefined);
  assert.equal(readFileSync(keyPath(running.paths.secrets, 'deepseek'), 'utf8').trim(), secret);
  assert.ok(!JSON.stringify(settings).includes(secret));
  const view = (await (await call('/assistant')).json()) as AssistantState;
  assert.equal(view.runtime, `pi · deepseek/${model}`);
  const audit = (await (await call('/audit')).json()) as AuditPage;
  assert.ok(!JSON.stringify(audit).includes(secret));
  assert.equal(audit.entries[0]!.outcome, 'done');
  assert.equal(audit.entries[0]!.decidedBy, 'user');
  assert.ok((await events()).includes('settings.changed'));
  // With a model set up, Auto can be picked, and it is the mode until the user picks another.
  assert.equal(settings.approvals.auto, true);
  assert.equal(settings.approvals.mode, 'auto');
  const auto = await call('/settings/approval-mode', 'PUT', { mode: 'auto' });
  assert.equal(((await auto.json()) as Settings).approvals.mode, 'auto');
  // Without a key, the kept one stays.
  const kept = await call('/settings/assistant', 'PUT', { provider: 'deepseek', model });
  assert.equal(kept.status, 200);
  assert.equal(readFileSync(keyPath(running.paths.secrets, 'deepseek'), 'utf8').trim(), secret);
});

test('the thinking level is a setting, kept within what the model supports', async (t) => {
  const { running, call } = await daemon(t);
  const model = 'deepseek/deepseek-v4.1-flash';
  const put = (body: Record<string, unknown>) =>
    call('/settings/assistant', 'PUT', { provider: 'openrouter', model, ...body });
  assert.equal((await put({ key: 'k', thinking: 'very' })).status, 400);
  const high = (await (await put({ key: 'k', thinking: 'high' })).json()) as Settings;
  assert.equal(high.assistant.thinking, 'high');
  assert.equal(
    running.ledger.audit.list({})[0]!.what,
    `助手改用 pi · openrouter/${model}（思考：高）`,
  );
  // This model has no "medium"; the nearest level it supports is kept.
  const near = (await (await put({ thinking: 'medium' })).json()) as Settings;
  assert.notEqual(near.assistant.thinking, 'medium');
  // Leaving it out keeps the saved level.
  await put({ thinking: 'max' });
  assert.equal(((await (await put({})).json()) as Settings).assistant.thinking, 'max');
});

test('approval mode can switch between ask and full and rejects unknown values', async (t) => {
  const { running, call } = await daemon(t);
  const full = await call('/settings/approval-mode', 'PUT', { mode: 'full' });
  assert.equal(((await full.json()) as Settings).approvals.mode, 'full');
  assert.equal(running.gate.mode(), 'full');
  assert.equal((await call('/settings/approval-mode', 'PUT', { mode: 'yolo' })).status, 400);
  const ask = await call('/settings/approval-mode', 'PUT', { mode: 'ask' });
  assert.equal(((await ask.json()) as Settings).approvals.mode, 'ask');
});

test('a grant shows in Settings and, once taken back, the action asks again', async (t) => {
  const { running, call } = await daemon(t);
  const first = running.gate.request(push, { watched: true });
  const waiting = async () => {
    for (let i = 0; i < 100 && running.gate.list().length === 0; i++)
      await new Promise((resolve) => setImmediate(resolve));
    return running.gate.list()[0]!.id;
  };
  running.gate.decide(await waiting(), 'always');
  assert.equal((await first).run, true);
  const settings = (await (await call('/settings')).json()) as Settings;
  assert.equal(settings.grants.length, 1);
  const grant = settings.grants[0]!;
  assert.equal(grant.what, push.what);
  assert.equal(grant.where, push.where);
  assert.equal(grant.taskId, undefined);
  // Covered by the grant: goes ahead without a card.
  assert.equal((await running.gate.request(push, { watched: true })).run, true);
  const revoked = await call(`/settings/grants/${grant.id}`, 'DELETE');
  assert.deepEqual(((await revoked.json()) as Settings).grants, []);
  assert.equal((await call(`/settings/grants/${grant.id}`, 'DELETE')).status, 404);
  const again = running.gate.request(push, { watched: true });
  running.gate.decide(await waiting(), 'deny');
  assert.equal((await again).run, false);
});

test('the audit trail comes newest first, a page at a time', async (t) => {
  const { running, call } = await daemon(t);
  for (let i = 0; i < 5; i++)
    running.ledger.audit.record({
      actor: 'user',
      tool: 'x',
      effect: 'local-write',
      what: `step ${i}`,
      decision: 'allowed',
      decidedBy: 'user',
    });
  const first = (await (await call('/audit?limit=2')).json()) as AuditPage;
  assert.deepEqual(
    first.entries.map((e) => e.what),
    ['step 4', 'step 3'],
  );
  const second = (await (
    await call(`/audit?limit=2&before=${first.nextBefore}`)
  ).json()) as AuditPage;
  assert.deepEqual(
    second.entries.map((e) => e.what),
    ['step 2', 'step 1'],
  );
  const last = (await (
    await call(`/audit?limit=2&before=${second.nextBefore}`)
  ).json()) as AuditPage;
  assert.deepEqual(
    last.entries.map((e) => e.what),
    ['step 0'],
  );
  assert.equal(last.nextBefore, undefined);
  assert.equal((await call('/audit?limit=x')).status, 400);
});

test('the audit trail filters by decision/outcome and searches what, target and detail', async (t) => {
  const { running, call } = await daemon(t);
  const failedId = running.ledger.audit.record({
    actor: 'user',
    tool: 'settings.plugin',
    effect: 'local-write',
    what: '打开插件 GitHub',
    target: '设置',
    decision: 'allowed',
    decidedBy: 'user',
  });
  running.ledger.audit.settle(failedId, 'failed', 'gh not signed in');
  running.ledger.audit.record({
    actor: 'worker:pi',
    tool: 'git.push',
    effect: 'external-write',
    what: '推送分支 fix-ci 到 origin',
    target: 'github.com/owner/repo',
    decision: 'approved',
    decidedBy: 'user',
  });
  running.ledger.audit.record({
    actor: 'worker:pi',
    tool: 'shell',
    effect: 'local-write',
    what: '运行命令 pnpm test',
    target: '任务工作区',
    decision: 'allowed',
    decidedBy: 'approval-model',
  });
  running.ledger.audit.record({
    actor: 'worker:pi',
    tool: 'github.comment',
    effect: 'public',
    what: '以你的名义在 #12 发表评论',
    target: 'github.com/owner/repo#12',
    decision: 'denied',
    decidedBy: 'user',
  });
  running.ledger.audit.record({
    actor: 'routine',
    tool: 'shell',
    effect: 'local-write',
    what: '运行定时检查命令',
    decision: 'expired',
    decidedBy: 'timeout',
  });

  const auto = (await (await call('/audit?filter=auto')).json()) as AuditPage;
  assert.deepEqual(
    auto.entries.map((e) => e.what),
    ['运行命令 pnpm test'],
  );

  const attention = (await (await call('/audit?filter=attention')).json()) as AuditPage;
  assert.deepEqual(
    attention.entries.map((e) => e.what),
    ['运行定时检查命令', '以你的名义在 #12 发表评论', '打开插件 GitHub'],
  );

  const byWhat = (await (await call('/audit?q=fix-ci')).json()) as AuditPage;
  assert.deepEqual(
    byWhat.entries.map((e) => e.what),
    ['推送分支 fix-ci 到 origin'],
  );

  const byDetail = (await (await call('/audit?q=NOT%20SIGNED')).json()) as AuditPage;
  assert.deepEqual(
    byDetail.entries.map((e) => e.what),
    ['打开插件 GitHub'],
  );

  assert.equal((await call('/audit?filter=nope')).status, 400);
  assert.equal((await call(`/audit?q=${'a'.repeat(201)}`)).status, 400);
});

test('workspace cleanup is off until turned on, for 1 to 90 days', async (t) => {
  const { call } = await daemon(t);
  const read = async () => ((await (await call('/settings')).json()) as Settings).cleanup;
  assert.deepEqual(await read(), {});
  assert.equal((await call('/settings/cleanup', 'PUT', { workspaceDays: 0 })).status, 400);
  assert.equal((await call('/settings/cleanup', 'PUT', { workspaceDays: 91 })).status, 400);
  assert.equal((await call('/settings/cleanup', 'PUT', { workspaceDays: 1.5 })).status, 400);
  const on = await call('/settings/cleanup', 'PUT', { workspaceDays: 7 });
  assert.deepEqual(((await on.json()) as Settings).cleanup, { workspaceDays: 7 });
  const off = await call('/settings/cleanup', 'PUT', {});
  assert.deepEqual(((await off.json()) as Settings).cleanup, {});
});

test('models are saved to switch back to, each provider with its own key', async (t) => {
  const { running, call } = await daemon(t);
  const flash = 'deepseek/deepseek-v4.1-flash';
  const put = (body: Record<string, unknown>) => call('/settings/assistant', 'PUT', body);
  const view = async () => ((await (await call('/settings')).json()) as Settings).assistant;
  const forget = (provider: string, model: string) =>
    call(
      `/settings/assistant/saved?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`,
      'DELETE',
    );
  assert.equal(
    (await put({ provider: 'openrouter', model: flash, key: 'sk-or-1', thinking: 'high' })).status,
    200,
  );
  const models = (await (await call('/settings/models?provider=deepseek')).json()) as ModelChoice[];
  const direct = models[0]!.id;
  // Another provider needs its own key; the one kept for OpenRouter is not used for it.
  assert.equal((await put({ provider: 'deepseek', model: direct })).status, 400);
  assert.equal((await put({ provider: 'deepseek', model: direct, key: 'sk-ds-2' })).status, 200);
  let assistant = await view();
  assert.equal(assistant.model, direct);
  assert.deepEqual(assistant.keys, ['openrouter', 'deepseek']);
  assert.deepEqual(
    assistant.saved.map((entry) => `${entry.provider}/${entry.model}`),
    [`openrouter/${flash}`, `deepseek/${direct}`],
  );
  // Switching back needs no key, and brings back the level saved with that model.
  assert.equal((await put({ provider: 'openrouter', model: flash })).status, 200);
  assistant = await view();
  assert.equal(assistant.model, flash);
  assert.equal(assistant.thinking, 'high');
  assert.equal(
    readFileSync(keyPath(running.paths.secrets, 'openrouter'), 'utf8').trim(),
    'sk-or-1',
  );
  // The model in use cannot be taken off; an unknown one is not found.
  assert.equal((await forget('openrouter', flash)).status, 409);
  assert.equal((await forget('deepseek', 'nope')).status, 404);
  // Taking off the last DeepSeek model takes its key too, and says so in the record.
  const forgotten = await forget('deepseek', direct);
  assert.equal(forgotten.status, 200);
  assistant = ((await forgotten.json()) as Settings).assistant;
  assert.deepEqual(assistant.keys, ['openrouter']);
  assert.deepEqual(
    assistant.saved.map((entry) => entry.model),
    [flash],
  );
  const entry = running.ledger.audit.list({})[0]!;
  assert.equal(entry.what, `从已保存的模型里删掉 pi · deepseek/${direct}`);
  const audit = JSON.stringify((await (await call('/audit')).json()) as AuditPage);
  assert.ok(!audit.includes('sk-ds-2') && !audit.includes('sk-or-1'));
});

test('background fast model picks a saved model, forces thinking off, audits changes, and clears when forgotten', async (t) => {
  const { running, call } = await daemon(t);
  const flash = 'deepseek/deepseek-v4.1-flash';
  const put = (body: Record<string, unknown>) => call('/settings/assistant', 'PUT', body);
  const putFast = (body: Record<string, unknown>) =>
    call('/settings/assistant/fast-model', 'PUT', body);
  const view = async () => ((await (await call('/settings')).json()) as Settings).assistant;
  const forget = (provider: string, model: string) =>
    call(
      `/settings/assistant/saved?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`,
      'DELETE',
    );

  // Set up two saved models: openrouter (main, thinking high) and deepseek (fast candidate).
  assert.equal(
    (await put({ provider: 'openrouter', model: flash, key: 'sk-or-1', thinking: 'high' })).status,
    200,
  );
  const dsModels = (await (
    await call('/settings/models?provider=deepseek')
  ).json()) as ModelChoice[];
  const direct = dsModels[0]!.id;
  assert.equal((await put({ provider: 'deepseek', model: direct, key: 'sk-ds-2' })).status, 200);
  assert.equal((await put({ provider: 'openrouter', model: flash })).status, 200);

  // Unset by default: fastModel is absent and loadFastRuntime does NOT silently burn main model.
  assert.equal((await view()).fastModel, undefined);
  assert.equal(fastModelSpec(running.ledger, running.paths.secrets), undefined);
  assert.equal(await loadFastRuntime(running.ledger, running.paths.secrets), undefined);
  const fallbackRt = await loadFastRuntime(running.ledger, running.paths.secrets, {
    fallbackToMain: true,
  });
  assert.equal(fallbackRt?.model.provider, 'openrouter');
  assert.equal(fallbackRt?.model.id, flash);
  assert.equal(fallbackRt?.thinking, 'off');

  // Unsaved model is rejected with 404; invalid body is 400.
  assert.equal((await putFast({ provider: 'deepseek', model: 'does-not-exist' })).status, 404);
  assert.equal((await putFast({ provider: 123 })).status, 400);

  // Pick deepseek as the background fast model.
  const setRes = await putFast({ provider: 'deepseek', model: direct, auth: 'key' });
  assert.equal(setRes.status, 200);
  const afterSet = ((await setRes.json()) as Settings).assistant;
  assert.deepEqual(afterSet.fastModel, { provider: 'deepseek', model: direct });
  assert.equal(fastModelSpec(running.ledger, running.paths.secrets), `key:deepseek/${direct}`);
  const fastRt = await loadFastRuntime(running.ledger, running.paths.secrets);
  assert.equal(fastRt?.model.provider, 'deepseek');
  assert.equal(fastRt?.model.id, direct);
  assert.equal(fastRt?.thinking, 'off');
  const setAudit = running.ledger.audit.list({})[0]!;
  assert.equal(setAudit.tool, 'settings.assistant-fast-model');
  assert.equal(setAudit.what, `后台快模型改用 pi · deepseek/${direct}`);

  // Clearing with {} restores following the main assistant model.
  const clearRes = await putFast({});
  assert.equal(clearRes.status, 200);
  assert.equal(((await clearRes.json()) as Settings).assistant.fastModel, undefined);
  assert.equal(fastModelSpec(running.ledger, running.paths.secrets), undefined);
  const clearAudit = running.ledger.audit.list({})[0]!;
  assert.equal(clearAudit.what, '后台快模型恢复跟随助手模型');

  // Re-select deepseek, then forget it: fastModel auto-clears instead of leaving a dangling pointer.
  assert.equal((await putFast({ provider: 'deepseek', model: direct })).status, 200);
  assert.deepEqual((await view()).fastModel, { provider: 'deepseek', model: direct });
  const forgot = await forget('deepseek', direct);
  assert.equal(forgot.status, 200);
  assert.equal(((await forgot.json()) as Settings).assistant.fastModel, undefined);
  assert.equal(await loadFastRuntime(running.ledger, running.paths.secrets), undefined);
  const afterForgetRt = await loadFastRuntime(running.ledger, running.paths.secrets, {
    fallbackToMain: true,
  });
  assert.equal(afterForgetRt?.model.provider, 'openrouter');
  assert.equal(afterForgetRt?.model.id, flash);
});
