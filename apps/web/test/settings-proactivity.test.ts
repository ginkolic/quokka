// SSR & unit tests for Settings -> Memory proactivity controls (DESIGN 1.1, 2, 10, 12, 13, 14).
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type {
  OpenLoopView,
  ProactiveSpecConfig,
  ProactiveSpecOverview,
  ProactiveSpecVersionView,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';

type ProactivityModule = typeof import('../src/pages/settings-proactivity.tsx');

const BASE_SPEC: ProactiveSpecConfig = {
  interruptUtilityThreshold: 0.2,
  baseInterruptCost: 0.2,
  activeFocusPenalty: 0.28,
  focusWindowMs: 480_000,
  waitBaseMs: 300_000,
  maxConsecutiveWaits: 2,
  burstWaitThreshold: 3,
  maxDailyInterrupts: 5,
  maxDailyPreps: 3,
  maxDailyInquiries: 2,
  prepMinPAct: 0.45,
  inquireMinPAct: 0.35,
  digestMinPAct: 0.25,
  suppressBaseHours: 24,
};

function makeSpecVersion(
  version: number,
  status: ProactiveSpecVersionView['status'],
  overrides: Partial<ProactiveSpecVersionView> = {},
): ProactiveSpecVersionView {
  return {
    version,
    status,
    rationale: `默认策略说明 v${version}`,
    spec: BASE_SPEC,
    proposedBy: version === 1 ? 'default' : 'evolution',
    createdAt: '2026-12-01T08:00:00.000Z',
    ...overrides,
  };
}

function makeLoop(overrides: Partial<OpenLoopView> = {}): OpenLoopView {
  return {
    id: 'loop-1',
    provenance: 'explicit',
    status: 'active',
    title: '跟进 PR #420 CI 修复',
    intent: '检查测试流水线是否通过，失败时分析根因',
    autonomyCeiling: 'D2',
    updatedAt: '2026-12-02T03:00:00.000Z',
    ...overrides,
  };
}

const noop = async () => undefined;

describe('Settings -> Memory proactivity controls (DESIGN 1.1, 2, 10, 12, 13, 14)', () => {
  let mod: ProactivityModule;

  before(async () => {
    mod = await loadWebModule<ProactivityModule>('src/pages/settings-proactivity.tsx');
  });

  test('findRollbackTarget resolves parentVersion or latest non-candidate/non-rejected version', () => {
    const v1 = makeSpecVersion(1, 'archived');
    const v2 = makeSpecVersion(2, 'active', { parentVersion: 1 });
    const v3Cand = makeSpecVersion(3, 'candidate', { parentVersion: 2 });
    const overview: ProactiveSpecOverview = { active: v2, history: [v3Cand, v2, v1] };

    assert.equal(mod.findRollbackTarget(overview)?.version, 1);

    // Single v1 has no rollback target.
    const onlyV1: ProactiveSpecOverview = {
      active: makeSpecVersion(1, 'active'),
      history: [makeSpecVersion(1, 'active')],
    };
    assert.equal(mod.findRollbackTarget(onlyV1), undefined);
  });

  test('renders loading skeleton, error + retry state, and calm empty state', () => {
    const now = Date.parse('2026-12-02T12:00:00+08:00');
    const emptyData = {
      loops: [],
      warmContext: [],
      spec: undefined,
      evolutionRuns: [],
      stats: undefined,
    };

    const loadingHtml = renderToStaticMarkup(
      createElement(mod.ProactivityControlView, {
        data: emptyData,
        now,
        loading: true,
        onConfirmLoop: noop,
        onChangeLoopCeiling: noop,
        onArchiveLoop: noop,
        onRunEvolution: async () => {},
        onRollbackSpec: async () => {},
        onRemoveWarmContext: async () => {},
      }),
    );
    assert.match(loadingHtml, /aria-busy="true"/);

    const errorHtml = renderToStaticMarkup(
      createElement(mod.ProactivityControlView, {
        data: emptyData,
        now,
        error: t('settings.proactivity.loadError'),
        onRetry: () => {},
        onConfirmLoop: noop,
        onChangeLoopCeiling: noop,
        onArchiveLoop: noop,
        onRunEvolution: async () => {},
        onRollbackSpec: async () => {},
        onRemoveWarmContext: async () => {},
      }),
    );
    assert.ok(errorHtml.includes(t('settings.proactivity.loadError')));
    assert.ok(errorHtml.includes(t('settings.memory.retry')));

    const emptyHtml = renderToStaticMarkup(
      createElement(mod.ProactivityControlView, {
        data: emptyData,
        now,
        onConfirmLoop: noop,
        onChangeLoopCeiling: noop,
        onArchiveLoop: noop,
        onRunEvolution: async () => {},
        onRollbackSpec: async () => {},
        onRemoveWarmContext: async () => {},
      }),
    );
    assert.ok(emptyHtml.includes(t('settings.proactivity.loopsEmpty')));
    assert.ok(emptyHtml.includes(t('settings.proactivity.warmToggle')));
    // Warm context stays collapsed by default (DESIGN 2).
    assert.match(emptyHtml, /aria-expanded="false"[^>]*>.*后台预备缓存/);
  });

  test('renders candidate + active loops, v2 active spec with rollback and pending link, and zero jargon', () => {
    const now = Date.parse('2026-12-02T12:00:00+08:00');
    const v1 = makeSpecVersion(1, 'archived', { rationale: '默认保守主动策略（v1）' });
    const v2 = makeSpecVersion(2, 'active', {
      parentVersion: 1,
      rationale: '根据近期忽略反馈收紧打扰门槛',
      spec: { ...BASE_SPEC, maxDailyInterrupts: 4, focusWindowMs: 600_000 },
    });
    const v3Cand = makeSpecVersion(3, 'candidate', {
      parentVersion: 2,
      rationale: '适度提升高批准率主题响应灵敏度',
    });

    const html = renderToStaticMarkup(
      createElement(mod.ProactivityControlView, {
        data: {
          loops: [
            makeLoop({
              id: 'loop-cand',
              provenance: 'inferred',
              status: 'candidate',
              title: '周五前同步发布清单',
              autonomyCeiling: 'D1',
            }),
            makeLoop({
              id: 'loop-active',
              provenance: 'explicit',
              status: 'active',
              title: '盯紧 PR #420 CI 状态',
              autonomyCeiling: 'D2',
            }),
            makeLoop({
              id: 'loop-settled',
              provenance: 'explicit',
              status: 'settled',
              title: '已完成的数据库迁移检查',
              autonomyCeiling: 'D1',
            }),
          ],
          warmContext: [
            {
              id: 'wc-1',
              topicKey: 'github:pr:420',
              predictedNeed: 'PR #420 最新 CI 状态与冲突文件摘要',
              evidenceSummary: 'build green',
              sources: [],
              expiresAt: '2026-12-02T14:00:00.000Z',
              createdAt: '2026-12-02T11:30:00.000Z',
              hitCount: 1,
            },
          ],
          spec: { active: v2, history: [v3Cand, v2, v1] },
          evolutionRuns: [],
          stats: {
            activeLoops: 1,
            candidateLoops: 1,
            waitingDeferred: 0,
            warmCapsules: 1,
            queuedOutbox: 0,
            warmHits7d: 3,
            approvals7d: 4,
            dismissals7d: 1,
            suppressedEntities: 0,
            triageTier: 'local-slm',
            activeSpecVersion: 2,
          },
        },
        now,
        specNotice: '已自动采纳更克制的主动策略 v2',
        onConfirmLoop: noop,
        onChangeLoopCeiling: noop,
        onArchiveLoop: noop,
        onRunEvolution: async () => {},
        onRollbackSpec: async () => {},
        onRemoveWarmContext: async () => {},
      }),
    );

    // Loops & plain autonomy labels.
    assert.ok(html.includes('周五前同步发布清单'));
    assert.ok(html.includes(t('settings.proactivity.loop.status.candidate')));
    assert.ok(html.includes(t('settings.proactivity.loop.provenance.inferred')));
    assert.ok(html.includes('盯紧 PR #420 CI 状态'));
    assert.ok(html.includes(t('settings.proactivity.loop.ceilingSummary.d2')));
    // Settled loop is collapsed behind disclosure by default.
    assert.ok(html.includes(t('settings.proactivity.settledToggle')));
    assert.equal(html.includes('已完成的数据库迁移检查'), false);

    // Active spec card: version, rationale, focus/limit/hit-rate metadata, pending candidate link, rollback button, polite status region.
    assert.ok(html.includes('v2'));
    assert.ok(html.includes('根据近期忽略反馈收紧打扰门槛'));
    assert.ok(html.includes(t('settings.proactivity.specMeta.dailyLimit', { count: 4 })));
    assert.ok(html.includes(t('settings.proactivity.specMeta.focusWindow', { minutes: 10 })));
    assert.ok(html.includes(t('settings.proactivity.specMeta.hitRate', { percent: 80 })));
    assert.ok(html.includes(t('settings.proactivity.specPendingLink')));
    assert.ok(html.includes(t('settings.proactivity.specRun')));
    assert.ok(html.includes(t('settings.proactivity.specRollback')));
    assert.match(html, /role="status"[^>]*>已自动采纳更克制的主动策略 v2</);

    // Warm context items stay collapsed until expanded (DESIGN 2).
    assert.equal(html.includes('PR #420 最新 CI 状态与冲突文件摘要'), false);

    // Zero internal jargon in user-facing output (DESIGN 1.6, 12).
    for (const jargon of ['POMDP', 'CaMeL', 'Open Loop', 'Warm Context', 'TypedProactiveSpec']) {
      assert.equal(html.includes(jargon), false, `UI must not leak internal jargon: ${jargon}`);
    }
  });
});
