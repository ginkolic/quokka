// Pure token usage formatting and display helpers shared by Web, Desktop, and Mobile.
import type {
  TokenUsage,
  UsageBucket,
  UsageGranularity,
  UsageRange,
  UsageSource,
  UsageSourceGroup,
} from '@quokka/protocol';
import { t } from '@quokka/strings';

/**
 * Format a token count compactly for tabular display:
 * - `< 1,000`: exact integer (e.g. `0`, `842`)
 * - `1,000 .. 999,949`: `1.0K` .. `999.9K`
 * - `>= 999,950`: `1.00M` .. `14.9M` (2 decimals under 10M, 1 decimal under 100M, integer above)
 */
export function formatTokens(count: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(count) ? count : 0));
  if (n < 1_000) return String(n);
  if (n < 999_950) {
    if (n >= 100_000) return `${Math.round(n / 1_000)}K`;
    const tenths = Math.round(n / 100);
    return `${(tenths / 10).toFixed(tenths % 10 === 0 ? 0 : 1)}K`;
  }
  const m = n / 1_000_000;
  if (m < 10) return `${m.toFixed(2).replace(/\.?0+$/, '')}M`;
  if (m < 100) return `${m.toFixed(1).replace(/\.0$/, '')}M`;
  return `${Math.round(m)}M`;
}

/** Exact integer string with thousands separators for accessible labels and detail tooltips. */
export function formatExactTokens(count: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(count) ? count : 0));
  return n.toLocaleString('en-US');
}

/** Prompt cache read hit rate percentage (`cacheRead / totalPromptInput`), or undefined if no prompt input. */
export function cacheHitPercent(
  usage: Pick<TokenUsage, 'input' | 'cacheRead' | 'cacheWrite'>,
): number | undefined {
  const promptTotal =
    Math.max(0, usage.input) + Math.max(0, usage.cacheRead) + Math.max(0, usage.cacheWrite);
  if (promptTotal <= 0 || usage.cacheRead <= 0) return undefined;
  return Math.round((usage.cacheRead / promptTotal) * 100);
}

/** Share percentage of a part relative to total (0..100). */
export function usageSharePercent(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.min(100, Math.max(1, Math.round((part / total) * 100)));
}

const WEEKDAY_KEYS = [
  'settings.usage.weekday.sun',
  'settings.usage.weekday.mon',
  'settings.usage.weekday.tue',
  'settings.usage.weekday.wed',
  'settings.usage.weekday.thu',
  'settings.usage.weekday.fri',
  'settings.usage.weekday.sat',
] as const;

export type UsageWeekdayKey = (typeof WEEKDAY_KEYS)[number];

/** Weekday label key for a `YYYY-MM-DD` bucket key (used in 7-day axis). */
export function weekdayLabelKeyForDayKey(key: string): UsageWeekdayKey | undefined {
  const match = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return undefined;
  const day = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  ).getUTCDay();
  return WEEKDAY_KEYS[day];
}

/** Format a compact axis label for one usage trend bucket using `@quokka/strings`. */
export function formatUsageBucketLabel(
  bucket: UsageBucket,
  granularity: UsageGranularity,
  range: UsageRange,
  isLast: boolean,
): string {
  if (granularity === '4h') {
    return t('settings.usage.bucket.hour', { hour: bucket.key });
  }
  if (granularity === 'day') {
    if (isLast) return t('settings.usage.bucket.today');
    if (range === '7d') {
      const wd = weekdayLabelKeyForDayKey(bucket.key);
      if (wd) return t(wd);
    }
    const match = bucket.key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
      return t('settings.usage.bucket.monthDay', {
        month: Number(match[2]),
        day: Number(match[3]),
      });
    }
    return t('settings.usage.bucket.raw', { label: bucket.key });
  }
  if (granularity === 'month') {
    const match = bucket.key.match(/^(\d{4})-(\d{2})$/);
    if (match) {
      return t('settings.usage.bucket.month', { month: Number(match[2]) });
    }
  }
  return t('settings.usage.bucket.raw', { label: bucket.key });
}

export function usageGroupLabel(group: UsageSourceGroup): string {
  switch (group) {
    case 'task':
      return t('settings.usage.group.task');
    case 'assistant':
      return t('settings.usage.group.assistant');
    case 'background':
      return t('settings.usage.group.background');
  }
}

export function usageSourceLabel(source: UsageSource): string {
  switch (source) {
    case 'assistant':
      return t('settings.usage.source.assistant');
    case 'task':
      return t('settings.usage.source.task');
    case 'routine-check':
      return t('settings.usage.source.routineCheck');
    case 'approval-judge':
      return t('settings.usage.source.approvalJudge');
    case 'epoch-summary':
      return t('settings.usage.source.epochSummary');
    case 'dreaming':
      return t('settings.usage.source.dreaming');
    case 'warm-precompute':
      return t('settings.usage.source.warmPrecompute');
  }
}

/** Pick the most informative default bucket to highlight: peak non-zero bucket, or the last bucket. */
export function defaultSelectedBucketIndex(series: readonly UsageBucket[]): number {
  if (series.length === 0) return -1;
  let bestIdx = series.length - 1;
  let bestVal = 0;
  for (let i = 0; i < series.length; i++) {
    const val = series[i]!.usage.total;
    if (val > bestVal) {
      bestVal = val;
      bestIdx = i;
    }
  }
  return bestIdx;
}
