import { describe, expect, it } from 'vitest';
import type { Job, Recurrence } from '../../src/core/model';
import { groupMatchingSchedules } from '../../src/ui/schedule-groups';

const tab = (id: string, patch: Partial<Job> = {}): Job => ({
  id,
  revision: 0,
  title: `Example ${id}`,
  kind: 'tab',
  members: [
    {
      id: `${id}-member`,
      title: `Example ${id}`,
      url: 'https://example.com/reading',
      pinned: false,
      active: true,
    },
  ],
  wakeAt: 2000,
  createdAt: 1000,
  updatedAt: 1000,
  status: 'scheduled',
  ...patch,
});
const weekly = (patch: Partial<Recurrence> = {}): Recurrence => ({
  frequency: 'weekly',
  time: '09:00',
  timezone: 'local',
  weekdays: [1, 3],
  ...patch,
});
const ids = (jobs: Job[]) =>
  groupMatchingSchedules(jobs).map((group) => group.map((job) => job.id));

describe('display-only schedule grouping', () => {
  it('groups matching independent records without losing duplicates, identity or source order', () => {
    const jobs = [tab('a'), tab('b', { wakeAt: 3000 }), tab('c'), tab('d', { wakeAt: 3000 })];
    const before = structuredClone(jobs);
    const grouped = groupMatchingSchedules(jobs);
    expect(grouped.map((group) => group.map((job) => job.id))).toEqual([
      ['a', 'c'],
      ['b', 'd'],
    ]);
    expect(grouped[0][0]).toBe(jobs[0]);
    expect(grouped[0][1]).toBe(jobs[2]);
    expect(jobs).toEqual(before);
    expect(grouped.flat()).toHaveLength(jobs.length);
  });

  it('older saved cutoff warnings follow current eligibility for display and grouping', () => {
    const old =
      'This recurrence ends before its adjusted next wake. Edit the schedule to continue.';
    const reminder = (id: string, untilInstant: number) =>
      tab(id, { status: 'paused', recurrence: weekly({ untilInstant }), error: old });
    expect(ids([reminder('a', 3000), reminder('b', 3000)])).toEqual([['a', 'b']]);
    expect(ids([reminder('a', 1000), reminder('b', 1000)])).toEqual([['a'], ['b']]);
  });

  it('matches day sets regardless of order without sorting saved arrays', () => {
    const jobs = [
      tab('a', { recurrence: weekly() }),
      tab('b', { recurrence: weekly({ weekdays: [3, 1] }) }),
    ];
    expect(ids(jobs)).toEqual([['a', 'b']]);
    expect(jobs[1].recurrence!.weekdays).toEqual([3, 1]);
    expect(
      ids([
        tab('c', {
          recurrence: { frequency: 'monthly', time: '09:00', timezone: 'UTC', days: [1, 15] },
        }),
        tab('d', {
          recurrence: { frequency: 'monthly', time: '09:00', timezone: 'UTC', days: [15, 1] },
        }),
      ]),
    ).toEqual([['c', 'd']]);
  });

  it.each<Partial<Recurrence>>([
    { frequency: 'daily' },
    { time: '10:00' },
    { timezone: 'UTC' },
    { weekdays: [1, 5] },
    { timeSource: 'morning' },
    { until: '2040-01-31' },
    { untilInstant: 3000 },
  ])('does not combine differing recurrence policy %j', (patch) => {
    expect(
      ids([tab('a', { recurrence: weekly() }), tab('b', { recurrence: weekly(patch) })]),
    ).toEqual([['a'], ['b']]);
  });

  it.each<[Recurrence, Partial<Recurrence>]>([
    [{ frequency: 'monthly', time: '09:00', timezone: 'local', days: [1, 15] }, { days: [1, 20] }],
    [{ frequency: 'yearly', time: '09:00', timezone: 'local', month: 1, day: 15 }, { month: 2 }],
    [{ frequency: 'yearly', time: '09:00', timezone: 'local', month: 1, day: 15 }, { day: 20 }],
    [
      {
        frequency: 'interval',
        time: '09:00',
        timezone: 'local',
        intervalDays: 2,
        anchorDate: '2040-01-01',
      },
      { intervalDays: 3 },
    ],
    [
      {
        frequency: 'interval',
        time: '09:00',
        timezone: 'local',
        intervalDays: 2,
        anchorDate: '2040-01-01',
      },
      { anchorDate: '2040-01-02' },
    ],
  ])('keeps calendar rules separate when their future dates differ: %j %j', (rule, patch) => {
    expect(
      ids([tab('a', { recurrence: rule }), tab('b', { recurrence: { ...rule, ...patch } })]),
    ).toEqual([['a'], ['b']]);
  });

  it('keeps one-time, recurring, paused and different wake instants separate', () => {
    expect(
      ids([
        tab('one-time'),
        tab('weekly', { recurrence: weekly() }),
        tab('paused', { status: 'paused' }),
        tab('later', { wakeAt: 2001 }),
      ]),
    ).toEqual([['one-time'], ['weekly'], ['paused'], ['later']]);
    expect(ids([tab('a', { status: 'paused' }), tab('b', { status: 'paused' })])).toEqual([
      ['a', 'b'],
    ]);
  });

  it('keeps real windows and uncertain or in-flight records individually visible', () => {
    const jobs = [
      tab('first'),
      tab('window', { kind: 'window' }),
      tab('recovery', { status: 'recovery' }),
      tab('capturing', { status: 'capturing' }),
      tab('restoring', { status: 'restoring' }),
      tab('error', { error: 'Example recovery message' }),
      tab('journal', {
        capture: {
          session: 'example-session',
          sources: [{ id: 1, url: 'https://example.com/reading', closed: true }],
        },
      }),
      tab('last'),
    ];
    expect(ids(jobs)).toEqual([
      ['first', 'last'],
      ['window'],
      ['recovery'],
      ['capturing'],
      ['restoring'],
      ['error'],
      ['journal'],
    ]);
  });

  it('does not mix calendar, one-time startup and repeating startup schedules', () => {
    expect(
      ids([
        tab('calendar'),
        tab('startup', { wakeOnStartup: true }),
        tab('repeating', {
          wakeOnStartup: true,
          startupRecurring: true,
          startupSession: 'session-a',
        }),
        tab('other-session', {
          wakeOnStartup: true,
          startupRecurring: true,
          startupSession: 'session-b',
        }),
        tab('matching', {
          wakeOnStartup: true,
          startupRecurring: true,
          startupSession: 'session-a',
        }),
      ]),
    ).toEqual([['calendar'], ['startup'], ['repeating', 'matching'], ['other-session']]);
  });
});

it('groups the actual trigger even after paused backup restoration, keeping genuine failures visible', () => {
  const startup = { wakeOnStartup: true, status: 'paused' as const };
  expect(
    ids([
      tab('first', { ...startup, wakeAt: 1000 }),
      tab('earlier restore', {
        ...startup,
        wakeAt: 3000,
        error: 'Restored from a complete backup. Review before activating.',
      }),
      tab('failure', { ...startup, error: 'The destination window is unavailable.' }),
      tab('timed', { status: 'paused' }),
    ]),
  ).toEqual([['first', 'earlier restore'], ['failure'], ['timed']]);
});
