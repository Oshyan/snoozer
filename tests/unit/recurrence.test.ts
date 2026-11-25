import { describe, it, expect } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import {
  nextOccurrence,
  calendarDayBounds,
  presetTime,
  validateRecurrence,
  wallTime,
} from '../../src/core/recurrence';
import { defaultSettings } from '../../src/core/model';
import type { Recurrence } from '../../src/core/model';
const epoch = (s: string) => Temporal.Instant.from(s).epochMilliseconds;
const iso = (n: number | null) =>
  n === null ? null : Temporal.Instant.fromEpochMilliseconds(n).toString();
const daily: Recurrence = { frequency: 'daily', time: '09:30', timezone: 'UTC' };
describe('civil-time recurrence', () => {
  it('applies the chosen first civil date to every pattern before selecting a qualifying clock time', () => {
    const after = epoch('2030-01-01T00:00Z');
    const startDate = '2030-06-12'; // Wednesday
    for (const [rule, expected] of [
      [{ frequency: 'daily' }, '2030-06-12T16:30:00Z'],
      [{ frequency: 'weekly', weekdays: [5] }, '2030-06-14T16:30:00Z'],
      [{ frequency: 'monthly', days: [1] }, '2030-07-01T16:30:00Z'],
      [{ frequency: 'yearly', month: 6, day: 1 }, '2031-06-01T16:30:00Z'],
      [{ frequency: 'hourly' }, '2030-06-12T07:30:00Z'],
      [
        { frequency: 'interval', anchorDate: '2030-06-10', intervalDays: 3 },
        '2030-06-13T16:30:00Z',
      ],
    ] as const) {
      const series = {
        ...daily,
        ...rule,
        startDate,
        timezone: 'America/Los_Angeles',
      } as Recurrence;
      expect(iso(nextOccurrence(series, after))).toBe(expected);
    }
    expect(
      nextOccurrence(
        { ...daily, startDate, frequency: 'weekly', weekdays: [5], until: startDate },
        after,
      ),
    ).toBeNull();
  });
  it('returns strictly future instants at the exact scheduled instant', () =>
    expect(iso(nextOccurrence(daily, epoch('2026-01-05T09:30Z')))).toBe('2026-01-06T09:30:00Z'));
  it('skips missed occurrences without generating a backlog', () =>
    expect(iso(nextOccurrence(daily, epoch('2026-08-12T18:00Z')))).toBe('2026-08-13T09:30:00Z'));
  it('uses Sunday=0 and a future weekly candidate', () =>
    expect(
      iso(
        nextOccurrence(
          { ...daily, frequency: 'weekly', weekdays: [0, 2] },
          epoch('2026-01-04T10:00Z'),
        ),
      ),
    ).toBe('2026-01-06T09:30:00Z'));
  it('does not conflate a day interval with elapsed hours across DST', () => {
    const rule: Recurrence = {
      frequency: 'interval',
      intervalDays: 2,
      anchorDate: '2026-03-07',
      timezone: 'America/New_York',
      time: '09:00',
    };
    expect(iso(nextOccurrence(rule, epoch('2026-03-07T15:00Z')))).toBe('2026-03-09T13:00:00Z');
  });
  it('does not generate intervals before the anchor', () =>
    expect(
      iso(
        nextOccurrence(
          { ...daily, frequency: 'interval', intervalDays: 3, anchorDate: '2026-02-01' },
          epoch('2026-01-01T00:00Z'),
        ),
      ),
    ).toBe('2026-02-01T09:30:00Z'));
  it('clamps month end while retaining the original day', () => {
    const r: Recurrence = { ...daily, frequency: 'monthly', day: 31 };
    expect(iso(nextOccurrence(r, epoch('2026-01-31T10:00Z')))).toBe('2026-02-28T09:30:00Z');
    expect(iso(nextOccurrence(r, epoch('2026-02-28T10:00Z')))).toBe('2026-03-31T09:30:00Z');
  });
  it('clamps February29 and restores leap-day intent next leap year', () => {
    const r: Recurrence = { ...daily, frequency: 'yearly', month: 2, day: 29 };
    expect(iso(nextOccurrence(r, epoch('2026-01-01T00:00Z')))).toBe('2026-02-28T09:30:00Z');
    expect(iso(nextOccurrence(r, epoch('2027-03-01T00:00Z')))).toBe('2028-02-29T09:30:00Z');
  });
  it('moves nonexistent time forward without drifting the next day', () => {
    const r: Recurrence = { frequency: 'daily', time: '02:30', timezone: 'America/New_York' };
    expect(iso(nextOccurrence(r, epoch('2026-03-08T00:00Z')))).toBe('2026-03-08T07:30:00Z');
    expect(iso(nextOccurrence(r, epoch('2026-03-08T08:00Z')))).toBe('2026-03-09T06:30:00Z');
  });
  it('chooses the earlier fold and does not repeat it at the later fold', () => {
    const r: Recurrence = { frequency: 'daily', time: '01:30', timezone: 'America/New_York' };
    expect(iso(nextOccurrence(r, epoch('2026-11-01T04:00Z')))).toBe('2026-11-01T05:30:00Z');
    expect(iso(nextOccurrence(r, epoch('2026-11-01T05:45Z')))).toBe('2026-11-02T06:30:00Z');
  });
  it('applies an inclusive local end date to the candidate', () => {
    expect(
      nextOccurrence({ ...daily, until: '2026-01-05' }, epoch('2026-01-05T10:00Z')),
    ).toBeNull();
    expect(iso(nextOccurrence({ ...daily, until: '2026-01-05' }, epoch('2026-01-05T08:00Z')))).toBe(
      '2026-01-05T09:30:00Z',
    );
  });
  it.each([
    { time: '25:00' },
    { timezone: 'Not/AZone' },
    { frequency: 'monthly', day: 0 },
    { frequency: 'weekly', weekdays: [] },
    { frequency: 'weekly', weekdays: [1, 1] },
    { frequency: 'interval', intervalDays: 0, anchorDate: '2026-01-01' },
    { frequency: 'yearly', month: 13, day: 1 },
    { until: '2026-02-30' },
  ])('rejects invalid recurrence %j', (patch) =>
    expect(() => validateRecurrence({ ...daily, ...patch })).toThrow(),
  );
  it('rejects nonfinite reference times', () =>
    expect(() => nextOccurrence(daily, Infinity)).toThrow());
  it('converts local date/time in a named zone', () =>
    expect(iso(wallTime('2026-01-01', '09:15', 'Asia/Tokyo'))).toBe('2026-01-01T00:15:00Z'));
});
describe('presets', () => {
  const s = {
    ...defaultSettings(),
    timezone: 'UTC',
    morning: '08:45',
    tomorrowTime: '08:45',
    weekendTime: '08:45',
    nextWeekTime: '08:45',
    evening: '19:15',
  };
  it.each([
    ['tomorrow', '2026-02-01T08:45:00Z'],
    ['next-week', '2026-02-07T08:45:00Z'],
    ['next-month', '2026-02-28T08:45:00Z'],
    ['later', '2026-01-31T23:00:00Z'],
    ['tonight', '2026-02-01T19:15:00Z'],
  ])('%s remains future and preserves minutes', (key, want) =>
    expect(iso(presetTime(key, s, epoch('2026-01-31T20:00Z')))).toBe(want),
  );
  it('someday is a deterministic real future schedule', () =>
    expect(presetTime('someday', s, epoch('2026-01-01T20:00Z'))).toBe(epoch('2026-04-01T08:45Z')));
  it('weekend on Saturday after morning means next Saturday', () =>
    expect(iso(presetTime('weekend', s, epoch('2026-01-31T20:00Z')))).toBe('2026-02-07T08:45:00Z'));
  it('rejects unknown presets', () => expect(() => presetTime('whatever', s)).toThrow());
});
describe('extended snooze recurrence', () => {
  it('hourly uses the minute while skipping missed hours', () =>
    expect(
      iso(
        nextOccurrence(
          { frequency: 'hourly', time: '00:15', timezone: 'UTC' },
          epoch('2026-01-01T10:45Z'),
        ),
      ),
    ).toBe('2026-01-01T11:15:00Z'));
  it('hourly traverses spring gaps without nonexistent instants', () =>
    expect(
      iso(
        nextOccurrence(
          { frequency: 'hourly', time: '00:30', timezone: 'America/New_York' },
          epoch('2026-03-08T06:45Z'),
        ),
      ),
    ).toBe('2026-03-08T07:30:00Z'));
  it('hourly can occur in both repeated hours because each is a distinct elapsed hour', () =>
    expect(
      iso(
        nextOccurrence(
          { frequency: 'hourly', time: '00:30', timezone: 'America/New_York' },
          epoch('2026-11-01T05:45Z'),
        ),
      ),
    ).toBe('2026-11-01T06:30:00Z'));
  it('multiple monthly dates choose the nearest next one', () =>
    expect(
      iso(
        nextOccurrence(
          { ...daily, frequency: 'monthly', days: [20, 5, 15] },
          epoch('2026-01-06T00:00Z'),
        ),
      ),
    ).toBe('2026-01-15T09:30:00Z'));
  it('clamped monthly dates share one occurrence rather than repeat a day', () => {
    const r: Recurrence = { ...daily, frequency: 'monthly', days: [30, 31] };
    expect(iso(nextOccurrence(r, epoch('2026-02-01T00:00Z')))).toBe('2026-02-28T09:30:00Z');
    expect(iso(nextOccurrence(r, epoch('2026-02-28T09:30Z')))).toBe('2026-03-30T09:30:00Z');
  });
  it('rejects empty, duplicate and out-of-range monthly date lists', () => {
    for (const days of [[], [1, 1], [0, 5], [32]])
      expect(() => validateRecurrence({ ...daily, frequency: 'monthly', days })).toThrow();
  });
});
describe('configurable preset and time-source policies', () => {
  const settings = {
    ...defaultSettings(),
    timezone: 'UTC',
    morning: '08:00',
    evening: '18:30',
    tomorrowTime: '07:15',
    weekendTime: '10:45',
    nextWeekTime: '11:20',
  };
  it('supports independent times for tomorrow, weekend and next week', () => {
    const now = epoch('2026-01-07T13:00Z');
    expect(iso(presetTime('tomorrow', settings, now))).toBe('2026-01-08T07:15:00Z');
    expect(iso(presetTime('weekend', settings, now))).toBe('2026-01-10T10:45:00Z');
    expect(iso(presetTime('next-week', settings, now))).toBe('2026-01-14T11:20:00Z');
  });
  it('selects the chosen weekday in the next Monday-start calendar week', () => {
    expect(
      iso(
        presetTime(
          'next-week',
          { ...settings, nextWeekSameDay: false, nextWeekDay: 1 },
          epoch('2026-01-07T13:00Z'),
        ),
      ),
    ).toBe('2026-01-12T11:20:00Z');
    expect(
      iso(
        presetTime(
          'next-week',
          { ...settings, nextWeekSameDay: false, nextWeekDay: 5 },
          epoch('2026-01-05T13:00Z'),
        ),
      ),
    ).toBe('2026-01-16T11:20:00Z');
  });
  it('can match ordinal weekday next month and clamp an absent fifth weekday', () => {
    expect(
      iso(
        presetTime(
          'next-month',
          { ...settings, nextMonthSameDay: false },
          epoch('2026-01-14T13:00Z'),
        ),
      ),
    ).toBe('2026-02-11T08:00:00Z');
    expect(
      iso(
        presetTime(
          'next-month',
          { ...settings, nextMonthSameDay: false },
          epoch('2026-01-31T13:00Z'),
        ),
      ),
    ).toBe('2026-02-28T08:00:00Z');
  });
  it('selects an inclusive someday range with deterministic injectable randomness', () => {
    const s = { ...settings, somedayDays: 3, somedayMaxDays: 8 },
      now = epoch('2026-01-01T13:00Z');
    expect(iso(presetTime('someday', s, now, () => 0))).toBe('2026-01-04T08:00:00Z');
    expect(iso(presetTime('someday', s, now, () => 0.99999))).toBe('2026-01-09T08:00:00Z');
  });
  it('preserves original fixed presets when optional settings are omitted', () => {
    const {
      tomorrowTime: _t,
      weekendTime: _w,
      nextWeekTime: _n,
      nextWeekDay: _d,
      nextWeekSameDay: _s,
      nextMonthSameDay: _m,
      somedayMaxDays: _r,
      ...old
    } = settings;
    expect(iso(presetTime('tomorrow', old, epoch('2026-01-01T13:00Z')))).toBe(
      '2026-01-02T08:00:00Z',
    );
  });
  it('resolves morning or evening dynamically without mutating the stored rule', () => {
    const r: Recurrence = { ...daily, timeSource: 'morning' };
    expect(iso(nextOccurrence(r, epoch('2026-01-01T00:00Z'), settings))).toBe(
      '2026-01-01T08:00:00Z',
    );
    expect(
      iso(nextOccurrence(r, epoch('2026-01-01T00:00Z'), { ...settings, morning: '06:15' })),
    ).toBe('2026-01-01T06:15:00Z');
    expect(r.time).toBe('09:30');
    expect(
      iso(nextOccurrence({ ...r, timeSource: 'evening' }, epoch('2026-01-01T00:00Z'), settings)),
    ).toBe('2026-01-01T18:30:00Z');
  });
  it('honors sub-hour later presets', () =>
    expect(presetTime('later', { ...settings, laterHours: 0.5 }, 100000)).toBe(1900000));
  it('rejects malformed source or nonsensical random ranges', () => {
    expect(() => validateRecurrence({ ...daily, timeSource: 'noon' })).toThrow();
    expect(() =>
      validateRecurrence({ ...daily, frequency: 'hourly', timeSource: 'morning' }),
    ).toThrow();
    expect(() =>
      presetTime('someday', { ...settings, somedayDays: 10, somedayMaxDays: 3 }),
    ).toThrow();
  });
});
describe('absolute imported recurrence cutoffs', () => {
  it('does not broaden an absolute cutoff to the end of the local day', () => {
    const r = { ...daily, untilInstant: epoch('2026-01-05T09:00Z') };
    expect(nextOccurrence(r, epoch('2026-01-05T08:00Z'))).toBeNull();
  });
  it('allows a candidate exactly on the absolute cutoff and never one after it', () => {
    const r = { ...daily, untilInstant: epoch('2026-01-05T09:30Z') };
    expect(nextOccurrence(r, epoch('2026-01-05T08:00Z'))).toBe(epoch('2026-01-05T09:30Z'));
    expect(nextOccurrence(r, epoch('2026-01-05T09:30Z'))).toBeNull();
  });
  it('applies exact cutoffs to hourly rules as well', () => {
    const r: Recurrence = {
      frequency: 'hourly',
      time: '00:45',
      timezone: 'UTC',
      untilInstant: epoch('2026-01-05T09:30Z'),
    };
    expect(nextOccurrence(r, epoch('2026-01-05T09:00Z'))).toBeNull();
  });
  it('rejects nonfinite absolute cutoffs', () =>
    expect(() => validateRecurrence({ ...daily, untilInstant: Infinity })).toThrow());
});

it.each([
  ['Australia/Lord_Howe', '2027-04-03T14:00Z', '00:00', '2027-04-03T15:30Z'],
  ['Pacific/Chatham', '2027-04-03T13:15Z', '00:45', '2027-04-03T14:00Z'],
])(
  'matches the first real hourly minute through a transition in %s',
  (timezone, after, time, expected) => {
    expect(nextOccurrence({ frequency: 'hourly', time, timezone }, epoch(after))).toBe(
      epoch(expected),
    );
  },
);
it('includes a Saturday wake shifted into Sunday by a midnight gap, even on its inclusive last date', () => {
  const next = nextOccurrence(
    {
      frequency: 'weekly',
      weekdays: [6],
      time: '23:30',
      timezone: 'America/Nuuk',
      until: '2027-03-27',
    },
    epoch('2027-03-28T01:01Z'),
  );
  expect(next).toBe(epoch('2027-03-28T01:30Z'));
});

it('the Today badge ends at the next midnight after a day which began at 01:00', () => {
  const [start, end] = calendarDayBounds(epoch('2027-09-05T18:00Z'), 'America/Santiago');
  expect(start).toBe(epoch('2027-09-05T04:00Z'));
  expect(end).toBe(epoch('2027-09-06T03:00Z'));
});
