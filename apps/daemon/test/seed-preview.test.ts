// Tests for the development-only Today redesign preview seed script (scripts/seed-preview.ts).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  assertSafePreviewDir,
  resolvePreviewStateDir,
  seedPreviewState,
} from '../scripts/seed-preview.ts';
import { ApprovalGate } from '../src/approvals/gate.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { defaultStateDir, statePaths } from '../src/platform/state.ts';

describe('seed-preview script', () => {
  test('refuses to write into the user real state directory or home directory', () => {
    const realDefault = defaultStateDir();
    assert.throws(() => assertSafePreviewDir(realDefault), /real Quokka state directory/i);
    assert.throws(
      () => assertSafePreviewDir(join(realDefault, 'nested-preview')),
      /real Quokka state directory/i,
    );
    assert.throws(() => assertSafePreviewDir(homedir()), /throwaway preview directory/i);
    assert.throws(
      () => resolvePreviewStateDir(undefined, { QUOKKA_PREVIEW_STATE_DIR: realDefault }),
      /real Quokka state directory/i,
    );
  });

  test('seeds valid demo state matching Today redesign §6.3 into a throwaway directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quokka-seed-preview-test-'));
    try {
      const now = Date.now();
      const summary = await seedPreviewState({ stateDir: dir, now });
      assert.equal(summary.stateDir, dir);
      assert.equal(summary.approvals.total, 2);
      assert.equal(summary.autoAuditCount, 14);

      const paths = statePaths(dir);
      assert.ok(existsSync(paths.ledger));
      assert.ok(existsSync(paths.apiToken));
      assert.ok(existsSync(paths.stopToken));

      // Verify seeded data through the ledger stores directly (without voiding waiting approvals).
      const ledger = Ledger.open(paths.ledger);
      try {
        const tasks = ledger.tasks.list();
        const ciTask = tasks.find((task) => task.title === '修复 #123 的 CI 失败');
        assert.ok(ciTask, 'expected CI fix task');
        assert.equal(ciTask.status, 'waiting');
        assert.equal(ciTask.pushState, 'pending');
        assert.equal(ledger.tasks.steps(ciTask.id).length, 4);

        const researchTask = tasks.find((task) => task.title === '调研三种本地向量数据库');
        assert.ok(researchTask, 'expected vector DB research task');
        assert.equal(researchTask.status, 'running');
        const researchSteps = ledger.tasks.steps(researchTask.id);
        assert.equal(researchSteps.length, 3);
        assert.equal(researchSteps[0]!.status, 'done');
        assert.equal(researchSteps[1]!.status, 'done');
        assert.equal(researchSteps[2]!.status, 'running');
        assert.ok(researchTask.research, 'expected structured TaskResearch on research task');
        assert.equal(researchTask.research.plan?.length, 5);
        assert.equal(researchTask.research.plan?.[0]?.text, '定下三个候选');
        assert.equal(researchTask.research.plan?.[2]?.status, 'current');
        assert.equal(researchTask.research.findings?.length, 2);
        assert.equal(researchTask.research.caveat, '还没测性能，最后的建议以报告为准。');
        assert.equal(researchTask.research.sources?.length, 3);
        assert.equal(researchTask.research.sources?.[2]?.ref, 'github.com/asg017/sqlite-vec');
        assert.equal(researchTask.research.sources?.[2]?.status, 'partial');

        // Verify waiting approval rows exist in Needs you and approval table.
        const needsYou = ledger.needsYou.list();
        assert.equal(needsYou.filter((item) => item.kind === 'approval').length, 2);
        assert.ok(
          needsYou.some((item) => item.title === '推送分支 fix-ci 到 origin'),
          'expected waiting push approval in Needs you',
        );
        assert.ok(
          needsYou.some((item) => item.title === '在 #118 发表评论'),
          'expected #118 comment approval in Needs you',
        );
        assert.ok(
          needsYou.some((item) => item.kind === 'event' && item.action === 'fix-ci'),
          'expected main CI failure event item',
        );
        assert.ok(
          needsYou.some((item) => item.kind === 'event' && item.why.includes('请求你评审')),
          'expected PR review request event item',
        );

        // Verify routines include all four required ones and 安全公告 failed.
        const routines = ledger.routines.list();
        const byTitle = new Map(routines.map((r) => [r.title, r]));
        assert.equal(byTitle.get('GitHub 趋势')?.lastStatus, 'done');
        assert.equal(byTitle.get('每日简报')?.lastStatus, 'done');
        assert.equal(byTitle.get('每日简报')?.confirmed, true);
        assert.equal(byTitle.get('依赖巡检')?.lastStatus, 'done');
        assert.equal(byTitle.get('安全公告')?.lastStatus, 'failed');

        // Verify 14 today auto-allowed audit entries all fall on today's local calendar day.
        const autoAudit = ledger.audit.list({ filter: 'auto' });
        assert.equal(autoAudit.length, 14);
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);
        for (const entry of autoAudit) {
          assert.equal(entry.decision, 'allowed');
          assert.notEqual(entry.decidedBy, 'user');
          assert.equal(entry.outcome, 'done');
          assert.ok(
            entry.at.getTime() >= startOfToday.getTime(),
            `audit entry ${entry.what} should be on today's local day`,
          );
        }

        // Verify ApprovalGate reads both waiting approvals before voiding.
        const waitingRows = ledger.db
          .prepare(
            "SELECT id, confirm_floor, edit_max, reply_to FROM approval WHERE state = 'waiting'",
          )
          .all() as {
          id: string;
          confirm_floor: number;
          edit_max: number | null;
          reply_to: string | null;
        }[];
        assert.equal(waitingRows.length, 2);
        const commentRow = waitingRows.find((r) => r.confirm_floor === 1 && r.edit_max === 10_000);
        const pushRow = waitingRows.find((r) => r.confirm_floor === 0);
        assert.ok(commentRow, 'expected #118 editable confirm-floor approval');
        assert.ok(pushRow, 'expected push approval');
        assert.equal(pushRow.reply_to, null, 'push approval should have no replyTo');
        assert.ok(commentRow.reply_to, '#118 comment approval should persist replyTo');
        const parsedReplyTo = JSON.parse(commentRow.reply_to) as {
          author?: string;
          text: string;
          url?: string;
        };
        assert.equal(parsedReplyTo.text, '升级到 v2.3 以后还会出现吗？');
        assert.equal(parsedReplyTo.author, undefined);

        // Verify ApprovalGate can open cleanly against the seeded ledger without schema errors.
        const gate = new ApprovalGate(ledger);
        assert.equal(gate.mode(), 'ask');
      } finally {
        ledger.close();
      }

      // Refuses to overwrite without reset: true, and succeeds with reset: true.
      await assert.rejects(() => seedPreviewState({ stateDir: dir }), /already contains a ledger/i);
      const reseeded = await seedPreviewState({ stateDir: dir, reset: true, now });
      assert.equal(reseeded.autoAuditCount, 14);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
