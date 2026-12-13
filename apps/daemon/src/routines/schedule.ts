// When a routine runs: once at a time, every day at a time (optionally weekdays only, or only on
// chosen days of the week), or every so many minutes. Times of day are in this machine's time zone, the user's own.
import type { RoutineSchedule } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';

/** Checks more often than this would be noise, and spend the user's quota. */
export const MIN_EVERY_MINUTES = 15;
const MAX_EVERY_MINUTES = 7 * 24 * 60;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

const WORKDAYS = [1, 2, 3, 4, 5];
const DAY_NAMES = [
  'routine.day.monday',
  'routine.day.tuesday',
  'routine.day.wednesday',
  'routine.day.thursday',
  'routine.day.friday',
  'routine.day.saturday',
  'routine.day.sunday',
] as const;

/** Days of the week, Monday 1 to Sunday 7, in order and once each; undefined when not valid. */
function parseDays(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) return undefined;
  return [...new Set(value as number[])].sort((a, b) => a - b);
}

/** A schedule from untrusted input, such as a tool call or a request body. */
export function parseSchedule(value: unknown): RoutineSchedule {
  const v = value as Record<string, unknown> | null;
  if (v?.['type'] === 'once' && typeof v['at'] === 'string' && !Number.isNaN(Date.parse(v['at'])))
    return { type: 'once', at: new Date(v['at']).toISOString() };
  if (v?.['type'] === 'daily' && typeof v['time'] === 'string' && TIME.test(v['time'])) {
    const time = v['time'];
    if (v['days'] === undefined || v['days'] === null)
      return { type: 'daily', time, weekdays: v['weekdays'] === true };
    const days = parseDays(v['days']);
    if (!days) throw new UserError(t('routine.badSchedule', { min: MIN_EVERY_MINUTES }));
    // The whole week and Monday to Friday already have their own form; keep one way to say each.
    if (days.length === 7) return { type: 'daily', time, weekdays: false };
    if (days.join() === WORKDAYS.join()) return { type: 'daily', time, weekdays: true };
    return { type: 'daily', time, weekdays: false, days };
  }
  if (
    v?.['type'] === 'every' &&
    typeof v['minutes'] === 'number' &&
    Number.isInteger(v['minutes']) &&
    v['minutes'] >= MIN_EVERY_MINUTES &&
    v['minutes'] <= MAX_EVERY_MINUTES
  )
    return { type: 'every', minutes: v['minutes'] };
  throw new UserError(t('routine.badSchedule', { min: MIN_EVERY_MINUTES }));
}

/** Monday 1 to Sunday 7. */
const dayOfWeek = (date: Date) => date.getDay() || 7;

function runsOn(schedule: Extract<RoutineSchedule, { type: 'daily' }>, date: Date): boolean {
  const days = schedule.days ?? (schedule.weekdays ? WORKDAYS : undefined);
  return !days || days.includes(dayOfWeek(date));
}

/** The first run strictly after `after`; undefined when a one-off has passed. */
export function nextRun(schedule: RoutineSchedule, after: number): number | undefined {
  if (schedule.type === 'once') {
    const at = Date.parse(schedule.at);
    return at > after ? at : undefined;
  }
  if (schedule.type === 'every') return after + schedule.minutes * 60_000;
  const [hours, minutes] = schedule.time.split(':').map(Number) as [number, number];
  const day = new Date(after);
  for (let i = 0; i < 8; i++) {
    const candidate = new Date(
      day.getFullYear(),
      day.getMonth(),
      day.getDate() + i,
      hours,
      minutes,
    );
    if (candidate.getTime() > after && runsOn(schedule, candidate)) return candidate.getTime();
  }
  return undefined;
}

/** Switching a one-off back on after its time would leave it on and never run it. */
export function assertCanResume(schedule: RoutineSchedule, now = Date.now()): void {
  if (nextRun(schedule, now) === undefined) throw new UserError(t('routine.resumeInThePast'));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "工作日 09:00", "每周一、周五 17:00", "每 60 分钟", "11月27日 15:00". */
export function describeSchedule(schedule: RoutineSchedule): string {
  if (schedule.type === 'every') return t('routine.when.every', { minutes: schedule.minutes });
  if (schedule.type === 'daily' && schedule.days)
    return t('routine.when.weekly', {
      days: schedule.days
        .map((day) => DAY_NAMES[day - 1])
        .filter((key) => key !== undefined)
        .map((key) => t(key))
        .join('、'),
      time: schedule.time,
    });
  if (schedule.type === 'daily')
    return t(schedule.weekdays ? 'routine.when.weekdays' : 'routine.when.daily', {
      time: schedule.time,
    });
  const at = new Date(schedule.at);
  if (Number.isNaN(at.getTime())) return '';
  return t('routine.when.once', {
    month: at.getMonth() + 1,
    day: at.getDate(),
    time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
  });
}

/** The local time and zone, so the assistant can turn "tomorrow at 3 p.m." into a time. */
export function localNow(now = new Date()): string {
  const offset = -now.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return `${date}T${time}${zone} (${days[now.getDay()]}, ${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}
