// Mobile Settings -> Memory proactivity controls (DESIGN 1.1, 1.4, 1.8, 2, 5, 6, 7, 8, 9, 10, 12,
// 13, 15): mirrors the web control plane with native Expo gestures, borderless grouped cards,
// SegmentedControl for autonomy ceilings, and NativeAlert confirmation before policy rollback.
import { dayAndTime } from '@quokka/client-core';
import type {
  OpenLoopView,
  ProactiveEvolutionRunView,
  ProactiveSpecOverview,
  ProactiveSpecVersionView,
  ProactivityStats,
  WarmContextItem,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useRouter } from 'expo-router';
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
} from 'phosphor-react-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert as NativeAlert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useQuokka } from '../state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import {
  Alert,
  Button,
  Card,
  CollapsibleText,
  MetaLine,
  SegmentedControl,
  SkeletonRows,
} from './ui.tsx';

type AutonomyDepth = OpenLoopView['autonomyCeiling'];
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

function findRollbackTarget(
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

function OpenLoopRow({
  loop,
  first,
  now,
  onConfirm,
  onChangeCeiling,
  onArchive,
}: {
  loop: OpenLoopView;
  first: boolean;
  now: number;
  onConfirm: (id: string) => Promise<string | undefined>;
  onChangeCeiling: (id: string, ceiling: AutonomyDepth) => Promise<string | undefined>;
  onArchive: (id: string) => Promise<string | undefined>;
}) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<'confirm' | 'ceiling' | 'archive' | undefined>();
  const [error, setError] = useState<string | undefined>();

  const isCandidate = loop.status === 'candidate';
  const isWaiting = loop.status === 'waiting_deferred';
  const isDormant = loop.status === 'dormant';
  const isSettled = loop.status === 'settled';
  const canAdjustCeiling = loop.provenance === 'explicit' && !isSettled;

  const metaItems = [
    t(CEILING_SUMMARY_KEYS[loop.autonomyCeiling]),
    t(
      loop.provenance === 'inferred'
        ? 'settings.proactivity.loop.provenance.inferred'
        : 'settings.proactivity.loop.provenance.explicit',
    ),
    loop.expiresAt
      ? t('settings.proactivity.loop.expiresAt', { when: dayAndTime(loop.expiresAt, now) })
      : t('settings.memory.updatedAt', { when: dayAndTime(loop.updatedAt, now) }),
  ];

  const ceilingOptions = [
    { value: 'D0' as const, label: t('settings.proactivity.loop.ceiling.d0') },
    { value: 'D1' as const, label: t('settings.proactivity.loop.ceiling.d1') },
    { value: 'D2' as const, label: t('settings.proactivity.loop.ceiling.d2') },
    { value: 'D3' as const, label: t('settings.proactivity.loop.ceiling.d3') },
  ];

  return (
    <View
      style={{
        borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
        borderTopColor: theme.color.line,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={t(
          expanded
            ? 'settings.proactivity.loop.collapseLabel'
            : 'settings.proactivity.loop.expandLabel',
          { title: loop.title },
        )}
        onPress={() => setExpanded((open) => !open)}
        style={({ pressed }) => [
          styles.rowTop,
          {
            minHeight: theme.size.touch,
            padding: theme.space['4'],
            gap: theme.space['3'],
            backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
          },
        ]}
      >
        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
          {(isCandidate || isWaiting || isDormant || isSettled) && (
            <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
              {(isCandidate || isWaiting) && (
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['status.needsYou.soft'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <Clock size={16} color={theme.color['status.needsYou']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['status.needsYou'] },
                    ]}
                  >
                    {t(LOOP_STATUS_KEYS[loop.status])}
                  </Text>
                </View>
              )}
              {isDormant && (
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <PauseCircle size={16} color={theme.color['text.muted']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t(LOOP_STATUS_KEYS.dormant)}
                  </Text>
                </View>
              )}
              {isSettled && (
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <CheckCircle size={16} color={theme.color['text.muted']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t(LOOP_STATUS_KEYS.settled)}
                  </Text>
                </View>
              )}
            </View>
          )}
          <Text
            numberOfLines={expanded ? undefined : 2}
            style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
          >
            {loop.title}
          </Text>
          <MetaLine items={metaItems} />
        </View>
        <CaretDown
          size={16}
          color={theme.color['text.muted']}
          style={{ marginTop: 4, transform: [{ rotate: expanded ? '180deg' : '0deg' }] }}
        />
      </Pressable>

      {expanded && (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            backgroundColor: theme.color['surface.page'],
            padding: theme.space['4'],
            gap: theme.space['3'],
          }}
        >
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {loop.intent}
          </Text>

          {loop.stopCondition && (
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.proactivity.loop.stopCondition', { condition: loop.stopCondition })}
            </Text>
          )}

          {isCandidate && (
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.muted'] },
              ]}
            >
              {t('settings.proactivity.loop.candidateHint')}
            </Text>
          )}

          {canAdjustCeiling && (
            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.proactivity.loop.ceilingLabel')}
              </Text>
              <SegmentedControl
                surface="page"
                accessibilityLabel={t('settings.proactivity.loop.ceilingLabel')}
                options={ceilingOptions}
                value={loop.autonomyCeiling}
                disabled={busy !== undefined}
                onChange={(next) => {
                  setBusy('ceiling');
                  setError(undefined);
                  void onChangeCeiling(loop.id, next).then((err) => {
                    setBusy(undefined);
                    if (err) setError(err);
                  });
                }}
              />
            </View>
          )}

          <Alert message={error} />

          {!isSettled && (
            <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
              {isCandidate && (
                <Button
                  variant="secondary"
                  loading={busy === 'confirm'}
                  loadingLabel={t('settings.proactivity.loop.confirming')}
                  disabled={busy !== undefined}
                  onPress={() => {
                    setBusy('confirm');
                    setError(undefined);
                    void onConfirm(loop.id).then((err) => {
                      setBusy(undefined);
                      if (err) setError(err);
                    });
                  }}
                >
                  <Check size={16} color={theme.color['text.primary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.proactivity.loop.confirm')}
                  </Text>
                </Button>
              )}
              <Button
                variant="ghost"
                loading={busy === 'archive'}
                loadingLabel={t('settings.proactivity.loop.archiving')}
                disabled={busy !== undefined}
                onPress={() => {
                  setBusy('archive');
                  setError(undefined);
                  void onArchive(loop.id).then((err) => {
                    setBusy(undefined);
                    if (err) setError(err);
                  });
                }}
              >
                <Archive size={16} color={theme.color['text.secondary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.proactivity.loop.archive')}
                </Text>
              </Button>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

export function MobileProactivitySection({
  now,
  refreshKey = 0,
}: {
  now: number;
  refreshKey?: number;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { client, state } = useQuokka();
  const [loops, setLoops] = useState<OpenLoopView[]>([]);
  const [warmContext, setWarmContext] = useState<WarmContextItem[]>([]);
  const [spec, setSpec] = useState<ProactiveSpecOverview | undefined>();
  const [evolutionRuns, setEvolutionRuns] = useState<ProactiveEvolutionRunView[]>([]);
  const [stats, setStats] = useState<ProactivityStats | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [evaluating, setEvaluating] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [specNotice, setSpecNotice] = useState<string | undefined>();
  const [clearingWarmId, setClearingWarmId] = useState<string | undefined>();
  const [showSettled, setShowSettled] = useState(false);
  const [showSpecHistory, setShowSpecHistory] = useState(false);
  const [showWarmCache, setShowWarmCache] = useState(false);
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    if (!client) return;
    const seq = ++reqSeq.current;
    setError(undefined);
    const [loopsRes, warmRes, specRes, evoRes, statsRes] = await Promise.all([
      client.proactivityLoops(),
      client.proactivityWarmContext(),
      client.proactivitySpec(),
      client.proactivityEvolutionRuns(),
      client.proactivityStats(),
    ]);
    if (seq !== reqSeq.current) return;
    setLoading(false);

    const anyOk = loopsRes.ok || warmRes.ok || specRes.ok || evoRes.ok || statsRes.ok;
    if (!anyOk) {
      setError(errorOf(specRes) ?? t('settings.proactivity.loadError'));
      return;
    }
    if (loopsRes.ok) setLoops(loopsRes.value);
    if (warmRes.ok) setWarmContext(warmRes.value);
    if (specRes.ok) setSpec(specRes.value);
    if (evoRes.ok) setEvolutionRuns(evoRes.value);
    if (statsRes.ok) setStats(statsRes.value);
  }, [client]);

  useEffect(() => {
    void load();
  }, [load, state.settings, refreshKey]);

  const handleConfirmLoop = async (id: string) => {
    if (!client) return undefined;
    const res = await client.confirmProactivityLoop(id);
    if (!res.ok) return errorOf(res);
    setLoops((prev) => prev.map((item) => (item.id === id ? res.value : item)));
    return undefined;
  };

  const handleChangeCeiling = async (id: string, ceiling: AutonomyDepth) => {
    if (!client) return undefined;
    const res = await client.updateProactivityLoop(id, { autonomyCeiling: ceiling });
    if (!res.ok) return errorOf(res);
    setLoops((prev) => prev.map((item) => (item.id === id ? res.value : item)));
    return undefined;
  };

  const handleArchiveLoop = async (id: string) => {
    if (!client) return undefined;
    const res = await client.archiveProactivityLoop(id);
    if (!res.ok) return errorOf(res);
    setLoops((prev) => prev.filter((item) => item.id !== id));
    return undefined;
  };

  const handleRunEvolution = async () => {
    if (!client) return;
    setEvaluating(true);
    setSpecNotice(undefined);
    setError(undefined);
    const res = await client.runProactivityEvolution();
    setEvaluating(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setSpecNotice(res.value.summary);
    await load();
  };

  const confirmRollback = (target: ProactiveSpecVersionView) => {
    NativeAlert.alert(
      t('settings.proactivity.specRollbackTitle'),
      t('settings.proactivity.specRollbackBody', {
        version: target.version,
        rationale: target.rationale,
      }),
      [
        { text: t('settings.memory.cancel'), style: 'cancel' },
        {
          text: t('settings.proactivity.specRollbackConfirm', { version: target.version }),
          onPress: () => {
            if (!client) return;
            setRollingBack(true);
            setSpecNotice(undefined);
            setError(undefined);
            void client.rollbackProactivitySpec(target.version).then((res) => {
              setRollingBack(false);
              if (!res.ok) {
                setError(errorOf(res));
                return;
              }
              setSpecNotice(
                t('settings.proactivity.specRolledBack', { version: res.value.version }),
              );
              void load();
            });
          },
        },
      ],
    );
  };

  const handleRemoveWarm = async (id: string) => {
    if (!client) return;
    setClearingWarmId(id);
    setError(undefined);
    const res = await client.removeProactivityWarmContext(id);
    setClearingWarmId(undefined);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setWarmContext((prev) => prev.filter((item) => item.id !== id));
  };

  if (loading && !spec && loops.length === 0) {
    return <SkeletonRows count={2} />;
  }

  const openLoops = loops.filter((l) => l.status !== 'settled');
  const settledLoops = loops.filter((l) => l.status === 'settled');
  const activeSpec = spec?.active;
  const defaultRollback = findRollbackTarget(spec);
  const pendingCandidate = spec?.history.find((item) => item.status === 'candidate');
  const focusMinutes = activeSpec
    ? Math.max(1, Math.round(activeSpec.spec.focusWindowMs / 60_000))
    : undefined;
  const totalFeedback7d = stats ? stats.approvals7d + stats.dismissals7d : 0;
  const hitRatePct =
    stats && totalFeedback7d > 0
      ? Math.round((stats.approvals7d / totalFeedback7d) * 100)
      : undefined;

  return (
    <View style={{ gap: theme.space['4'] }}>
      {error && (
        <Card
          style={[
            styles.borderlessCard,
            { padding: theme.space['4'], gap: theme.space['3'], alignItems: 'flex-start' },
          ]}
        >
          <Alert message={error} />
          <Button
            variant="secondary"
            onPress={() => {
              setLoading(true);
              void load();
            }}
          >
            {t('settings.memory.retry')}
          </Button>
        </Card>
      )}

      {/* 1. Open Loops */}
      <View style={{ gap: theme.space['2'] }}>
        <Text
          style={[
            textStyle(theme, 'secondary', 'medium'),
            { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
          ]}
        >
          {t('settings.proactivity.loopsTitle')}
        </Text>
        {openLoops.length === 0 ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
            ]}
          >
            {t('settings.proactivity.loopsEmpty')}
          </Text>
        ) : (
          <Card style={styles.borderlessCard}>
            {openLoops.map((loop, idx) => (
              <OpenLoopRow
                key={loop.id}
                loop={loop}
                first={idx === 0}
                now={now}
                onConfirm={handleConfirmLoop}
                onChangeCeiling={handleChangeCeiling}
                onArchive={handleArchiveLoop}
              />
            ))}
          </Card>
        )}

        {settledLoops.length > 0 && (
          <View style={{ gap: theme.space['2'] }}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showSettled }}
              onPress={() => setShowSettled((open) => !open)}
              style={[
                styles.rowCenter,
                {
                  minHeight: theme.size.touch,
                  gap: theme.space['2'],
                  paddingHorizontal: theme.space['1'],
                },
              ]}
            >
              <CaretDown
                size={16}
                color={theme.color['text.secondary']}
                style={{ transform: [{ rotate: showSettled ? '180deg' : '0deg' }] }}
              />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.proactivity.settledToggle')}
              </Text>
            </Pressable>
            {showSettled && (
              <Card style={styles.borderlessCard}>
                {settledLoops.map((loop, idx) => (
                  <OpenLoopRow
                    key={loop.id}
                    loop={loop}
                    first={idx === 0}
                    now={now}
                    onConfirm={handleConfirmLoop}
                    onChangeCeiling={handleChangeCeiling}
                    onArchive={handleArchiveLoop}
                  />
                ))}
              </Card>
            )}
          </View>
        )}
      </View>

      {/* 2. Active Proactive Spec & Rollback */}
      {activeSpec && (
        <View style={{ gap: theme.space['2'] }}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'medium'),
              { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
            ]}
          >
            {t('settings.proactivity.specTitle')}
          </Text>
          <Card
            style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['3'] }]}
          >
            <View style={[styles.rowBetween, { gap: theme.space['2'] }]}>
              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                    },
                  ]}
                >
                  <Text
                    style={[monoStyle(theme, 'caption'), { color: theme.color['text.primary'] }]}
                  >
                    {t('settings.proactivity.specVersion', { version: activeSpec.version })}
                  </Text>
                </View>
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <CheckCircle size={16} color={theme.color['status.done']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('settings.proactivity.specStatus.active')}
                  </Text>
                </View>
              </View>
              {pendingCandidate && (
                <Pressable
                  accessibilityRole="link"
                  onPress={() => router.push('/needs-you')}
                  style={{ minHeight: theme.size.touch, justifyContent: 'center' }}
                >
                  <Text
                    style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}
                  >
                    {t('settings.proactivity.specPendingLink')}
                  </Text>
                </Pressable>
              )}
            </View>

            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {activeSpec.rationale}
            </Text>

            <MetaLine
              items={[
                t('settings.proactivity.specMeta.dailyLimit', {
                  count: activeSpec.spec.maxDailyInterrupts,
                }),
                ...(focusMinutes !== undefined
                  ? [t('settings.proactivity.specMeta.focusWindow', { minutes: focusMinutes })]
                  : []),
                ...(hitRatePct !== undefined
                  ? [t('settings.proactivity.specMeta.hitRate', { percent: hitRatePct })]
                  : []),
                ...(totalFeedback7d > 0
                  ? [t('settings.proactivity.specMeta.surfaced', { count: totalFeedback7d })]
                  : []),
              ]}
            />

            <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
              <Button
                variant="secondary"
                loading={evaluating}
                loadingLabel={t('settings.proactivity.specRunning')}
                disabled={rollingBack}
                onPress={() => void handleRunEvolution()}
              >
                <ArrowsClockwise size={16} color={theme.color['text.primary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.proactivity.specRun')}
                </Text>
              </Button>
              {defaultRollback && (
                <Button
                  variant="ghost"
                  loading={rollingBack}
                  loadingLabel={t('settings.proactivity.specRollingBack')}
                  disabled={evaluating}
                  onPress={() => confirmRollback(defaultRollback)}
                >
                  <ArrowCounterClockwise size={16} color={theme.color['text.secondary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('settings.proactivity.specRollback')}
                  </Text>
                </Button>
              )}
            </View>

            {specNotice && (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {specNotice}
              </Text>
            )}

            <View
              style={{
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.color.line,
                paddingTop: theme.space['2'],
                gap: theme.space['3'],
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: showSpecHistory }}
                onPress={() => setShowSpecHistory((open) => !open)}
                style={[styles.rowCenter, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
              >
                <CaretDown
                  size={16}
                  color={theme.color['text.secondary']}
                  style={{ transform: [{ rotate: showSpecHistory ? '180deg' : '0deg' }] }}
                />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.proactivity.specHistoryToggle')}
                </Text>
              </Pressable>

              {showSpecHistory && (
                <View style={{ gap: theme.space['3'] }}>
                  {(spec?.history ?? []).slice(0, 8).map((item, idx) => {
                    const canSwitch =
                      item.status !== 'active' &&
                      item.status !== 'candidate' &&
                      item.status !== 'rejected';
                    return (
                      <View
                        key={item.version}
                        style={{
                          borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                          borderTopColor: theme.color.line,
                          paddingTop: idx === 0 ? 0 : theme.space['3'],
                          gap: theme.space['1'],
                        }}
                      >
                        <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                          <Text
                            style={[
                              monoStyle(theme, 'caption'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {t('settings.proactivity.specVersion', { version: item.version })}
                          </Text>
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {t(SPEC_STATUS_KEYS[item.status])}
                          </Text>
                        </View>
                        <Text
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {item.rationale}
                        </Text>
                        <MetaLine
                          items={[
                            ...(item.replayScorecard
                              ? [
                                  t('settings.proactivity.specScoreLine', {
                                    episodes: item.replayScorecard.episodesEvaluated,
                                    utility: item.replayScorecard.netUtility,
                                  }),
                                ]
                              : []),
                            dayAndTime(item.activatedAt ?? item.createdAt, now),
                          ]}
                        />
                        {canSwitch && (
                          <View style={{ alignItems: 'flex-start', paddingTop: theme.space['1'] }}>
                            <Button
                              variant="ghost"
                              disabled={rollingBack || evaluating}
                              onPress={() => confirmRollback(item)}
                            >
                              {t('settings.proactivity.specSwitchTo')}
                            </Button>
                          </View>
                        )}
                      </View>
                    );
                  })}

                  <View style={{ gap: theme.space['2'], paddingTop: theme.space['2'] }}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.proactivity.evolutionTitle')}
                    </Text>
                    {evolutionRuns.length === 0 ? (
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {t('settings.proactivity.evolutionEmpty')}
                      </Text>
                    ) : (
                      evolutionRuns.slice(0, 6).map((run, idx) => {
                        const isAdopted = run.outcome === 'adopted';
                        const isWaiting = run.outcome === 'awaiting_approval';
                        const isRejected =
                          run.outcome === 'rejected_regression' ||
                          run.outcome === 'rejected_safety';
                        const Icon = isAdopted ? CheckCircle : isRejected ? XCircle : Clock;
                        const color = isAdopted
                          ? theme.color['status.done']
                          : isWaiting
                            ? theme.color['status.needsYou']
                            : isRejected
                              ? theme.color['status.failed']
                              : theme.color['text.muted'];
                        return (
                          <View
                            key={run.id}
                            style={[
                              styles.rowTop,
                              {
                                gap: theme.space['2'],
                                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                                borderTopColor: theme.color.line,
                                paddingTop: idx === 0 ? 0 : theme.space['2'],
                              },
                            ]}
                          >
                            <Icon size={16} color={color} style={{ marginTop: 3 }} />
                            <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                              <CollapsibleText
                                text={run.summary}
                                maxLines={3}
                                maxChars={180}
                                style={[
                                  textStyle(theme, 'secondary', 'regular'),
                                  { color: theme.color['text.primary'] },
                                ]}
                              />
                              <MetaLine
                                items={[
                                  t(EVOLUTION_OUTCOME_KEYS[run.outcome]),
                                  dayAndTime(run.createdAt, now),
                                ]}
                              />
                            </View>
                          </View>
                        );
                      })
                    )}
                  </View>
                </View>
              )}
            </View>
          </Card>
        </View>
      )}

      {/* 3. Idle Read-Only Warm Context Cache (collapsed by default) */}
      <View style={{ gap: theme.space['2'] }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showWarmCache }}
          onPress={() => setShowWarmCache((open) => !open)}
          style={[
            styles.rowCenter,
            {
              minHeight: theme.size.touch,
              gap: theme.space['2'],
              paddingHorizontal: theme.space['1'],
            },
          ]}
        >
          <CaretDown
            size={16}
            color={theme.color['text.secondary']}
            style={{ transform: [{ rotate: showWarmCache ? '180deg' : '0deg' }] }}
          />
          <Text
            style={[
              textStyle(theme, 'secondary', 'medium'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.proactivity.warmToggle')}
          </Text>
        </Pressable>

        {showWarmCache &&
          (warmContext.length === 0 ? (
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
              ]}
            >
              {t('settings.proactivity.warmEmpty')}
            </Text>
          ) : (
            <Card style={styles.borderlessCard}>
              {warmContext.map((item, idx) => (
                <View
                  key={item.id}
                  style={[
                    styles.rowTop,
                    {
                      padding: theme.space['4'],
                      gap: theme.space['3'],
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.color.line,
                    },
                  ]}
                >
                  <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}
                    >
                      {item.topicKey}
                    </Text>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {item.predictedNeed}
                    </Text>
                    <MetaLine
                      items={[
                        ...(item.hitCount > 0
                          ? [t('settings.proactivity.warmHits', { count: item.hitCount })]
                          : []),
                        t('settings.proactivity.warmExpires', {
                          when: dayAndTime(item.expiresAt, now),
                        }),
                      ]}
                    />
                  </View>
                  <Button
                    variant="ghost"
                    loading={clearingWarmId === item.id}
                    loadingLabel={t('settings.proactivity.warmClearing')}
                    disabled={clearingWarmId !== undefined}
                    accessibilityLabel={t('settings.proactivity.warmClearLabel', {
                      topic: item.topicKey,
                    })}
                    onPress={() => void handleRemoveWarm(item.id)}
                  >
                    <Trash size={16} color={theme.color['text.secondary']} />
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.proactivity.warmClear')}
                    </Text>
                  </Button>
                </View>
              ))}
            </Card>
          ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  borderlessCard: {
    borderWidth: 0,
  },
  rowCenter: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 2,
  },
});
