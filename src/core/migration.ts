import type {
  StoredState,
  ImportPreview,
  ImportPlan,
  ImportConflict,
  Job,
  Member,
  Recurrence,
  State,
} from './model';
import {
  activeState,
  snoozeTitle,
  discardExpiredTrash,
  ARCHIVE_LIMIT_MESSAGE,
  IMPORT_FILE_LIMIT,
  eligibleUrl,
  importDisplayZone,
  recurrenceKey,
  recordedError,
} from './model';
import { checkNativeStateDepth, fitsArchive } from './archive';
import { MAX_JOB_MEMBERS, isJobStatus, record, validateJob, validateState } from './validation';
import {
  inferredDeadlineBases,
  resolveTimezone,
  validateRecurrence,
  validateTimezone,
} from './recurrence';

class ImportLimitError extends Error {}
type GroupEntry = { index: number; raw: unknown; member: Member };
const number = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 8.64e15)
    throw new Error('Missing or invalid millisecond timestamp.');
  return v;
};
const text = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
function safeShape(root: unknown): void {
  let nodes = 0;
  function visit(value: unknown, depth: number) {
    if (++nodes > 200000 || depth > 32)
      throw new Error('Import is too deeply nested or too large.');
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (value && typeof value === 'object')
      for (const key in value)
        if (Object.hasOwn(value, key)) visit((value as Record<string, unknown>)[key], depth + 1);
  }
  visit(root, 0);
}
function timeFromDecimal(v: unknown): string {
  if (
    typeof v !== 'number' ||
    !Number.isFinite(v) ||
    v < 0 ||
    v >= 24 ||
    Math.abs(v * 60 - Math.round(v * 60)) > 1e-7
  )
    throw new Error('Recurrence hour must have whole-minute precision.');
  const n = Math.round(v * 60);
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}
function legacyRule(raw: Record<string, unknown>, zone: string): Recurrence | undefined {
  if (raw.period === undefined) {
    if (raw.type === 'periodically')
      throw new Error('Recurring source is missing its recurrence rule.');
    return undefined;
  }
  const p = raw.period;
  if (!record(p)) throw new Error('Invalid legacy recurrence.');
  const rule: Recurrence = { frequency: 'daily', time: timeFromDecimal(p.hour), timezone: zone };
  switch (p.type) {
    case 'daily':
      break;
    case 'weekly':
      rule.frequency = 'weekly';
      rule.weekdays = p.days as number[];
      break;
    case 'monthly':
      if (typeof p.day !== 'number' || !Number.isInteger(p.day))
        throw new Error('Invalid monthly day.');
      rule.frequency = 'monthly';
      rule.day = p.day + 1;
      break;
    case 'yearly':
      if (
        !Array.isArray(p.date) ||
        p.date.length !== 2 ||
        p.date.some((v) => typeof v !== 'number' || !Number.isInteger(v))
      )
        throw new Error('Invalid yearly date.');
      rule.frequency = 'yearly';
      rule.month = p.date[0] + 1;
      rule.day = p.date[1] + 1;
      break;
    default:
      throw new Error('Unsupported legacy recurrence; original record retained.');
  }
  validateRecurrence(rule);
  return rule;
}
function delayoRule(raw: Record<string, unknown>, zone: string): Recurrence | undefined {
  if (!raw.isRecurring) {
    if (raw.recurrencePattern) throw new Error('Source recurrence flag and rule disagree.');
    return undefined;
  }
  const p = raw.recurrencePattern;
  if (!record(p)) throw new Error('Missing recurrence pattern.');
  const rule: Recurrence = { frequency: 'daily', time: text(p.time), timezone: zone };
  switch (p.type) {
    case 'daily':
      break;
    case 'weekdays':
      rule.frequency = 'weekly';
      rule.weekdays = [1, 2, 3, 4, 5];
      break;
    case 'weekly':
    case 'custom':
      rule.frequency = 'weekly';
      rule.weekdays = p.daysOfWeek as number[];
      break;
    case 'monthly':
      rule.frequency = 'monthly';
      rule.day = p.dayOfMonth as number;
      break;
    default:
      throw new Error('Unsupported source recurrence.');
  }
  // Preserve the exact source cutoff rather than expanding it to local end of day.
  if (p.endDate !== undefined) rule.untilInstant = number(p.endDate);
  validateRecurrence(rule);
  return rule;
}
function snoozzRule(raw: Record<string, unknown>, zone: string): Recurrence | undefined {
  if (raw.startUp || (record(raw.repeat) && raw.repeat.type === 'startup')) return undefined;
  if (raw.repeat === undefined) return undefined;
  const p = raw.repeat;
  if (record(p) && (p.type === 'daily_morning' || p.type === 'daily_evening')) {
    const source = p.type === 'daily_morning' ? 'morning' : 'evening';
    return {
      frequency: 'daily',
      time: source === 'morning' ? '09:00' : '19:00',
      timeSource: source,
      timezone: zone,
    };
  }
  if (
    !record(p) ||
    !Array.isArray(p.time) ||
    p.time.length !== 2 ||
    !Number.isInteger(p.time[0]) ||
    !Number.isInteger(p.time[1])
  )
    throw new Error('Invalid source recurrence.');
  const rule: Recurrence = {
    frequency: 'daily',
    time: `${String(p.time[0]).padStart(2, '0')}:${String(p.time[1]).padStart(2, '0')}`,
    timezone: zone,
  };
  if (p.type === 'daily') return rule;
  if (p.type === 'hourly') {
    rule.frequency = 'hourly';
    validateRecurrence(rule);
    return rule;
  }
  if (Array.isArray(p.weekly)) {
    rule.frequency = 'weekly';
    rule.weekdays = p.weekly as number[];
  } else if (Array.isArray(p.monthly) && p.monthly.length) {
    rule.frequency = 'monthly';
    rule.days = p.monthly as number[];
    rule.missingMonthDay = 'skip';
  } else throw new Error('This source recurrence requires review; the original is retained.');
  validateRecurrence(rule);
  return rule;
}
function member(raw: unknown, id: string): Member {
  if (!record(raw) || typeof raw.url !== 'string' || !eligibleUrl(raw.url))
    throw new Error(
      'Unsupported or missing URL. Only HTTP(S) pages and local file URLs can be activated.',
    );
  return {
    id,
    url: raw.url,
    title: text(raw.title, raw.url),
    pinned: raw.pinned === true,
    active: raw.active === true,
    ...(raw.group ? { group: structuredClone(raw.group) as Member['group'] } : {}),
  };
}
type Source = { raw: unknown; format: string; timestamp?: number };
export async function parseImport(input: string, timezone: string): Promise<ImportPreview> {
  validateTimezone(timezone);
  if (typeof input !== 'string' || new TextEncoder().encode(input).byteLength > IMPORT_FILE_LIMIT)
    throw new Error('Import files must be at most 16 MiB.');
  let root: unknown;
  try {
    root = JSON.parse(input);
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  if (record(root) && root.format === 'snoozer') {
    if (root.version !== 1 || !record(root.state))
      throw new Error('Unsupported Snoozer export version or shape.');
    checkNativeStateDepth(root.state);
  } else safeShape(root);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const batchId = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  const result: ImportPreview = {
    batchId,
    format: 'unknown',
    jobs: [],
    quarantine: [],
    warnings: [
      'Imported schedules remain paused until explicitly activated.',
      'Legacy timestamps are preserved; future recurrence uses the selected timezone and calendar policy.',
    ],
  };
  let sources: Source[] = [];
  let inferred: ReturnType<typeof inferredDeadlineBases> | undefined;
  if (record(root) && root.format === 'snoozer') {
    if (!record(root.state) || !Array.isArray(root.state.jobs))
      throw new Error('Unsupported Snoozer export version or shape.');
    result.format = 'Snoozer';
    sources = root.state.jobs.map((raw) => ({ raw, format: 'native' }));
    if (root.state.deadlineBasisVersion === undefined) {
      // Complete older exports can prove the same generated dates as a local upgrade.
      // A partial export still gets the usual individual-record review below.
      try {
        validateState(root.state);
        inferred = inferredDeadlineBases(activeState(root.state));
      } catch {}
    }
    // Preserve everything outside active jobs even when it is not applied to
    // this install. Historical browser journals must never be reactivated.
    const { jobs: _jobs, ...metadata } = root.state;
    result.quarantine.push({
      source: 'Snoozer export metadata',
      raw: metadata,
      reason:
        'Settings, history, ledgers and quarantine retained as source metadata; active settings are unchanged.',
    });
  } else if (record(root) && record(root.items) && record(root.schedule)) {
    result.format = 'Snooooze V2';
    sources = Object.values(root.items).map((raw) => ({ raw, format: 'snooooze' }));
    result.quarantine.push({
      source: 'Snooooze metadata',
      raw: root,
      reason:
        'Original schedule index retained for comparison; item timestamps determine imported wake times.',
    });
  } else if (
    record(root) &&
    Object.entries(root).some(([k, v]) => /^\d+$/.test(k) && Array.isArray(v))
  ) {
    result.format = 'Snooooze V1';
    for (const [key, value] of Object.entries(root)) {
      if (/^\d+$/.test(key) && Array.isArray(value)) {
        if (sources.length + value.length > 50000)
          throw new Error('Import contains too many records.');
        for (const raw of value) sources.push({ raw, format: 'snooooze', timestamp: Number(key) });
      } else if (key !== 'tabCount')
        result.quarantine.push({
          source: key,
          raw: value,
          reason: 'Unrecognized legacy field retained.',
        });
    }
  } else if (Array.isArray(root) || (record(root) && Array.isArray(root.snoozed))) {
    const list = Array.isArray(root) ? root : (root.snoozed as unknown[]);
    sources = list.map((raw) => ({
      raw,
      format:
        record(raw) && 'when' in raw
          ? 'continued'
          : record(raw) && 'wakeTime' in raw
            ? 'delayo'
            : record(raw) && 'wakeUpTime' in raw
              ? 'snoozz'
              : 'unknown',
    }));
    const formats = [...new Set(sources.map((s) => s.format))];
    if (formats.length === 1 && formats[0] === 'unknown' && Array.isArray(root))
      throw new Error('Unrecognized export format. No records were imported.');
    if (formats.includes('continued'))
      result.warnings.push(
        'This export does not identify which tabs were snoozed together. Each tab keeps its schedule, but original windows cannot be reconstructed.',
      );
    result.format =
      formats.length === 1
        ? ({
            continued: 'Tab Snooze Continued',
            delayo: 'Delayo',
            snoozz: 'Snoozz',
            unknown: 'Unrecognized array',
          }[formats[0]] ?? formats[0])
        : 'Mixed or empty array';
    if (!Array.isArray(root))
      result.quarantine.push({
        source: 'Source metadata',
        raw: root,
        reason: 'Original wrapper retained for lossless export.',
      });
  } else throw new Error('Unrecognized export format. No records were imported.');
  if (sources.length > 50000) throw new Error('Import contains too many records.');
  const grouped = new Map<string, { job: Job; entries: Map<number, GroupEntry> }>();
  let convertedSelections = 0;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    const raw = source.raw;
    const jobId = `import-${batchId}-${index}`;
    try {
      if (!record(raw)) throw new Error('Record must be an object.');
      let job: Job;
      if (source.format === 'native') {
        const basis =
          raw.deadlineBasis ?? (typeof raw.id === 'string' ? inferred?.get(raw.id) : undefined);
        job = {
          ...structuredClone(raw),
          statusBeforeRestore: isJobStatus(raw.status) ? raw.status : undefined,
          id: jobId,
          status: 'paused',
          revision: 0,
          occurrence: undefined,
          capture: undefined,
          startupSession: undefined,
          error: undefined,
          // Additive imports keep their exported first instant, including its nominal
          // calendar date when a daylight-saving gap moved it across midnight.
          deadlineBasis: record(basis) ? { ...basis, fixed: true } : undefined,
          provenance: { source: 'Snoozer', raw },
        } as Job;
        // IDs are scoped to the new job, preserving order and duplicate URLs.
        if (Array.isArray(job.members))
          job.members = job.members.map((m, i) => ({ ...m, id: `${jobId}-${i}` }));
      } else {
        let wakeAt: number, createdAt: number, recurrence: Recurrence | undefined;
        if (source.format === 'continued') {
          wakeAt = number(raw.when);
          createdAt = number(raw.sleepStart);
          recurrence = legacyRule(raw, timezone);
        } else if (source.format === 'delayo') {
          wakeAt = number(raw.wakeTime);
          createdAt = number(raw.createdAt);
          recurrence = delayoRule(raw, timezone);
        } else if (source.format === 'snoozz') {
          if (raw.opened || raw.deleted) {
            result.quarantine.push({
              source: 'Snoozz history',
              raw,
              reason: 'Retained historical record. This tab is no longer waiting to wake.',
            });
            continue;
          }
          wakeAt = number(raw.wakeUpTime);
          createdAt = number(raw.timeCreated);
          recurrence = snoozzRule(raw, timezone);
          if (recurrence?.timeSource)
            result.warnings.push(
              `Record ${index + 1} follows Snoozer's ${recurrence.timeSource} setting after its preserved first wake; the source's default clock time was not exported.`,
            );
        } else if (source.format === 'snooooze') {
          wakeAt = number(raw.popTime ?? source.timestamp);
          createdAt = number(raw.creationTime ?? wakeAt);
        } else throw new Error('Unrecognized record format.');
        const rawMembers = source.format === 'snoozz' && Array.isArray(raw.tabs) ? raw.tabs : [raw];
        job = {
          id: jobId,
          revision: 0,
          title: text(raw.title, 'Imported snooze'),
          kind: rawMembers.length > 1 || Array.isArray(raw.tabs) ? 'window' : 'tab',
          members: rawMembers.map((m, i) => member(m, `${jobId}-${i}`)),
          wakeAt,
          createdAt,
          updatedAt: createdAt,
          status: 'paused',
          ...(source.format === 'snoozz' &&
          (raw.startUp || (record(raw.repeat) && raw.repeat.type === 'startup'))
            ? { wakeOnStartup: true, ...(raw.repeat ? { startupRecurring: true } : {}) }
            : {}),
          ...(recurrence ? { recurrence } : {}),
          provenance: { source: source.format, raw },
        };
        if (source.format === 'snooooze' && typeof raw.groupId === 'string' && raw.groupId) {
          const key = JSON.stringify([raw.groupId, wakeAt]);
          const existing = grouped.get(key);
          if (!Number.isInteger(raw.index) || Number(raw.index) < 0)
            throw new Error('Window group has missing or invalid original order.');
          if (existing) {
            if (existing.entries.has(Number(raw.index)))
              throw new Error('Window group contains duplicate tab positions.');
            // Reject the whole preview, never silently import a truncated window.
            if (existing.entries.size >= MAX_JOB_MEMBERS)
              throw new ImportLimitError(`Window group exceeds ${MAX_JOB_MEMBERS} tabs.`);
            validateJob(job);
            existing.entries.set(Number(raw.index), {
              index: Number(raw.index),
              raw,
              member: job.members[0],
            });
            continue;
          }
          job.kind = 'window';
          validateJob(job);
          grouped.set(key, {
            job,
            entries: new Map([
              [
                Number(raw.index),
                {
                  index: Number(raw.index),
                  raw,
                  member: job.members[0],
                },
              ],
            ]),
          });
          job.provenance = { source: source.format, groupId: raw.groupId };
        }
      }
      validateJob(job);
      result.jobs.push(job);
      if (
        source.format === 'snoozz' &&
        Array.isArray(raw.tabs) &&
        raw.selection &&
        !raw.newWindow &&
        !raw.incognito
      )
        convertedSelections++;
    } catch (error) {
      if (error instanceof ImportLimitError) throw error;
      result.quarantine.push({
        source: `Record ${index + 1}`,
        raw,
        reason: error instanceof Error ? error.message : 'Invalid record.',
      });
    }
  }
  if (convertedSelections)
    result.warnings.push(
      `${convertedSelections === 1 ? '1 Snoozz tab selection was' : convertedSelections + ' Snoozz tab selections were'} set to wake in an existing window. In Snoozer, the tabs in each selection will wake together in a new window.`,
    );
  // Assemble each bounded group once, retaining ordered raw provenance.
  for (const { job, entries } of grouped.values()) {
    const ordered = [...entries.values()].sort((a, b) => a.index - b.index);
    job.members = ordered.map((entry) => entry.member);
    job.provenance = { ...(job.provenance as object), entries: ordered };
  }
  // Final grouped records are validated after all members have been assembled.
  for (const job of result.jobs) validateJob(job);
  if (result.format === 'Snoozer')
    checkNativeStateDepth({ jobs: result.jobs, quarantine: result.quarantine });
  return result;
}
/** Explicit replacement restore, distinct from additive migration/import.
 * Preserves settings, history, trash, IDs, import ledger and unknown metadata.
 * Every actionable job is paused and all browser identities are archival only.
 */
export function parseNativeRestore(input: string): State {
  if (typeof input !== 'string' || !fitsArchive(input)) throw new Error(ARCHIVE_LIMIT_MESSAGE);
  let root: unknown;
  try {
    root = JSON.parse(input);
  } catch {
    throw new Error('This backup is not valid JSON.');
  }
  if (!record(root) || root.format !== 'snoozer' || root.version !== 1)
    throw new Error('Choose a complete version 1 Snoozer backup.');
  return prepareNativeState(root.state);
}

export function prepareNativeState(state: unknown): State {
  if (!record(state)) throw new Error('Choose a complete Snoozer backup.');
  checkNativeStateDepth(state);
  validateState(state);
  return pauseRestoredState(state);
}

// The caller owns this detached state from JSON or an IndexedDB read.
export function pauseRestoredState(saved: StoredState): State {
  const next = activeState(saved);
  // An archive or snapshot may contain the same IDs and revisions as the current installation.
  next.generation = crypto.randomUUID();

  const pause = (job: Job): void => {
    const journal = {
      status: job.status,
      capture: job.capture,
      occurrence: job.occurrence,
      startupSession: job.startupSession,
      error: job.error,
    };
    if (
      job.status !== 'paused' ||
      !job.restoreJournals ||
      recordedError(job) ||
      job.occurrence ||
      job.capture ||
      job.startupSession
    ) {
      // Source provenance (including journals wrapped by older versions) stays
      // opaque. New journal events are siblings, regardless of restore count.
      const prior = job.restoreJournals;
      job.restoreJournals = [
        ...(Array.isArray(prior) ? prior : prior === undefined ? [] : [prior]),
        journal,
      ];
    }
    job.statusBeforeRestore = job.status;
    job.status = 'paused';
    delete job.capture;
    delete job.occurrence;
    delete job.startupSession;
    delete job.error;
  };
  next.jobs.forEach(pause);
  discardExpiredTrash(next, Date.now());
  next.trash.forEach((entry) => pause(entry.job));
  next.requests = {};
  delete next.captureExclusions;
  if (next.cleanup?.length)
    next.quarantine.push({
      source: 'Prior cleanup journal',
      raw: next.cleanup,
      reason:
        'Old browser cleanup markers retained as evidence; no tabs will be closed from an imported backup.',
    });
  next.cleanup = [];
  validateState(next);
  return next;
}

/** Canonical JSON excludes undefined object fields and sorts keys at every level.
 * Member arrays retain order; recurrence day sets are normalized separately.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([key, v]) => JSON.stringify(key) + ':' + canonical(v)).join(',') + '}';
}
function importFingerprint(job: Job): string {
  return canonical({
    kind: job.kind,
    members: job.members.map((member) => ({
      url: member.url,
      title: member.title,
      pinned: member.pinned,
    })),
    wakeAt: job.wakeAt,
    recurrence: recurrenceKey(job.recurrence),
    wakeOnStartup: job.wakeOnStartup === true,
    startupRecurring: job.startupRecurring === true,
  });
}
/** Reports possible overlaps; never mutates, merges or removes either input.
 * One representative existing match per incoming record bounds output even
 * when both collections deliberately contain many identical schedules.
 */
export function importOverlap(incoming: Job[], existing: Job[]) {
  // Each matching job identity appears once in the plan, even when both sides
  // contain thousands of equivalent schedules.
  const groups = new Map<string, { incoming: Job[]; existing: Job[] }>();
  for (const job of incoming) {
    const key = importFingerprint(job);
    const group = groups.get(key);
    if (group) group.incoming.push(job);
    else groups.set(key, { incoming: [job], existing: [] });
  }
  for (const job of existing) groups.get(importFingerprint(job))?.existing.push(job);
  const conflicts: ImportConflict[] = [];
  const matches: string[][][] = [];
  for (const group of groups.values()) {
    if (!group.existing.length) continue;
    const existingIds = group.existing.map((job) => job.id).sort();
    matches.push([group.incoming.map((job) => job.id), existingIds]);
    for (const job of group.incoming)
      conflicts.push({
        incomingId: job.id,
        existingId: existingIds[0],
        title: snoozeTitle(job) || job.members[0]?.title || 'Imported snooze',
      });
  }
  return { matches, conflicts };
}

/** Recomputable after a worker restart. Bind approval to the file, interpreted
 * schedule context, and exact overlapping records, independent of other writes. */
export async function planImport(text: string, state: State): Promise<ImportPlan> {
  const settings = state.settings;
  const preview = await parseImport(text, settings.timezone);
  const alreadyImported = state.imports.includes(preview.batchId);
  const { conflicts, matches } = importOverlap(preview.jobs, alreadyImported ? [] : state.jobs);
  if (alreadyImported)
    preview.warnings.push(
      'This exact file has already been imported. Importing it again adds no records.',
    );
  // The UI shows one-time deadlines in the configured display zone. Resolve a
  // floating device zone only once, even for a large migration.
  const clock = {
    timezone: settings.timezone,
    localZone: resolveTimezone('local'),
    morning: settings.morning,
    evening: settings.evening,
  };
  const clocks = new Set<string>();
  for (const { recurrence } of preview.jobs) {
    const zone = recurrence?.timezone ?? settings.timezone;
    clocks.add(
      JSON.stringify([
        zone,
        importDisplayZone(recurrence, clock),
        recurrence?.timeSource && clock[recurrence.timeSource],
      ]),
    );
  }
  const plan = JSON.stringify([
    state.generation,
    preview.batchId,
    alreadyImported,
    [...clocks].sort(),
    matches,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plan));
  const planId = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
  return { ...preview, conflicts, planId, clock };
}
