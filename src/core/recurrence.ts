import { Temporal } from '@js-temporal/polyfill';
import {
  recurrenceKey,
  recordedError,
  type CustomSchedule,
  type Job,
  type LastSchedule,
  type Recurrence,
  type Settings,
  type State,
} from './model';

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
  if (
    value.missingMonthDay !== undefined &&
    (value.frequency !== 'monthly' || value.missingMonthDay !== 'skip')
  )
    throw new Error('Invalid missing month day policy.');
  if (value.startDate !== undefined) validateDate(value.startDate);
  if (value.until !== undefined) {
    validateDate(value.until);
    if (value.startDate && value.until < value.startDate)
      throw new Error('The last date must be on or after the start date.');
  }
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
export function calendarDayBounds(now: number, zone: string): [number, number] {
  const start = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(resolveTimezone(zone))
    .startOfDay();
  return [start.epochMilliseconds, start.add({ days: 1 }).startOfDay().epochMilliseconds];
}

export function chosenWake(value: string, zone: string, now = Date.now()): number {
  if (!value) throw new Error('Choose a wake date and time.');
  const wall = Temporal.PlainDateTime.from(value);
  const resolved = wall.toZonedDateTime(resolveTimezone(zone));
  if (!resolved.toPlainDateTime().equals(wall))
    throw new Error('That time does not exist on this date in the selected time zone.');
  validateChosenInstant(resolved.epochMilliseconds, now);
  return resolved.epochMilliseconds;
}

export function validateChosenInstant(wakeAt: number, now: number): void {
  if (!Number.isSafeInteger(wakeAt) || wakeAt <= now || wakeAt > 8.64e15)
    throw new Error('Choose a wake time in the future.');
}

export function withinCutoff(rule: Recurrence, instant: number, nominalDate?: string): boolean {
  if (rule.untilInstant !== undefined && instant > rule.untilInstant) return false;
  if (!rule.until && !rule.startDate) return true;
  const day =
    nominalDate ??
    Temporal.Instant.fromEpochMilliseconds(instant)
      .toZonedDateTimeISO(resolveTimezone(rule.timezone))
      .toPlainDate()
      .toString();
  return (!rule.startDate || day >= rule.startDate) && (!rule.until || day <= rule.until);
}

export function deadlineBasis(
  rule: Recurrence,
  wakeAt: number,
  settings: Settings,
  after?: number,
): NonNullable<Job['deadlineBasis']> {
  const zone = resolveTimezone(rule.timezone);
  const local = Temporal.Instant.fromEpochMilliseconds(wakeAt).toZonedDateTimeISO(zone);
  const time =
    rule.frequency === 'hourly'
      ? local.toPlainTime().toString().slice(0, 5)
      : rule.timeSource
        ? settings[rule.timeSource]
        : rule.time;
  let day = local.toPlainDate();
  // A missing late-evening clock time may have resolved on the following date.
  if (rule.frequency !== 'hourly') {
    const previous = day.subtract({ days: 1 });
    if (
      (!rule.startDate || previous.toString() >= rule.startDate) &&
      wallTime(previous.toString(), time, zone) === wakeAt
    )
      day = previous;
  }
  return {
    date: day.toString(),
    time,
    zone,
    ...(rule.frequency === 'hourly' && rule.timezone === 'local'
      ? { hourlyAfter: after ?? wakeAt - 3_600_000 }
      : {}),
  };
}

// Stored wall time and instant imply the offset used when the occurrence was generated.
// Named-zone rules can change between browser versions. Only an impossible offset,
// a mismatched rule, or a fixed-offset contradiction makes the saved record invalid.
export function plausibleDeadlineBasis(
  rule: Recurrence,
  wakeAt: number,
  basis: NonNullable<Job['deadlineBasis']>,
): boolean {
  if (rule.timezone !== 'local' && rule.timezone !== basis.zone) return false;
  if (rule.frequency !== 'hourly' && !rule.timeSource && rule.time !== basis.time) return false;
  if (basis.zone === 'UTC' || /^[+-]/.test(basis.zone)) {
    if (
      rule.frequency === 'hourly' &&
      rule.timezone !== 'local' &&
      basis.time.slice(3) !== rule.time.slice(3)
    )
      return false;
    return matchesDeadlineBasis(rule, wakeAt, basis);
  }
  const nominal = Temporal.PlainDate.from(basis.date).toPlainDateTime(basis.time);
  return Math.abs(nominal.toZonedDateTime('UTC').epochMilliseconds - wakeAt) < 86_400_000;
}

// A repeated hourly wall time can denote either real instant in a DST fold.
// Other rules use compatible disambiguation, including gaps which cross midnight.
function matchesDeadlineBasis(
  rule: Recurrence,
  wakeAt: number,
  basis: NonNullable<Job['deadlineBasis']>,
): boolean {
  if (rule.timezone !== 'local' && rule.timezone !== basis.zone) return false;
  const wall = Temporal.PlainDate.from(basis.date).toPlainDateTime(basis.time);
  if (rule.frequency === 'hourly')
    return Temporal.Instant.fromEpochMilliseconds(wakeAt)
      .toZonedDateTimeISO(basis.zone)
      .toPlainDateTime()
      .equals(wall);
  return (
    (rule.timeSource !== undefined || rule.time === basis.time) &&
    wall.toZonedDateTime(basis.zone).epochMilliseconds === wakeAt
  );
}

/** Only a matching completion and consecutive revision prove an old deadline was generated. */
export function inferredDeadlineBases(s: State): Map<string, NonNullable<Job['deadlineBasis']>> {
  const result = new Map<string, NonNullable<Job['deadlineBasis']>>();
  if (s.deadlineBasisVersion === 2) return result;
  const last = new Map<string, State['history'][number]>();
  for (const entry of s.history)
    if (entry.action === 'woke' && !last.has(entry.job.id)) last.set(entry.job.id, entry);
  for (const job of s.jobs) {
    const rule = job.recurrence,
      entry = last.get(job.id);
    if (
      !rule ||
      job.deadlineBasis ||
      !entry ||
      job.revision !== entry.job.revision + 1 ||
      entry.job.wakeAt >= job.wakeAt ||
      job.occurrence ||
      job.capture
    )
      continue;
    const after = Math.max(entry.at, entry.job.wakeAt);
    const generated = nextOccurrence(rule, after, s.settings);
    if (generated === null) continue;
    const basis = deadlineBasis(rule, generated, s.settings, after);
    if (generated === job.wakeAt) result.set(job.id, basis);
    else if (s.deadlineVersion === 1 && rule.timezone !== 'local' && !rule.timeSource) {
      // The prior engine omitted the basis of fixed named-zone recurrences. A
      // consecutive completion can still identify the generated civil day after an offset change.
      const savedDay = Temporal.Instant.fromEpochMilliseconds(job.wakeAt)
        .toZonedDateTimeISO(basis.zone)
        .toPlainDate()
        .toString();
      if (savedDay === basis.date && plausibleDeadlineBasis(rule, job.wakeAt, basis))
        result.set(job.id, basis);
    }
  }
  return result;
}

/** The editor exposes the next wake separately from the rule for later occurrences. */
export function validateEditedDeadline(
  job: Job,
  rule: Recurrence | undefined,
  wakeAt: number,
  settings: Settings,
  explicitWallChoice: boolean,
): Job['deadlineBasis'] {
  if (!rule) return;
  let basis: Job['deadlineBasis'];
  if (!explicitWallChoice && wakeAt === job.wakeAt && job.recurrence) {
    // A title or template edit can leave a paused, expired schedule intact.
    if (JSON.stringify(recurrenceKey(rule)) === JSON.stringify(recurrenceKey(job.recurrence)))
      return job.deadlineBasis;
    if (job.deadlineBasis) {
      const pattern = (r: Recurrence) =>
        recurrenceKey({ ...r, until: undefined, untilInstant: undefined });
      if (JSON.stringify(pattern(rule)) === JSON.stringify(pattern(job.recurrence))) {
        // A cutoff edit keeps the occurrence's original nominal day, even after travel.
        basis = job.deadlineBasis;
      } else if (nextOccurrence(rule, wakeAt - 1, settings) === wakeAt) {
        // The unchanged displayed wake also belongs to the edited cadence.
        basis = deadlineBasis(rule, wakeAt, settings);
        if (job.deadlineBasis.fixed) basis.fixed = true;
      }
    }
  }
  if (
    rule.startDate &&
    !withinCutoff({ ...rule, until: undefined, untilInstant: undefined }, wakeAt, basis?.date)
  )
    throw new Error('The next wake must be on or after the start date.');
  if (!eligibleDeadline({ recurrence: rule, wakeAt, deadlineBasis: basis }))
    throw new Error('The next wake must be on or before the schedule’s end.');
  return basis;
}

export function eligibleDeadline(
  job: Pick<Job, 'recurrence' | 'wakeAt' | 'deadlineBasis'>,
): boolean {
  const rule = job.recurrence;
  if (!rule || (!rule.startDate && !rule.until && rule.untilInstant === undefined)) return true;
  const basis = job.deadlineBasis;
  if (basis && !withinCutoff(rule, job.wakeAt, basis.date)) return false;
  if (withinCutoff(rule, job.wakeAt)) return true;
  // Only a verified occurrence can use its nominal day to cross a civil cutoff.
  // The absolute cutoff always applies, even when the clocks or zone rules changed.
  if (!basis || !matchesDeadlineBasis(rule, job.wakeAt, basis)) return false;
  return (
    nextOccurrence(
      {
        ...rule,
        timezone: basis.zone,
        time: rule.timeSource ? basis.time : rule.time,
        timeSource: undefined,
      },
      job.wakeAt - 1,
    ) === job.wakeAt
  );
}

export function scheduleError(job: Job): string | undefined {
  if (job.status === 'paused' && !eligibleDeadline(job))
    return 'The next wake falls outside this schedule’s date limits. Edit the next wake or its cutoff to activate it.';
  return recordedError(job);
}

function nextHourly(local: Temporal.ZonedDateTime, minute: number): Temporal.ZonedDateTime {
  let cursor = local;
  for (;;) {
    const minutes = (minute - cursor.minute + 60) % 60 || 60;
    const instant =
      cursor.epochMilliseconds - cursor.second * 1000 - cursor.millisecond + minutes * 60000;
    const change = cursor.getTimeZoneTransition('next');
    if (!change || change.epochMilliseconds > instant) {
      return Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(cursor.timeZoneId);
    }
    if (change.minute === minute && change.second === 0) {
      return change;
    }
    cursor = change;
  }
}

export function reboundDeadline(job: Job, settings: Settings, deviceZone: string, now: number) {
  const basis = job.deadlineBasis,
    rule = job.recurrence;
  if (!basis || basis.fixed || !rule) return;
  const zone = rule.timezone === 'local' ? deviceZone : rule.timezone;
  const time = rule.timeSource ? settings[rule.timeSource] : basis.time;
  const matchesSavedClock = matchesDeadlineBasis(rule, job.wakeAt, basis);
  // A past hourly occurrence remains available for catch-up after a fractional-zone move.
  // A future occurrence must still fall on the minute selected for the series.
  const aligned =
    rule.frequency !== 'hourly' || job.wakeAt <= now || basis.time.slice(3) === rule.time.slice(3);
  if (basis.zone === zone && basis.time === time && matchesSavedClock && aligned) return;
  // A historical offset may no longer resolve to the saved instant. Never use
  // that unverified date to turn a deadline beyond its original cutoff into a wake.
  if (
    (!matchesSavedClock || !aligned) &&
    (!withinCutoff({ ...rule, timezone: basis.zone }, job.wakeAt) ||
      !withinCutoff(rule, job.wakeAt))
  )
    return;
  if (rule.frequency === 'hourly') {
    let local = Temporal.Instant.fromEpochMilliseconds(job.wakeAt).toZonedDateTimeISO(zone);
    const minute = Number(rule.time.slice(3));
    // A revised legacy job might already have consumed a future hour. Without its
    // lower bound, realign at or after the saved instant on this first change.
    const hourlyAfter = basis.hourlyAfter ?? job.wakeAt - (job.revision === 0 ? 3_600_000 : 1);
    // Keep an overdue occurrence for catch-up, and an aligned future instant even in a fold.
    // A deliberately advanced series must not regain an already-consumed hour.
    const start = rule.startDate
      ? Temporal.PlainDate.from(rule.startDate).toZonedDateTime(zone).epochMilliseconds
      : -Infinity;
    if (job.wakeAt < start || (job.wakeAt > now && local.minute !== minute)) {
      const after = Math.max(now, hourlyAfter, start - 1);
      local = nextHourly(
        Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(zone),
        minute,
      );
    }
    return {
      wakeAt: local.epochMilliseconds,
      basis: {
        date: local.toPlainDate().toString(),
        time: local.toPlainTime().toString().slice(0, 5),
        zone,
        ...(rule.timezone === 'local' ? { hourlyAfter } : {}),
      },
    };
  }
  const wakeAt = wallTime(basis.date, time, zone);
  if (!matchesSavedClock) {
    // Only a civil time belonging to the series may replace the previously saved instant.
    const cadence = {
      ...rule,
      timezone: zone,
      time,
      timeSource: undefined,
      until: undefined,
      untilInstant: undefined,
    };
    if (nextOccurrence(cadence, wakeAt - 1) !== wakeAt) return;
  }
  return { wakeAt, basis: { ...basis, time, zone } };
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
  if (rule.startDate) {
    const first = Temporal.PlainDate.from(rule.startDate).toZonedDateTime(
      resolveTimezone(rule.timezone),
    );
    after = Math.max(after, first.epochMilliseconds - 1);
  }
  if (rule.untilInstant !== undefined && after >= rule.untilInstant) return null;
  const local = Temporal.Instant.fromEpochMilliseconds(Math.trunc(after)).toZonedDateTimeISO(
    resolveTimezone(rule.timezone),
  );
  // A previous civil date can still produce a future instant across a midnight gap.
  let today = local.toPlainDate().subtract({ days: 1 });
  if (rule.startDate && today.toString() < rule.startDate)
    today = Temporal.PlainDate.from(rule.startDate);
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
    const candidate = nextHourly(local, Number(rule.time.slice(3)));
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
      for (const day of [
        ...new Set(
          days
            .filter((d) => rule.missingMonthDay !== 'skip' || d <= base.daysInMonth)
            .map((d) => Math.min(d, base.daysInMonth)),
        ),
      ].sort((a, b) => a - b)) {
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
    for (let offset = 0; offset <= 8; offset++) {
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

/** Resolve the schedule once so the displayed preview and captured instant agree. */
export function repeatWakeAt(previous: LastSchedule, settings: Settings, now = Date.now()): number {
  if (previous.at !== undefined) {
    if (previous.at <= now)
      throw new Error('The last snooze time has passed. Choose a new schedule.');
    return previous.at;
  }
  if (previous.customSchedule)
    return resolveCustomSchedule(previous.customSchedule, settings, now).wakeAt;
  if (previous.wakeOnStartup) return now + 60000;
  if (previous.recurrence) {
    const wakeAt = nextOccurrence(previous.recurrence, now, settings);
    if (wakeAt === null)
      throw new Error('The previous recurrence has ended. Choose a new schedule.');
    return wakeAt;
  }
  return previous.preset ? presetTime(previous.preset, settings, now) : now + previous.delayMs;
}
