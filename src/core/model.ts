export const MAX_JOBS = 50_000;
export const IMPORT_FILE_LIMIT = 16 * 1024 * 1024;
// Older unframed files and individual JSON values must fit in a Chrome string.
export const ARCHIVE_FILE_LIMIT = 500 * 1024 * 1024;
export const ARCHIVE_LIMIT_MESSAGE =
  'An older single-document Snoozer backup must fit in 500 MiB of UTF-8 JSON.';
export type Recurrence = {
  frequency: 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'interval';
  time: string;
  timeSource?: 'morning' | 'evening';
  timezone: string;
  weekdays?: number[];
  days?: number[];
  day?: number;
  month?: number;
  intervalDays?: number;
  anchorDate?: string;
  startDate?: string;
  until?: string;
  untilInstant?: number;
  missingMonthDay?: 'skip';
};
export type Member = {
  id: string;
  url: string;
  title: string;
  pinned: boolean;
  active: boolean;
  group?: {
    id: string;
    title: string;
    color: 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
    collapsed: boolean;
  };
};
// Prefer the page that was active at capture, followed by a different page
// in tab-strip order. Keep even very long document titles usable in a picker.
export function windowTitle(members: readonly Member[]): string {
  const labels = new Set<string>();
  const add = (member: Member) => {
    let title = member.title.trim();
    if (!title || title === member.url) {
      const url = new URL(member.url);
      title =
        url.protocol === 'file:'
          ? url.pathname.split('/').pop() || member.url
          : url.hostname + (url.pathname === '/' ? '' : url.pathname);
    }
    labels.add(title.length > 55 ? title.slice(0, 54).trimEnd() + '…' : title);
  };
  const active = members.find((member) => member.active);
  if (active) add(active);
  for (const member of members) {
    if (labels.size === 2) break;
    add(member);
  }
  const more = members.length - labels.size;
  return [...labels].join(' · ') + (more ? ` (+${more} more)` : '');
}

export function snoozeTitle(job: Job): string {
  return job.kind === 'window' && (!job.title || job.title === `${job.members.length} snoozed tabs`)
    ? windowTitle(job.members)
    : job.title;
}

export function wakeGroup(member: Member): Member['group'] {
  return member.pinned ? undefined : member.group;
}

// Legacy pages used the raw member ID after the colon. New journals keep
// member IDs in their own namespace, including an imported ID named "anchor".
export function restoreMemberToken(marker: string, occurrence: string, member: string): string {
  return marker.startsWith('about:blank#')
    ? occurrence + ':member:' + member
    : occurrence + ':' + member;
}
export type Progress = {
  memberId: string;
  preparingSince?: number;
  phase:
    | 'pending'
    | 'creating'
    | 'created'
    | 'navigating'
    | 'loading'
    | 'done'
    | 'manual-opening'
    | 'manual-opened';
  tabId?: number;
  marker: string;
};
export type RecoveryNotice = { id: string; delivered: boolean };
export type WakeFocus = 'background' | 'foreground' | 'as-captured';
export type Occurrence = {
  // A planned working window is not evidence of a successful tab creation.
  // null means Chrome had no regular window. Older journals omit the field.
  workingWindowId?: number | null;
  // Only used while queued: Snoozer's last foreground wake in this batch.
  wakeFocusedWindowId?: number;
  focus?: WakeFocus;
  notice?: RecoveryNotice;
  id: string;
  scheduledAt: number;
  consume: boolean;
  returnStatus?: 'paused' | 'scheduled';
  session: string;
  phase: 'queued' | 'opening' | 'restoring' | 'finalizing';
  windowId?: number;
  anchorId?: number;
  anchorMember?: number;
  layoutApplied?: boolean;
  anchor: string;
  progress: Progress[];
};
export type Job = {
  id: string;
  revision: number;
  title: string;
  kind: 'tab' | 'window';
  members: Member[];
  wakeAt: number;
  deadlineBasis?: {
    date: string;
    time: string;
    zone: string;
    fixed?: true;
    // Exclusive instant from which this floating hourly occurrence was generated.
    hourlyAfter?: number;
  };
  createdAt: number;
  updatedAt: number;
  status: 'capturing' | 'scheduled' | 'paused' | 'restoring' | 'recovery';
  recurrence?: Recurrence;
  wakeOnStartup?: boolean;
  startupRecurring?: boolean;
  startupSession?: string;
  // Older archives can contain arbitrary layout metadata. Only 'maximized' affects restoration.
  bounds?: { left: number; top: number; width: number; height: number; state?: unknown };
  occurrence?: Occurrence;
  capture?: {
    notice?: RecoveryNotice;
    session: string;
    windowId?: number;
    sources: { id: number; url: string; closed: boolean; closeAttempt?: string }[];
  };
  error?: string;
  provenance?: unknown;
  // Dashboard projection of the original export. Never used for scheduling.
  pausedInSnoozz?: boolean;
  restoreJournals?: unknown[];
  statusBeforeRestore?: Job['status'];
};
export function canOpenRecoveryMember(job: Job, index: number): boolean {
  if (!needsRecovery(job) || index < 0 || !job.members[index]) return false;
  if (job.capture) return Boolean(job.capture.sources[index]?.closed);
  const progress = job.occurrence?.progress[index];
  return Boolean(progress && !memberDelivered(progress) && progress.phase !== 'manual-opening');
}

export function memberDelivered(p: Progress): boolean {
  return p.phase === 'done' || p.phase === 'manual-opened';
}

// A queued wake has no automatic browser effects. A fully delivered wake needs only its final journal write.
export function recoverySessionMessage(job: Job, session: string | undefined): string | undefined {
  const capture = job.capture;
  if (capture && capture.session !== session && capture.sources.some((source) => !source.closed))
    return 'Chrome or Snoozer restarted. Check the original tabs, then leave them as they are and pause this snooze.';
  const wake = job.occurrence;
  if (wake?.progress.some((p) => p.phase === 'manual-opening'))
    return 'Snoozer stopped while opening a page you chose. Check your open tabs. You can open the remaining pages individually and confirm the wake, or start over.';
  if (
    wake &&
    wake.phase !== 'queued' &&
    wake.session !== session &&
    wake.progress.some((member) => !memberDelivered(member))
  )
    return 'Chrome or Snoozer restarted. Check the listed pages. You can open any missing pages yourself and confirm they are open, or reopen the entire saved set.';
}

export function needsRecovery(job: Job): boolean {
  return job.status === 'recovery';
}

export function canManageSchedule(job: Job): boolean {
  return job.status === 'scheduled' || job.status === 'paused';
}

export type HistoryEntry = { id: string; at: number; action: 'woke' | 'deleted'; job: Job };
export const popupPresets = [
  ['later', 'Later today'],
  ['tonight', 'Tonight'],
  ['tomorrow', 'Tomorrow'],
  ['weekend', 'This weekend'],
  ['next-week', 'Next week'],
  ['next-month', 'Next month'],
  ['someday', 'Someday'],
] as const;
export type PopupPreset = (typeof popupPresets)[number][0];
export type ShortcutId = PopupPreset | `custom-${string}`;
export const shortcutIconNames = [
  'clock',
  'moon',
  'sunrise',
  'coffee',
  'week',
  'month',
  'compass',
  'repeat',
  'bookmark',
  'book',
  'star',
  'flag',
] as const;
export type ShortcutIconName = (typeof shortcutIconNames)[number];
export type ShortcutIcons = Partial<Record<ShortcutId, ShortcutIconName>>;
export type CustomSchedule =
  | { kind: 'delay'; amount: number; unit: 'minutes' | 'hours' | 'days' }
  | { kind: 'days-at'; days: number; time: string }
  | { kind: 'weekday'; weekday: number; time: string }
  | { kind: 'recurring'; rule: Recurrence };
export type CustomShortcut = { id: `custom-${string}`; name: string; schedule: CustomSchedule };
export const defaultPopupShortcuts: readonly PopupPreset[] = [
  'later',
  'tomorrow',
  'next-week',
  'next-month',
];

export type Settings = {
  popupShortcuts?: ShortcutId[];
  customShortcuts?: CustomShortcut[];
  shortcutIcons?: ShortcutIcons;
  morning: string;
  evening: string;
  laterHours: number;
  weekendDay: number;
  somedayDays: number;
  timezone: string;
  theme: 'system' | 'light' | 'dark';
  groupMatchingSchedules?: boolean;
  wakeInBackground: boolean;
  notifications: boolean;
  sound: boolean;
  historyLimit: number;
  tomorrowTime?: string;
  weekendTime?: string;
  nextWeekTime?: string;
  nextWeekDay?: number;
  nextWeekSameDay?: boolean;
  nextMonthSameDay?: boolean;
  somedayMaxDays?: number;
  badge: 'hidden' | 'today' | 'total';
};
export type LastSchedule = {
  preset?: string;
  customSchedule?: CustomSchedule;
  delayMs: number;
  at?: number;
  recurrence?: Recurrence;
  wakeOnStartup?: boolean;
  startupRecurring?: boolean;
};
// Strings are the original destination-anchor cleanup records. Member entries
// identify individual placeholders retired before any navigation was requested.
export type CleanupEntry =
  | string
  | { occurrenceId: string; memberId: string }
  | { marker: string; session: string; windowId?: number; tabId?: number };
export type State = {
  schema: 1;
  generation?: string;
  revision: number;
  jobs: Job[];
  history: HistoryEntry[];
  trash: { job: Job; expiresAt: number }[];
  settings: Settings;
  imports: string[];
  requests: Record<string, string[]>;
  captureExclusions?: Record<string, number>;
  quarantine: { source: string; raw: unknown; reason: string }[];
  lastSnooze?: LastSchedule;
  cleanup?: CleanupEntry[];
  browserStartup?: string;
  deadlineVersion?: 1;
  // Keep the version understood by earlier archive readers while marking the expanded migration.
  deadlineBasisVersion?: 2;
};
export function discardExpiredTrash(state: State, now: number): boolean {
  if (!state.trash.some((entry) => entry.expiresAt <= now)) return false;
  state.trash = state.trash.filter((entry) => entry.expiresAt > now);
  return true;
}

const legacyDefaults = { badge: 'total', wakeInBackground: true } as const;
// Resolve missing preferences once when a stored profile or archive becomes active.
type LegacyOptionalSetting = keyof typeof legacyDefaults;
export type StoredSettings = Omit<Settings, LegacyOptionalSetting> &
  Partial<Pick<Settings, LegacyOptionalSetting>>;
export type StoredState = Omit<State, 'settings'> & { settings: StoredSettings };
export function activeState(saved: StoredState): State {
  return {
    ...saved,
    settings: {
      ...saved.settings,
      badge: saved.settings.badge ?? legacyDefaults.badge,
      wakeInBackground: saved.settings.wakeInBackground ?? legacyDefaults.wakeInBackground,
    },
  };
}

export const defaultSettings = (): Settings => ({
  popupShortcuts: [...defaultPopupShortcuts],
  customShortcuts: [],
  shortcutIcons: {},
  morning: '09:00',
  evening: '19:00',
  laterHours: 3,
  weekendDay: 6,
  somedayDays: 90,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  theme: 'system',
  groupMatchingSchedules: false,
  ...legacyDefaults,
  notifications: true,
  sound: false,
  historyLimit: 300,
  tomorrowTime: '09:00',
  weekendTime: '09:00',
  nextWeekTime: '09:00',
  nextWeekDay: 1,
  nextWeekSameDay: true,
  nextMonthSameDay: true,
  somedayMaxDays: 90,
});
export const emptyState = (): State => ({
  schema: 1,
  deadlineVersion: 1,
  deadlineBasisVersion: 2,
  revision: 0,
  jobs: [],
  history: [],
  trash: [],
  settings: defaultSettings(),
  imports: [],
  requests: {},
  quarantine: [],
  cleanup: [],
});
// Chrome canonicalizes host case, omitted slashes and default ports.
export function matchesDestination(actual: string | undefined, saved: string): boolean {
  return actual !== undefined && (actual === saved || actual === new URL(saved).href);
}
// Chrome exposes pending navigation separately from the last committed address.
export function matchesSource(
  tab: Pick<chrome.tabs.Tab, 'url' | 'pendingUrl' | 'windowId' | 'incognito'>,
  windowId: number,
  url: string,
): boolean {
  return (
    !tab.incognito &&
    tab.windowId === windowId &&
    tab.url === url &&
    (!tab.pendingUrl || tab.pendingUrl === url)
  );
}
export const isFileUrl = (url: string): boolean => new URL(url).protocol === 'file:';

export const eligibleUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    if (['http:', 'https:'].includes(parsed.protocol)) return true;
    if (parsed.protocol !== 'file:' || parsed.hostname || url.includes('\\')) return false;
    // A local navigation only: reject network shares, including encoded prefixes and backslashes.
    const path = decodeURIComponent(parsed.pathname);
    return path.startsWith('/') && !path.startsWith('//') && !/[\\\x00]/.test(path);
  } catch {
    return false;
  }
};
export type WallChoice = { value: string; zone: string };
export type SelectedTab = { id: number; url?: string; pendingUrl?: string };
export type CaptureTarget = {
  selectedTabs?: SelectedTab[];
  scope: 'tab' | 'selected' | 'window';
  windowId: number;
  tabId?: number;
  expectedUrl?: string;
  // Keep the active member of an explicit selection or a selection displaced by draft review.
  activeTabId?: number;
};
export type CaptureRequest = CaptureTarget & {
  wallChoice?: WallChoice;
  derivedWake?: boolean;
  bundle?: boolean;
  wakeAt: number;
  recurrence?: Recurrence;
  wakeOnStartup?: boolean;
  startupRecurring?: boolean;
  requestId: string;
  preset?: string;
  customSchedule?: CustomSchedule;
};
export type Command = { reviewed?: ReviewedView } & CommandBody;
export type ReviewedView = {
  generation: string | null;
  revision?: number;
  jobs?: [string, string][];
};
type CommandBody =
  | { type: 'state' }
  | {
      type: 'schedule-link';
      url: string;
      title?: string;
      wakeAt: number;
      preset?: 'tomorrow';
      requestId: string;
    }
  | { type: 'capture'; request: CaptureRequest }
  | (CaptureTarget & {
      type: 'repeat-last';
      displayed?: { schedule: LastSchedule; wakeAt: number };
      bundle?: boolean;
      requestId: string;
    })
  | { type: 'wake'; ids: string[]; consume?: boolean; expectedWakeAt?: number; requestId?: string }
  | { type: 'pause'; ids: string[]; paused: boolean }
  | { type: 'delete'; ids: string[] }
  | { type: 'undo'; ids: string[] }
  | {
      type: 'edit';
      expectedRevision?: number;
      wallChoice?: WallChoice;
      id: string;
      patch: Partial<
        Pick<Job, 'title' | 'wakeAt' | 'members' | 'wakeOnStartup' | 'startupRecurring'>
      > & { recurrence?: Recurrence | null };
    }
  | { type: 'resnooze'; id: string; requestId?: string; wakeAt: number; wallChoice?: WallChoice }
  | {
      type: 'settings';
      patch: Partial<Settings>;
      expectedSettings?: Partial<Record<keyof Settings, unknown>>;
      expectedShortcuts?: {
        customShortcuts: CustomShortcut[];
        popupShortcuts: ShortcutId[];
        shortcutIcons?: ShortcutIcons;
      };
    }
  | { type: 'export' }
  | { type: 'preview-import'; text: string }
  | { type: 'import'; text: string; planId?: string; allowDuplicates?: boolean }
  | { type: 'activate'; ids: string[] }
  | { type: 'open-recovery-page'; id: string; memberId: string; active: boolean }
  | { type: 'recover'; id: string; action: 'resume' | 'complete' | 'retry' | 'delete' }
  | { type: 'reconcile'; browserStarted?: boolean }
  | { type: 'backups' }
  | { type: 'restore-backup'; index: number; token?: string }
  | { type: 'restore-archive'; text: string }
  | { type: 'restore-archive'; archiveState: unknown }
  | { type: 'restore-archive-file'; token: string; streamed?: boolean };
export type Response =
  | { ok: true; state?: State; data?: unknown; warning?: string }
  | { ok: false; error: string; staleView?: true; damagedState?: true };
export type ImportConflict = {
  incomingId: string;
  existingId: string;
  title: string;
};
export type ImportPreview = {
  planId?: string;
  batchId: string;
  format: string;
  jobs: Job[];
  quarantine: State['quarantine'];
  warnings: string[];
  conflicts?: ImportConflict[];
};

export type ImportClock = Pick<Settings, 'morning' | 'evening' | 'timezone'> & {
  localZone: string;
};

export type ImportPlan = ImportPreview & {
  clock: ImportClock;
  conflicts: ImportConflict[];
  planId: string;
};

export function importDisplayZone(rule: Recurrence | undefined, clock: ImportClock): string {
  const zone = rule?.timezone ?? clock.timezone;
  return zone === 'local' ? clock.localZone : zone;
}

// Older archives encoded a successful restore as a per-job error.
export const legacyRestoreNotice = 'Restored from a complete backup. Review before activating.';
export const legacyCutoffNotice =
  'This recurrence ends before its adjusted next wake. Edit the schedule to continue.';
export function recordedError(job: Job): string | undefined {
  if (job.error === legacyCutoffNotice) return undefined;
  return job.status === 'paused' && job.error === legacyRestoreNotice ? undefined : job.error;
}

export function recurrenceKey(rule: Recurrence | undefined): unknown {
  if (!rule) return null;
  // Explicit fields ignore object insertion order. Sorting copies preserves
  // weekday/month-day set semantics without changing the saved recurrence.
  return [
    rule.frequency,
    rule.timeSource ? undefined : rule.frequency === 'hourly' ? rule.time.slice(3) : rule.time,
    rule.timeSource,
    rule.timezone,
    rule.weekdays ? [...rule.weekdays].sort((a, b) => a - b) : undefined,
    rule.frequency === 'monthly'
      ? [...(rule.days ?? [rule.day ?? 1])].sort((a, b) => a - b)
      : rule.days,
    rule.frequency === 'monthly' ? undefined : rule.day,
    rule.month,
    rule.intervalDays,
    rule.anchorDate,
    rule.until,
    rule.untilInstant,
    rule.missingMonthDay,
    ...(rule.startDate ? [rule.startDate] : []),
  ];
}
