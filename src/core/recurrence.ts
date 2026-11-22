import { Temporal } from '@js-temporal/polyfill';
import type { CustomSchedule, Recurrence, Settings } from './model';

export const resolveTimezone = (zone: string): string =>
  zone === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
export function validateTime(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    throw new Error('Use a valid 24-hour time, such as 09:30.');
}
export function validateTimezone(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 100) throw new Error('Choose a valid timezone.');
  try {
    Temporal.Now.instant().toZonedDateTimeISO(resolveTimezone(value));
  } catch {
    throw new Error('Choose a valid timezone.');
  }
}
export function validateRecurrence(value: unknown): asserts value is Recurrence {
  if (
    !object(value) ||
    !['hourly', 'daily', 'weekly', 'monthly', 'yearly', 'interval'].includes(
      String(value.frequency),
    )
  )
    throw new Error('Unsupported recurrence.');
  validateTime(value.time);
  validateTimezone(value.timezone);
  if (
    value.timeSource !== undefined &&
    (!['morning', 'evening'].includes(String(value.timeSource)) || value.frequency === 'hourly')
  )
    throw new Error('Choose a fixed time or a morning/evening default for this recurrence.');
  if (
    value.frequency === 'weekly' &&
    (!Array.isArray(value.weekdays) ||
      !value.weekdays.length ||
      value.weekdays.length > 7 ||
      value.weekdays.some((d) => !integer(d, 0, 6)) ||
      new Set(value.weekdays).size !== value.weekdays.length)
  )
    throw new Error('Choose distinct weekdays.');
  if (value.frequency === 'monthly' && value.days !== undefined) {
    if (
      !Array.isArray(value.days) ||
      !value.days.length ||
      value.days.length > 31 ||
      value.days.some((d) => !integer(d, 1, 31)) ||
      new Set(value.days).size !== value.days.length
    )
      throw new Error('Choose distinct month days from 1 through 31.');
  } else if (['monthly', 'yearly'].includes(String(value.frequency)) && !integer(value.day, 1, 31))
    throw new Error('Choose a day from 1 through 31.');
  if (value.frequency === 'yearly' && !integer(value.month, 1, 12))
    throw new Error('Choose a month from 1 through 12.');
  if (value.frequency === 'interval') {
    if (!integer(value.intervalDays, 1, 3660) || typeof value.anchorDate !== 'string')
      throw new Error('Intervals need a starting date and 1–3660 days.');
    validateDate(value.anchorDate);
  }
  if (value.until !== undefined) validateDate(value.until);
  if (value.untilInstant !== undefined && !integer(value.untilInstant, 0, 8.64e15))
    throw new Error('Invalid absolute recurrence cutoff.');
}
export function validateDate(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Error('Use an ISO calendar date.');
  try {
    Temporal.PlainDate.from(value, { overflow: 'reject' });
  } catch {
    throw new Error('Invalid calendar date.');
  }
}
export function wallTime(date: string, time: string, timezone: string): number {
  validateDate(date);
  validateTime(time);
  validateTimezone(timezone);
  return Temporal.PlainDate.from(date)
    .toPlainDateTime(Temporal.PlainTime.from(time))
    .toZonedDateTime(resolveTimezone(timezone), { disambiguation: 'compatible' }).epochMilliseconds;
}
/** Strictly after `after`. Gaps move forward, folds use the earlier instant. */
export function effectiveRecurrence(rule: Recurrence, settings: Settings): Recurrence {
  validateRecurrence(rule);
  if (!rule.timeSource) return rule;
  const time = settings[rule.timeSource];
  validateTime(time);
  return { ...rule, time };
}
export function nextOccurrence(
  rule: Recurrence,
  after: number,
  settings?: Settings,
): number | null {
  validateRecurrence(rule);
  if (settings) rule = effectiveRecurrence(rule, settings);
  if (!Number.isFinite(after) || Math.abs(after) > 8.64e15)
    throw new Error('Invalid reference time.');
  if (rule.untilInstant !== undefined && after >= rule.untilInstant) return null;
  const local = Temporal.Instant.fromEpochMilliseconds(Math.trunc(after)).toZonedDateTimeISO(
    resolveTimezone(rule.timezone),
  );
  const today = local.toPlainDate();
  const end = rule.until ? Temporal.PlainDate.from(rule.until) : undefined;
  const at = (date: Temporal.PlainDate): number | null => {
    if (end && Temporal.PlainDate.compare(date, end) > 0) return null;
    const candidate = date
      .toPlainDateTime(Temporal.PlainTime.from(rule.time))
      .toZonedDateTime(resolveTimezone(rule.timezone), {
        disambiguation: 'compatible',
      }).epochMilliseconds;
    return rule.untilInstant !== undefined && candidate > rule.untilInstant ? null : candidate;
  };
  if (end && Temporal.PlainDate.compare(today, end) > 0) return null;
  if (rule.frequency === 'hourly') {
    const minute = Number(rule.time.split(':')[1]);
    let candidate = local.with({
      minute,
      second: 0,
      millisecond: 0,
      microsecond: 0,
      nanosecond: 0,
    });
    if (candidate.epochMilliseconds <= after) candidate = candidate.add({ hours: 1 });
    if (end && Temporal.PlainDate.compare(candidate.toPlainDate(), end) > 0) return null;
    return rule.untilInstant !== undefined && candidate.epochMilliseconds > rule.untilInstant
      ? null
      : candidate.epochMilliseconds;
  } else if (rule.frequency === 'monthly' || rule.frequency === 'yearly') {
    for (let step = 0; step < 3; step++) {
      const base =
        rule.frequency === 'monthly'
          ? today.with({ day: 1 }).add({ months: step })
          : Temporal.PlainDate.from({ year: today.year + step, month: rule.month!, day: 1 });
      const days = rule.frequency === 'monthly' ? (rule.days ?? [rule.day!]) : [rule.day!];
      for (const day of [...new Set(days.map((d) => Math.min(d, base.daysInMonth)))].sort(
        (a, b) => a - b,
      )) {
        const candidate = at(base.with({ day }));
        if (candidate === null) return null;
        if (candidate > after) return candidate;
      }
    }
  } else if (rule.frequency === 'interval') {
    const anchor = Temporal.PlainDate.from(rule.anchorDate!);
    const elapsed = anchor.until(today, { largestUnit: 'day' }).days;
    let n = Math.max(0, Math.floor(elapsed / rule.intervalDays!));
    for (let step = 0; step < 3; step++, n++) {
      const candidate = at(anchor.add({ days: n * rule.intervalDays! }));
      if (candidate === null) return null;
      if (candidate > after) return candidate;
    }
  } else {
    for (let offset = 0; offset <= 7; offset++) {
      const date = today.add({ days: offset });
      if (rule.frequency === 'weekly' && !rule.weekdays!.includes(date.dayOfWeek % 7)) continue;
      const candidate = at(date);
      if (candidate === null) return null;
      if (candidate > after) return candidate;
    }
  }
  return null;
}
/** Preset names are stable command/UI contracts. Every result is future. */
export function presetTime(
  key: string,
  settings: Settings,
  now = Date.now(),
  random: () => number = Math.random,
): number {
  validateTime(settings.morning);
  validateTime(settings.evening);
  validateTimezone(settings.timezone);
  const local = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(
    resolveTimezone(settings.timezone),
  );
  const today = local.toPlainDate();
  const at = (date: Temporal.PlainDate, time = settings.morning) =>
    wallTime(date.toString(), time, settings.timezone);
  switch (key) {
    case 'later':
    case 'later-today':
    case 'laterToday':
      if (!Number.isFinite(settings.laterHours) || settings.laterHours <= 0)
        throw new Error('Choose a positive later-today duration.');
      return now + Math.round(settings.laterHours * 3_600_000);
    case 'tonight': {
      const n = wallTime(today.toString(), settings.evening, settings.timezone);
      return n > now
        ? n
        : wallTime(today.add({ days: 1 }).toString(), settings.evening, settings.timezone);
    }
    case 'tomorrow':
      return at(today.add({ days: 1 }), settings.tomorrowTime ?? settings.morning);
    case 'weekend': {
      let delta = (settings.weekendDay - (today.dayOfWeek % 7) + 7) % 7;
      let n = at(today.add({ days: delta }), settings.weekendTime ?? settings.morning);
      if (n <= now) {
        delta += 7;
        n = at(today.add({ days: delta }), settings.weekendTime ?? settings.morning);
      }
      return n;
    }
    case 'next-week':
    case 'nextWeek': {
      const target =
        (settings.nextWeekSameDay ?? true)
          ? today.add({ days: 7 })
          : today
              .subtract({ days: today.dayOfWeek - 1 })
              .add({ days: 7 + (((settings.nextWeekDay ?? 1) + 6) % 7) });
      return at(target, settings.nextWeekTime ?? settings.morning);
    }
    case 'next-month':
    case 'nextMonth': {
      if (settings.nextMonthSameDay ?? true) return at(today.add({ months: 1 }));
      const first = today.with({ day: 1 }).add({ months: 1 });
      const weekdayOffset = (today.dayOfWeek - first.dayOfWeek + 7) % 7;
      let day = 1 + weekdayOffset + Math.floor((today.day - 1) / 7) * 7;
      if (day > first.daysInMonth) day -= 7;
      return at(first.with({ day }));
    }
    case 'someday': {
      const min = settings.somedayDays,
        max = settings.somedayMaxDays ?? min;
      if (!integer(min, 1, 3660) || !integer(max, min, 3660))
        throw new Error('Choose a valid someday range.');
      const sample = max > min ? random() : 0;
      if (!Number.isFinite(sample) || sample < 0 || sample >= 1)
        throw new Error('Invalid random sample.');
      return at(today.add({ days: min + Math.floor(sample * (max - min + 1)) }));
    }
    default:
      throw new Error('Unknown snooze preset.');
  }
}

const delayMinutes = { minutes: 1, hours: 60, days: 1440 } as const;

export function validateCustomSchedule(value: unknown): asserts value is CustomSchedule {
  if (!object(value)) throw new Error('Choose a shortcut schedule.');
  switch (value.kind) {
    case 'delay': {
      const unit = value.unit;
      if (unit !== 'minutes' && unit !== 'hours' && unit !== 'days')
        throw new Error('Choose a delay in minutes, hours, or days.');
      if (!integer(value.amount, 1, (3650 * 1440) / delayMinutes[unit]))
        throw new Error('Choose a positive whole delay of at most 3650 days.');
      break;
    }
    case 'days-at':
      if (!integer(value.days, 0, 3650)) throw new Error('Choose between 0 and 3650 days.');
      validateTime(value.time);
      break;
    case 'weekday':
      if (!integer(value.weekday, 0, 6)) throw new Error('Choose a weekday.');
      validateTime(value.time);
      break;
    case 'recurring':
      validateRecurrence(value.rule);
      break;
    default:
      throw new Error('Unsupported shortcut schedule.');
  }
}

export function resolveCustomSchedule(
  schedule: CustomSchedule,
  settings: Settings,
  now = Date.now(),
): { wakeAt: number; recurrence?: Recurrence } {
  validateCustomSchedule(schedule);
  if (schedule.kind === 'delay')
    return { wakeAt: now + schedule.amount * delayMinutes[schedule.unit] * 60000 };
  if (schedule.kind === 'recurring') {
    const wakeAt = nextOccurrence(schedule.rule, now, settings);
    if (wakeAt === null) throw new Error('This shortcut has no future occurrence.');
    return { wakeAt, recurrence: schedule.rule };
  }
  const zone = settings.timezone;
  const today = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(resolveTimezone(zone))
    .toPlainDate();
  const offset =
    schedule.kind === 'days-at' ? schedule.days : (schedule.weekday - today.dayOfWeek + 7) % 7;
  const at = (days: number) => wallTime(today.add({ days }).toString(), schedule.time, zone);
  const candidate = at(offset);
  return { wakeAt: candidate > now ? candidate : at(schedule.kind === 'weekday' ? 7 : 1) };
}
