import { describe, expect, it } from 'vitest';
import { formatScheduledTime, formatTimezone } from '../../src/ui/time-format';

describe('named timezone display', () => {
  it('uses the offset and daylight-saving name at the scheduled date', () => {
    const winter = Date.parse('2040-01-15T15:00:00Z');
    const summer = Date.parse('2040-07-15T15:00:00Z');
    expect(formatScheduledTime(winter, 'America/New_York', 'en-US')).toBe(
      'Jan 15, 2040, 10:00 AM Eastern Standard Time (GMT-05:00)',
    );
    expect(formatScheduledTime(summer, 'America/New_York', 'en-US')).toBe(
      'Jul 15, 2040, 11:00 AM Eastern Daylight Time (GMT-04:00)',
    );
  });

  it('preserves non-hour offsets and gives UTC an explicit zero offset', () => {
    const at = Date.parse('2040-01-15T15:00:00Z');
    expect(formatTimezone(at, 'Asia/Kolkata', 'en-US')).toBe('India Standard Time (GMT+05:30)');
    expect(formatTimezone(at, 'UTC', 'en-US')).toBe('Coordinated Universal Time (GMT+00:00)');
  });

  it('resolves floating local schedules without replacing their timezone policy', () => {
    const at = Date.parse('2040-01-15T15:00:00Z');
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(formatScheduledTime(at, 'local', 'en-US')).toBe(formatScheduledTime(at, zone, 'en-US'));
  });
});
