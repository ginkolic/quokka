import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { t } from '@quokka/strings';
import { APPROVAL_REASON_CODES, type AuditEntry, type AuditPage } from '@quokka/protocol';
import {
  approvalModeText,
  approvalReasonText,
  auditEntryStableKey,
  dayKey,
  fetchTaskAutoAllowedCounts,
  fetchTodayAutoAllowedSummary,
  findTaskStartupAudit,
  formatAuditReasonMeta,
  isApprovalReasonCode,
  isAutoAllowedByRule,
  isCountedAutoAllowedEntry,
  localDayStartIso,
  proposalOutcomeText,
  summarizeTodayAutoAllowed,
  taskAutoAllowedText,
  todayAutoAllowedBody,
  type AuditQuery,
} from '../src/index.ts';

function makeEntry(overrides: Partial<AuditEntry> & { id: number }): AuditEntry {
  return {
    at: '2026-12-03T10:00:00.000Z',
    actor: 'worker:codex',
    tool: 'codex.file_change',
    effect: 'local-write',
    what: '修改 src/app.ts',
    target: 'src/app.ts',
    decision: 'allowed',
    decidedBy: 'mode',
    allowReason: 'workspace',
    outcome: 'done',
    ...overrides,
  };
}

describe('today auto-allowed audit summary (shared by web and mobile)', () => {
  test('counts only rule/mode/grant/approval-model write & external actions and excludes read-only and user/denied entries', () => {
    const now = new Date(2026, 11, 3, 14, 30, 0).getTime();
    const todayIso = (hour: number, minute = 0) =>
      new Date(2026, 11, 3, hour, minute, 0).toISOString();

    const entries: AuditEntry[] = [
      // Counted: workspace local-write by mode
      makeEntry({
        id: 1,
        at: todayIso(9, 10),
        effect: 'local-write',
        decision: 'allowed',
        decidedBy: 'mode',
      }),
      // Counted: external-write by approval-model
      makeEntry({
        id: 2,
        at: todayIso(10, 0),
        effect: 'external-write',
        decision: 'allowed',
        decidedBy: 'approval-model',
        allowReason: 'approval-model',
      }),
      // Counted: local-write by grant
      makeEntry({
        id: 3,
        at: todayIso(11, 15),
        effect: 'local-write',
        decision: 'allowed',
        decidedBy: 'grant',
        allowReason: 'grant',
      }),
      // Excluded from step count, tracked in readOnlyCount: read-only file read / search / git status / watchdog
      makeEntry({
        id: 4,
        at: todayIso(9, 5),
        tool: 'pi.read',
        effect: 'read-only',
        what: '读取 README.md',
        decision: 'allowed',
        decidedBy: 'mode',
      }),
      makeEntry({
        id: 5,
        at: todayIso(9, 6),
        tool: 'codex.command',
        effect: 'read-only',
        what: '运行 git status',
        decision: 'allowed',
        decidedBy: 'mode',
      }),
      makeEntry({
        id: 6,
        at: todayIso(9, 7),
        actor: 'watchdog',
        tool: 'watchdog.stalled',
        effect: 'read-only',
        what: '任务超时提醒',
        decision: 'allowed',
        decidedBy: 'mode',
      }),
      // Excluded: user direct press
      makeEntry({
        id: 7,
        at: todayIso(12, 0),
        actor: 'user',
        effect: 'local-write',
        decision: 'allowed',
        decidedBy: 'user',
      }),
      // Excluded: explicit approval, denial, expiration
      makeEntry({
        id: 8,
        at: todayIso(12, 10),
        effect: 'external-write',
        decision: 'approved',
        decidedBy: 'user',
      }),
      makeEntry({
        id: 9,
        at: todayIso(12, 15),
        effect: 'external-write',
        decision: 'denied',
        decidedBy: 'rule',
      }),
      makeEntry({
        id: 10,
        at: todayIso(12, 20),
        effect: 'external-write',
        decision: 'expired',
        decidedBy: 'timeout',
      }),
    ];

    const summary = summarizeTodayAutoAllowed(entries, now);
    assert.equal(summary.count, 3);
    assert.deepEqual(
      summary.entries.map((e) => e.id),
      [3, 2, 1],
    );
    assert.equal(summary.readOnlyCount, 3);
    assert.deepEqual(
      summary.readOnlyEntries.map((e) => e.id),
      [6, 5, 4],
    );
    assert.equal(isAutoAllowedByRule(entries[0]!), true);
    assert.equal(isAutoAllowedByRule(entries[6]!), false);
    assert.equal(isCountedAutoAllowedEntry(entries[3]!), false);
  });

  test('deduplicates by stable key across repeated ids and fallback composite keys', () => {
    const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
    const at = new Date(2026, 11, 3, 14, 0, 0).toISOString();

    const a = makeEntry({ id: 42, at, what: '写入 a.ts' });
    const aDup = makeEntry({ id: 42, at, what: '写入 a.ts' });
    const noId1 = makeEntry({ id: 0, at, what: '运行测试', target: 'workspace' });
    const noId2 = makeEntry({ id: 0, at, what: '运行测试', target: 'workspace' });
    const distinct = makeEntry({ id: 43, at, what: '写入 a.ts' });

    assert.equal(auditEntryStableKey(a), 'id:42');
    assert.equal(auditEntryStableKey(noId1), auditEntryStableKey(noId2));

    const summary = summarizeTodayAutoAllowed([a, aDup, noId1, noId2, distinct], now);
    assert.equal(summary.count, 3);
    assert.deepEqual(
      summary.entries.map((e) => e.id),
      [43, 42, 0],
    );
  });

  test('slices calendar day strictly in the user local timezone around local midnight', () => {
    const now = new Date(2026, 11, 3, 0, 15, 0).getTime(); // 00:15 local time
    const justBeforeMidnight = new Date(2026, 11, 2, 23, 59, 59, 999).toISOString();
    const exactlyMidnight = new Date(2026, 11, 3, 0, 0, 0, 0).toISOString();
    const justAfterMidnight = new Date(2026, 11, 3, 0, 10, 0, 0).toISOString();
    const nextDay = new Date(2026, 11, 4, 0, 0, 1, 0).toISOString();

    assert.equal(localDayStartIso(now), exactlyMidnight);

    const summary = summarizeTodayAutoAllowed(
      [
        makeEntry({ id: 1, at: justBeforeMidnight }),
        makeEntry({ id: 2, at: exactlyMidnight }),
        makeEntry({ id: 3, at: justAfterMidnight }),
        makeEntry({ id: 4, at: nextDay }),
      ],
      now,
    );

    assert.equal(summary.dayKey, dayKey(new Date(now).toISOString()));
    assert.equal(summary.count, 2);
    assert.deepEqual(
      summary.entries.map((e) => e.id),
      [3, 2],
    );
  });

  test('returns count 0 when only read-only inspections happened today', () => {
    const now = new Date(2026, 11, 3, 16, 0, 0).getTime();
    const at = new Date(2026, 11, 3, 15, 0, 0).toISOString();
    const readOnlyOnly = Array.from({ length: 120 }, (_, i) =>
      makeEntry({
        id: i + 1,
        at,
        tool: 'pi.read',
        effect: 'read-only',
        what: `读取 file-${i}.ts`,
      }),
    );

    const summary = summarizeTodayAutoAllowed(readOnlyOnly, now);
    assert.equal(summary.count, 0);
    assert.equal(summary.entries.length, 0);
    assert.equal(summary.readOnlyCount, 120);
  });

  test('fetchTodayAutoAllowedSummary paginates past 100 without truncation and deduplicates overlapping page boundaries', async () => {
    const now = new Date(2026, 11, 3, 18, 0, 0).getTime();
    const expectedSince = localDayStartIso(now);

    // 235 write entries + 120 read-only entries = 355 total auto-allowed rows across 3 pages.
    const allRows: AuditEntry[] = [];
    for (let id = 355; id >= 1; id--) {
      const isReadOnly = id <= 120;
      allRows.push(
        makeEntry({
          id,
          at: new Date(2026, 11, 3, 9, 0, 0, id).toISOString(),
          effect: isReadOnly ? 'read-only' : 'local-write',
          tool: isReadOnly ? 'pi.grep' : 'pi.edit',
          what: isReadOnly ? `搜索 #${id}` : `修改 #${id}`,
        }),
      );
    }

    const queries: AuditQuery[] = [];
    const fetchPage = async (
      query: AuditQuery,
    ): Promise<{ ok: true; value: AuditPage } | { ok: false; status: number }> => {
      queries.push(query);
      const limit = query.limit ?? 200;
      // Simulate an overlapping boundary row when before is set to verify deduplication.
      const filtered =
        query.before === undefined ? allRows : allRows.filter((row) => row.id <= query.before!);
      const slice = filtered.slice(0, limit);
      const last = slice.at(-1);
      const hasMore = last !== undefined && allRows.some((row) => row.id < last.id);
      return {
        ok: true,
        value: {
          entries: slice,
          total: allRows.length,
          ...(hasMore ? { nextBefore: last.id } : {}),
        },
      };
    };

    const res = await fetchTodayAutoAllowedSummary(fetchPage, now, { pageSize: 150 });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(queries.length, 3);
    assert.equal(queries[0]?.filter, 'auto');
    assert.equal(queries[0]?.since, expectedSince);
    assert.equal(queries[0]?.limit, 150);
    assert.equal(res.value.count, 235);
    assert.equal(res.value.readOnlyCount, 120);
  });

  test('fetchTodayAutoAllowedSummary propagates first-page error', async () => {
    const res = await fetchTodayAutoAllowedSummary(
      async () => ({ ok: false, status: 503, message: 'offline' }),
      Date.now(),
    );
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.status, 503);
  });
});

describe('approval reason helpers and task startup audit selection (#183)', () => {
  test('maps every ApprovalReasonCode to localized strings and safely degrades unknown/missing codes', () => {
    for (const code of APPROVAL_REASON_CODES) {
      assert.equal(isApprovalReasonCode(code), true);
      const mapped = approvalReasonText(code);
      assert.ok(mapped && mapped.short.length > 0 && mapped.detail.length > 0, code);
    }
    assert.equal(isApprovalReasonCode('unknown_future_code'), false);
    assert.equal(approvalReasonText(undefined), undefined);
    assert.equal(approvalReasonText('unknown_future_code'), undefined);
    assert.equal(approvalModeText('auto'), '自动');
    assert.equal(approvalModeText(undefined), undefined);
    assert.equal(proposalOutcomeText('auto_started'), '自动开始');
    assert.equal(proposalOutcomeText(undefined), undefined);
  });

  test('formatAuditReasonMeta formats mode/reason/outcome and omits metadata for legacy rows', () => {
    const legacy = makeEntry({ id: 100 });
    assert.equal(formatAuditReasonMeta(legacy), undefined);

    const proposed = makeEntry({
      id: 101,
      decision: 'proposed',
      decidedBy: 'gate',
      reasonCode: 'auto_high_risk',
      approvalMode: 'auto',
      proposalOutcome: 'approved',
    });
    const meta = formatAuditReasonMeta(proposed);
    assert.ok(meta?.includes('自动'));
    assert.ok(meta?.includes('高风险'));
    assert.ok(meta?.includes('用户批准'));
  });

  test('findTaskStartupAudit prefers settled start_task entry and returns undefined for legacy tasks', () => {
    const legacyEntries = [makeEntry({ id: 1, tool: 'codex.file_change' })];
    assert.equal(findTaskStartupAudit(legacyEntries), undefined);

    const proposed = makeEntry({
      id: 10,
      tool: 'assistant.start_task',
      decision: 'proposed',
      decidedBy: 'gate',
      reasonCode: 'concurrent_repo_task',
      approvalMode: 'auto',
      proposalOutcome: 'approved',
    });
    const approved = makeEntry({
      id: 11,
      tool: 'assistant.start_task',
      decision: 'approved',
      decidedBy: 'user',
      reasonCode: 'concurrent_repo_task',
      approvalMode: 'auto',
      proposalOutcome: 'approved',
    });
    assert.equal(findTaskStartupAudit([proposed, approved])?.id, 11);
    assert.equal(findTaskStartupAudit([proposed])?.id, 10);
  });
});

describe('record-based auto-allowed summaries (#203, #196)', () => {
  test('today splits outside steps from workspace changes and words both from the records', () => {
    const now = Date.parse('2026-12-03T12:00:00.000Z');
    const summary = summarizeTodayAutoAllowed(
      [
        makeEntry({ id: 1 }),
        makeEntry({ id: 2 }),
        makeEntry({ id: 3, tool: 'git.push', effect: 'external-write', what: '推送分支' }),
      ],
      now,
    );
    assert.equal(summary.count, 3);
    assert.deepEqual(
      summary.outsideEntries.map((e) => e.id),
      [3],
    );
    assert.equal(summary.workspaceEntries.length, 2);
    assert.equal(
      todayAutoAllowedBody(summary),
      t('settings.audit.todayBodyOutside', { outside: 1 }),
    );
    assert.equal(
      todayAutoAllowedBody({ outsideEntries: [] }),
      t('settings.audit.todayBodyWorkspace'),
    );
  });

  test('a task is counted from the daemon totals, not from one page', async () => {
    const queries: AuditQuery[] = [];
    const res = await fetchTaskAutoAllowedCounts(async (q) => {
      queries.push(q);
      return {
        ok: true,
        value: {
          entries: [makeEntry({ id: 9 })],
          total: 300,
          effects: { readOnly: 12, workspace: 287, outside: 1 },
        } satisfies AuditPage,
      };
    }, 'task-1');
    assert.deepEqual(queries, [{ filter: 'auto', taskId: 'task-1', limit: 1 }]);
    assert.ok(res.ok);
    assert.deepEqual(res.value, { count: 288, outside: 1 });
    assert.equal(
      taskAutoAllowedText(res.value),
      t('task.p4.auditAllowedSummaryOutside', { count: 288, outside: 1 }),
    );
    assert.equal(
      taskAutoAllowedText({ count: 4, outside: 0 }),
      t('task.p4.auditAllowedSummary', { count: 4 }),
    );
  });
});
