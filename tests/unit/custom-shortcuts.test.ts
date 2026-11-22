import { describe, expect, it } from 'vitest';
import { defaultSettings, emptyState, type CustomSchedule } from '../../src/core/model';
import { parseNativeRestore } from '../../src/core/migration';
import { resolveCustomSchedule } from '../../src/core/recurrence';
import { validateSettings } from '../../src/core/validation';

const settings = { ...defaultSettings(), timezone: 'America/New_York' };
const now = Date.parse('2030-03-09T14:00:00Z');
const at = (schedule: CustomSchedule, after = now) =>
  resolveCustomSchedule(schedule, settings, after).wakeAt;

describe('user-defined shortcuts', () => {
  it('keeps elapsed-day delays and calendar-day clock times distinct across DST', () => {
    expect(at({ kind: 'delay', amount: 1, unit: 'days' })).toBe(now + 86400000);
    expect(at({ kind: 'days-at', days: 1, time: '09:00' })).toBe(
      Date.parse('2030-03-10T13:00:00Z'),
    );
    expect(at({ kind: 'delay', amount: 45, unit: 'minutes' })).toBe(now + 45 * 60000);
  });
  it('rolls the requested weekday or daily time to its next future occurrence', () => {
    expect(at({ kind: 'days-at', days: 0, time: '09:00' })).toBe(
      Date.parse('2030-03-10T13:00:00Z'),
    );
    expect(at({ kind: 'weekday', weekday: 6, time: '09:00' })).toBe(
      Date.parse('2030-03-16T13:00:00Z'),
    );
    expect(at({ kind: 'weekday', weekday: 6, time: '09:10' })).toBe(now + 600000);
  });
  it('preserves a reusable recurring rule and reports when its end has passed', () => {
    const rule = { frequency: 'weekly', weekdays: [1, 3], time: '11:00', timezone: 'UTC' } as const;
    const schedule: CustomSchedule = {
      kind: 'recurring',
      rule: { ...rule, weekdays: [...rule.weekdays] },
    };
    expect(resolveCustomSchedule(schedule, settings, now)).toEqual({
      wakeAt: Date.parse('2030-03-11T11:00:00Z'),
      recurrence: schedule.rule,
    });
    expect(() => at({ ...schedule, rule: { ...schedule.rule, until: '2030-03-08' } })).toThrow(
      'no future',
    );
  });
  it('validates custom definitions and their references as one settings change', () => {
    const custom = {
      id: 'custom-one',
      name: 'Focus break',
      schedule: { kind: 'delay', amount: 25, unit: 'minutes' },
    };
    const valid = {
      ...settings,
      customShortcuts: [custom],
      popupShortcuts: ['tomorrow', 'custom-one'],
    };
    expect(() => validateSettings(valid)).not.toThrow();
    for (const list of [
      [],
      [custom, custom],
      [{ ...custom, name: ' ' }],
      [{ ...custom, id: 'later' }],
      [{ ...custom, schedule: { kind: 'delay', amount: -1, unit: 'minutes' } }],
      [{ ...custom, schedule: { kind: 'weekday', weekday: 7, time: '12:00' } }],
    ])
      expect(() => validateSettings({ ...valid, customShortcuts: list })).toThrow();
  });
  it('restores old archives and icon overrides, and rejects invalid icon assignments', () => {
    const state = emptyState();
    const restore = () =>
      parseNativeRestore(JSON.stringify({ format: 'snoozer', version: 1, state }));
    delete state.settings.shortcutIcons;
    expect(restore().settings.shortcutIcons).toBeUndefined();
    state.settings.customShortcuts = [
      {
        id: 'custom-reading',
        name: 'Read',
        schedule: { kind: 'delay', amount: 30, unit: 'minutes' },
      },
    ];
    state.settings.shortcutIcons = { tomorrow: 'clock', 'custom-reading': 'book' };
    expect(restore().settings.shortcutIcons).toEqual(state.settings.shortcutIcons);
    for (const invalid of [
      [],
      { later: 'unknown' },
      { 'custom-missing': 'clock' },
      { tomorrow: {} },
    ]) {
      expect(() => validateSettings({ ...state.settings, shortcutIcons: invalid })).toThrow(
        'Invalid shortcut icon',
      );
    }
  });
});
