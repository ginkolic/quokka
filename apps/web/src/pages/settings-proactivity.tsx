// Settings -> Memory proactivity controls (DESIGN 1.1, 1.4, 2, 5, 6, 7, 8, 9, 10, 12, 13, 14):
// manage prospective open loops (confirm inferred candidates, adjust explicit autonomy ceilings,
// archive), inspect the active Typed Proactive Spec with one-click rollback and manual evaluation,
// and inspect or clear invisible idle warm-context capsules behind a quiet disclosure.
import {
  archiveProactivityLoop,
  confirmProactivityLoop,
  proactivityEvolutionRuns,
  proactivityLoops,
  proactivitySpec,
  proactivityStats,
  proactivityWarmContext,
  removeProactivityWarmContext,
  rollbackProactivitySpec,
  runProactivityEvolution,
  updateProactivityLoop,
} from '@quokka/client-core';
import type {
  OpenLoopView,
  ProactiveEvolutionRunView,
  ProactiveSpecOverview,
  ProactiveSpecVersionView,
  ProactivityStats,
  WarmContextItem,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  Archive,
  ArrowCounterClockwise,
  ArrowsClockwise,
  CaretDown,
  Check,
  CheckCircle,
  Clock,
  PauseCircle,
  Trash,
  XCircle,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  cardClass,
  CollapsibleText,
  ConfirmDialog,
  MetaLine,
  noteClass,
  SegmentedControl,
  type SegmentedOption,
} from '../components/ui.tsx';
import { onLinkClick, PATHS } from '../lib/router.ts';
import { dayAndTime } from '../lib/time.ts';

export type AutonomyDepth = OpenLoopView['autonomyCeiling'];

type ApiResult = { ok: true } | { ok: false; status: number; message?: string };
const errorOf = (res: ApiResult) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('settings.failed'));

const CEILING_SUMMARY_KEYS = {
  D0: 'settings.proactivity.loop.ceilingSummary.d0',
  D1: 'settings.proactivity.loop.ceilingSummary.d1',
  D2: 'settings.proactivity.loop.ceilingSummary.d2',
  D3: 'settings.proactivity.loop.ceilingSummary.d3',
} as const satisfies Record<AutonomyDepth, string>;

const LOOP_STATUS_KEYS = {
  candidate: 'settings.proactivity.loop.status.candidate',
  active: 'settings.proactivity.loop.status.active',
  waiting_deferred: 'settings.proactivity.loop.status.waitingDeferred',
  dormant: 'settings.proactivity.loop.status.dormant',
  settled: 'settings.proactivity.loop.status.settled',
  archived: 'settings.memory.status.archived',
} as const satisfies Record<OpenLoopView['status'], string>;

const SPEC_STATUS_KEYS = {
  active: 'settings.proactivity.specStatus.active',
  candidate: 'settings.proactivity.specStatus.candidate',
  archived: 'settings.proactivity.specStatus.superseded',
  rolled_back: 'settings.proactivity.specStatus.rolledBack',
  rejected: 'settings.proactivity.specStatus.rejected',
} as const satisfies Record<ProactiveSpecVersionView['status'], string>;

const EVOLUTION_OUTCOME_KEYS = {
  adopted: 'settings.proactivity.evolutionOutcome.adopted',
  awaiting_approval: 'settings.proactivity.evolutionOutcome.awaitingApproval',
  skipped_insufficient_data: 'settings.proactivity.evolutionOutcome.skippedInsufficientData',
  skipped_no_improvement: 'settings.proactivity.evolutionOutcome.skippedNoImprovement',
  rejected_regression: 'settings.proactivity.evolutionOutcome.rejectedRegression',
  rejected_safety: 'settings.proactivity.evolutionOutcome.rejectedSafety',
  error: 'settings.memory.runStatus.failed',
} as const satisfies Record<ProactiveEvolutionRunView['outcome'], string>;

function ceilingOptions(): readonly SegmentedOption<AutonomyDepth>[] {
  return [
    { value: 'D0', label: t('settings.proactivity.loop.ceiling.d0') },
    { value: 'D1', label: t('settings.proactivity.loop.ceiling.d1') },
    { value: 'D2', label: t('settings.proactivity.loop.ceiling.d2') },
    { value: 'D3', label: t('settings.proactivity.loop.ceiling.d3') },
  ];
}

export function findRollbackTarget(
  spec: ProactiveSpecOverview | undefined,
): ProactiveSpecVersionView | undefined {
  if (!spec) return undefined;
  const activeVersion = spec.active.version;
  if (spec.active.parentVersion !== undefined) {
    const parent = spec.history.find(
      (item) =>
        item.version === spec.active.parentVersion &&
        item.status !== 'candidate' &&
        item.status !== 'rejected',
    );
    if (parent) return parent;
  }
  return spec.history.find(
    (item) =>
      item.version !== activeVersion &&
      item.version < activeVersion &&
      item.status !== 'candidate' &&
      item.status !== 'rejected',
  );
}

export interface ProactivitySnapshot {
  loops: OpenLoopView[];
  warmContext: WarmContextItem[];
  spec: ProactiveSpecOverview | undefined;
  evolutionRuns: ProactiveEvolutionRunView[];
  stats: ProactivityStats | undefined;
}

function OpenLoopRow({
  loop,
  now,
  onConfirm,
  onChangeCeiling,
  onArchive,
}: {
  loop: OpenLoopView;
  now: number;
  onConfirm: (id: string) => Promise<string | undefined>;
  onChangeCeiling: (id: string, ceiling: AutonomyDepth) => Promise<string | undefined>;
  onArchive: (id: string) => Promise<string | undefined>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<'confirm' | 'ceiling' | 'archive' | undefined>();
  const [error, setError] = useState<string | undefined>();
  const ceilingHeadingId = useId();

  const isCandidate = loop.status === 'candidate';
  const isWaiting = loop.status === 'waiting_deferred';
  const isDormant = loop.status === 'dormant';
  const isSettled = loop.status === 'settled';
  const canAdjustCeiling = loop.provenance === 'explicit' && !isSettled;

  const handleConfirm = async () => {
    setBusy('confirm');
    setError(undefined);
    const err = await onConfirm(loop.id);
    setBusy(undefined);
    if (err) setError(err);
  };

  const handleCeiling = async (next: AutonomyDepth) => {
    setBusy('ceiling');
    setError(undefined);
    const err = await onChangeCeiling(loop.id, next);
    setBusy(undefined);
    if (err) setError(err);
  };

  const handleArchive = async () => {
    setBusy('archive');
    setError(undefined);
    const err = await onArchive(loop.id);
    setBusy(undefined);
    if (err) setError(err);
  };

  return (
    <li className="flex flex-col">
      <div className="flex items-start gap-2 px-4 py-3">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={t(
            expanded
              ? 'settings.proactivity.loop.collapseLabel'
              : 'settings.proactivity.loop.expandLabel',
            { title: loop.title },
          )}
          onClick={() => setExpanded((open) => !open)}
          className="flex min-h-11 min-w-0 flex-1 items-start justify-between gap-3 rounded-row text-left transition-colors"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            {(isCandidate || isWaiting || isDormant || isSettled) && (
              <span className="flex flex-wrap items-center gap-2">
                {(isCandidate || isWaiting) && (
                  <span className="inline-flex items-center gap-1 rounded-mark bg-status-needs-you-soft px-2 py-0.5 text-caption font-medium text-status-needs-you">
                    <Clock aria-hidden size={16} />
                    {t(LOOP_STATUS_KEYS[loop.status])}
                  </span>
                )}
                {isDormant && (
                  <span className="inline-flex items-center gap-1 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
                    <PauseCircle aria-hidden size={16} />
                    {t(LOOP_STATUS_KEYS.dormant)}
                  </span>
                )}
                {isSettled && (
                  <span className="inline-flex items-center gap-1 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
                    <CheckCircle aria-hidden size={16} />
                    {t(LOOP_STATUS_KEYS.settled)}
                  </span>
                )}
              </span>
            )}
            <span className="text-body font-medium break-words text-text-primary">
              {loop.title}
            </span>
            <MetaLine
              items={[
                t(CEILING_SUMMARY_KEYS[loop.autonomyCeiling]),
                t(
                  loop.provenance === 'inferred'
                    ? 'settings.proactivity.loop.provenance.inferred'
                    : 'settings.proactivity.loop.provenance.explicit',
                ),
                loop.expiresAt
                  ? t('settings.proactivity.loop.expiresAt', {
                      when: dayAndTime(loop.expiresAt, now),
                    })
                  : t('settings.memory.updatedAt', { when: dayAndTime(loop.updatedAt, now) }),
              ]}
            />
          </span>
          <CaretDown
            aria-hidden
            size={16}
            className={
              'mt-1 shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
              (expanded ? 'rotate-180' : '')
            }
          />
        </button>
      </div>

      {expanded && (
        <div className="flex flex-col gap-4 border-t border-line bg-surface-page px-4 py-4">
          <p className="whitespace-pre-wrap text-secondary [overflow-wrap:anywhere] text-text-primary">
            {loop.intent}
          </p>

          {loop.stopCondition && (
            <p className="text-caption text-text-secondary">
              {t('settings.proactivity.loop.stopCondition', { condition: loop.stopCondition })}
            </p>
          )}

          {isCandidate && (
            <p className={noteClass}>{t('settings.proactivity.loop.candidateHint')}</p>
          )}

          {canAdjustCeiling && (
            <div className="flex flex-col gap-2">
              <span id={ceilingHeadingId} className="text-caption font-medium text-text-secondary">
                {t('settings.proactivity.loop.ceilingLabel')}
              </span>
              <SegmentedControl
                aria-labelledby={ceilingHeadingId}
                options={ceilingOptions()}
                value={loop.autonomyCeiling}
                disabled={busy !== undefined}
                onChange={(next) => void handleCeiling(next)}
              />
            </div>
          )}

          <Alert message={error} />

          {!isSettled && (
            <div className="flex flex-wrap items-center gap-2">
              {isCandidate && (
                <Button
                  variant="secondary"
                  loading={busy === 'confirm'}
                  loadingLabel={t('settings.proactivity.loop.confirming')}
                  disabled={busy !== undefined}
                  onClick={() => void handleConfirm()}
                >
                  <Check aria-hidden size={16} />
                  {t('settings.proactivity.loop.confirm')}
                </Button>
              )}
              <Button
                variant="ghost"
                loading={busy === 'archive'}
                loadingLabel={t('settings.proactivity.loop.archiving')}
                disabled={busy !== undefined}
                onClick={() => void handleArchive()}
              >
                <Archive aria-hidden size={16} />
                {t('settings.proactivity.loop.archive')}
              </Button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function EvolutionRunRow({ run, now }: { run: ProactiveEvolutionRunView; now: number }) {
  const isAdopted = run.outcome === 'adopted';
  const isWaiting = run.outcome === 'awaiting_approval';
  const isRejected = run.outcome === 'rejected_regression' || run.outcome === 'rejected_safety';
  const Icon = isAdopted ? CheckCircle : isRejected ? XCircle : Clock;
  const tone = isAdopted
    ? 'text-status-done'
    : isWaiting
      ? 'text-status-needs-you'
      : isRejected
        ? 'text-status-failed'
        : 'text-text-muted';
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <Icon aria-hidden size={16} className={`mt-1 shrink-0 ${tone}`} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <CollapsibleText
          text={run.summary}
          maxChars={180}
          maxLines={3}
          clampClass="line-clamp-3"
          textClassName="text-secondary text-text-primary"
        />
        <MetaLine
          items={[t(EVOLUTION_OUTCOME_KEYS[run.outcome]), dayAndTime(run.createdAt, now)]}
        />
      </div>
    </li>
  );
}

export interface ProactivityControlViewProps {
  data: ProactivitySnapshot;
  now: number;
  loading?: boolean | undefined;
  error?: string | undefined;
  evaluating?: boolean | undefined;
  rollingBack?: boolean | undefined;
  specNotice?: string | undefined;
  clearingWarmId?: string | undefined;
  onRetry?: (() => void) | undefined;
  onConfirmLoop: (id: string) => Promise<string | undefined>;
  onChangeLoopCeiling: (id: string, ceiling: AutonomyDepth) => Promise<string | undefined>;
  onArchiveLoop: (id: string) => Promise<string | undefined>;
  onRunEvolution: () => Promise<void>;
  onRollbackSpec: (version?: number) => Promise<void>;
  onRemoveWarmContext: (id: string) => Promise<void>;
}

/**
 * Pure presentation layer for the Settings -> Memory proactivity control plane so SSR tests and
 * live interactive sessions share one exact DOM structure.
 */
export function ProactivityControlView({
  data,
  now,
  loading = false,
  error,
  evaluating = false,
  rollingBack = false,
  specNotice,
  clearingWarmId,
  onRetry,
  onConfirmLoop,
  onChangeLoopCeiling,
  onArchiveLoop,
  onRunEvolution,
  onRollbackSpec,
  onRemoveWarmContext,
}: ProactivityControlViewProps) {
  const [showSettled, setShowSettled] = useState(false);
  const [showSpecHistory, setShowSpecHistory] = useState(false);
  const [showWarmCache, setShowWarmCache] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<ProactiveSpecVersionView | undefined>();
  const loopsHeadingId = useId();
  const specHeadingId = useId();

  if (loading && !data.spec && data.loops.length === 0) {
    return (
      <div aria-busy className={`${cardClass} overflow-hidden`}>
        <SkeletonRows count={2} />
      </div>
    );
  }

  const openLoops = data.loops.filter((l) => l.status !== 'settled');
  const settledLoops = data.loops.filter((l) => l.status === 'settled');
  const activeSpec = data.spec?.active;
  const defaultRollback = findRollbackTarget(data.spec);
  const pendingCandidate = data.spec?.history.find((item) => item.status === 'candidate');
  const focusMinutes = activeSpec
    ? Math.max(1, Math.round(activeSpec.spec.focusWindowMs / 60_000))
    : undefined;
  const stats = data.stats;
  const totalFeedback7d = stats ? stats.approvals7d + stats.dismissals7d : 0;
  const hitRatePct =
    stats && totalFeedback7d > 0
      ? Math.round((stats.approvals7d / totalFeedback7d) * 100)
      : undefined;

  return (
    <div className="flex flex-col gap-6">
      {error && (
        <div className={`${cardClass} flex flex-col items-start gap-3 p-4`}>
          <Alert message={error} />
          {onRetry && (
            <Button variant="secondary" onClick={onRetry}>
              {t('settings.memory.retry')}
            </Button>
          )}
        </div>
      )}

      {/* 1. Open Loops (Prospective Memory & Active Follow-ups) */}
      <div aria-labelledby={loopsHeadingId} className="flex flex-col gap-2">
        <h3 id={loopsHeadingId} className="text-secondary font-semibold text-text-secondary">
          {t('settings.proactivity.loopsTitle')}
        </h3>
        {openLoops.length === 0 ? (
          <p className={`px-1 ${noteClass}`}>{t('settings.proactivity.loopsEmpty')}</p>
        ) : (
          <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
            {openLoops.map((loop) => (
              <OpenLoopRow
                key={loop.id}
                loop={loop}
                now={now}
                onConfirm={onConfirmLoop}
                onChangeCeiling={onChangeLoopCeiling}
                onArchive={onArchiveLoop}
              />
            ))}
          </ul>
        )}

        {settledLoops.length > 0 && (
          <div className="flex flex-col gap-2 pt-1">
            <button
              type="button"
              aria-expanded={showSettled}
              onClick={() => setShowSettled((open) => !open)}
              className="flex min-h-11 items-center gap-2 self-start rounded-row px-2 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <CaretDown
                aria-hidden
                size={16}
                className={
                  'transition-transform motion-reduce:transition-none ' +
                  (showSettled ? 'rotate-180' : '')
                }
              />
              <span>{t('settings.proactivity.settledToggle')}</span>
            </button>
            {showSettled && (
              <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
                {settledLoops.map((loop) => (
                  <OpenLoopRow
                    key={loop.id}
                    loop={loop}
                    now={now}
                    onConfirm={onConfirmLoop}
                    onChangeCeiling={onChangeLoopCeiling}
                    onArchive={onArchiveLoop}
                  />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* 2. Typed Proactive Spec & One-Click Rollback */}
      {activeSpec && (
        <div aria-labelledby={specHeadingId} className="flex flex-col gap-2">
          <h3 id={specHeadingId} className="text-secondary font-semibold text-text-secondary">
            {t('settings.proactivity.specTitle')}
          </h3>
          <div className={`${cardClass} flex flex-col gap-3 px-4 py-4 tablet:px-6`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-mark bg-surface-sunken px-2 py-0.5 font-mono text-caption font-medium text-text-primary">
                  {t('settings.proactivity.specVersion', { version: activeSpec.version })}
                </span>
                <span className="inline-flex items-center gap-1 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-secondary">
                  <CheckCircle aria-hidden size={16} className="text-status-done" />
                  {t('settings.proactivity.specStatus.active')}
                </span>
              </div>
              {pendingCandidate && (
                <a
                  href={PATHS.today}
                  onClick={onLinkClick(PATHS.today, 'settings')}
                  className="inline-flex min-h-11 items-center text-secondary font-medium text-accent hover:underline"
                >
                  {t('settings.proactivity.specPendingLink')}
                </a>
              )}
            </div>

            <p className="text-secondary text-text-primary">{activeSpec.rationale}</p>

            <MetaLine
              items={[
                t('settings.proactivity.specMeta.dailyLimit', {
                  count: activeSpec.spec.maxDailyInterrupts,
                }),
                focusMinutes !== undefined &&
                  t('settings.proactivity.specMeta.focusWindow', { minutes: focusMinutes }),
                hitRatePct !== undefined &&
                  t('settings.proactivity.specMeta.hitRate', { percent: hitRatePct }),
                totalFeedback7d > 0 &&
                  t('settings.proactivity.specMeta.surfaced', { count: totalFeedback7d }),
              ]}
            />

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                variant="secondary"
                loading={evaluating}
                loadingLabel={t('settings.proactivity.specRunning')}
                disabled={rollingBack}
                onClick={() => void onRunEvolution()}
              >
                <ArrowsClockwise aria-hidden size={16} />
                {t('settings.proactivity.specRun')}
              </Button>
              {defaultRollback && (
                <Button
                  variant="ghost"
                  loading={rollingBack}
                  loadingLabel={t('settings.proactivity.specRollingBack')}
                  disabled={evaluating}
                  onClick={() => setRollbackTarget(defaultRollback)}
                >
                  <ArrowCounterClockwise aria-hidden size={16} />
                  {t('settings.proactivity.specRollback')}
                </Button>
              )}
            </div>

            {specNotice && (
              <p
                role="status"
                className="min-w-0 text-secondary break-words [overflow-wrap:anywhere] text-text-secondary"
              >
                {specNotice}
              </p>
            )}

            <div className="border-t border-line pt-2">
              <button
                type="button"
                aria-expanded={showSpecHistory}
                onClick={() => setShowSpecHistory((open) => !open)}
                className="flex min-h-11 items-center gap-2 rounded-row px-1 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                <CaretDown
                  aria-hidden
                  size={16}
                  className={
                    'transition-transform motion-reduce:transition-none ' +
                    (showSpecHistory ? 'rotate-180' : '')
                  }
                />
                <span>{t('settings.proactivity.specHistoryToggle')}</span>
              </button>

              {showSpecHistory && (
                <div className="mt-3 flex flex-col gap-4">
                  <ul className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface-page">
                    {(data.spec?.history ?? []).slice(0, 8).map((item) => {
                      const canSwitch =
                        item.status !== 'active' &&
                        item.status !== 'candidate' &&
                        item.status !== 'rejected';
                      return (
                        <li
                          key={item.version}
                          className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-caption font-medium text-text-primary">
                                {t('settings.proactivity.specVersion', { version: item.version })}
                              </span>
                              <span className="rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-secondary">
                                {t(SPEC_STATUS_KEYS[item.status])}
                              </span>
                            </div>
                            <p className="text-secondary text-text-primary">{item.rationale}</p>
                            <MetaLine
                              items={[
                                item.replayScorecard &&
                                  t('settings.proactivity.specScoreLine', {
                                    episodes: item.replayScorecard.episodesEvaluated,
                                    utility: item.replayScorecard.netUtility,
                                  }),
                                dayAndTime(item.activatedAt ?? item.createdAt, now),
                              ]}
                            />
                          </div>
                          {canSwitch && (
                            <Button
                              variant="ghost"
                              disabled={rollingBack || evaluating}
                              onClick={() => setRollbackTarget(item)}
                            >
                              {t('settings.proactivity.specSwitchTo')}
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>

                  <div className="flex flex-col gap-2">
                    <h4 className="text-caption font-semibold text-text-secondary">
                      {t('settings.proactivity.evolutionTitle')}
                    </h4>
                    {data.evolutionRuns.length === 0 ? (
                      <p className={noteClass}>{t('settings.proactivity.evolutionEmpty')}</p>
                    ) : (
                      <ul className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface-page">
                        {data.evolutionRuns.slice(0, 6).map((run) => (
                          <EvolutionRunRow key={run.id} run={run} now={now} />
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <ConfirmDialog
            open={rollbackTarget !== undefined}
            onOpenChange={(open) => {
              if (!open) setRollbackTarget(undefined);
            }}
            title={t('settings.proactivity.specRollbackTitle')}
            body={
              rollbackTarget
                ? t('settings.proactivity.specRollbackBody', {
                    version: rollbackTarget.version,
                    rationale: rollbackTarget.rationale,
                  })
                : ''
            }
            confirmLabel={
              rollbackTarget
                ? t('settings.proactivity.specRollbackConfirm', {
                    version: rollbackTarget.version,
                  })
                : t('settings.proactivity.specRollback')
            }
            busyLabel={t('settings.proactivity.specRollingBack')}
            busy={rollingBack}
            onConfirm={() => {
              const targetVersion = rollbackTarget?.version;
              void onRollbackSpec(targetVersion).then(() => setRollbackTarget(undefined));
            }}
          />
        </div>
      )}

      {/* 3. Idle Read-Only Warm Context Cache (DESIGN 2: strictly hidden until inspected here) */}
      <div className="flex flex-col gap-2">
        <button
          type="button"
          aria-expanded={showWarmCache}
          onClick={() => setShowWarmCache((open) => !open)}
          className="flex min-h-11 items-center gap-2 self-start rounded-row px-2 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <CaretDown
            aria-hidden
            size={16}
            className={
              'transition-transform motion-reduce:transition-none ' +
              (showWarmCache ? 'rotate-180' : '')
            }
          />
          <span>{t('settings.proactivity.warmToggle')}</span>
        </button>

        {showWarmCache &&
          (data.warmContext.length === 0 ? (
            <p className={`px-2 ${noteClass}`}>{t('settings.proactivity.warmEmpty')}</p>
          ) : (
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
              {data.warmContext.map((item) => {
                const clearing = clearingWarmId === item.id;
                return (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="font-mono text-caption break-all text-text-muted">
                        {item.topicKey}
                      </span>
                      <span className="text-secondary break-words text-text-primary">
                        {item.predictedNeed}
                      </span>
                      <MetaLine
                        items={[
                          item.hitCount > 0 &&
                            t('settings.proactivity.warmHits', { count: item.hitCount }),
                          t('settings.proactivity.warmExpires', {
                            when: dayAndTime(item.expiresAt, now),
                          }),
                        ]}
                      />
                    </div>
                    <Button
                      variant="ghost"
                      aria-label={t('settings.proactivity.warmClearLabel', {
                        topic: item.topicKey,
                      })}
                      loading={clearing}
                      loadingLabel={t('settings.proactivity.warmClearing')}
                      disabled={clearingWarmId !== undefined}
                      onClick={() => void onRemoveWarmContext(item.id)}
                    >
                      <Trash aria-hidden size={16} />
                      {t('settings.proactivity.warmClear')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          ))}
      </div>
    </div>
  );
}

export function ProactivitySection({
  now,
  settings,
  refreshKey = 0,
}: {
  now: number;
  settings?: unknown;
  refreshKey?: number | undefined;
}) {
  const [data, setData] = useState<ProactivitySnapshot>({
    loops: [],
    warmContext: [],
    spec: undefined,
    evolutionRuns: [],
    stats: undefined,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [evaluating, setEvaluating] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [specNotice, setSpecNotice] = useState<string | undefined>();
  const [clearingWarmId, setClearingWarmId] = useState<string | undefined>();
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setError(undefined);
    const [loopsRes, warmRes, specRes, evoRes, statsRes] = await Promise.all([
      proactivityLoops(),
      proactivityWarmContext(),
      proactivitySpec(),
      proactivityEvolutionRuns(),
      proactivityStats(),
    ]);
    if (seq !== reqSeq.current) return;
    setLoading(false);

    const anyOk = loopsRes.ok || warmRes.ok || specRes.ok || evoRes.ok || statsRes.ok;
    if (!anyOk) {
      setError(errorOf(specRes) ?? t('settings.proactivity.loadError'));
      return;
    }

    setData((prev) => ({
      loops: loopsRes.ok ? loopsRes.value : prev.loops,
      warmContext: warmRes.ok ? warmRes.value : prev.warmContext,
      spec: specRes.ok ? specRes.value : prev.spec,
      evolutionRuns: evoRes.ok ? evoRes.value : prev.evolutionRuns,
      stats: statsRes.ok ? statsRes.value : prev.stats,
    }));
  }, []);

  useEffect(() => {
    void load();
  }, [load, settings, refreshKey]);

  const handleConfirmLoop = async (id: string): Promise<string | undefined> => {
    const res = await confirmProactivityLoop(id);
    if (!res.ok) return errorOf(res);
    setData((prev) => ({
      ...prev,
      loops: prev.loops.map((item) => (item.id === id ? res.value : item)),
    }));
    return undefined;
  };

  const handleChangeLoopCeiling = async (
    id: string,
    ceiling: AutonomyDepth,
  ): Promise<string | undefined> => {
    const res = await updateProactivityLoop(id, { autonomyCeiling: ceiling });
    if (!res.ok) return errorOf(res);
    setData((prev) => ({
      ...prev,
      loops: prev.loops.map((item) => (item.id === id ? res.value : item)),
    }));
    return undefined;
  };

  const handleArchiveLoop = async (id: string): Promise<string | undefined> => {
    const res = await archiveProactivityLoop(id);
    if (!res.ok) return errorOf(res);
    setData((prev) => ({
      ...prev,
      loops: prev.loops.filter((item) => item.id !== id),
    }));
    return undefined;
  };

  const handleRunEvolution = async () => {
    setEvaluating(true);
    setSpecNotice(undefined);
    setError(undefined);
    const res = await runProactivityEvolution();
    setEvaluating(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setSpecNotice(res.value.summary);
    await load();
  };

  const handleRollbackSpec = async (version?: number) => {
    setRollingBack(true);
    setSpecNotice(undefined);
    setError(undefined);
    const res = await rollbackProactivitySpec(version);
    setRollingBack(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setSpecNotice(t('settings.proactivity.specRolledBack', { version: res.value.version }));
    await load();
  };

  const handleRemoveWarmContext = async (id: string) => {
    setClearingWarmId(id);
    setError(undefined);
    const res = await removeProactivityWarmContext(id);
    setClearingWarmId(undefined);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setData((prev) => ({
      ...prev,
      warmContext: prev.warmContext.filter((item) => item.id !== id),
    }));
  };

  return (
    <ProactivityControlView
      data={data}
      now={now}
      loading={loading}
      error={error}
      evaluating={evaluating}
      rollingBack={rollingBack}
      specNotice={specNotice}
      clearingWarmId={clearingWarmId}
      onRetry={() => {
        setLoading(true);
        void load();
      }}
      onConfirmLoop={handleConfirmLoop}
      onChangeLoopCeiling={handleChangeLoopCeiling}
      onArchiveLoop={handleArchiveLoop}
      onRunEvolution={handleRunEvolution}
      onRollbackSpec={handleRollbackSpec}
      onRemoveWarmContext={handleRemoveWarmContext}
    />
  );
}
