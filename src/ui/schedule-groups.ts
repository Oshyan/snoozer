import { scheduleError } from '../core/recurrence';
import { recurrenceKey, type Job } from '../core/model';

export function matchingScheduleKey(job: Job): string {
  return JSON.stringify([
    job.wakeOnStartup ? null : job.wakeAt,
    job.status,
    Boolean(job.wakeOnStartup),
    Boolean(job.startupRecurring),
    job.wakeOnStartup ? job.startupSession : undefined,
    recurrenceKey(job.recurrence),
  ]);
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
      scheduleError(job)
    ) {
      groups.push([job]);
      continue;
    }
    const key = matchingScheduleKey(job);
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
