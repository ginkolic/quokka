// "3 小时前" and friends, from the platform's own locale data when available
// (falling back to @quokka/strings on runtimes without Intl.RelativeTimeFormat, e.g. Android Hermes).
import { t } from '@quokka/strings';

type RelativeUnit = 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute';
type RelativeKey = `time.rel.${RelativeUnit}${'Past' | 'Future'}`;

const intlFormat =
  typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
    ? new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })
    : null;

const UNITS: [RelativeUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

function formatFallback(value: number, unit: RelativeUnit): string {
  if (value === 0) return t('time.rel.now');
  const key: RelativeKey = `time.rel.${unit}${value < 0 ? 'Past' : 'Future'}`;
  return t(key, { n: Math.abs(value) });
}

export function relativeTime(iso: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  for (const [unit, size] of UNITS)
    if (Math.abs(seconds) >= size) {
      const value = Math.round(seconds / size);
      return intlFormat ? intlFormat.format(value, unit) : formatFallback(value, unit);
    }
  return intlFormat ? intlFormat.format(0, 'minute') : formatFallback(0, 'minute');
}

/** "12 分钟", "1 小时 5 分钟": how long something has been going. */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return t('time.lessThanMinute');
  if (minutes < 60) return t('time.minutes', { n: minutes });
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? t('time.wholeHours', { h }) : t('time.hours', { h, m });
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "09:00": local wall-clock time on this device. */
export function clockTime(iso: string): string {
  const at = new Date(iso);
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** "2026-11-29": local calendar day key for grouping entries by day. */
export function dayKey(iso: string): string {
  const at = new Date(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** ISO timestamp for local midnight (00:00:00.000) of the calendar day containing `now`. */
export function localDayStartIso(now = Date.now()): string {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

/** "今天", "昨天", "11月27日" (or with year when not this year), on this device's clock. */
export function dayHeading(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const current = new Date(now);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(at) - day(current)) / 86_400_000);
  if (diff === 0) return t('time.dayToday');
  if (diff === 1) return t('time.dayTomorrow');
  if (diff === -1) return t('time.dayYesterday');
  if (at.getFullYear() !== current.getFullYear())
    return t('time.dayDateYear', {
      year: at.getFullYear(),
      month: at.getMonth() + 1,
      day: at.getDate(),
    });
  return t('time.dayDate', { month: at.getMonth() + 1, day: at.getDate() });
}

/** "今天 09:00", "明天 09:00", "11月27日 09:00": a moment near now, on this device's clock. */
export function dayAndTime(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const time = clockTime(iso);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(at) - day(new Date(now))) / 86_400_000);
  if (diff === 0) return t('time.today', { time });
  if (diff === 1) return t('time.tomorrow', { time });
  if (diff === -1) return t('time.yesterday', { time });
  return t('time.date', { month: at.getMonth() + 1, day: at.getDate(), time });
}
