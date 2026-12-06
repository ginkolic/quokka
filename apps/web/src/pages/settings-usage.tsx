// Settings -> Safety & record -> Usage (DESIGN 1, 2, 5, 6, 7, 10, 12, 13, 14):
// Local token consumption overview with range switching, trend bars, attribution by source
// (expandable background sub-sources), model/runtime breakdown (explicitly marking unreported
// external runtimes without faking 0), and top tasks linking directly to Task detail.
import {
  cacheHitPercent,
  defaultSelectedBucketIndex,
  formatExactTokens,
  formatTokens,
  formatUsageBucketLabel,
  usageGroupLabel,
  usageSharePercent,
  usageSourceLabel,
  usageSummary,
} from '@quokka/client-core';
import type { UsageModelItem, UsageRange, UsageSourceItem, UsageSummary } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretDown, CaretRight, ChartBar } from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { EmptyState, SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  cardClass,
  SegmentedControl,
  type SegmentedOption,
} from '../components/ui.tsx';
import { onLinkClick, taskPath } from '../lib/router.ts';
import { dayAndTime } from '../lib/time.ts';

function rangeOptions(): SegmentedOption<UsageRange>[] {
  return [
    { value: 'today', label: t('settings.usage.range.today') },
    { value: '7d', label: t('settings.usage.range.sevenDays') },
    { value: '30d', label: t('settings.usage.range.thirtyDays') },
    { value: 'all', label: t('settings.usage.range.all') },
  ];
}

function runtimeDisplayName(runtime: string): string {
  return runtime === 'assistant' ? t('settings.usage.runtimeAssistant') : runtime;
}

function TrendChart({ summary }: { summary: UsageSummary }) {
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
    <div className="mt-4 border-t border-line pt-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 text-caption text-text-muted">
        <span>{t('settings.usage.trendHeading')}</span>
        {activeBucket && (
          <span className="font-mono tabular-nums text-text-secondary">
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
          </span>
        )}
      </div>

      <div
        role="group"
        aria-label={t('settings.usage.trendHeading')}
        className={`flex items-end ${dense ? 'gap-1' : 'gap-2'}`}
      >
        {summary.series.map((bucket, idx) => {
          const isSelected = idx === activeIdx;
          const isLast = idx === count - 1;
          const label = formatUsageBucketLabel(bucket, summary.granularity, summary.range, isLast);
          const pct =
            bucket.usage.total > 0
              ? Math.max(8, Math.round((bucket.usage.total / maxTotal) * 100))
              : 0;
          const showAxisLabel =
            !dense || idx === 0 || isLast || idx === Math.floor(count / 2) || isSelected;

          return (
            <button
              key={bucket.key}
              type="button"
              aria-pressed={isSelected}
              aria-label={t('settings.usage.barAria', {
                label,
                tokens: formatExactTokens(bucket.usage.total),
              })}
              onClick={() => setSelectedIdx(idx)}
              className="group flex min-w-0 flex-1 flex-col items-center gap-1.5 rounded-mark py-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <span className="flex h-16 w-full max-w-11 items-end overflow-hidden border-b border-line">
                {pct > 0 && (
                  <span
                    className={`w-full rounded-t-mark transition-[height,background-color] duration-[var(--qk-motion-small)] ease-standard motion-reduce:transition-none ${
                      isSelected ? 'bg-accent' : 'bg-line group-hover:bg-text-muted'
                    }`}
                    style={{ height: `${pct}%` }}
                  />
                )}
              </span>
              <span
                className={`h-4 truncate text-caption ${
                  showAxisLabel
                    ? isSelected
                      ? 'font-medium text-text-primary'
                      : 'text-text-muted'
                    : 'opacity-0'
                }`}
              >
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SourceRow({
  item,
  totalTokens,
  bgOpen,
  onToggleBg,
}: {
  item: UsageSourceItem;
  totalTokens: number;
  bgOpen: boolean;
  onToggleBg: () => void;
}) {
  const share = usageSharePercent(item.usage.total, totalTokens);
  const label = usageGroupLabel(item.group);

  if (item.group === 'background') {
    const children = item.children ?? [];
    return (
      <div className="border-b border-line last:border-b-0">
        <button
          type="button"
          aria-expanded={bgOpen}
          onClick={onToggleBg}
          className="flex min-h-11 w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <div className="flex w-full items-baseline justify-between gap-3">
            <span className="inline-flex items-center gap-1.5 text-body font-semibold text-text-primary">
              {bgOpen ? (
                <CaretDown aria-hidden size={14} className="shrink-0 text-text-muted" />
              ) : (
                <CaretRight aria-hidden size={14} className="shrink-0 text-text-muted" />
              )}
              <span>{label}</span>
            </span>
            <span className="font-mono text-body font-semibold tabular-nums text-text-primary">
              {formatTokens(item.usage.total)}
            </span>
          </div>
          <div className="flex w-full flex-wrap items-baseline justify-between gap-2 text-caption text-text-muted">
            <span>{t('settings.usage.group.backgroundMeta')}</span>
            <span className="font-mono tabular-nums">
              {t('settings.usage.share', { percent: share })}
            </span>
          </div>
          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-surface-sunken">
            <div className="h-full rounded-full bg-text-muted" style={{ width: `${share}%` }} />
          </div>
        </button>

        {bgOpen && children.length > 0 && (
          <ul className="divide-y divide-line border-t border-line bg-surface-page px-4 pl-8">
            {children.map((child) => (
              <li
                key={child.source}
                className="flex items-baseline justify-between gap-3 py-2 text-secondary text-text-secondary"
              >
                <span>
                  {t('settings.usage.subSourceMeta', {
                    label: usageSourceLabel(child.source),
                    calls: child.usage.calls,
                  })}
                </span>
                <span className="font-mono tabular-nums text-text-primary">
                  {formatTokens(child.usage.total)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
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
    <div className="flex flex-col gap-1.5 border-b border-line px-4 py-3 last:border-b-0">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-body font-semibold text-text-primary">{label}</span>
        <span className="font-mono text-body font-semibold tabular-nums text-text-primary">
          {formatTokens(item.usage.total)}
        </span>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-caption text-text-muted">
        <span className="tabular-nums">{meta}</span>
        <span className="font-mono tabular-nums">
          {t('settings.usage.share', { percent: share })}
        </span>
      </div>
      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-surface-sunken">
        <div className="h-full rounded-full bg-accent" style={{ width: `${share}%` }} />
      </div>
    </div>
  );
}

function ModelRow({ item }: { item: UsageModelItem }) {
  const runtimeLabel = runtimeDisplayName(item.runtime);
  const title = item.model ?? t('settings.usage.runtimeDefault', { runtime: runtimeLabel });
  const hitRate = item.reported ? cacheHitPercent(item.usage) : undefined;

  if (!item.reported) {
    return (
      <li className="flex flex-col gap-1 px-4 py-3">
        <div className="flex items-baseline justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate font-mono text-body font-medium text-text-secondary">
              {item.model ?? runtimeLabel}
            </span>
            <span className="rounded-mark bg-surface-sunken px-1.5 py-0.5 text-caption text-text-secondary">
              {runtimeLabel}
            </span>
          </div>
          <span className="shrink-0 text-secondary text-text-muted">
            {t('settings.usage.unreported')}
          </span>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-caption text-text-muted">
          <span>{t('settings.usage.modelUnreportedMeta', { count: item.unreportedCount })}</span>
          <span>{t('settings.usage.unreportedExcluded')}</span>
        </div>
      </li>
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
    <li className="flex flex-col gap-1 px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-mono text-body font-semibold text-text-primary">
            {title}
          </span>
          <span className="rounded-mark bg-surface-sunken px-1.5 py-0.5 text-caption text-text-secondary">
            {runtimeLabel}
          </span>
        </div>
        <span className="shrink-0 font-mono text-body font-semibold tabular-nums text-text-primary">
          {formatTokens(item.usage.total)}
        </span>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-caption text-text-muted">
        <span className="tabular-nums">{meta}</span>
        {hitRate !== undefined && (
          <span className="font-mono tabular-nums">
            {t('settings.usage.cacheHitShort', { rate: hitRate })}
          </span>
        )}
      </div>
    </li>
  );
}

export function UsageSection({ fetcher = usageSummary }: { fetcher?: typeof usageSummary }) {
  const [range, setRange] = useState<UsageRange>('7d');
  const [data, setData] = useState<UsageSummary | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  const [bgOpen, setBgOpen] = useState(true);
  const sourceHeadingId = useId();
  const modelHeadingId = useId();
  const taskHeadingId = useId();

  const load = useCallback(
    async (targetRange: UsageRange) => {
      setLoading(true);
      setError(undefined);
      const res = await fetcher({ range: targetRange });
      if (res.ok) {
        setData(res.value);
      } else {
        setError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.usage.failed')),
        );
      }
      setLoading(false);
    },
    [fetcher],
  );

  useEffect(() => {
    void load(range);
  }, [load, range]);

  const hasAnyData =
    data !== undefined &&
    (data.totals.total > 0 || data.unreportedCount > 0 || data.byModel.length > 0);
  const hitRate = data ? cacheHitPercent(data.totals) : undefined;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          aria-label={t('settings.usage.rangeLabel')}
          options={rangeOptions()}
          value={range}
          onChange={setRange}
        />
      </div>

      {error && (
        <div className="flex flex-col gap-3">
          <Alert message={error} />
          <div>
            <Button variant="secondary" onClick={() => void load(range)}>
              {t('settings.usage.retry')}
            </Button>
          </div>
        </div>
      )}

      {loading && data === undefined && !error ? (
        <div aria-busy className={`${cardClass} overflow-hidden`}>
          <p className="sr-only">{t('settings.loading')}</p>
          <SkeletonRows />
        </div>
      ) : data !== undefined && !hasAnyData ? (
        <div className={`${cardClass} px-4 py-8`}>
          <EmptyState icon={ChartBar} title={t('settings.usage.emptyTitle')}>
            {range === 'all' ? t('settings.usage.emptyBody') : t('settings.usage.rangeEmpty')}
          </EmptyState>
        </div>
      ) : (
        data !== undefined && (
          <>
            {/* Overview & Trend Card */}
            <section aria-label={t('settings.usage.summaryHeading')} className={`${cardClass} p-5`}>
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-mono text-display font-semibold tabular-nums text-text-primary">
                  {formatTokens(data.totals.total)}
                </span>
                <span className="text-body text-text-muted">{t('settings.usage.unit')}</span>
              </div>

              <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-line pt-4 tablet:grid-cols-4">
                <div className="flex flex-col gap-0.5">
                  <dt className="text-caption text-text-muted">{t('settings.usage.input')}</dt>
                  <dd className="font-mono text-body font-semibold tabular-nums text-text-primary">
                    {formatTokens(data.totals.input)}
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-caption text-text-muted">{t('settings.usage.cacheRead')}</dt>
                  <dd className="font-mono text-body font-semibold tabular-nums text-text-primary">
                    {hitRate !== undefined
                      ? t('settings.usage.cacheWithRate', {
                          tokens: formatTokens(data.totals.cacheRead),
                          rate: hitRate,
                        })
                      : formatTokens(data.totals.cacheRead)}
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-caption text-text-muted">{t('settings.usage.output')}</dt>
                  <dd className="font-mono text-body font-semibold tabular-nums text-text-primary">
                    {formatTokens(data.totals.output)}
                  </dd>
                </div>
                <div className="flex flex-col gap-0.5">
                  <dt className="text-caption text-text-muted">{t('settings.usage.calls')}</dt>
                  <dd className="font-mono text-body font-semibold tabular-nums text-text-primary">
                    {t('settings.usage.callsValue', { count: data.totals.calls })}
                  </dd>
                </div>
              </dl>

              {data.totals.total > 0 && <TrendChart summary={data} />}

              {data.unreportedCount > 0 && (
                <p className="mt-3 text-caption text-text-muted">
                  {t('settings.usage.unreportedNote', { count: data.unreportedCount })}
                </p>
              )}
            </section>

            {/* By Source */}
            {data.bySource.length > 0 && (
              <section aria-labelledby={sourceHeadingId} className="flex flex-col gap-2">
                <h3
                  id={sourceHeadingId}
                  className="px-1 text-secondary font-medium text-text-secondary"
                >
                  {t('settings.usage.section.source')}
                </h3>
                <div className={`${cardClass} overflow-hidden`}>
                  {data.bySource.map((item) => (
                    <SourceRow
                      key={item.group}
                      item={item}
                      totalTokens={data.totals.total}
                      bgOpen={bgOpen}
                      onToggleBg={() => setBgOpen((open) => !open)}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* By Model & Runtime */}
            {data.byModel.length > 0 && (
              <section aria-labelledby={modelHeadingId} className="flex flex-col gap-2">
                <h3
                  id={modelHeadingId}
                  className="px-1 text-secondary font-medium text-text-secondary"
                >
                  {t('settings.usage.section.model')}
                </h3>
                <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
                  {data.byModel.map((item) => (
                    <ModelRow
                      key={`${item.runtime}:${item.provider ?? ''}:${item.model ?? ''}:${item.reported ? '1' : '0'}`}
                      item={item}
                    />
                  ))}
                </ul>
              </section>
            )}

            {/* Top Tasks */}
            {data.topTasks.length > 0 && (
              <section aria-labelledby={taskHeadingId} className="flex flex-col gap-2">
                <h3
                  id={taskHeadingId}
                  className="px-1 text-secondary font-medium text-text-secondary"
                >
                  {t('settings.usage.section.topTasks')}
                </h3>
                <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
                  {data.topTasks.map((task) => {
                    const href = taskPath(task.taskId);
                    const hit = cacheHitPercent(task.usage);
                    return (
                      <li key={task.taskId}>
                        <a
                          href={href}
                          onClick={onLinkClick(href, 'settings')}
                          className="flex min-h-11 flex-col gap-1 px-4 py-3 transition-colors hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                        >
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="min-w-0 truncate text-body font-semibold text-text-primary">
                              {task.title}
                            </span>
                            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-body font-semibold tabular-nums text-text-primary">
                              <span>{formatTokens(task.usage.total)}</span>
                              <CaretRight aria-hidden size={14} className="text-text-muted" />
                            </span>
                          </div>
                          <div className="flex flex-wrap items-baseline justify-between gap-2 text-caption text-text-muted">
                            <span>
                              {t('settings.usage.taskMeta', {
                                runtime: task.model
                                  ? `${task.runtime} · ${task.model}`
                                  : task.runtime,
                                turns: task.turnCount,
                                when: dayAndTime(task.updatedAt),
                              })}
                            </span>
                            {hit !== undefined && (
                              <span className="font-mono tabular-nums">
                                {t('settings.usage.cacheHitShort', { rate: hit })}
                              </span>
                            )}
                          </div>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </>
        )
      )}
    </div>
  );
}
