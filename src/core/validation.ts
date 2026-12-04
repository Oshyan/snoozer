import { MAX_JOBS } from './model';
import { eligibleUrl, popupPresets, shortcutIconNames, restoreMemberToken } from './model';
import type { Job, StoredState, StoredSettings, LastSchedule } from './model';
import {
  validateCustomSchedule,
  validateRecurrence,
  validateTime,
  plausibleDeadlineBasis,
  validateDate,
  validateTimezone,
} from './recurrence';
export const MAX_JOB_MEMBERS = 5000;
function fail(message: string): never {
  throw new Error(message);
}
export const record = (v: unknown): v is Record<string, unknown> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));
const str = (v: unknown, max = 10000): v is string => typeof v === 'string' && v.length <= max;
const id = (v: unknown): v is string => str(v, 256) && v.length > 0;
const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const timestamp = (v: unknown): v is number => integer(v, 0, 8.64e15);
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
// Both journal formats carry the extension identity and exact occurrence token.
const validNotice = (v: unknown) => v === undefined || (record(v) && id(v.id) && bool(v.delivered));
const markerURL = (v: unknown) => new URL(String(v).replace(/^about:blank#/, ''));
const marker = (v: unknown): boolean => {
  if (!str(v, 65536)) return false;
  try {
    const u = markerURL(v);
    return u.protocol === 'chrome-extension:' && u.pathname === '/marker.html' && !!u.hash;
  } catch {
    return false;
  }
};
function uniqueIds(items: unknown[], name: string): void {
  const ids = items.map((x) => (record(x) ? x.id : undefined));
  if (new Set(ids).size !== ids.length) fail(`Duplicate ${name} IDs.`);
}
export function validateSettings(v: unknown): asserts v is StoredSettings {
  if (!record(v)) fail('Invalid settings.');
  validateTime(v.morning);
  validateTime(v.evening);
  validateTimezone(v.timezone);
  if (v.groupMatchingSchedules !== undefined && !bool(v.groupMatchingSchedules))
    fail('Invalid schedule grouping preference.');
  const shortcutIds = new Set<string>(popupPresets.map(([id]) => id));
  if (v.customShortcuts !== undefined) {
    if (!Array.isArray(v.customShortcuts) || v.customShortcuts.length > 64)
      fail('Choose at most 64 custom shortcuts.');
    for (const item of v.customShortcuts) {
      if (
        !record(item) ||
        !str(item.id, 80) ||
        !/^custom-[a-zA-Z0-9_-]+$/.test(item.id) ||
        shortcutIds.has(item.id)
      )
        fail('Invalid or repeated custom shortcut ID.');
      if (!str(item.name, 80) || !item.name || item.name !== item.name.trim())
        fail('Give the shortcut a name of up to 80 characters.');
      validateCustomSchedule(item.schedule);
      shortcutIds.add(item.id);
    }
  }
  if (v.shortcutIcons !== undefined) {
    const allowed = new Set<string>(shortcutIconNames);
    if (
      !record(v.shortcutIcons) ||
      Object.entries(v.shortcutIcons).some(
        ([key, icon]) => !shortcutIds.has(key) || typeof icon !== 'string' || !allowed.has(icon),
      )
    )
      fail('Invalid shortcut icon.');
  }
  if (v.popupShortcuts !== undefined) {
    const shortcuts = v.popupShortcuts;
    if (
      !Array.isArray(shortcuts) ||
      shortcuts.length > shortcutIds.size ||
      new Set(shortcuts).size !== shortcuts.length ||
      !Array.from(shortcuts).every((id) => shortcutIds.has(id))
    )
      fail('Invalid popup shortcuts.');
  }
  for (const key of ['tomorrowTime', 'weekendTime', 'nextWeekTime'])
    if (v[key] !== undefined) validateTime(v[key]);
  if (
    (v.nextWeekDay !== undefined && !integer(v.nextWeekDay, 0, 6)) ||
    (v.nextWeekSameDay !== undefined && !bool(v.nextWeekSameDay)) ||
    (v.nextMonthSameDay !== undefined && !bool(v.nextMonthSameDay)) ||
    (v.badge !== undefined &&
      (typeof v.badge !== 'string' || !['hidden', 'today', 'total'].includes(v.badge)))
  )
    fail('Invalid preset or badge settings.');
  if (
    v.somedayMaxDays !== undefined &&
    (!integer(v.somedayMaxDays, 1, 3660) ||
      typeof v.somedayDays !== 'number' ||
      v.somedayMaxDays < v.somedayDays)
  )
    fail('Someday maximum must not be before its minimum.');
  if (
    typeof v.laterHours !== 'number' ||
    !Number.isFinite(v.laterHours) ||
    v.laterHours < 0.01 ||
    v.laterHours > 8760 ||
    !integer(v.weekendDay, 0, 6) ||
    !integer(v.somedayDays, 1, 3660) ||
    !['system', 'light', 'dark'].includes(String(v.theme)) ||
    (v.wakeInBackground !== undefined && !bool(v.wakeInBackground)) ||
    !bool(v.notifications) ||
    !bool(v.sound) ||
    !integer(v.historyLimit, 0, 10000)
  )
    fail('Invalid settings values.');
}
export function isJobStatus(value: unknown): value is Job['status'] {
  return (
    value === 'scheduled' ||
    value === 'paused' ||
    value === 'capturing' ||
    value === 'restoring' ||
    value === 'recovery'
  );
}
export function validateJob(v: unknown): asserts v is Job {
  if (
    !record(v) ||
    !id(v.id) ||
    !integer(v.revision) ||
    !str(v.title) ||
    !['tab', 'window'].includes(String(v.kind)) ||
    !timestamp(v.wakeAt) ||
    !timestamp(v.createdAt) ||
    !timestamp(v.updatedAt) ||
    !isJobStatus(v.status) ||
    (v.statusBeforeRestore !== undefined && !isJobStatus(v.statusBeforeRestore))
  )
    fail('Invalid snooze record.');
  if (
    !Array.isArray(v.members) ||
    !v.members.length ||
    v.members.length > MAX_JOB_MEMBERS ||
    (v.kind === 'tab' && v.members.length !== 1)
  )
    fail('Invalid snooze members.');
  uniqueIds(v.members, 'member');
  for (const m of v.members) {
    if (
      !record(m) ||
      !id(m.id) ||
      !str(m.url, 65536) ||
      !eligibleUrl(m.url) ||
      !str(m.title) ||
      !bool(m.pinned) ||
      !bool(m.active)
    )
      fail('Invalid snoozed tab.');
    if (
      m.group !== undefined &&
      (!record(m.group) ||
        !id(m.group.id) ||
        !str(m.group.title, 1000) ||
        !['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'].includes(
          String(m.group.color),
        ) ||
        !bool(m.group.collapsed))
    )
      fail('Invalid tab group.');
  }
  if (v.recurrence !== undefined) validateRecurrence(v.recurrence);
  if (v.deadlineBasis !== undefined) {
    if (!v.recurrence || !record(v.deadlineBasis)) throw new Error('Invalid recurring deadline.');
    validateDate(v.deadlineBasis.date);
    validateTime(v.deadlineBasis.time);
    validateTimezone(v.deadlineBasis.zone);
    const rule = v.recurrence as NonNullable<Job['recurrence']>;
    if (
      v.deadlineBasis.hourlyAfter !== undefined &&
      (rule.frequency !== 'hourly' ||
        rule.timezone !== 'local' ||
        !integer(v.deadlineBasis.hourlyAfter, -3_600_000, (v.wakeAt as number) - 1))
    )
      fail('Invalid floating hourly deadline.');
    if (v.deadlineBasis.zone === 'local') throw new Error('Expected a resolved time zone.');
    if (v.deadlineBasis.fixed !== undefined && v.deadlineBasis.fixed !== true)
      throw new Error('Invalid recurring deadline.');
    if (
      !plausibleDeadlineBasis(
        rule,
        v.wakeAt as number,
        v.deadlineBasis as NonNullable<Job['deadlineBasis']>,
      )
    )
      fail('The saved calendar date, time and zone do not match the wake instant.');
  }
  if (
    (v.wakeOnStartup !== undefined && !bool(v.wakeOnStartup)) ||
    (v.startupRecurring !== undefined && !bool(v.startupRecurring)) ||
    (v.startupSession !== undefined && !id(v.startupSession))
  )
    fail('Invalid startup schedule.');
  if ((v.startupRecurring && !v.wakeOnStartup) || (v.wakeOnStartup && v.recurrence !== undefined))
    fail('Conflicting startup and calendar schedules.');
  if (
    v.bounds !== undefined &&
    (!record(v.bounds) ||
      !integer(v.bounds.left, -100000, 100000) ||
      !integer(v.bounds.top, -100000, 100000) ||
      !integer(v.bounds.width, 100, 100000) ||
      !integer(v.bounds.height, 100, 100000))
  )
    fail('Invalid window bounds.');
  if (v.error !== undefined && !str(v.error)) fail('Invalid recovery message.');
  if (v.capture !== undefined) {
    if (
      !record(v.capture) ||
      !validNotice(v.capture.notice) ||
      !id(v.capture.session) ||
      (v.capture.windowId !== undefined && !integer(v.capture.windowId)) ||
      !Array.isArray(v.capture.sources) ||
      v.capture.sources.length !== v.members.length
    )
      fail('Invalid capture journal.');
    const seen = new Set<number>();
    for (const [index, x] of v.capture.sources.entries()) {
      if (
        !record(x) ||
        !integer(x.id) ||
        seen.has(x.id) ||
        !str(x.url, 65536) ||
        !eligibleUrl(x.url) ||
        x.url !== (v.members[index] as { url: string }).url ||
        !bool(x.closed) ||
        (x.closeAttempt !== undefined && (!id(x.closeAttempt) || x.closed))
      )
        fail('Invalid capture source.');
      seen.add(x.id);
    }
  }
  if (v.status === 'capturing' && v.capture === undefined)
    fail('Capturing job has no capture journal.');
  if (v.occurrence !== undefined) {
    const o = v.occurrence;
    if (
      !record(o) ||
      !id(o.id) ||
      !validNotice(o.notice) ||
      !timestamp(o.scheduledAt) ||
      !bool(o.consume) ||
      (o.workingWindowId !== undefined &&
        (v.kind !== 'tab' || (o.workingWindowId !== null && !integer(o.workingWindowId)))) ||
      (o.wakeFocusedWindowId !== undefined &&
        (v.kind !== 'tab' || !integer(o.wakeFocusedWindowId))) ||
      (o.focus !== undefined &&
        !['background', 'foreground', 'as-captured'].includes(String(o.focus))) ||
      (o.layoutApplied !== undefined && !bool(o.layoutApplied)) ||
      !id(o.session) ||
      !['queued', 'opening', 'restoring', 'finalizing'].includes(String(o.phase)) ||
      !marker(o.anchor) ||
      !Array.isArray(o.progress) ||
      o.progress.length !== v.members.length
    )
      fail('Invalid restoration journal.');
    if (o.returnStatus !== undefined && !['scheduled', 'paused'].includes(String(o.returnStatus)))
      fail('Invalid return status.');
    if (decodeURIComponent(markerURL(o.anchor).hash.slice(1)) !== o.id + ':anchor')
      fail('Invalid anchor identity.');
    for (const key of ['windowId', 'anchorId'])
      if (o[key] !== undefined && !integer(o[key])) fail('Invalid destination identity.');
    if (
      o.phase === 'queued' &&
      (!['restoring', 'recovery'].includes(String(v.status)) ||
        o.anchorId !== undefined ||
        o.windowId !== undefined ||
        o.layoutApplied !== undefined ||
        o.progress.some(
          (p) =>
            !record(p) ||
            !['pending', 'manual-opening', 'manual-opened'].includes(String(p.phase)) ||
            p.tabId !== undefined,
        ))
    )
      fail('A queued wake cannot have browser effects.');
    if (o.anchorMember !== undefined && !integer(o.anchorMember, 0, v.members.length - 1))
      fail('Invalid anchor member.');
    const ids = new Set(v.members.map((m) => (m as { id: string }).id));
    const seen = new Set<string>();
    for (const [index, p] of o.progress.entries()) {
      if (
        !record(p) ||
        !id(p.memberId) ||
        (p.preparingSince !== undefined && !timestamp(p.preparingSince)) ||
        !ids.has(p.memberId) ||
        p.memberId !== (v.members[index] as { id: string }).id ||
        seen.has(p.memberId) ||
        ![
          'pending',
          'creating',
          'created',
          'navigating',
          'loading',
          'done',
          'manual-opening',
          'manual-opened',
        ].includes(String(p.phase)) ||
        !marker(p.marker) ||
        (p.tabId !== undefined && !integer(p.tabId))
      )
        fail('Invalid member progress.');
      if (
        String(p.marker).startsWith('about:blank#') !==
          String(o.anchor).startsWith('about:blank#') ||
        markerURL(p.marker).host !== markerURL(o.anchor).host ||
        decodeURIComponent(markerURL(p.marker).hash.slice(1)) !==
          restoreMemberToken(String(o.anchor), o.id as string, p.memberId)
      )
        fail('Invalid marker identity.');
      if (
        ['created', 'navigating', 'loading', 'done'].includes(String(p.phase)) &&
        p.tabId === undefined
      )
        fail('Restored member has no browser identity.');
      seen.add(p.memberId);
    }
  }
  if (v.status === 'restoring' && v.occurrence === undefined)
    fail('Restoring job has no occurrence.');
}
export function validateLastSchedule(v: unknown): asserts v is LastSchedule {
  if (!record(v) || !integer(v.delayMs, 0, 8.64e15)) fail('Invalid last snooze duration.');
  if (
    v.at !== undefined &&
    (!integer(v.at, 0, 8.64e15) ||
      v.preset !== undefined ||
      v.customSchedule !== undefined ||
      v.recurrence !== undefined ||
      v.wakeOnStartup)
  )
    fail('Invalid exact wake time for Repeat last.');
  if (
    v.preset !== undefined &&
    ![
      'later',
      'later-today',
      'laterToday',
      'tonight',
      'tomorrow',
      'weekend',
      'next-week',
      'nextWeek',
      'next-month',
      'nextMonth',
      'someday',
    ].includes(String(v.preset))
  )
    fail('Invalid last snooze preset.');
  if (v.customSchedule !== undefined) {
    validateCustomSchedule(v.customSchedule);
    if (v.preset !== undefined || v.recurrence !== undefined || v.wakeOnStartup)
      fail('Conflicting last snooze schedules.');
  }
  if (v.recurrence !== undefined) validateRecurrence(v.recurrence);
  if (
    (v.wakeOnStartup !== undefined && !bool(v.wakeOnStartup)) ||
    (v.startupRecurring !== undefined && !bool(v.startupRecurring)) ||
    (v.startupRecurring && !v.wakeOnStartup) ||
    (v.wakeOnStartup && v.recurrence !== undefined)
  )
    fail('Invalid last snooze schedule.');
}
export function validateState(v: unknown): asserts v is StoredState {
  if (
    !record(v) ||
    v.schema !== 1 ||
    !integer(v.revision) ||
    !Array.isArray(v.jobs) ||
    v.jobs.length > MAX_JOBS ||
    !Array.isArray(v.history) ||
    !Array.isArray(v.trash) ||
    !Array.isArray(v.imports) ||
    !record(v.requests) ||
    !Array.isArray(v.quarantine)
  )
    fail('Invalid or unsupported stored data.');
  if (
    (v.deadlineVersion !== undefined && v.deadlineVersion !== 1) ||
    (v.deadlineBasisVersion !== undefined && v.deadlineBasisVersion !== 2)
  )
    fail('Unsupported deadline version.');
  if (v.generation !== undefined && !id(v.generation)) fail('Invalid dataset generation.');
  if (v.browserStartup !== undefined && !id(v.browserStartup)) fail('Invalid startup generation.');
  validateSettings(v.settings);
  if (
    v.cleanup !== undefined &&
    (!Array.isArray(v.cleanup) ||
      v.cleanup.length > 50000 ||
      v.cleanup.some((entry) => {
        if (record(entry)) {
          if ('marker' in entry)
            return (
              !marker(entry.marker) ||
              !id(entry.session) ||
              (entry.windowId !== undefined && !integer(entry.windowId)) ||
              (entry.tabId !== undefined && !integer(entry.tabId))
            );
          return !id(entry.occurrenceId) || !id(entry.memberId);
        }
        return (
          !marker(entry) || !decodeURIComponent(markerURL(entry).hash.slice(1)).endsWith(':anchor')
        );
      }))
  )
    fail('Invalid pending cleanup markers.');
  if (v.lastSnooze !== undefined) validateLastSchedule(v.lastSnooze);
  uniqueIds(v.jobs, 'job');
  for (const j of v.jobs) validateJob(j);
  uniqueIds(v.history, 'history entry');
  for (const h of v.history) {
    if (
      !record(h) ||
      !id(h.id) ||
      !timestamp(h.at) ||
      !['woke', 'deleted'].includes(String(h.action))
    )
      fail('Invalid history.');
    validateJob(h.job);
  }
  const deletedIds = new Set<string>();
  for (const t of v.trash) {
    if (!record(t) || !timestamp(t.expiresAt)) fail('Invalid deleted-item history.');
    validateJob(t.job);
    if (deletedIds.has(t.job.id)) fail('Duplicate deleted job IDs.');
    deletedIds.add(t.job.id);
  }
  if (v.imports.some((x) => !id(x)) || new Set(v.imports).size !== v.imports.length)
    fail('Invalid import ledger.');
  for (const [key, ids] of Object.entries(v.requests)) {
    if (
      !id(key) ||
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      !Array.isArray(ids) ||
      ids.some((x) => !id(x))
    )
      fail('Invalid request ledger.');
  }
  if (
    v.captureExclusions !== undefined &&
    (!record(v.captureExclusions) ||
      Object.entries(v.captureExclusions).some(
        ([key, count]) =>
          !id(key) || !integer(count, 1) || ['__proto__', 'constructor', 'prototype'].includes(key),
      ))
  )
    fail('Invalid capture receipt.');
  for (const q of v.quarantine)
    if (!record(q) || !str(q.source, 1000) || !str(q.reason) || !Object.hasOwn(q, 'raw'))
      fail('Invalid quarantined record.');
}
