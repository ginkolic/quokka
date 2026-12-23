// Settings -> Safety & record -> Usage (DESIGN 1, 2, 5, 6, 7, 10, 12, 13, 14):
// Local token consumption overview on surface.grouped with borderless cards, range switching,
// interactive trend bars, expandable background sub-sources, model/runtime list (honestly marking
// unreported external runtimes), and top tasks linking directly to Task detail.
import {
  cacheHitPercent,
  dayAndTime,
  defaultSelectedBucketIndex,
  formatExactTokens,
  formatTokens,
  formatUsageBucketLabel,
  usageGroupLabel,
  usageSharePercent,
  usageSourceLabel,
} from '@quokka/client-core';
import type { UsageModelItem, UsageRange, UsageSourceItem, UsageSummary } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack, useRouter } from 'expo-router';
import { CaretDown, CaretRight, ChartBar } from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  Button,
  Card,
  OfflineBanner,
  SegmentedControl,
  SkeletonRows,
  type SegmentedOption,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

function runtimeDisplayName(runtime: string): string {
  return runtime === 'assistant' ? t('settings.usage.runtimeAssistant') : runtime;
}

function TrendBars({ summary }: { summary: UsageSummary }) {
  const theme = useTheme();
  const [selectedIdx, setSelectedIdx] = useState<number>(() =>
    defaultSelectedBucketIndex(summary.series),
  );

  useEffect(() => {
    setSelectedIdx(defaultSelectedBucketIndex(summary.series));
  }, [summary]);

  const maxTotal = useMemo(
    () => Math.max(1, ...summary.series.map((b) => b.usage.total)),
    [summary.series],
  );

  const count = summary.series.length;
  if (count === 0) return null;

  const activeIdx =
    selectedIdx >= 0 && selectedIdx < count
      ? selectedIdx
      : defaultSelectedBucketIndex(summary.series);
  const activeBucket = summary.series[activeIdx];
  const activeLabel = activeBucket
    ? formatUsageBucketLabel(
        activeBucket,
        summary.granularity,
        summary.range,
        activeIdx === count - 1,
      )
    : '';
  const dense = count > 12;

  return (
    <View
      style={{
        marginTop: theme.space['4'],
        paddingTop: theme.space['4'],
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.color.line,
        gap: theme.space['3'],
      }}
    >
      <View style={styles.trendHeader}>
        <Text
          style={[
            textStyle(theme, 'caption', 'regular'),
            { color: theme.color['text.muted'], flexShrink: 0 },
          ]}
        >
          {t('settings.usage.trendHeading')}
        </Text>
        {activeBucket && (
          <Text
            style={[
              monoStyle(theme, 'caption'),
              styles.tabular,
              { color: theme.color['text.secondary'], flexShrink: 1, textAlign: 'right' },
            ]}
          >
            {activeBucket.usage.total > 0
              ? t('settings.usage.trendSelectedDetail', {
                  label: activeLabel,
                  input: formatTokens(activeBucket.usage.input),
                  cache: formatTokens(activeBucket.usage.cacheRead),
                  output: formatTokens(activeBucket.usage.output),
                })
              : t('settings.usage.trendSelected', {
                  label: activeLabel,
                  tokens: formatTokens(0),
                })}
          </Text>
        )}
      </View>

      <View style={[styles.barsRow, { gap: dense ? theme.space['1'] : theme.space['2'] }]}>
        {summary.series.map((bucket, idx) => {
          const isSelected = idx === activeIdx;
          const isLast = idx === count - 1;
          const label = formatUsageBucketLabel(bucket, summary.granularity, summary.range, isLast);
          const heightPct =
            bucket.usage.total > 0
              ? Math.max(8, Math.round((bucket.usage.total / maxTotal) * 100))
              : 0;
          const showAxisLabel =
            !dense || idx === 0 || isLast || idx === Math.floor(count / 2) || isSelected;

          return (
            <Pressable
              key={bucket.key}
              accessibilityRole="button"
              accessibilityState={{ selected: isSelected }}
              accessibilityLabel={t('settings.usage.barAria', {
                label,
                tokens: formatExactTokens(bucket.usage.total),
              })}
              onPress={() => setSelectedIdx(idx)}
              style={styles.barCol}
            >
              <View
                style={[
                  styles.barTrack,
                  {
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: theme.color.line,
                  },
                ]}
              >
                {heightPct > 0 && (
                  <View
                    style={{
                      width: '100%',
                      height: `${heightPct}%`,
                      backgroundColor: isSelected ? theme.color.accent : theme.color.line,
                      borderTopLeftRadius: theme.radius.mark,
                      borderTopRightRadius: theme.radius.mark,
                    }}
                  />
                )}
              </View>
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'caption', isSelected ? 'medium' : 'regular'),
                  {
                    color: isSelected ? theme.color['text.primary'] : theme.color['text.muted'],
                    opacity: showAxisLabel ? 1 : 0,
                  },
                ]}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function SourceRow({
  item,
  totalTokens,
  divider,
  bgOpen,
  onToggleBg,
}: {
  item: UsageSourceItem;
  totalTokens: number;
  divider: boolean;
  bgOpen: boolean;
  onToggleBg: () => void;
}) {
  const theme = useTheme();
  const share = usageSharePercent(item.usage.total, totalTokens);
  const label = usageGroupLabel(item.group);

  if (item.group === 'background') {
    const children = item.children ?? [];
    return (
      <View
        style={
          divider
            ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.color.line }
            : undefined
        }
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: bgOpen }}
          onPress={onToggleBg}
          style={({ pressed }) => [
            {
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['4'],
              paddingVertical: theme.space['3'],
              gap: theme.space['1'],
              backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
            },
          ]}
        >
          <View style={styles.rowTop}>
            <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
              {bgOpen ? (
                <CaretDown size={14} color={theme.color['text.muted']} />
              ) : (
                <CaretRight size={14} color={theme.color['text.muted']} />
              )}
              <Text
                style={[
                  textStyle(theme, 'body', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {label}
              </Text>
            </View>
            <Text
              style={[
                monoStyle(theme, 'body'),
                styles.tabular,
                { color: theme.color['text.primary'], fontWeight: '600' },
              ]}
            >
              {formatTokens(item.usage.total)}
            </Text>
          </View>
          <View style={styles.rowSub}>
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.muted'], flex: 1 },
              ]}
            >
              {t('settings.usage.group.backgroundMeta')}
            </Text>
            <Text
              style={[
                monoStyle(theme, 'caption'),
                styles.tabular,
                { color: theme.color['text.muted'] },
              ]}
            >
              {t('settings.usage.share', { percent: share })}
            </Text>
          </View>
          <View
            style={[
              styles.progressTrack,
              {
                backgroundColor: theme.color['surface.sunken'],
                borderRadius: theme.radius.full,
                marginTop: theme.space['1'],
              },
            ]}
          >
            <View
              style={{
                width: `${share}%`,
                height: '100%',
                backgroundColor: theme.color['text.muted'],
                borderRadius: theme.radius.full,
              }}
            />
          </View>
        </Pressable>

        {bgOpen && children.length > 0 && (
          <View
            style={{
              backgroundColor: theme.color['surface.page'],
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
              paddingLeft: theme.space['8'],
              paddingRight: theme.space['4'],
            }}
          >
            {children.map((child, idx) => (
              <View
                key={child.source}
                style={[
                  styles.rowTop,
                  {
                    paddingVertical: theme.space['2'],
                    borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: theme.color.line,
                  },
                ]}
              >
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'], flex: 1 },
                  ]}
                >
                  {t('settings.usage.subSourceMeta', {
                    label: usageSourceLabel(child.source),
                    calls: child.usage.calls,
                  })}
                </Text>
                <Text
                  style={[
                    monoStyle(theme, 'secondary'),
                    styles.tabular,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {formatTokens(child.usage.total)}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>
    );
  }

  const meta =
    item.group === 'task'
      ? t('settings.usage.group.taskMeta', {
          tasks: item.taskCount ?? item.usage.calls,
          input: formatTokens(item.usage.input),
          cache: formatTokens(item.usage.cacheRead),
          output: formatTokens(item.usage.output),
        })
      : t('settings.usage.group.assistantMeta', {
          calls: item.usage.calls,
          input: formatTokens(item.usage.input),
          cache: formatTokens(item.usage.cacheRead),
          output: formatTokens(item.usage.output),
        });

  return (
    <View
      style={{
        paddingHorizontal: theme.space['4'],
        paddingVertical: theme.space['3'],
        gap: theme.space['1'],
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      <View style={styles.rowTop}>
        <Text
          style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {label}
        </Text>
        <Text
          style={[
            monoStyle(theme, 'body'),
            styles.tabular,
            { color: theme.color['text.primary'], fontWeight: '600' },
          ]}
        >
          {formatTokens(item.usage.total)}
        </Text>
      </View>
      <View style={styles.rowSub}>
        <Text
          style={[
            textStyle(theme, 'caption', 'regular'),
            styles.tabular,
            { color: theme.color['text.muted'], flex: 1 },
          ]}
        >
          {meta}
        </Text>
        <Text
          style={[
            monoStyle(theme, 'caption'),
            styles.tabular,
            { color: theme.color['text.muted'] },
          ]}
        >
          {t('settings.usage.share', { percent: share })}
        </Text>
      </View>
      <View
        style={[
          styles.progressTrack,
          {
            backgroundColor: theme.color['surface.sunken'],
            borderRadius: theme.radius.full,
            marginTop: theme.space['1'],
          },
        ]}
      >
        <View
          style={{
            width: `${share}%`,
            height: '100%',
            backgroundColor: theme.color.accent,
            borderRadius: theme.radius.full,
          }}
        />
      </View>
    </View>
  );
}

function ModelRow({ item, divider }: { item: UsageModelItem; divider: boolean }) {
  const theme = useTheme();
  const runtimeLabel = runtimeDisplayName(item.runtime);
  const title = item.model ?? t('settings.usage.runtimeDefault', { runtime: runtimeLabel });
  const hitRate = item.reported ? cacheHitPercent(item.usage) : undefined;

  if (!item.reported) {
    return (
      <View
        style={{
          paddingHorizontal: theme.space['4'],
          paddingVertical: theme.space['3'],
          gap: theme.space['1'],
          borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.color.line,
        }}
      >
        <View style={styles.rowTop}>
          <View style={[styles.inlineRow, { gap: theme.space['2'], flex: 1 }]}>
            <Text
              numberOfLines={1}
              style={[
                monoStyle(theme, 'body'),
                { color: theme.color['text.secondary'], flexShrink: 1 },
              ]}
            >
              {item.model ?? runtimeLabel}
            </Text>
            <View
              style={{
                backgroundColor: theme.color['surface.sunken'],
                borderRadius: theme.radius.mark,
                paddingHorizontal: theme.space['2'],
                paddingVertical: 2,
              }}
            >
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {runtimeLabel}
              </Text>
            </View>
          </View>
          <Text
            style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t('settings.usage.unreported')}
          </Text>
        </View>
        <View style={styles.rowSub}>
          <Text
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t('settings.usage.modelUnreportedMeta', { count: item.unreportedCount })}
          </Text>
          <Text
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t('settings.usage.unreportedExcluded')}
          </Text>
        </View>
      </View>
    );
  }

  const meta =
    item.taskCount && item.taskCount > 0
      ? t('settings.usage.modelMetaWithTasks', {
          runtime: item.provider ? `${runtimeLabel} · ${item.provider}` : runtimeLabel,
          tasks: item.taskCount,
          calls: item.usage.calls,
        })
      : t('settings.usage.modelMeta', {
          runtime: item.provider ? `${runtimeLabel} · ${item.provider}` : runtimeLabel,
          calls: item.usage.calls,
        });

  return (
    <View
      style={{
        paddingHorizontal: theme.space['4'],
        paddingVertical: theme.space['3'],
        gap: theme.space['1'],
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      <View style={styles.rowTop}>
        <View style={[styles.inlineRow, { gap: theme.space['2'], flex: 1 }]}>
          <Text
            numberOfLines={1}
            style={[
              monoStyle(theme, 'body'),
              { color: theme.color['text.primary'], fontWeight: '600', flexShrink: 1 },
            ]}
          >
            {title}
          </Text>
          <View
            style={{
              backgroundColor: theme.color['surface.sunken'],
              borderRadius: theme.radius.mark,
              paddingHorizontal: theme.space['2'],
              paddingVertical: 2,
            }}
          >
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {runtimeLabel}
            </Text>
          </View>
        </View>
        <Text
          style={[
            monoStyle(theme, 'body'),
            styles.tabular,
            { color: theme.color['text.primary'], fontWeight: '600' },
          ]}
        >
          {formatTokens(item.usage.total)}
        </Text>
      </View>
      <View style={styles.rowSub}>
        <Text
          style={[
            textStyle(theme, 'caption', 'regular'),
            styles.tabular,
            { color: theme.color['text.muted'], flex: 1 },
          ]}
        >
          {meta}
        </Text>
        {hitRate !== undefined && (
          <Text
            style={[
              monoStyle(theme, 'caption'),
              styles.tabular,
              { color: theme.color['text.muted'] },
            ]}
          >
            {t('settings.usage.cacheHitShort', { rate: hitRate })}
          </Text>
        )}
      </View>
    </View>
  );
}

export default function UsageSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { client, state } = useQuokka();
  const [range, setRange] = useState<UsageRange>('7d');
  const [data, setData] = useState<UsageSummary | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [bgOpen, setBgOpen] = useState(true);

  const rangeOptions = useMemo<readonly SegmentedOption<UsageRange>[]>(
    () => [
      { value: 'today', label: t('settings.usage.range.today') },
      { value: '7d', label: t('settings.usage.range.sevenDays') },
      { value: '30d', label: t('settings.usage.range.thirtyDays') },
      { value: 'all', label: t('settings.usage.range.all') },
    ],
    [],
  );

  const load = useCallback(
    async (targetRange: UsageRange, isRefresh = false) => {
      if (!client) return;
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(undefined);
      const res = await client.usageSummary({ range: targetRange });
      if (res.ok) {
        setData(res.value);
      } else {
        setError(
          res.status === 0
            ? t('needsYou.readOffline')
            : (res.message ?? t('settings.usage.failed')),
        );
      }
      setLoading(false);
      setRefreshing(false);
    },
    [client],
  );

  useEffect(() => {
    void load(range, false);
  }, [load, range]);

  // What could not be read while offline is read once the connection is back.
  const live = state.connection === 'live';
  const unreadRef = useRef(false);
  unreadRef.current = error !== undefined && data === undefined;
  useEffect(() => {
    if (live && unreadRef.current) void load(range, false);
  }, [live, load, range]);

  const hasAnyData =
    data !== undefined &&
    (data.totals.total > 0 || data.unreportedCount > 0 || data.byModel.length > 0);
  const hitRate = data ? cacheHitPercent(data.totals) : undefined;

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerBackTitle: t('nav.settings'),
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerTintColor: theme.color['text.primary'],
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        contentContainerStyle={{
          padding: theme.space['4'],
          paddingBottom: theme.space['4'] + insets.bottom,
          gap: theme.space['4'],
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void load(range, true)}
            tintColor={theme.color.accent}
          />
        }
      >
        <Text
          accessibilityRole="header"
          style={[
            textStyle(theme, 'display', 'semibold'),
            { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
          ]}
        >
          {t('settings.usage.title')}
        </Text>

        {state.connection === 'reconnecting' && data !== undefined && (
          <OfflineBanner message={t('needsYou.offline')} />
        )}

        <SegmentedControl
          accessibilityLabel={t('settings.usage.rangeLabel')}
          surface="grouped"
          options={rangeOptions}
          value={range}
          onChange={setRange}
        />

        {error && (
          <View style={{ gap: theme.space['3'] }}>
            <Alert message={error} />
            <Button variant="secondary" onPress={() => void load(range, false)}>
              {t('settings.usage.retry')}
            </Button>
          </View>
        )}

        {loading && data === undefined && !error ? (
          <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
            <SkeletonRows />
          </Card>
        ) : data !== undefined && !hasAnyData ? (
          <Card
            style={{
              borderWidth: 0,
              padding: theme.space['6'],
              alignItems: 'center',
              gap: theme.space['2'],
            }}
          >
            <ChartBar size={24} color={theme.color['text.muted']} />
            <Text
              style={[
                textStyle(theme, 'heading', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('settings.usage.emptyTitle')}
            </Text>
            <Text
              style={[
                textStyle(theme, 'body', 'regular'),
                { color: theme.color['text.muted'], textAlign: 'center' },
              ]}
            >
              {range === 'all' ? t('settings.usage.emptyBody') : t('settings.usage.rangeEmpty')}
            </Text>
          </Card>
        ) : (
          data !== undefined && (
            <>
              {/* Overview & Trend */}
              <Card style={{ borderWidth: 0, padding: theme.space['4'] }}>
                <View style={[styles.inlineRow, { gap: theme.space['2'], alignItems: 'baseline' }]}>
                  <Text
                    style={[
                      monoStyle(theme, 'display'),
                      styles.tabular,
                      { color: theme.color['text.primary'], fontWeight: '600' },
                    ]}
                  >
                    {formatTokens(data.totals.total)}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'body', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.usage.unit')}
                  </Text>
                </View>

                <View
                  style={[
                    styles.metricsGrid,
                    {
                      marginTop: theme.space['4'],
                      paddingTop: theme.space['4'],
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: theme.color.line,
                      gap: theme.space['3'],
                    },
                  ]}
                >
                  <View style={styles.metricCell}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('settings.usage.input')}
                    </Text>
                    <Text
                      style={[
                        monoStyle(theme, 'body'),
                        styles.tabular,
                        { color: theme.color['text.primary'], fontWeight: '600' },
                      ]}
                    >
                      {formatTokens(data.totals.input)}
                    </Text>
                  </View>

                  <View style={styles.metricCell}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('settings.usage.cacheRead')}
                    </Text>
                    <Text
                      style={[
                        monoStyle(theme, 'body'),
                        styles.tabular,
                        { color: theme.color['text.primary'], fontWeight: '600' },
                      ]}
                    >
                      {hitRate !== undefined
                        ? t('settings.usage.cacheWithRate', {
                            tokens: formatTokens(data.totals.cacheRead),
                            rate: hitRate,
                          })
                        : formatTokens(data.totals.cacheRead)}
                    </Text>
                  </View>

                  <View style={styles.metricCell}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('settings.usage.output')}
                    </Text>
                    <Text
                      style={[
                        monoStyle(theme, 'body'),
                        styles.tabular,
                        { color: theme.color['text.primary'], fontWeight: '600' },
                      ]}
                    >
                      {formatTokens(data.totals.output)}
                    </Text>
                  </View>

                  <View style={styles.metricCell}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('settings.usage.calls')}
                    </Text>
                    <Text
                      style={[
                        monoStyle(theme, 'body'),
                        styles.tabular,
                        { color: theme.color['text.primary'], fontWeight: '600' },
                      ]}
                    >
                      {t('settings.usage.callsValue', { count: data.totals.calls })}
                    </Text>
                  </View>
                </View>

                {data.totals.total > 0 && <TrendBars summary={data} />}

                {data.unreportedCount > 0 && (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'], marginTop: theme.space['3'] },
                    ]}
                  >
                    {t('settings.usage.unreportedNote', { count: data.unreportedCount })}
                  </Text>
                )}
              </Card>

              {/* By Source */}
              {data.bySource.length > 0 && (
                <View style={{ gap: theme.space['2'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                    ]}
                  >
                    {t('settings.usage.section.source')}
                  </Text>
                  <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
                    {data.bySource.map((item, idx) => (
                      <SourceRow
                        key={item.group}
                        item={item}
                        totalTokens={data.totals.total}
                        divider={idx > 0}
                        bgOpen={bgOpen}
                        onToggleBg={() => setBgOpen((open) => !open)}
                      />
                    ))}
                  </Card>
                </View>
              )}

              {/* By Model */}
              {data.byModel.length > 0 && (
                <View style={{ gap: theme.space['2'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                    ]}
                  >
                    {t('settings.usage.section.model')}
                  </Text>
                  <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
                    {data.byModel.map((item, idx) => (
                      <ModelRow
                        key={`${item.runtime}:${item.provider ?? ''}:${item.model ?? ''}:${item.reported ? '1' : '0'}`}
                        item={item}
                        divider={idx > 0}
                      />
                    ))}
                  </Card>
                </View>
              )}

              {/* Top Tasks */}
              {data.topTasks.length > 0 && (
                <View style={{ gap: theme.space['2'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                    ]}
                  >
                    {t('settings.usage.section.topTasks')}
                  </Text>
                  <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
                    {data.topTasks.map((task, idx) => {
                      const hit = cacheHitPercent(task.usage);
                      return (
                        <Pressable
                          key={task.taskId}
                          accessibilityRole="button"
                          onPress={() =>
                            router.push({
                              pathname: '/tasks/[id]',
                              params: { id: task.taskId, from: 'settings' },
                            })
                          }
                          style={({ pressed }) => [
                            {
                              minHeight: theme.size.touch,
                              paddingHorizontal: theme.space['4'],
                              paddingVertical: theme.space['3'],
                              gap: theme.space['1'],
                              borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                              borderTopColor: theme.color.line,
                              backgroundColor: pressed
                                ? theme.color['surface.sunken']
                                : 'transparent',
                            },
                          ]}
                        >
                          <View style={styles.rowTop}>
                            <Text
                              numberOfLines={1}
                              style={[
                                textStyle(theme, 'body', 'semibold'),
                                { color: theme.color['text.primary'], flex: 1 },
                              ]}
                            >
                              {task.title}
                            </Text>
                            <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                              <Text
                                style={[
                                  monoStyle(theme, 'body'),
                                  styles.tabular,
                                  { color: theme.color['text.primary'], fontWeight: '600' },
                                ]}
                              >
                                {formatTokens(task.usage.total)}
                              </Text>
                              <CaretRight size={14} color={theme.color['text.muted']} />
                            </View>
                          </View>
                          <View style={styles.rowSub}>
                            <Text
                              numberOfLines={1}
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                { color: theme.color['text.muted'], flex: 1 },
                              ]}
                            >
                              {t('settings.usage.taskMeta', {
                                runtime: task.model
                                  ? `${task.runtime} · ${task.model}`
                                  : task.runtime,
                                turns: task.turnCount,
                                when: dayAndTime(task.updatedAt),
                              })}
                            </Text>
                            {hit !== undefined && (
                              <Text
                                style={[
                                  monoStyle(theme, 'caption'),
                                  styles.tabular,
                                  { color: theme.color['text.muted'] },
                                ]}
                              >
                                {t('settings.usage.cacheHitShort', { rate: hit })}
                              </Text>
                            )}
                          </View>
                        </Pressable>
                      );
                    })}
                  </Card>
                </View>
              )}
            </>
          )
        )}
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: { flex: 1 },
  inlineRow: { flexDirection: 'row', alignItems: 'center' },
  tabular: { fontVariant: ['tabular-nums'] },
  metricsGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  metricCell: { width: '46%', gap: 2 },
  trendHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
  },
  barsRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  barCol: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
    paddingVertical: 2,
  },
  barTrack: {
    width: '100%',
    height: 60,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  rowTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 12,
  },
  rowSub: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
  },
  progressTrack: {
    height: 4,
    width: '100%',
    overflow: 'hidden',
  },
});
