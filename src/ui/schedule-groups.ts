import type { Job, Recurrence } from '../core/model';

function recurrenceKey(rule: Recurrence | undefined): unknown {
  if (!rule) return null;
  // Explicit fields ignore object insertion order. Sorting copies preserves
  // weekday/month-day set semantics without changing the saved recurrence.
  return [
    rule.frequency,
    rule.time,
    rule.timeSource,
    rule.timezone,
    rule.weekdays ? [...rule.weekdays].sort((a, b) => a - b) : undefined,
    rule.days ? [...rule.days].sort((a, b) => a - b) : undefined,
    rule.day,
    rule.month,
    rule.intervalDays,
    rule.anchorDate,
    rule.until,
    rule.untilInstant,
    rule.missingMonthDay,
  ];
}

/** Display groups only. Jobs, identities, windows and wake behavior stay intact.
 * Groups follow their first occurrence in the input; members retain input order.
 * The caller filters/sorts first, so group counts describe the visible results.
 */
export function groupMatchingSchedules(jobs: readonly Job[]): Job[][] {
  const groups: Job[][] = [];
  const matching = new Map<string, Job[]>();
  for (const job of jobs) {
    if (
      job.kind !== 'tab' ||
      job.members.length !== 1 ||
      !['scheduled', 'paused'].includes(job.status) ||
      job.occurrence ||
      job.capture ||
      job.error
    ) {
      groups.push([job]);
      continue;
    }
    const key = JSON.stringify([
      job.wakeAt,
      job.status,
      Boolean(job.wakeOnStartup),
      Boolean(job.startupRecurring),
      job.wakeOnStartup ? job.startupSession : undefined,
      recurrenceKey(job.recurrence),
    ]);
    const existing = matching.get(key);
    if (existing) existing.push(job);
    else {
      const group = [job];
      matching.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}
