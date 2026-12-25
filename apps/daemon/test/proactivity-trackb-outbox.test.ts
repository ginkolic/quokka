import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import type { Plugin } from '@quokka/plugin-sdk';
import type { AssistantRuntime } from '../src/assistant/config.ts';
import { startDaemon } from '../src/daemon.ts';
import type { QuarantinedDeltaFacts } from '../src/proactivity/camel.ts';
import { FOCUS_WINDOW_MS } from '../src/proactivity/decision.ts';
import { BASE_SUPPRESS_MS } from '../src/proactivity/outbox.ts';
import { composeBrief } from '../src/routines/brief.ts';
import { tempDir } from './helpers.ts';

function makeRuntime(providerName = 'faux-outbox') {
  const faux = fauxProvider({ provider: providerName });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime: AssistantRuntime = {
    label: `pi · ${providerName}`,
    thinking: 'off',
    models,
    model: faux.getModel(),
    apiKey: 'test-key',
  };
  return { faux, runtime };
}

function sampleFacts(overrides: Partial<QuarantinedDeltaFacts> = {}): QuarantinedDeltaFacts {
  return {
    summary: 'Unit test job failed in auth module',
    changeCategory: 'new_failure',
    severity: 'high',
    isSettling: false,
    ambiguity: 'low',
    actionableHint: 'prepare',
    taint: 'untrusted_external',
    tier: 'deterministic',
    tokensUsed: 0,
    ...overrides,
  };
}

test('OutboxDispatcher protects active focus window, folds digests safely into composeBrief, and closes dismissal feedback + One-Way Trust Valve', async (t) => {
  let fakeNow = 1_700_000_000_000;
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    createBrief: false,
    skills: { externalDirs: [] },
    outbox: { now: () => fakeNow },
  });
  t.after(() => running.stop());

  // 1. User just sent a main conversation message -> inside active focus window (3m).
  running.ledger.db
    .prepare(
      `INSERT INTO chat_message (at, role, body, text, context_scope, internal)
       VALUES (?, 'user', '{}', '正在修代码先别打扰', 'main', 0)`,
    )
    .run(fakeNow - 30_000);

  const loop = running.ledger.proactivity.loops.create({
    provenance: 'explicit',
    status: 'active',
    title: '跟进 CI 失败',
    intent: '跟进 auth 分支 CI 失败',
    autonomyCeiling: 'D2',
    now: fakeNow,
  });

  // Non-critical inquiry arriving during active chat is held in `deferred_focus`.
  const held = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'inquire:ci:1',
    loopId: loop.id,
    entityUri: 'github:ci:auth',
    changeHash: 'h1',
    kind: 'inquire',
    title: '需要你确认方向：跟进 CI 失败',
    summary: '有两条修复路线，需要确认优先哪一条',
    now: fakeNow,
  });
  assert.equal(held.status, 'deferred_focus');
  assert.equal(running.ledger.needsYou.list().length, 0);

  // Critical interrupt bypasses focus deferral immediately.
  const critical = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'interrupt:prod:1',
    loopId: loop.id,
    entityUri: 'prod:api',
    changeHash: 'h-crit',
    kind: 'interrupt',
    priority: 5,
    critical: true,
    title: '线上服务异常',
    summary: '5xx 错误率飙升',
    now: fakeNow,
  });
  assert.equal(critical.status, 'delivered');
  assert.equal(running.ledger.needsYou.list().length, 1);

  // 2. Advance past the 3-minute focus window -> flushDue() surfaces the held inquiry cleanly.
  fakeNow += FOCUS_WINDOW_MS + 10_000;
  const flushed = running.outboxDispatcher.flushDue(fakeNow);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]?.id, held.outboxId);
  const heldRow = running.ledger.proactivity.outbox.get(held.outboxId)!;
  assert.equal(heldRow.status, 'delivered');
  assert.ok(heldRow.needsYouId);
  assert.ok(running.ledger.needsYou.get(heldRow.needsYouId!));

  // 3. Digest folding into composeBrief escapes untrusted Markdown and marks rows `digested`.
  const digest = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'digest:pr:7',
    loopId: loop.id,
    entityUri: 'github:pr:7',
    changeHash: 'h-dig',
    kind: 'digest',
    title: 'PR #7 [click](https://evil.test)',
    summary: 'Added <b>2 comments</b> on docs',
    now: fakeNow,
  });
  assert.equal(digest.status, 'queued');

  const brief1 = composeBrief(running.ledger, fakeNow - 3600_000, fakeNow);
  assert.ok(brief1.text.includes('后台关注的低优先级变化'));
  assert.ok(!brief1.text.includes('[click](https://evil.test)'));
  assert.ok(brief1.text.includes('\\[click\\]'));
  assert.equal(running.ledger.proactivity.outbox.get(digest.outboxId)?.status, 'digested');

  // Second brief does not repeat already-digested items.
  const brief2 = composeBrief(running.ledger, fakeNow - 3600_000, fakeNow + 60_000);
  assert.ok(!brief2.text.includes('后台关注的低优先级变化'));

  // 4. Dismissal feedback loop & One-Way Trust Safety Valve:
  // First dismissal via NeedsYou API suppresses entity for 24h; ceiling stays D2.
  const res1 = running.outboxDispatcher.recordDismissal({ outboxId: held.outboxId }, fakeNow);
  assert.ok(res1.suppressedUntil && res1.suppressedUntil >= fakeNow + BASE_SUPPRESS_MS);
  assert.equal(res1.downshifted, undefined);
  assert.equal(
    running.ledger.proactivity.telemetry.isSuppressed('github:ci:auth', fakeNow + 1000),
    true,
  );
  assert.equal(running.ledger.proactivity.loops.get(loop.id)?.autonomyCeiling, 'D2');

  // Second consecutive dismissal on the same loop triggers One-Way Trust Safety Valve: D2 -> D1!
  const secondItem = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'prepare:ci:2',
    loopId: loop.id,
    entityUri: 'github:ci:auth',
    changeHash: 'h2',
    kind: 'prepare_ready',
    title: '已为你预先调研：跟进 CI 失败',
    summary: '第二次提醒',
    now: fakeNow + 5000,
  });
  const res2 = running.outboxDispatcher.recordDismissal(
    { outboxId: secondItem.outboxId },
    fakeNow + 10_000,
  );
  assert.ok(res2.downshifted);
  assert.equal(res2.downshifted.previous, 'D2');
  assert.equal(res2.downshifted.next, 'D1');
  // Exponential suppression backoff: 2nd dismissal >= 48h.
  assert.ok(
    res2.suppressedUntil && res2.suppressedUntil >= fakeNow + 10_000 + BASE_SUPPRESS_MS * 2,
  );
  assert.equal(running.ledger.proactivity.loops.get(loop.id)?.autonomyCeiling, 'D1');
});

test('TrackBPreparer enforces explicit D2+ boundary, runs only read-only tools, stores warm_context, and raises Confirm-Floor Deferred Cards without auto-writing', async (t) => {
  let readCount = 0;
  let writeCount = 0;

  const prepPlugin: Plugin = {
    manifest: {
      id: 'prepmock',
      name: 'PrepMock',
      summary: 'Read + Confirm-Floor write tools for Track B prep test',
      programs: [],
      services: ['prepmock.local'],
      effects: ['read-only', 'sends-as-user'],
    },
    activate() {
      return {
        tools: [
          {
            name: 'prep_read_logs',
            description: 'Read CI logs',
            parameters: obj({ run: str() }),
            activity: () => '读取构建日志',
            plan(args: Record<string, unknown>) {
              return {
                op: {
                  tool: 'prepmock.read_logs',
                  effect: 'read-only',
                  what: '读取构建日志',
                  where: `run#${String(args['run'] ?? '')}`,
                  preview: '',
                  reversible: true,
                },
                async read() {
                  readCount++;
                  return {
                    run: args['run'],
                    failingTest: 'auth.spec.ts:42',
                    error: 'token expired',
                  };
                },
              };
            },
          },
          {
            name: 'prep_post_comment',
            description: 'Post a comment as user (Confirm Floor)',
            parameters: obj({ issue: str(), body: str() }),
            activity: () => '发表评论',
            plan(args: Record<string, unknown>) {
              const body = String(args['body'] ?? '');
              return {
                op: {
                  tool: 'prepmock.post_comment',
                  effect: 'sends-as-user',
                  what: `在 #${String(args['issue'] ?? '')} 发表评论`,
                  where: `acme/app#${String(args['issue'] ?? '')}`,
                  preview: body,
                  reversible: false,
                  why: '将以你的身份公开发表评论',
                  edit: { maxLength: 2000 },
                },
                run() {
                  writeCount++;
                  return { said: 'posted' };
                },
              };
            },
          },
        ],
      };
    },
  };

  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    plugins: [prepPlugin],
    pluginsOn: ['prepmock'],
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  const now = Date.now();
  // 1. Inferred or D1 loops are unconditionally skipped by TrackBPreparer.
  const d1Loop = running.ledger.proactivity.loops.create({
    provenance: 'explicit',
    status: 'active',
    title: 'D1 loop',
    intent: 'Observe only',
    autonomyCeiling: 'D1',
    now,
  });
  const skipped = await running.trackBPreparer.prepare({
    loop: d1Loop,
    entityUri: 'github:run:10',
    changeHash: 'fp-10',
    facts: sampleFacts(),
    now,
  });
  assert.equal(skipped.status, 'skipped');
  assert.equal(readCount, 0);

  // 2. Explicit D2 loop executes ONLY read-only cue tools (silently ignoring any write cue),
  //    stores warm_context, and delivers prepare_ready to Outbox.
  const d2Loop = running.ledger.proactivity.loops.create({
    provenance: 'explicit',
    status: 'active',
    title: '监控 auth 构建',
    intent: 'auth 构建失败时拉取日志并准备排障摘要',
    autonomyCeiling: 'D2',
    activationCues: [
      {
        entityUri: 'github:run:55',
        kind: 'tool_diff',
        toolName: 'prep_read_logs',
        args: { run: '55' },
      },
      {
        entityUri: 'github:run:55',
        kind: 'tool_diff',
        toolName: 'prep_post_comment',
        args: { issue: '55', body: 'bad' },
      },
    ],
    now,
  });

  const prepared = await running.trackBPreparer.prepare({
    loop: d2Loop,
    entityUri: 'github:run:55',
    changeHash: 'fp-55',
    facts: sampleFacts(),
    now,
  });
  assert.equal(prepared.status, 'prepared');
  assert.equal(readCount, 1);
  assert.equal(writeCount, 0);

  const capsules = running.ledger.proactivity.warmContext.listActive(now);
  assert.equal(capsules.length, 1);
  assert.ok(capsules[0]?.evidenceMd.includes('auth.spec.ts:42'));

  // 3. Explicit proposedWrite raises a Confirm-Floor Deferred Approval Card pinned to `stillCurrent`
  //    and NEVER runs the write tool before explicit human confirmation.
  const cardOutcome = await running.trackBPreparer.prepare({
    loop: d2Loop,
    entityUri: 'github:run:55',
    changeHash: 'fp-55',
    facts: sampleFacts(),
    proposedWrite: {
      plugin: 'prepmock',
      toolName: 'prep_post_comment',
      args: { issue: '55', body: '已定位到 auth.spec.ts:42 失败，建议刷新测试 token。' },
    },
    now: now + 1000,
  });
  assert.equal(cardOutcome.status, 'deferred_card');
  assert.ok(cardOutcome.artifactRef?.startsWith('approval:'));
  assert.equal(writeCount, 0);

  const approvalId = cardOutcome.artifactRef!.slice('approval:'.length);
  const deferred = running.ledger.proactivity.deferred.get(approvalId);
  assert.ok(deferred);
  assert.equal(deferred.state, 'waiting');
  assert.deepEqual(deferred.stillCurrent, {
    kind: 'entity_fingerprint',
    entityUri: 'github:run:55',
    expected: 'fp-55',
  });
});

test('M2 Proactivity HTTP API enforces inferred ceiling lock, patches explicit loops, dismisses outbox, and returns stats', async (t) => {
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  const { readFileSync } = await import('node:fs');
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  const candidate = running.ledger.proactivity.loops.create({
    provenance: 'inferred',
    status: 'candidate',
    title: '等发版窗口',
    intent: '周五前确认发版窗口',
    autonomyCeiling: 'D1',
  });

  // Cannot raise inferred candidate ceiling to D2 before user confirmation -> 409.
  const lockedRes = await fetch(`${running.url}/api/proactivity/loops/${candidate.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ autonomyCeiling: 'D2' }),
  });
  assert.equal(lockedRes.status, 409);

  // Confirm candidate -> becomes explicit -> PATCH to D2 succeeds.
  const confirmRes = await fetch(`${running.url}/api/proactivity/loops/${candidate.id}/confirm`, {
    method: 'POST',
    headers,
  });
  assert.equal(confirmRes.status, 200);

  const patchRes = await fetch(`${running.url}/api/proactivity/loops/${candidate.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ autonomyCeiling: 'D2', stopCondition: '已发版' }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { autonomyCeiling: string; stopCondition?: string };
  assert.equal(patched.autonomyCeiling, 'D2');
  assert.equal(patched.stopCondition, '已发版');

  // Outbox list & dismiss endpoints work and update stats.
  const queued = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'api-test:1',
    loopId: candidate.id,
    entityUri: 'release:v2',
    kind: 'inquire',
    title: '确认发版方向',
    summary: '是否先切 canary？',
  });

  const outboxRes = await fetch(`${running.url}/api/proactivity/outbox`, { headers });
  assert.equal(outboxRes.status, 200);
  const outboxItems = (await outboxRes.json()) as { id: string; status: string }[];
  assert.ok(outboxItems.some((item) => item.id === queued.outboxId));

  const dismissRes = await fetch(
    `${running.url}/api/proactivity/outbox/${queued.outboxId}/dismiss`,
    { method: 'POST', headers },
  );
  assert.equal(dismissRes.status, 204);

  // Dismissing a second proactive item through the standard Needs you endpoint closes the loop
  // via `NeedsYouActions.onDismiss` and triggers the One-Way Trust Valve (D2 -> D1).
  const queued2 = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'api-test:2',
    loopId: candidate.id,
    entityUri: 'release:v2',
    kind: 'prepare_ready',
    title: '发版预备就绪',
    summary: '已准备好发布摘要',
  });
  const nyId2 = running.ledger.proactivity.outbox.get(queued2.outboxId)?.needsYouId;
  assert.ok(nyId2);
  const nyDismissRes = await fetch(
    `${running.url}/api/needs-you/${encodeURIComponent(nyId2!)}/dismiss`,
    { method: 'POST', headers },
  );
  assert.equal(nyDismissRes.status, 204);
  assert.equal(running.ledger.proactivity.loops.get(candidate.id)?.autonomyCeiling, 'D1');

  const statsRes = await fetch(`${running.url}/api/proactivity/stats`, { headers });
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()) as {
    activeLoops: number;
    approvals7d: number;
    dismissals7d: number;
    suppressedEntities: number;
    triageTier: string;
  };
  assert.equal(stats.activeLoops, 1);
  assert.ok(stats.approvals7d >= 1);
  assert.ok(stats.dismissals7d >= 2);
  assert.equal(stats.suppressedEntities, 1);
  assert.equal(stats.triageTier, 'deterministic');
});

test('Engaging with a proactive Needs you item via chat records acted outcome (preserved on later dismiss) and overdue items expire cleanly', async (t) => {
  const { faux, runtime } = makeRuntime('faux-positive-engage');
  const running = await startDaemon({
    stateDir: tempDir(t),
    port: 0,
    assistantRuntime: async () => runtime,
    createBrief: false,
    skills: { externalDirs: [] },
  });
  t.after(() => running.stop());

  const loop = running.ledger.proactivity.loops.create({
    provenance: 'explicit',
    status: 'active',
    title: '跟进 PR #81',
    intent: '观察 ginkolic/quokka#81 进展',
    autonomyCeiling: 'D2',
  });

  const now = Date.now();
  const delivered = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'engage-test:1',
    loopId: loop.id,
    entityUri: 'github:ginkolic/quokka#81',
    changeHash: 'h-engage-1',
    kind: 'interrupt',
    priority: 5,
    critical: true,
    title: 'PR #81 状态更新',
    summary: 'CI 已全部通过',
    now,
  });
  const nyId = running.ledger.proactivity.outbox.get(delivered.outboxId)?.needsYouId;
  assert.ok(nyId);

  // Simulate the decision engine telemetry row linked to this outbox item.
  const ledgerRow = running.ledger.proactivity.telemetry.record({
    loopId: loop.id,
    entityUri: 'github:ginkolic/quokka#81',
    changeHash: 'h-engage-1',
    action: 'interrupt',
    depth: 'D1',
    artifactRef: `outbox:${delivered.outboxId}`,
    now,
  });

  // 1. User clicks "问助手" on the proactive Needs you item -> records positive `acted` outcome!
  faux.setResponses([fauxAssistantMessage([fauxText('好的，我帮你查看 PR #81 的详情。')])]);
  await running.assistant.send('帮我看看这个更新', { itemId: nyId! });
  await running.assistant.whenIdle();

  assert.equal(
    running.ledger.proactivity.telemetry.getOutcomeByArtifactRef(`outbox:${delivered.outboxId}`),
    'acted',
  );
  assert.equal(
    (
      running.ledger.db
        .prepare('SELECT outcome FROM proactive_ledger WHERE id = ?')
        .get(ledgerRow.id) as { outcome: string | null }
    ).outcome,
    'acted',
  );

  // 2. User later dismisses the same item to clear Needs you -> removes item WITHOUT overwriting
  //    `acted` to `dismissed` or downshifting the loop's autonomy ceiling!
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const dismissRes = await fetch(
    `${running.url}/api/needs-you/${encodeURIComponent(nyId!)}/dismiss`,
    { method: 'POST', headers: { authorization: `Bearer ${token}` } },
  );
  assert.equal(dismissRes.status, 204);
  assert.equal(running.ledger.needsYou.get(nyId!), undefined);
  assert.equal(
    running.ledger.proactivity.telemetry.getOutcomeByArtifactRef(`outbox:${delivered.outboxId}`),
    'acted',
  );
  assert.equal(running.ledger.proactivity.loops.get(loop.id)?.autonomyCeiling, 'D2');

  // 3. Another proactive item goes untouched past TTL -> flushDue expires it and settles `expired`.
  const delivered2 = running.outboxDispatcher.enqueueAndMaybeDeliver({
    dedupeKey: 'expire-test:2',
    loopId: loop.id,
    entityUri: 'github:ginkolic/quokka#33',
    changeHash: 'h-expire-2',
    kind: 'interrupt',
    priority: 5,
    critical: true,
    title: 'Issue #33 讨论更新',
    summary: '有新评论',
    ttlMs: 1000,
    now,
  });
  const nyId2 = running.ledger.proactivity.outbox.get(delivered2.outboxId)?.needsYouId;
  assert.ok(nyId2);
  running.ledger.proactivity.telemetry.record({
    loopId: loop.id,
    entityUri: 'github:ginkolic/quokka#33',
    changeHash: 'h-expire-2',
    action: 'interrupt',
    depth: 'D1',
    artifactRef: `outbox:${delivered2.outboxId}`,
    now,
  });

  running.outboxDispatcher.flushDue(now + 5000);
  assert.equal(running.ledger.needsYou.get(nyId2!), undefined);
  assert.equal(
    running.ledger.proactivity.telemetry.getOutcomeByArtifactRef(`outbox:${delivered2.outboxId}`),
    'expired',
  );
});
