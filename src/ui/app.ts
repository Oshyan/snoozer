import { actionPending, beginAction, scopeActions } from './action-scope';
import { DraftClock, showClockValue } from './draft-clock';
import { focusFirstControl, preserveListFocus, returnFocusOnEditorClose } from './list-focus';
import { playWakeSound } from './wake-sound';
import { savedPage } from './saved-page';
import {
  bindPageOpen,
  beforeDraftAction,
  formChanged,
  trackDraft,
  hasDraft,
  installDraftGuard,
} from './drafts';
import { readExportText } from '../core/archive';
import { archiveHeader } from '../core/archive-stream';
import { archivePort, recoveryPort, saveArchiveFile } from '../platform/archive-port';
import { datasetGeneration, jobVersion, recoveryVersion, reviewedView } from '../core/view-command';
import { readBrowserSession } from '../platform/browser';
import {
  captureTarget,
  selectionForCapture,
  type CaptureBinding,
} from '../platform/capture-target';
import { importDisplayZone, recurrenceKey, recoverySessionMessage } from '../core/model';
import { sendCommand } from '../platform/command-port';
import {
  ARCHIVE_FILE_LIMIT,
  ARCHIVE_LIMIT_MESSAGE,
  IMPORT_FILE_LIMIT,
  canManageSchedule,
  canOpenRecoveryMember,
  needsRecovery,
  wakeGroup,
  eligibleUrl,
} from '../core/model';
import { Temporal } from '@js-temporal/polyfill';
import type {
  Command,
  CustomSchedule,
  ShortcutId,
  ImportPlan,
  LastSchedule,
  Job,
  Member,
  Recurrence,
  Response,
  ReviewedView,
  Settings,
  WallChoice,
  State,
} from '../core/model';
import {
  nextOccurrence,
  chosenWake,
  validateEditedDeadline,
  validateRecurrence,
  presetTime,
  repeatWakeAt,
  scheduleError,
  resolveCustomSchedule,
  resolveTimezone,
} from '../core/recurrence';
import { formatScheduledTime, formatTimezone } from './time-format';
import {
  popupPresets as presets,
  defaultPopupShortcuts,
  createShortcutEditor,
} from './popup-shortcuts';
import { iconForShortcut, shortcutIcon } from './shortcut-icons';
import { groupMatchingSchedules, matchingScheduleKey } from './schedule-groups';
import { miniCalendar, distanceBand } from './mini-calendar';
import { commandTooltip, updateToolbarTooltip } from './command-tooltip';

const root = document.querySelector<HTMLDivElement>('#app')!;
const popup = document.body.dataset.view === 'popup';
// Give Chrome an intrinsic width before it measures the native action popup.
if (popup && chrome.extension.getViews({ type: 'popup' }).includes(window)) {
  const preferredWidth = Math.min(580, screen.availWidth);
  document.documentElement.style.width = preferredWidth + 'px';
  // Chrome can grant less space on a small screen or near a window edge.
  window.addEventListener('resize', () => {
    if (window.innerWidth > 0)
      document.documentElement.style.width = Math.min(preferredWidth, window.innerWidth) + 'px';
  });
}
const status = document.createElement('div');
status.className = 'status';
status.setAttribute('role', 'status');
status.setAttribute('aria-live', 'polite');
const restoreNoticeKey = 'snoozer.restoreNotice';
let maintenanceWarning = sessionStorage.getItem(restoreNoticeKey) || '';
const restoreCompleteKey = 'snoozer.restoreComplete';
let statusMessage = sessionStorage.getItem(restoreCompleteKey) || '';
sessionStorage.removeItem(restoreCompleteKey);
sessionStorage.removeItem(restoreNoticeKey);
status.textContent = maintenanceWarning;
function reloadAfterRestore() {
  sessionStorage.setItem(
    restoreCompleteKey,
    'Backup restored. Open Scheduled tabs to review and activate paused snoozes.',
  );
  if (maintenanceWarning) sessionStorage.setItem(restoreNoticeKey, maintenanceWarning);
  location.reload();
}
let state: State;
let updateCaptureFeedback: ((snapshot: State) => void) | undefined;
let section = location.hash.slice(1) || 'pending';
let sectionEntry = navigation.currentEntry?.key;
let lastImportedText = '';
let refreshList: ((current: State) => void) | undefined;
let refreshReview: ((current: State) => void) | undefined;
let historyPage = 0;
let revealScheduledId: string | undefined;
const lists = {
  pending: { query: '', filter: 'all', limit: 100 },
  recovery: { query: '', filter: 'all', limit: 100 },
};
function recoveryNavTitle(snapshot: State) {
  const count = snapshot.jobs.filter(needsRecovery).length;
  return count ? `Recovery (${count})` : 'Recovery';
}
const selected = new Map<string, string>();
const selectedVersion = (snapshot: State, job: Job): string =>
  JSON.stringify([datasetGeneration(snapshot), jobVersion(job)]);
// View state survives background refreshes, without becoming part of saved jobs.
const expandedLimits = new Map<string, number>();
const scheduleGroupKey = (jobs: readonly Job[]): string =>
  JSON.stringify([state.generation, 'group', matchingScheduleKey(jobs[0])]);
function openRowKeys(): Set<string> {
  return new Set(
    Array.from(
      root.querySelectorAll<HTMLDetailsElement>('details[open][data-row-key]'),
      (details) => details.dataset.rowKey!,
    ),
  );
}
const pendingWakeRequests = new Map<string, string>();
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}
function group(className: string, ...children: Node[]): HTMLDivElement {
  const e = node('div', '', className);
  e.append(...children);
  return e;
}
function button(
  text: string,
  action: (button: HTMLButtonElement) => void | Promise<void>,
  className = '',
): HTMLButtonElement {
  const b = node('button', text, className);
  b.type = 'button';
  b.addEventListener('click', () => {
    void run(() => action(b), b);
  });
  return b;
}
function independentButton(text: string, action: () => Promise<void>) {
  const control = button(text, action);
  control.dataset.independentAction = '';
  return control;
}
function input(type: string, value = ''): HTMLInputElement {
  const e = node('input');
  e.type = type;
  e.value = value;
  return e;
}
function label(text: string, control: HTMLElement): HTMLLabelElement {
  const e = node('label', text);
  e.append(control);
  return e;
}
function checkbox(
  text: string,
  checked = false,
): { label: HTMLLabelElement; input: HTMLInputElement } {
  const c = input('checkbox');
  c.checked = checked;
  const l = node('label', '', 'check');
  l.append(c, document.createTextNode(text));
  return { label: l, input: c };
}
function select(options: [string, string][], value: string): HTMLSelectElement {
  const e = node('select');
  for (const [id, title] of options) {
    const o = node('option', title);
    o.value = id;
    e.append(o);
  }
  e.value = value;
  return e;
}
let resultAction: HTMLButtonElement | undefined;
let pendingWakeFeedback:
  | { ids: Set<string>; seriesCount: number; generation: ReturnType<typeof datasetGeneration> }
  | undefined;

function feedback(message: string, error = false): void {
  pendingWakeFeedback = undefined;
  if (message !== statusMessage || error) {
    resultAction?.remove();
    resultAction = undefined;
  }
  statusMessage = message;
  status.classList.toggle('error', error);
  renderStatus();
}
function renderStatus() {
  status.textContent = [
    statusMessage || (hasDraft('Settings') ? 'Settings have unsaved changes.' : ''),
    maintenanceWarning,
  ]
    .filter(Boolean)
    .join(' ');
}
async function run(action: () => void | Promise<void>, b?: HTMLButtonElement): Promise<void> {
  if (b && (b.ariaBusy === 'true' || actionPending(b))) return;
  const release = b && beginAction(b);
  if (b) {
    b.ariaBusy = 'true';
  }
  try {
    await action();
  } catch (error) {
    feedback(error instanceof Error ? error.message : String(error), true);
  } finally {
    release?.();
    if (b) {
      b.removeAttribute('aria-busy');
    }
  }
}
class DamagedSavedData extends Error {}
type ReviewedCommand = Command & { reviewed: ReviewedView };
type ReadCommand = Extract<Command, { type: 'state' | 'backups' | 'export' | 'preview-import' }>;
async function send(
  command: ReadCommand | ReviewedCommand,
): Promise<Extract<Response, { ok: true }>> {
  let outgoing = command;
  let wakeKey: string | undefined;
  if (command.type === 'wake') {
    wakeKey = JSON.stringify({
      type: 'wake',
      ids: [...command.ids].sort(),
      consume: command.consume ?? false,
      expectedWakeAt: command.expectedWakeAt,
      reviewed: command.reviewed,
    });
    const requestId = pendingWakeRequests.get(wakeKey) ?? crypto.randomUUID();
    pendingWakeRequests.set(wakeKey, requestId);
    outgoing = { ...command, requestId };
  }
  let response: Response | undefined;
  try {
    response = (await sendCommand(outgoing)) as Response | undefined;
  } catch {
    throw new Error(
      'Snoozer could not confirm the outcome. Check Scheduled tabs and Recovery before retrying; the operation may already have been saved.',
    );
  }
  if (!response)
    throw new Error(
      'Snoozer did not confirm the outcome. Check Scheduled tabs and Recovery before retrying; the operation may already have been saved.',
    );
  if (!response.ok) {
    if (wakeKey && response.staleView) pendingWakeRequests.delete(wakeKey);
    throw response.damagedState ? new DamagedSavedData(response.error) : new Error(response.error);
  }
  if (!['state', 'export', 'backups', 'preview-import'].includes(command.type)) {
    maintenanceWarning = response.warning || '';
    renderStatus();
  }
  if (wakeKey) pendingWakeRequests.delete(wakeKey);
  if (response.state) {
    if (state && datasetGeneration(state) !== datasetGeneration(response.state)) {
      lastImportedText = '';
      historyPage = 0;
      resultAction?.remove();
      resultAction = undefined;
      selected.clear();
      expandedLimits.clear();
      pendingWakeRequests.clear();
    } else if (selected.size) {
      const next = response.state;
      const valid = new Set(
        next.jobs
          .filter(
            (job) => selected.has(job.id) && selected.get(job.id) === selectedVersion(next, job),
          )
          .map((job) => job.id),
      );
      for (const id of selected.keys()) if (!valid.has(id)) selected.delete(id);
    }
    state = response.state;
    if (pendingWakeFeedback) showWakeFeedback(pendingWakeFeedback, state);
    if (popup) {
      updateRecoveryLink();
      updateCaptureFeedback?.(state);
    }
    applyTheme();
  }
  return response;
}
function applyTheme(): void {
  document.documentElement.style.colorScheme =
    state.settings.theme === 'system' ? 'light dark' : state.settings.theme;
}
function formatTime(ms: number, zone = state.settings.timezone): string {
  return formatScheduledTime(ms, zone);
}
function backupStatusLabel(job: Job): string {
  return job.status === 'paused' && job.statusBeforeRestore
    ? 'In backup: ' + job.statusBeforeRestore
    : '';
}
function wakeLabel(job: Job, zone = job.recurrence?.timezone): string {
  if (job.wakeOnStartup)
    return job.startupRecurring ? 'Every browser startup' : 'Next browser startup';
  return formatTime(job.wakeAt, zone);
}
function monthEndPolicy(
  frequency: string,
  missingMonthDay?: Recurrence['missingMonthDay'],
): string {
  if (frequency !== 'monthly' && frequency !== 'yearly') return '';
  return frequency === 'monthly' && missingMonthDay === 'skip'
    ? 'Missing dates are skipped.'
    : 'Missing dates use the last day of the month.';
}
function localValue(ms: number, zone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(resolveTimezone(zone))
    .toPlainDateTime()
    .toString()
    .slice(0, 16);
}
function recurrenceLabel(
  rule?: Recurrence,
  includeTimezone = true,
  clock: Pick<Settings, 'morning' | 'evening'> = state.settings,
): string {
  if (!rule) return 'One time';
  const zone = includeTimezone
    ? ` · ${formatTimezone(Date.now(), rule.timezone, undefined, true)}`
    : '';
  if (rule.frequency === 'hourly') return `Hourly at :${rule.time.split(':')[1]}${zone}`;
  const day =
    rule.frequency === 'weekly'
      ? (rule.weekdays ?? []).map((d) => weekdays[d]).join(', ')
      : rule.frequency === 'monthly'
        ? `days ${(rule.days ?? [rule.day]).join(', ')}`
        : rule.frequency === 'yearly'
          ? `${rule.month}/${rule.day}`
          : rule.frequency === 'interval'
            ? `every ${rule.intervalDays} days`
            : 'Daily';
  const time = rule.timeSource ? `${rule.timeSource} (${clock[rule.timeSource]})` : rule.time;
  return `${rule.frequency === 'daily' || rule.frequency === 'interval' ? '' : rule.frequency + ' · '}${day} at ${time}${zone}`;
}
// Keep controls and editors mounted. Each new result row binds its own reviewed snapshot.
function watchList(draw: (snapshot: State) => void) {
  let previous = state;
  draw(previous);
  refreshList = (current) => {
    if (
      current.revision === previous.revision &&
      datasetGeneration(current) === datasetGeneration(previous)
    )
      return;
    previous = current;
    draw(current);
  };
}
async function refresh(force = false): Promise<void> {
  await send({ type: 'state' });
  if (popup) return;
  const recoveryNav = root.querySelector('[data-recovery-nav]');
  if (recoveryNav) recoveryNav.textContent = recoveryNavTitle(state);
  // Keep editors mounted during background refreshes. Capture the current focus
  // after the asynchronous read, just before replacing any controls.
  if (!force && !refreshList && (hasDraft() || document.activeElement?.closest('form'))) return;
  refreshReview?.(state);
  preserveListFocus(root, () => {
    if (!force && refreshList) refreshList(state);
    else renderDashboard();
  });
}
async function applyListAction(command: ReviewedCommand) {
  const response = await send(command);
  // A list action only needs fresh rows. Finish an open job editor through
  // the full refresh so it cannot keep presenting the old reviewed record.
  await refresh(Boolean(root.querySelector('[data-job-editor]')));
  return response;
}
async function mutate(command: ReviewedCommand, message: string): Promise<void> {
  await applyListAction(command);
  feedback(message);
  if (command.type === 'undo' && command.ids.length) {
    const restored = new Set(command.ids);
    const view = datasetGeneration(state);
    const show = button(
      command.ids.length === 1 ? 'Show restored snooze' : 'Show paused snoozes',
      () => {
        const job = state.jobs.find((job) => restored.has(job.id) && job.status === 'paused');
        if (datasetGeneration(state) === view && job) revealSnooze(job.id, 'paused');
        else feedback('These snoozes are no longer paused in the current list.');
      },
      'small',
    );
    resultAction?.remove();
    resultAction = show;
    status.after(show);
    show.focus();
  }
}

function showWakeFeedback(request: NonNullable<typeof pendingWakeFeedback>, snapshot: State) {
  if (datasetGeneration(snapshot) !== request.generation) return feedback('');
  const remaining = snapshot.jobs.filter((j) => request.ids.has(j.id));
  if (remaining.some(needsRecovery))
    return feedback(
      'Some tabs need recovery. Their saved records remain available in Recovery.',
      true,
    );
  if (remaining.some((j) => j.status === 'restoring')) {
    feedback('Wake started. Chrome is still opening the saved tabs.');
    pendingWakeFeedback = request;
    return;
  }
  const paused = remaining.filter((j) => j.status === 'paused').length;
  const ended = request.seriesCount - remaining.length;
  if (request.ids.size === 1) {
    if (ended) return feedback('Opened the final occurrence. This repeat schedule has ended.');
    if (paused) return feedback('Opened now. This repeat schedule is still paused.');
    if (remaining.length)
      return feedback('Opened now. Next wake: ' + wakeLabel(remaining[0]) + '.');
    return feedback('Snooze opened.');
  }
  const details = [
    ended && `${ended} ended`,
    paused && `${paused} paused`,
    remaining.length > paused && `${remaining.length - paused} scheduled`,
  ]
    .filter(Boolean)
    .join(', ');
  feedback('Selected snoozes opened.' + (details ? ' Repeat schedules: ' + details + '.' : ''));
}

// Bind a control to the snapshot from which it was drawn, including across async confirmations.
function viewCommands(view: State | undefined) {
  const bound = (c: Command): ReviewedCommand => ({ ...c, reviewed: reviewedView(view, c) });
  return {
    send: (c: Command) => send(bound(c)),
    wake: async (c: Extract<Command, { type: 'wake' }>) => {
      const selected = new Set(c.ids);
      const request = {
        ids: selected,
        seriesCount:
          view?.jobs.filter((j) => selected.has(j.id) && (j.recurrence || j.startupRecurring))
            .length ?? 0,
        generation: datasetGeneration(view),
      };
      await applyListAction(bound(c));
      showWakeFeedback(request, state);
    },
    mutate: (c: Exclude<Command, { type: 'wake' }>, message: string) => mutate(bound(c), message),
  };
}

function timezonePicker(value: string): HTMLSelectElement {
  const local = resolveTimezone('local');
  const places = new Set([...Intl.supportedValuesOf('timeZone'), local, value]);
  places.delete('local');
  places.delete('UTC');
  const choices: [string, string][] = [...places].map((id) => {
    const parts = id.replaceAll('_', ' ').split('/');
    const city = parts.pop()!;
    return [id, parts.length ? `${city} (${parts.join(' / ')})` : city];
  });
  choices.sort((a, b) => a[1].localeCompare(b[1]));
  return select(
    [
      ['local', `Device time (${local.split('/').at(-1)!.replaceAll('_', ' ')})`],
      ['UTC', 'UTC'],
      ...choices,
    ],
    value,
  );
}

function dateShortcuts(pick: (days: number) => void): HTMLDivElement {
  const row = group('schedule-quick-dates');
  for (const [days, name] of [
    [0, 'Today'],
    [1, 'Tomorrow'],
    [7, 'In a week'],
  ] as const)
    row.append(button(name, () => pick(days), 'small'));
  return row;
}

interface ScheduleChoice {
  wallChoice?: WallChoice;
  wakeAt: number;
  recurrence?: Recurrence;
  wakeOnStartup: boolean;
  startupRecurring: boolean;
}

function scheduleForm(
  initial?: Job,
  template?: { rule?: Recurrence; clock: DraftClock },
  onDate?: (today: Temporal.PlainDate, selected?: Temporal.PlainDate) => void,
  onValidity?: (valid: boolean) => void,
): {
  element: HTMLDivElement;
  preview: HTMLParagraphElement;
  pickDate: (day: Temporal.PlainDate) => void;
  pickRelativeDate: (days: number) => void;
  read: () => ScheduleChoice;
  refresh: () => ScheduleChoice | undefined;
} {
  const rule = template?.rule ?? initial?.recurrence;
  const trigger = select(
    [
      ['calendar', 'On a date'],
      ['startup', 'Next browser startup'],
      ['startup-recurring', 'Every browser startup'],
    ],
    initial?.wakeOnStartup
      ? initial.startupRecurring
        ? 'startup-recurring'
        : 'startup'
      : 'calendar',
  );
  const zone = timezonePicker(rule?.timezone ?? state.settings.timezone);
  const originalZone = zone.value;
  const originalWhen = localValue(
    initial?.wakeAt ?? presetTime('tomorrow', state.settings),
    zone.value,
  );
  // Only an existing job has a first deadline independent of its repeat rule.
  const date = input(
    'date',
    template ? (rule?.startDate ?? rule?.anchorDate ?? '') : originalWhen.slice(0, 10),
  );
  const dateField = label('Wake date', date);
  const dateCaption = dateField.firstChild!;
  const clock = input('time', onDate ? state.settings.morning : originalWhen.slice(11));
  const seriesClock =
    template?.clock ?? new DraftClock(rule?.time ?? clock.value, rule?.timeSource);
  clock.addEventListener('input', () => {
    if (!initial || (!rule && !repeat.input.checked)) seriesClock.setTime(clock.value);
  });
  date.required = clock.required = true;
  const wallTime = () =>
    `${date.value}T${initial ? clock.value : seriesClock.value(state.settings)}`;
  const repeat = checkbox('Repeat this snooze', Boolean(rule || template));
  const frequency = select(
    [
      ['hourly', 'Hourly'],
      ['daily', 'Daily'],
      ['weekly', 'Weekly'],
      ['monthly', 'Monthly'],
      ['yearly', 'Yearly'],
      ['interval', 'Every number of days'],
    ],
    rule?.frequency ?? 'daily',
  );
  const time = input('time', seriesClock.value(state.settings));
  time.addEventListener('input', () => seriesClock.setTime(time.value));
  time.required = true;
  const timeSource = select(
    [
      ['custom', 'Exact time'],
      ['morning', 'Follow morning default'],
      ['evening', 'Follow evening default'],
    ],
    rule?.timeSource ?? 'custom',
  );
  const timeSourceField = label('Recurring time', timeSource);
  timeSource.addEventListener('input', () => {
    if (timeSource.value === 'custom') seriesClock.setTime(time.value);
    else seriesClock.source = timeSource.value as 'morning' | 'evening';
  });
  const minute = input('number', '');
  minute.addEventListener('input', () => seriesClock.setMinute(minute.value));
  frequency.addEventListener('input', () => {
    if (frequency.value === 'hourly') seriesClock.freeze(state.settings);
  });
  repeat.input.addEventListener('input', () => {
    if (!initial && !repeat.input.checked) seriesClock.freeze(state.settings);
  });
  minute.required = true;
  minute.min = '0';
  minute.max = '59';
  const day = input('number', String(rule?.day ?? 1));
  day.min = '1';
  day.max = '31';
  const dates = input('text', (rule?.days ?? [rule?.day ?? 1]).join(', '));
  dates.placeholder = '1, 15, 31';
  const month = select(
    Array.from(
      { length: 12 },
      (_, i) =>
        [
          String(i + 1),
          new Intl.DateTimeFormat(undefined, { month: 'long' }).format(new Date(2024, i, 1)),
        ] as [string, string],
    ),
    String(rule?.month ?? 1),
  );
  const interval = input('number', String(rule?.intervalDays ?? 2));
  interval.min = '1';
  interval.max = '3650';
  const start = initial ? input('date', rule?.startDate ?? rule?.anchorDate ?? '') : date;
  // Some saved interval rules have both a phase anchor and an independent lower bound.
  const separateAnchor = rule?.frequency === 'interval' && Boolean(rule.startDate);
  const anchor = separateAnchor ? input('date', rule.anchorDate!) : start;
  const firstDate = initial ? label('Start on or after', start) : template ? dateField : undefined;
  const until = input('date', rule?.until ?? '');
  const importedCutoff = rule?.untilInstant;
  const keepCutoff = checkbox('Keep imported exact cutoff', true);
  const days = weekdays.map((name, index) =>
    checkbox(name, rule?.weekdays?.includes(index) ?? (index >= 1 && index <= 5)),
  );
  const daySet = node('fieldset');
  daySet.append(
    node('legend', 'On these days'),
    group('weekday-grid', ...days.map((d) => d.label)),
  );
  const monthly = label('Day of month', day),
    monthlyDates = label('Days of month (comma-separated)', dates),
    yearly = label('Month', month),
    every = label('Days between occurrences', interval),
    anchored = separateAnchor ? label('Starting date', anchor) : undefined,
    minuteField = label('Minute past the hour', minute),
    timeField = label('Time', time);
  const lastDate = label('Last date (optional)', until);
  const calendarNote = node('p', '', 'hint');
  until.title = 'The schedule includes this date.';
  until.setAttribute('aria-description', until.title);
  const fields = group(
    'recurrence-fields',
    group(
      'recurrence-controls',
      label('Pattern', frequency),
      timeSourceField,
      timeField,
      minuteField,
      monthlyDates,
      yearly,
      monthly,
      every,
      ...(anchored ? [anchored] : []),
      ...(firstDate ? [firstDate] : []),
      lastDate,
    ),
    daySet,
    calendarNote,
  );
  const preview = node('p', '', 'date-preview');
  preview.setAttribute('aria-live', 'polite');
  preview.setAttribute('aria-atomic', 'true');
  if (importedCutoff !== undefined)
    fields.append(
      group(
        'notice stack compact',
        keepCutoff.label,
        node(
          'p',
          `This imported series cannot continue past ${formatTime(importedCutoff, zone.value)}. Uncheck only if you intend to remove that original limit.`,
          'hint',
        ),
      ),
    );
  const readRule = (): Recurrence | undefined => {
    if (!repeat.input.checked || trigger.value !== 'calendar') return undefined;
    if (!initial && !start.validity.valid) throw new Error(start.validationMessage);
    const invalid = fields.querySelector<HTMLInputElement>('input:enabled:invalid');
    if (invalid) throw new Error(invalid.validationMessage);
    const r: Recurrence = {
      frequency: frequency.value as Recurrence['frequency'],
      time: seriesClock.value(state.settings),
      timezone: zone.value.trim(),
    };
    if (seriesClock.source && r.frequency !== 'hourly') r.timeSource = seriesClock.source;
    if (r.frequency === 'weekly') r.weekdays = days.flatMap((d, i) => (d.input.checked ? [i] : []));
    if (r.frequency === 'hourly') r.time = `00:${seriesClock.minute}`;
    if (r.frequency === 'monthly') r.days = dates.value.split(',').map((d) => Number(d.trim()));
    if (r.frequency === 'yearly') r.day = Number(day.value);
    if (r.frequency === 'yearly') r.month = Number(month.value);
    if (r.frequency === 'interval') {
      r.intervalDays = Number(interval.value);
      r.anchorDate = anchor.value;
    }
    if (rule?.missingMonthDay && r.frequency === 'monthly')
      r.missingMonthDay = rule.missingMonthDay;
    if (start.value && (r.frequency !== 'interval' || separateAnchor)) r.startDate = start.value;
    if (until.value) r.until = until.value;
    if (importedCutoff !== undefined && keepCutoff.input.checked) r.untilInstant = importedCutoff;
    validateRecurrence(r);
    return r;
  };
  const previewTime = (ms: number): string =>
    new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: resolveTimezone(zone.value),
      ...(frequency.value === 'yearly' ||
      localValue(ms, zone.value).slice(0, 4) !== localValue(Date.now(), zone.value).slice(0, 4)
        ? { year: 'numeric' as const }
        : {}),
      ...(zone.value !== 'local' ? { timeZoneName: 'short' as const } : {}),
    }).format(ms);
  let displayed: ScheduleChoice | undefined;
  const calculate = (): ScheduleChoice => {
    const now = Date.now();
    if (trigger.value !== 'calendar')
      return {
        wakeAt: now + 60000,
        wakeOnStartup: true,
        startupRecurring: trigger.value === 'startup-recurring',
      };
    const recurrence = readRule();
    const sameCalendarDeadline =
      initial &&
      !initial.wakeOnStartup &&
      wallTime() === originalWhen &&
      zone.value === originalZone;
    let wakeAt: number;
    if (recurrence && !initial) {
      const next = nextOccurrence(recurrence, now, state.settings);
      if (next === null)
        throw new Error('This recurrence has no future occurrence. Adjust its days or last date.');
      wakeAt = next;
    } else if (sameCalendarDeadline) {
      wakeAt = initial.wakeAt;
    } else {
      if (!date.value || !clock.value) throw new Error('Choose a wake date and time.');
      if (!date.validity.valid) throw new Error(date.validationMessage);
      if (!clock.validity.valid) throw new Error(clock.validationMessage);
      wakeAt = chosenWake(wallTime(), zone.value, now);
    }
    const explicit = !recurrence || initial;
    const changed = !sameCalendarDeadline;
    if (initial) validateEditedDeadline(initial, recurrence, wakeAt, state.settings, changed);
    return {
      wakeAt,
      recurrence,
      wakeOnStartup: false,
      startupRecurring: false,
      ...(explicit && changed ? { wallChoice: { value: wallTime(), zone: zone.value } } : {}),
    };
  };
  let expiryTimer: number | undefined;
  const update = (): ScheduleChoice | undefined => {
    window.clearTimeout(expiryTimer);
    fields.hidden = !repeat.input.checked || trigger.value !== 'calendar';
    const startup = trigger.value !== 'calendar';
    repeat.label.hidden = startup || Boolean(template);
    zoneField.hidden = startup;
    const choosingStart = !initial && repeat.input.checked;
    const startLabel =
      frequency.value === 'interval' && !separateAnchor ? 'Starting date' : 'Start on or after';
    dateCaption.textContent = choosingStart ? startLabel : 'Wake date';
    if (firstDate) firstDate.firstChild!.textContent = startLabel;
    calendar.hidden = startup || Boolean(template);
    clockField.hidden = choosingStart;
    date.disabled = calendar.hidden && !template;
    clock.disabled = calendar.hidden || choosingStart;
    date.required = !choosingStart;
    if (repeat.input.checked) start.required = frequency.value === 'interval' && !separateAnchor;
    if (separateAnchor) anchor.required = frequency.value === 'interval';
    daySet.hidden = frequency.value !== 'weekly';
    monthly.hidden = yearly.hidden = frequency.value !== 'yearly';
    monthlyDates.hidden = frequency.value !== 'monthly';
    calendarNote.textContent = [
      monthEndPolicy(frequency.value, rule?.missingMonthDay),
      frequency.value === 'hourly'
        ? ''
        : 'A missing daylight-saving time shifts forward. Repeated times use the earlier occurrence.',
    ]
      .filter(Boolean)
      .join(' ');
    calendarNote.hidden = !calendarNote.textContent;
    minuteField.hidden = frequency.value !== 'hourly';
    timeField.hidden = frequency.value === 'hourly';
    timeSourceField.hidden = frequency.value === 'hourly';
    const followsDefault = Boolean(seriesClock.source);
    timeSource.value = seriesClock.source ?? 'custom';
    const effectiveClock = seriesClock.value(state.settings);
    if (!initial) showClockValue(clock, effectiveClock);
    showClockValue(time, effectiveClock);
    if (minute !== document.activeElement || frequency.value !== 'hourly') {
      minute.value = seriesClock.minute === '' ? '' : String(Number(seriesClock.minute));
    }
    every.hidden = frequency.value !== 'interval';
    if (anchored) anchored.hidden = every.hidden;
    for (const control of fields.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      'input, select',
    )) {
      control.disabled =
        Boolean(control.closest('[hidden]')) || (control === time && followsDefault);
    }
    let message: string;
    let selectedDay: Temporal.PlainDate | undefined;
    let value: ScheduleChoice | undefined;
    try {
      if (!calendar.hidden && date.value) selectedDay = Temporal.PlainDate.from(date.value);
      const choice = calculate();
      if (choice.wakeOnStartup) {
        message = choice.startupRecurring
          ? 'Opens after each full browser restart. Worker restarts do not count.'
          : 'Opens once after the next full browser restart.';
      } else {
        const next = choice.wakeAt;
        message = `Next: ${previewTime(next)}`;
        if (choice.recurrence) {
          const following = nextOccurrence(
            choice.recurrence,
            Math.max(next, Date.now()),
            state.settings,
          );
          message +=
            following === null
              ? ' · No later occurrence.'
              : ` · Following: ${previewTime(following)}`;
        }
        if (onValidity && next > Date.now()) {
          // An untouched draft can expire while the popup is open.
          expiryTimer = window.setTimeout(
            () => {
              if (element.isConnected) update();
            },
            Math.min(next - Date.now(), 2_147_483_647),
          );
        }
      }
      value = choice;
    } catch (error) {
      message = error instanceof Error ? error.message : 'Choose a valid schedule.';
    }
    if (preview.textContent !== message) preview.textContent = message;
    preview.classList.toggle('error', !value);
    onDate?.(Temporal.Now.plainDateISO(resolveTimezone(zone.value)), selectedDay);
    displayed = value;
    onValidity?.(Boolean(value));
    return value;
  };
  // A chosen civil date supplies the pattern until the user edits that pattern's fields.
  const editedPatterns = new Set<HTMLElement>();
  for (const field of [daySet, dates, day, month])
    field.addEventListener('input', () => editedPatterns.add(field));
  const suggestPattern = (field: HTMLInputElement) => {
    // Date inputs express their civil date as midnight UTC, regardless of the selected wake zone.
    const chosen = field.valueAsDate;
    if (!chosen) return;
    const monthDay = String(chosen.getUTCDate());
    if (rule?.frequency !== 'weekly' && !editedPatterns.has(daySet))
      days.forEach(({ input }, index) => {
        input.checked = index === chosen.getUTCDay();
      });
    if (rule?.frequency !== 'monthly' && !editedPatterns.has(dates)) dates.value = monthDay;
    if (rule?.frequency !== 'yearly') {
      if (!editedPatterns.has(day)) day.value = monthDay;
      if (!editedPatterns.has(month)) month.value = String(chosen.getUTCMonth() + 1);
    }
  };
  // An interval needs an anchor even for a previously unbounded draft. Offer
  // the normal starting day on entry, while respecting a deliberately cleared date.
  let startEdited = false;
  start.addEventListener('input', () => {
    startEdited = true;
  });
  frequency.addEventListener('input', () => {
    if (frequency.value === 'interval' && anchor === start && !start.value && !startEdited) {
      start.value =
        (initial && date.value) ||
        Temporal.Now.plainDateISO(resolveTimezone(zone.value)).toString();
      suggestPattern(start);
    }
  });
  suggestPattern(initial ? date : start);
  date.addEventListener('input', () => suggestPattern(date));
  if (start !== date) start.addEventListener('input', () => suggestPattern(start));
  const pickDate = (day: Temporal.PlainDate) => {
    if (onDate) trigger.value = 'calendar';
    date.value = day.toString();
    date.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const pickRelativeDate = (days: number) =>
    pickDate(Temporal.Now.plainDateISO(resolveTimezone(zone.value)).add({ days }));
  const clockField = label('Wake time', clock);
  const calendar = group(
    'schedule-calendar',
    group('schedule-pair', ...(template ? [] : [dateField, clockField])),
  );
  if (!onDate) calendar.prepend(dateShortcuts(pickRelativeDate));
  const zoneField = label('Time zone', zone);
  const behavior = template
    ? zoneField
    : group('schedule-pair', label('Wake trigger', trigger), zoneField);
  const element = group(
    'stack compact schedule-form',
    ...(onDate
      ? [group('popup-schedule-fields', calendar, behavior, repeat.label)]
      : [calendar, behavior, repeat.label]),
    fields,
    preview,
  );
  element.addEventListener('input', update);
  update();
  return {
    element,
    preview,
    pickDate,
    pickRelativeDate,
    read() {
      if (!displayed) throw new Error(preview.textContent || 'Choose a valid schedule.');
      // Startup has no displayed instant. Calendar submissions use the exact preview.
      return displayed.wakeOnStartup ? { ...displayed, wakeAt: Date.now() + 60000 } : displayed;
    },
    refresh: update,
  };
}

function shortcutDate(date: Temporal.PlainDate, title: string, showYear: boolean): HTMLSpanElement {
  const label = node('span', '', 'shortcut-date');
  const named = title.match(
    /\b(?:Sun(?:day)?|Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?)\b/gi,
  );
  const wakeDay = weekdays[date.dayOfWeek % 7];
  if (named?.length !== 1 || named[0].slice(0, 3).toLowerCase() !== wakeDay.toLowerCase()) {
    label.append(node('strong', date.toLocaleString(undefined, { weekday: 'short' })), ', ');
  }
  label.append(
    date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(showYear && { year: 'numeric' }),
    }),
  );
  return label;
}

async function popupTarget(): Promise<CaptureBinding> {
  const key = new URLSearchParams(location.search).get('chooser');
  if (key === null) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const windowId = tab?.windowId ?? (await chrome.windows.getCurrent()).id;
    if (windowId === undefined) throw new Error('Open Snoozer in a normal browser window.');
    return { tabId: tab?.id, windowId, url: tab?.url, title: tab?.title };
  }
  // A restored or copied chooser URL must never reuse a previous session's tab IDs.
  if (!/^chooser-[0-9a-f-]{36}$/.test(key))
    throw new Error('Open Snoozer again on the selected tab.');
  const binding = (await chrome.storage.session.get<Record<string, CaptureBinding>>(key))[key];
  await chrome.storage.session.remove(key);
  if (!binding || typeof binding.tabId !== 'number' || typeof binding.windowId !== 'number')
    throw new Error('This chooser expired. Open Snoozer again on the selected tab.');
  if (binding.displaced) {
    const onHighlight = (selection: { windowId: number; tabIds: number[] }) => {
      if (selection.windowId !== binding.windowId) return;
      if (selection.tabIds.length === 1 && selection.tabIds[0] === binding.displaced?.editorId)
        return;
      delete binding.displaced;
      chrome.tabs.onHighlighted.removeListener(onHighlight);
    };
    chrome.tabs.onHighlighted.addListener(onHighlight);
  }
  // An older chooser binding may have only the original address. Keep the
  // single-page identity; the user can still choose the window or a selection.
  binding.title ??= binding.url;
  return binding;
}

function updateRecoveryLink() {
  const link = document.querySelector<HTMLAnchorElement>('[data-recovery-link]');
  if (!link) return;
  const count = state.jobs.filter(needsRecovery).length;
  link.hidden = !count;
  link.querySelector('span:last-child')!.textContent = 'Review interrupted snoozes (' + count + ')';
}
async function renderPopup(): Promise<void> {
  const { send } = viewCommands(state);
  const [binding, commands] = await Promise.all([popupTarget(), chrome.commands.getAll()]);
  void updateToolbarTooltip(commands);
  const { tabs: selectedTabs } = await selectionForCapture(binding);
  let scope: 'tab' | 'selected' | 'window' =
    selectedTabs.length > 1 && selectedTabs.some((tab) => tab.id === binding.tabId)
      ? 'selected'
      : 'tab';
  const bundle = checkbox('Wake selected tabs together in a new window');
  const main = node('main', '', 'popup');
  const manage = node('a', 'Scheduled tabs', 'button small');
  manage.href = chrome.runtime.getURL('dashboard.html');
  manage.title = commandTooltip('Scheduled tabs', commands, 'open-dashboard');
  manage.target = '_blank';
  manage.rel = 'noopener';
  const settingsLink = node('a', 'Settings', 'button small');
  settingsLink.href = chrome.runtime.getURL('dashboard.html#settings');
  settingsLink.target = '_blank';
  settingsLink.rel = 'noopener';
  const keyPanel = node('section', '', 'key-reference');
  keyPanel.hidden = true;
  keyPanel.id = 'keyboard-reference';
  keyPanel.setAttribute('aria-label', 'Keyboard shortcuts');
  const keyToggle = button(
    'Keyboard shortcuts',
    async () => {
      keyPanel.hidden = !keyPanel.hidden;
      keyToggle.setAttribute('aria-expanded', String(!keyPanel.hidden));
      if (keyPanel.hidden) return;
      const list = node('dl');
      for (const command of commands) {
        const name =
          command.name === '_execute_action'
            ? 'Open Snoozer'
            : command.description || command.name || '';
        list.append(node('dt', name), node('dd', command.shortcut || 'Unassigned'));
      }
      const edit = button(
        'Edit keyboard shortcuts',
        async () => {
          await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
        },
        'small',
      );
      keyPanel.replaceChildren(list, edit);
      keyPanel.tabIndex = -1;
      keyPanel.focus();
    },
    'small',
  );
  keyPanel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    keyToggle.click();
    keyToggle.focus();
  });
  keyToggle.setAttribute('aria-controls', keyPanel.id);
  keyToggle.setAttribute('aria-expanded', 'false');
  const actions = group('popup-links', keyToggle, settingsLink, manage);
  main.append(group('header', node('h1', 'Snoozer', 'wordmark'), actions), keyPanel);
  const recoveryLink = node('a', '', 'button small');
  const alertIcon = node('span', '!', 'recovery-icon');
  alertIcon.setAttribute('aria-hidden', 'true');
  recoveryLink.append(alertIcon, node('span'));
  recoveryLink.dataset.recoveryLink = '';
  recoveryLink.href = chrome.runtime.getURL('dashboard.html#recovery');
  recoveryLink.target = '_blank';
  recoveryLink.rel = 'noopener';
  main.append(recoveryLink);
  const context = node('p', binding.title ?? '', 'tab-context');
  context.title = context.textContent ?? '';
  context.setAttribute('aria-label', 'Tab title: ' + context.title);
  const scopePicker = select(
    [
      ['tab', 'This tab'],
      ['selected', 'Selected tabs'],
      ['window', 'Whole window'],
    ],
    scope,
  );
  scopePicker.setAttribute('aria-label', 'Tabs to snooze');
  const updateScope = () => {
    scope = scopePicker.value as typeof scope;
    bundle.label.hidden = scope !== 'selected';
    context.hidden = scope !== 'tab' || !binding.title;
  };
  scopePicker.addEventListener('change', updateScope);
  updateScope();
  main.append(group('capture-context', scopePicker, context, bundle.label));
  let captureState: 'ready' | 'saving' | 'saved' = 'ready';
  const captureRequests = new Map<string, string>();
  const capture = async (
    wakeAt: number,
    recurrence?: Recurrence,
    wakeOnStartup = false,
    startupRecurring = false,
    preset?: string,
    customSchedule?: CustomSchedule,
    wallChoice?: WallChoice,
    repeated?: LastSchedule,
  ): Promise<void> => {
    if (captureState !== 'ready') return;
    if (!wakeOnStartup && wakeAt <= Date.now())
      throw new Error('Choose a wake time in the future.');
    const request = {
      scope,
      windowId: binding.windowId,
      derivedWake: Boolean(recurrence),
      wallChoice,
      bundle: scope === 'selected' && bundle.input.checked,
      wakeAt,
      recurrence,
      wakeOnStartup,
      startupRecurring,
      ...(preset ? { preset } : {}),
      ...(customSchedule ? { customSchedule } : {}),
    };
    const key = JSON.stringify([request, repeated]);
    const requestId = captureRequests.get(key) ?? crypto.randomUUID();
    captureRequests.set(key, requestId);
    captureState = 'saving';
    let result;
    try {
      const target = await captureTarget(binding, request.scope);
      result = await send(
        repeated
          ? {
              type: 'repeat-last',
              ...target,
              bundle: request.bundle,
              requestId,
              displayed: { schedule: repeated, wakeAt },
            }
          : { type: 'capture', request: { ...request, ...target, requestId } },
      );
    } catch (error) {
      captureState = 'ready';
      throw error;
    }
    captureState = 'saved';
    const data =
      result.data && typeof result.data === 'object'
        ? (result.data as Record<string, unknown>)
        : {};
    const ids = new Set(Array.isArray(data.ids) ? data.ids : []);
    const accepted = datasetGeneration(result.state);
    const showOutcome = (snapshot: State) => {
      updateCaptureFeedback = undefined;
      if (datasetGeneration(snapshot) !== accepted) {
        feedback('Saved data was replaced. Check Scheduled tabs for the current schedules.', true);
        return;
      }
      const jobs = snapshot.jobs.filter((job) => ids.has(job.id));
      if (jobs.some(needsRecovery)) {
        feedback(
          'Saved, but some original tabs could not be closed safely. Open Recovery to review this capture.',
          true,
        );
      } else if (jobs.some((job) => job.status === 'capturing')) {
        updateCaptureFeedback = showOutcome;
        feedback(
          'Snooze recorded. Capture is pending. Check Recovery for the status of the original tabs.',
        );
      } else if (
        !ids.size ||
        jobs.length !== ids.size ||
        jobs.some(
          (job) =>
            job.status !== 'scheduled' ||
            Boolean(job.wakeOnStartup) !== wakeOnStartup ||
            (!wakeOnStartup && job.wakeAt !== wakeAt),
        )
      ) {
        feedback(
          'This capture was recorded. Check Scheduled tabs and History for its current status.',
        );
      } else {
        feedback(
          `${repeated ? 'Last schedule applied. ' : ''}Saved for ${wakeOnStartup ? 'the next browser startup' : formatTime(wakeAt)}.${jobs.some((job) => job.kind === 'window') ? ' To bring this window back early, choose Wake now in Scheduled tabs.' : ''}`,
        );
      }
    };
    showOutcome(result.state ?? state);
    main.querySelectorAll<HTMLButtonElement>('.preset, .capture-submit').forEach((b) => {
      b.disabled = true;
    });
  };
  let repeatLast: HTMLButtonElement | undefined;
  let repeatDescription = '';
  if (state.lastSnooze) {
    const last = state.lastSnooze;
    const custom = last.customSchedule;
    const rule = custom?.kind === 'recurring' ? custom.rule : last.recurrence;
    let wakeAt: number;
    const repeatLastButton = button(
      'Repeat last',
      () =>
        capture(
          wakeAt,
          rule,
          last.wakeOnStartup,
          last.startupRecurring,
          last.preset,
          custom,
          undefined,
          last,
        ),
      'small repeat-last capture-submit',
    );
    try {
      wakeAt = repeatWakeAt(last, state.settings);
      const label = rule
        ? recurrenceLabel(rule)
        : last.preset
          ? (presets.find((p) => p[0] === last.preset)?.[1] ?? last.preset)
          : undefined;
      repeatLastButton.title = last.wakeOnStartup
        ? last.startupRecurring
          ? 'Every browser startup'
          : 'Next browser startup'
        : [label, formatTime(wakeAt)].filter(Boolean).join(' · ');
    } catch (error) {
      repeatLastButton.disabled = true;
      repeatLastButton.title = error instanceof Error ? error.message : 'Choose a new schedule.';
    }
    repeatLastButton.prepend(shortcutIcon('repeat'));
    repeatLast = repeatLastButton;
    repeatDescription = repeatLastButton.title;
    actions.append(repeatLastButton);
  }
  const custom = node('details', '', 'custom-schedule');
  let schedule: ReturnType<typeof scheduleForm> | undefined;
  const calendar = miniCalendar(
    Temporal.Now.plainDateISO(resolveTimezone(state.settings.timezone)),
    (day) => {
      custom.open = true;
      ensureForm().pickDate(day);
      calendar.focusDay();
      revealDateFields();
    },
  );
  const choices = group('presets');
  const overflow = node('details', '', 'more-times');
  const additional = group('presets');
  overflow.append(node('summary', 'More times'), additional);
  const cards = new Map<string, HTMLButtonElement>();
  const titles = new Map<ShortcutId, string>();
  const updateShortcutTooltips = () => {
    const tomorrow = cards.get('tomorrow');
    if (tomorrow)
      tomorrow.title = commandTooltip(
        'Tomorrow',
        commands,
        scope === 'selected' ? undefined : `snooze-${scope}-tomorrow`,
      );
    if (repeatLast)
      repeatLast.title = commandTooltip(
        repeatDescription,
        commands,
        scope === 'tab' ? 'repeat-last' : undefined,
      );
  };
  scopePicker.addEventListener('change', updateShortcutTooltips);
  let shortcutTimer: number | undefined;
  const drawChoices = () => {
    window.clearTimeout(shortcutTimer);
    const expiry = new Map<HTMLButtonElement, number>();
    const expire = () => {
      let soonest = Infinity;
      for (const [card, at] of expiry) {
        if (at > Date.now()) {
          soonest = Math.min(soonest, at);
          continue;
        }
        card.disabled = true;
        card.title = 'This wake time has passed.';
        card.querySelector('small')!.textContent = 'Time has passed';
        expiry.delete(card);
        calendar.preview();
      }
      if (Number.isFinite(soonest))
        shortcutTimer = window.setTimeout(expire, Math.min(soonest - Date.now(), 2_147_483_647));
    };
    let focusedPreview: (() => void) | undefined;
    cards.clear();
    titles.clear();
    const zone = resolveTimezone(state.settings.timezone);
    const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const now = Date.now();
    const definitions = new Map(
      (state.settings.customShortcuts ?? []).map((item) => [item.id as ShortcutId, item]),
    );
    const all: ReadonlyArray<readonly [ShortcutId, string]> = [
      ...presets,
      ...Array.from(definitions.values(), (item) => [item.id, item.name] as const),
    ];
    for (const [key, title] of all) {
      const definition = definitions.get(key);
      let recurrence: Recurrence | undefined;
      let scheduledAt: number;
      let label = title;
      const preview = node('small');
      const b = button(
        '',
        async () =>
          capture(
            scheduledAt,
            recurrence,
            false,
            false,
            definition ? undefined : key,
            definition?.schedule,
          ),
        'preset',
      );
      b.dataset.preset = key;
      try {
        if (definition) {
          const result = resolveCustomSchedule(definition.schedule, state.settings, now);
          scheduledAt = result.wakeAt;
          recurrence = result.recurrence;
        } else scheduledAt = presetTime(key, state.settings, now);
        const displayZone = recurrence ? resolveTimezone(recurrence.timezone) : zone;
        const today = Temporal.Instant.fromEpochMilliseconds(now)
          .toZonedDateTimeISO(displayZone)
          .toPlainDate();
        const date = Temporal.Instant.fromEpochMilliseconds(scheduledAt)
          .toZonedDateTimeISO(displayZone)
          .toPlainDate();
        const sameDay = today.equals(date);
        b.dataset.distance = distanceBand(today.until(date).days);
        expiry.set(b, scheduledAt);
        const showPreview = () => {
          if (!b.disabled) calendar.preview(date, today);
        };
        b.addEventListener('pointerenter', showPreview);
        b.addEventListener('pointerleave', () => {
          if (focusedPreview) focusedPreview();
          else calendar.preview();
        });
        b.addEventListener('focus', () => {
          focusedPreview = showPreview;
          showPreview();
        });
        b.addEventListener('blur', () => {
          focusedPreview = undefined;
          calendar.preview();
        });
        const clock = new Intl.DateTimeFormat(undefined, {
          timeZone: displayZone,
          hour: 'numeric',
          minute: '2-digit',
          ...(displayZone !== deviceZone && { timeZoneName: 'short' }),
        }).format(scheduledAt);
        if (key === 'later')
          label = `In ${state.settings.laterHours} ${state.settings.laterHours === 1 ? 'hour' : 'hours'}`;
        if (key === 'tonight' && !sameDay) label = 'Tomorrow evening';
        if (key === 'someday') {
          const first = state.settings.somedayDays;
          const last = state.settings.somedayMaxDays ?? first;
          label =
            first === last
              ? `In ${first} ${first === 1 ? 'day' : 'days'}`
              : `Random day (${first}–${last} days)`;
        }
        if (key === 'someday')
          b.title = `Someday: ${state.settings.somedayDays}–${state.settings.somedayMaxDays ?? state.settings.somedayDays} days from now`;
        if (!sameDay) preview.append(shortcutDate(date, label, date.year !== today.year), ' ');
        preview.append(node('span', clock, 'shortcut-clock'));
        if (recurrence) preview.append(' · Repeats');
      } catch {
        preview.textContent = 'Unavailable';
        b.disabled = true;
      }
      titles.set(key, label);
      b.append(
        group(
          'preset-name',
          shortcutIcon(iconForShortcut(key, state.settings.shortcutIcons, definition?.schedule)),
          node('span', label),
        ),
        preview,
      );
      if (captureState === 'saved') b.disabled = true;
      cards.set(key, b);
    }
    const pinned: readonly ShortcutId[] = state.settings.popupShortcuts ?? defaultPopupShortcuts;
    const primary = pinned.slice(0, 6);
    choices.replaceChildren(...primary.map((key) => cards.get(key)!));
    choices.hidden = !pinned.length;
    additional.replaceChildren(
      ...pinned.slice(primary.length).map((key) => cards.get(key)!),
      ...all.filter(([key]) => !pinned.includes(key)).map(([key]) => cards.get(key)!),
    );
    updateShortcutTooltips();
    expire();
    overflow.hidden = !additional.childElementCount;
    if (!pinned.length) overflow.open = true;
  };
  drawChoices();
  const panel = group('shortcut-panel');
  panel.hidden = true;
  const closeEditor = () => {
    panel.hidden = true;
    panel.replaceChildren();
    customize.setAttribute('aria-expanded', 'false');
    customize.focus();
  };
  const customize = button(
    'Customize',
    () => {
      if (!panel.hidden) return beforeDraftAction(null, closeEditor);
      panel.hidden = false;
      calendar.preview();
      customize.setAttribute('aria-expanded', 'true');
      const { send } = viewCommands(state);
      const expectedShortcuts = {
        popupShortcuts: [...(state.settings.popupShortcuts ?? defaultPopupShortcuts)],
        customShortcuts: state.settings.customShortcuts ?? [],
        shortcutIcons: state.settings.shortcutIcons ?? {},
      };
      panel.replaceChildren(
        createShortcutEditor(
          () => state.settings,
          async (patch) => {
            await send({ type: 'settings', patch, expectedShortcuts });
            drawChoices();
          },
          closeEditor,
          (message) => feedback(message, true),
          titles,
          (rule, clock) => {
            const form = scheduleForm(undefined, { rule, clock });
            return {
              element: form.element,
              read: () => form.read().recurrence!,
              refresh: form.refresh,
            };
          },
          customize,
        ),
      );
      panel.querySelector<HTMLElement>('input,button')?.focus();
    },
    'quiet small',
  );
  customize.setAttribute('aria-label', 'Customize shortcuts');
  customize.setAttribute('aria-expanded', 'false');
  const quick = group(
    'quick-column',
    group('quick-heading', node('h2', 'Quick snooze'), customize),
    choices,
    overflow,
  );
  overflow.addEventListener('toggle', () => {
    if (overflow.open && custom.open && quick.scrollHeight > quick.clientHeight)
      quick.scrollTop += overflow.getBoundingClientRect().top - quick.getBoundingClientRect().top;
  });
  function revealDateFields(): void {
    // Let Chrome resize its bubble before revealing the date fields on a short screen.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (
          !custom.open ||
          !schedule ||
          !schedule.element.getClientRects().length ||
          schedule.element.querySelector('.recurrence-fields:not([hidden])')
        )
          return;
        const overlap = schedule.element.getBoundingClientRect().bottom + 4 - window.innerHeight;
        if (overlap > 0) window.scrollBy(0, Math.ceil(overlap));
      }),
    );
  }
  const confirmation = group('schedule-confirmation');
  custom.append(node('summary', 'Custom date or recurring snooze'), confirmation);
  function ensureForm(): ReturnType<typeof scheduleForm> {
    if (schedule) return schedule;
    const form = node('form', '', 'stack');
    form.id = 'popup-schedule';
    const submit = node('button', 'Snooze', 'primary capture-submit');
    submit.type = 'submit';
    submit.setAttribute('form', form.id);
    let saving = false;
    const draft = scheduleForm(undefined, undefined, calendar.sync, (valid) => {
      submit.disabled = !valid || saving || captureState !== 'ready';
    });
    schedule = draft;
    form.append(draft.element);
    const edit = trackDraft(form, 'the custom schedule', () => {
      custom.open = false;
      form.remove();
      confirmation.replaceChildren();
      schedule = undefined;
      calendar.sync(Temporal.Now.plainDateISO(resolveTimezone(state.settings.timezone)));
    });
    edit.related(calendar.element);
    edit.related(custom);
    edit.related(confirmation);
    edit.related(scopePicker);
    edit.related(bundle.label);
    draft.preview.id = 'schedule-preview';
    submit.setAttribute('aria-describedby', draft.preview.id);
    confirmation.append(draft.preview, submit);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      const value = draft.read();
      saving = submit.disabled = true;
      void run(async () => {
        try {
          await capture(
            value.wakeAt,
            value.recurrence,
            value.wakeOnStartup,
            value.startupRecurring,
            undefined,
            undefined,
            value.wallChoice,
          );
          edit.clear();
        } finally {
          saving = false;
          draft.refresh();
        }
      });
    });
    custom.append(form);
    return draft;
  }
  custom.addEventListener('toggle', () => {
    if (custom.open) ensureForm();
  });
  const quickDates = dateShortcuts((days) => {
    custom.open = true;
    ensureForm().pickRelativeDate(days);
    revealDateFields();
  });
  calendar.element.append(quickDates);
  main.append(group('snooze-layout', quick, group('date-column', calendar.element, custom)), panel);
  main.append(status);
  root.replaceChildren(main);
  updateRecoveryLink();
}

function showSection(next: string): void {
  if (section === next) return;
  section = next;
  refreshList = undefined;
  sectionEntry = navigation.currentEntry?.key;
  lastImportedText = '';
  selected.clear();
  document.getElementById('content')?.replaceChildren(node('p', 'Loading…', 'hint'));
  void run(async () => {
    await send({ type: 'state' });
    if (section === next) {
      renderDashboard();
      focusSectionHeading();
    }
  });
}

function focusSectionHeading() {
  const heading = root.querySelector<HTMLElement>('#content h1');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus();
  }
}

function revealSnooze(id: string, filter: 'all' | 'paused') {
  if (!state.jobs.some((job) => job.id === id)) return;
  revealScheduledId = id;
  Object.assign(lists.pending, { query: '', filter, limit: 100 });
  selected.clear();
  resultAction?.remove();
  resultAction = undefined;
  section = 'pending';
  if (location.hash !== '#pending') history.pushState(null, '', '#pending');
  sectionEntry = navigation.currentEntry?.key;
  renderDashboard();
  const row = root.querySelector('[data-job-id="' + CSS.escape(id) + '"]');
  const activate =
    filter === 'paused' ? row?.querySelector('[data-focus-key="toggle-pause"]') : undefined;
  focusFirstControl(activate ?? row);
  revealScheduledId = undefined;
}

function renderDashboard(): void {
  refreshList = undefined;
  refreshReview = undefined;
  const page = node('main', '', 'page');
  const version = chrome.runtime.getManifest().version;
  page.append(
    group(
      'header',
      group(
        'brand',
        node('span', 'Snoozer', 'wordmark'),
        node('p', 'A little less open. Nothing forgotten.', 'hint'),
      ),
      group(
        'row',
        node('small', `v${version}`),
        button('Refresh', () => refresh(true), 'small'),
      ),
    ),
  );
  const nav = node('nav', '', 'nav');
  nav.setAttribute('aria-label', 'Snoozer sections');
  for (const [id, title] of [
    ['pending', 'Scheduled'],
    ['history', 'History'],
    ['recovery', recoveryNavTitle(state)],
    ['data', 'Import & backups'],
    ['settings', 'Settings'],
  ]) {
    const b = button(title, () => {
      if (section === id) return;
      // The click already resolved conflicting drafts. Commit navigation in the same event.
      history.pushState(null, '', '#' + id);
      showSection(id);
    });
    b.setAttribute('aria-pressed', String(section === id));
    if (section === id) b.setAttribute('aria-current', 'page');
    if (id === 'recovery') b.dataset.recoveryNav = '';
    nav.append(b);
  }
  page.append(nav);
  const content = node('section', '', 'section');
  content.id = 'content';
  if (section === 'settings') renderSettings(content);
  else if (section === 'data') renderData(content);
  else if (section === 'history') renderHistory(content);
  else renderPending(content, section === 'recovery');
  page.append(content, status);
  if (resultAction) page.append(resultAction);
  root.replaceChildren(page);
  renderStatus();
}

function savedAddress(url: string): HTMLElement {
  const link = savedPage(url, url, true, (message) => feedback(message, true));
  link.title = 'Open this saved page in a new tab';
  return link;
}

function memberList(
  job: Job,
  key: string,
  openKeys: Set<string>,
  view?: State,
): HTMLDetailsElement {
  const details = node('details', '', 'member-details');
  details.dataset.rowKey = key;
  details.open = openKeys.has(key);
  details.append(
    node(
      'summary',
      `${job.members.length} ${job.members.length === 1 ? 'tab' : 'tabs'}${job.kind === 'window' ? ' · separate window' : ''}`,
    ),
  );
  const populate = () => {
    if (!details.open || details.querySelector('ol')) return;
    const list = node('ol', '', 'members');
    for (const [index, member] of job.members.entries()) {
      const li = node('li', `${member.pinned ? 'Pinned · ' : ''}${member.title || member.url}`);
      li.append(
        view && needsRecovery(job)
          ? recoveryPage(job, index, view, member.url)
          : savedAddress(member.url),
      );
      const group = wakeGroup(member);
      if (group) li.append(node('span', `Group: ${group.title || 'Unnamed'}`));
      list.append(li);
    }
    details.append(list);
  };
  if (details.open) populate();
  details.addEventListener('toggle', populate);
  return details;
}

function renderPending(content: HTMLElement, recovery: boolean, snapshot = state): void {
  const listView = recovery ? lists.recovery : lists.pending;
  content.append(
    group(
      'section-header',
      group(
        'stack compact',
        node('h1', recovery ? 'Recovery' : 'Scheduled tabs'),
        node(
          'p',
          recovery
            ? 'Check your open tabs, then review each interrupted snooze.'
            : 'Tabs and windows, ready when you are.',
          'hint',
        ),
      ),
    ),
  );
  const search = input('search', listView.query);
  search.placeholder = 'Search titles and URLs';
  search.setAttribute('aria-label', 'Search snoozes');
  const filterSelect = select(
    [
      ['all', 'All snoozes'],
      ...(recovery
        ? []
        : ([
            ['scheduled', 'Scheduled'],
            ['paused', 'Paused'],
            ['backup-scheduled', 'Scheduled in backup'],
          ] as [string, string][])),
      ['recurring', 'Recurring'],
      ['window', 'Windows'],
    ],
    listView.filter,
  );
  filterSelect.setAttribute('aria-label', 'Filter snoozes');
  const groupSchedules = checkbox(
    'Group matching schedules',
    Boolean(state.settings.groupMatchingSchedules),
  );
  const groupingHelp = node(
    'span',
    'Same wake time and repeat schedule; tabs still wake separately.',
    'visually-hidden',
  );
  groupingHelp.id = 'schedule-grouping-help';
  groupSchedules.input.setAttribute('aria-describedby', groupingHelp.id);
  groupSchedules.label.classList.add('grouping-toggle');
  groupSchedules.label.title = groupingHelp.textContent ?? '';
  const bulk = group('row bulk-controls');
  let displayedJobs: Job[] = [];
  const groupSelections = new Map<HTMLInputElement, readonly Job[]>();
  const list = node('div', '', 'list');
  const selectAll = checkbox('Select visible');
  content.append(
    group(
      'toolbar list-toolbar',
      group('search', search),
      group(
        'list-filters',
        filterSelect,
        ...(recovery ? [] : [groupSchedules.label, groupingHelp]),
      ),
    ),
    ...(recovery ? [] : [group('selection-toolbar', selectAll.label, bulk)]),
    list,
  );
  const show = (): Job[] =>
    snapshot.jobs
      .filter(
        (j) =>
          (!recovery || needsRecovery(j)) &&
          (listView.filter === 'all' ||
            (listView.filter === 'recurring' && Boolean(j.recurrence || j.startupRecurring)) ||
            (listView.filter === 'window' && j.kind === 'window') ||
            (listView.filter === 'backup-scheduled' &&
              j.status === 'paused' &&
              j.statusBeforeRestore === 'scheduled') ||
            j.status === listView.filter) &&
          `${j.title} ${j.members.map((m) => m.title + ' ' + m.url).join(' ')}`
            .toLowerCase()
            .includes(listView.query.toLowerCase()),
      )
      .sort((a, b) => a.wakeAt - b.wakeAt);
  const displayGroups = (): Job[][] => {
    const jobs = show();
    return state.settings.groupMatchingSchedules
      ? groupMatchingSchedules(jobs)
      : jobs.map((job) => [job]);
  };
  const updateBulk = (): void => {
    const { mutate, wake } = viewCommands(snapshot);
    const ids = [...selected.keys()];
    const visible = displayedJobs.filter(canManageSchedule);
    selectAll.input.disabled = !visible.length;
    for (const check of list.querySelectorAll<HTMLInputElement>('.job > input[type=checkbox]')) {
      check.checked = selected.has(check.parentElement!.dataset.jobId!);
    }
    for (const [check, jobs] of groupSelections) {
      const count = jobs.filter((job) => selected.has(job.id)).length;
      check.checked = count === jobs.length;
      check.indeterminate = count > 0 && count < jobs.length;
    }
    const visibleSelected = visible.filter((job) => selected.has(job.id)).length;
    selectAll.input.checked = visible.length > 0 && visibleSelected === visible.length;
    selectAll.input.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;
    const actions = group('row bulk-actions');
    scopeActions(actions, ids);
    actions.classList.toggle('inactive', !selected.size);
    bulk.replaceChildren(node('small', `${selected.size} selected`, 'selection-count'), actions);
    const targets = snapshot.jobs.filter((j) => selected.has(j.id));
    const activate = button(
      'Activate',
      () => mutate({ type: 'activate', ids }, 'Selected snoozes activated.'),
      'small',
    );
    const pause = button(
      'Pause',
      () => mutate({ type: 'pause', ids, paused: true }, 'Selected snoozes paused.'),
      'small',
    );
    activate.disabled = !targets.some((j) => j.status === 'paused');
    pause.disabled = !targets.some((j) => j.status === 'scheduled');
    actions.append(
      button('Wake now', () => wake({ type: 'wake', ids }), 'small'),
      activate,
      pause,
      button(
        'Delete',
        () =>
          mutate(
            { type: 'delete', ids },
            'Deleted. You can restore these snoozes as paused below.',
          ),
        'small danger',
      ),
    );
  };
  const jobRow = (job: Job, snapshot: State, openKeys: Set<string>): HTMLElement => {
    const { mutate, wake } = viewCommands(snapshot);
    const row = node('article', '', 'job');
    row.dataset.jobId = job.id;
    scopeActions(row, [job.id]);
    const check = input('checkbox');
    check.checked = selected.has(job.id);
    check.setAttribute('aria-label', `Select ${job.title}`);
    check.addEventListener('change', () => {
      if (check.checked) selected.set(job.id, selectedVersion(snapshot, job));
      else selected.delete(job.id);
      updateBulk();
    });
    const title = node('h2', '', 'job-title');
    const member = job.members[0];
    if (job.members.length === 1 && member) {
      const name = job.title || member.title || member.url;
      const link = needsRecovery(job)
        ? recoveryPage(job, 0, snapshot, name)
        : savedPage(member.url, name, true, (message) => feedback(message, true));
      if (!needsRecovery(job))
        link.title = `${member.url}\nOpen a copy; keep the snooze scheduled.`;
      title.append(link);
    } else {
      title.textContent = job.title || 'Untitled snooze';
    }
    const heading = group('job-heading', title);
    if (job.kind === 'window') {
      const kind = node('span', 'Window', 'tag');
      kind.title = 'Snoozed together; restores in a separate window.';
      heading.append(kind);
    } else if (job.members.length > 1) {
      const kind = node('span', 'Snoozed together', 'tag');
      kind.title = 'These tabs share one saved snooze.';
      heading.append(kind);
    }
    if (job.status !== 'scheduled') heading.append(node('span', job.status, `tag ${job.status}`));
    if (backupStatusLabel(job)) heading.append(node('span', backupStatusLabel(job), 'tag'));
    if (job.status === 'paused' && job.pausedInSnoozz)
      heading.append(node('span', 'Paused in Snoozz', 'tag'));
    const wakeTime = node('span', wakeLabel(job), 'wake-time');
    if ((job.recurrence?.timezone ?? state.settings.timezone) === 'local')
      wakeTime.title = 'Follows this device’s local time zone';
    const meta = group('job-meta', wakeTime);
    if (job.recurrence) {
      meta.append(node('span', recurrenceLabel(job.recurrence, false), 'repeat-label'));
    }
    if (job.members.length === 1 && member) {
      if (member.pinned) meta.append(node('span', 'Pinned'));
      const group = wakeGroup(member);
      if (group) meta.append(node('span', `Group: ${group.title || 'Unnamed'}`));
    }
    const body = group('job-body', heading, meta);
    if (job.members.length > 1)
      body.append(
        memberList(job, JSON.stringify([snapshot.generation, 'job', job.id]), openKeys, snapshot),
      );
    const error = scheduleError(job);
    if (error) body.append(node('p', error, 'notice'));
    const actions = group('row job-actions');
    if (needsRecovery(job)) {
      actions.append(
        button('Review recovery', () => recoveryEditor(job, content, snapshot), 'small primary'),
      );
    } else if (job.status === 'capturing') {
      actions.append(
        button(
          'Check capture progress',
          () => mutate({ type: 'reconcile' }, 'Capture status refreshed.'),
          'small',
        ),
      );
    } else if (job.status !== 'restoring') {
      const togglePause = button(
        job.status === 'paused' ? 'Activate' : 'Pause',
        () =>
          mutate(
            { type: 'pause', ids: [job.id], paused: job.status !== 'paused' },
            job.status === 'paused' ? 'Snooze activated.' : 'Snooze paused.',
          ),
        'small quiet',
      );
      togglePause.dataset.focusKey = 'toggle-pause';
      actions.append(
        button('Wake now', () => wake({ type: 'wake', ids: [job.id] }), 'small'),
        button('Edit', () => editJob(job, content, snapshot), 'small quiet'),
        togglePause,
        button(
          'Delete',
          () =>
            mutate(
              { type: 'delete', ids: [job.id] },
              'Deleted. You can restore these snoozes as paused below.',
            ),
          'small quiet danger',
        ),
      );
    }
    if (canManageSchedule(job)) row.append(check);
    else row.classList.add('review-only');
    row.append(body, actions);
    return row;
  };
  const scheduleGroup = (jobs: Job[], snapshot: State, openKeys: Set<string>): HTMLElement => {
    const first = jobs[0];
    const key = scheduleGroupKey(jobs);
    const row = node('article', '', 'schedule-group');
    row.dataset.groupKey = key;
    const check = input('checkbox');
    const count = jobs.filter((job) => selected.has(job.id)).length;
    check.checked = count === jobs.length;
    check.indeterminate = count > 0 && count < jobs.length;
    check.setAttribute('aria-label', `Select group of ${jobs.length} tabs`);
    groupSelections.set(check, jobs);
    check.addEventListener('change', () => {
      for (const job of jobs) {
        if (check.checked) selected.set(job.id, selectedVersion(snapshot, job));
        else selected.delete(job.id);
      }
      updateBulk();
    });
    const details = node('details', '', 'schedule-group-details');
    details.dataset.rowKey = key;
    const summary = node('summary');
    summary.setAttribute('aria-label', `${jobs.length} tabs with matching schedules`);
    const heading = node('span', `${jobs.length} tabs`, 'job-title group-title');
    const autoGrouped = node('span', 'Auto-grouped', 'tag auto-grouped');
    autoGrouped.title = 'Display grouping only; tabs still wake separately.';
    heading.append(autoGrouped);
    if (first.status !== 'scheduled')
      heading.append(node('span', first.status, `tag ${first.status}`));
    summary.append(
      heading,
      node(
        'span',
        `${wakeLabel(first)}${first.recurrence ? ` · ${recurrenceLabel(first.recurrence, false)}` : ''}`,
        'job-meta',
      ),
    );
    const children = group('group-jobs');
    details.append(summary, children);
    const renderChildren = (): void => {
      const limit = expandedLimits.get(key) ?? 100;
      children.replaceChildren(
        ...jobs.slice(0, limit).map((job) => jobRow(job, snapshot, openKeys)),
      );
      if (jobs.length > limit)
        children.append(
          button(
            `Show more tabs (${jobs.length - limit} remaining)`,
            () => {
              expandedLimits.set(key, limit + 100);
              renderChildren();
              focusFirstControl(children.children[limit]);
            },
            'small',
          ),
        );
    };
    const populate = (): void => {
      if (!children.childElementCount) renderChildren();
    };
    details.open = openKeys.has(key);
    if (details.open) populate();
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) populate();
    });
    row.append(check, details);
    return row;
  };
  const draw = (): void => {
    const openKeys = openRowKeys();
    const groups = displayGroups();
    const currentKeys = new Set(groups.filter((jobs) => jobs.length > 1).map(scheduleGroupKey));
    for (const key of expandedLimits.keys()) if (!currentKeys.has(key)) expandedLimits.delete(key);
    // Show the new result even when a previous search, group or page hid it.
    if (revealScheduledId && !recovery) {
      const groupIndex = groups.findIndex((jobs) =>
        jobs.some((job) => job.id === revealScheduledId),
      );
      if (groupIndex >= 0) {
        listView.limit = Math.max(listView.limit, groupIndex + 1);
        const members = groups[groupIndex];
        if (members.length > 1) {
          const key = scheduleGroupKey(members);
          openKeys.add(key);
          expandedLimits.set(
            key,
            Math.max(
              expandedLimits.get(key) ?? 100,
              members.findIndex((job) => job.id === revealScheduledId) + 1,
            ),
          );
        }
      }
    }
    displayedJobs = groups.slice(0, listView.limit).flat();
    const visibleIds = new Set(displayedJobs.filter(canManageSchedule).map((job) => job.id));
    for (const id of selected.keys()) if (!visibleIds.has(id)) selected.delete(id);
    list.replaceChildren();
    groupSelections.clear();
    updateBulk();
    if (!groups.length) {
      const hasRecords = recovery ? snapshot.jobs.some(needsRecovery) : snapshot.jobs.length > 0;
      list.append(
        group(
          'empty',
          node(
            'h2',
            hasRecords
              ? 'No matching snoozes.'
              : recovery
                ? 'Nothing needs recovery.'
                : 'Your next snooze starts in the toolbar.',
          ),
          node(
            'p',
            hasRecords
              ? 'Change your search or filter to see more snoozes.'
              : recovery
                ? 'Uncertain or interrupted operations will appear here with the original tabs preserved.'
                : 'Open the Snoozer extension on a page to save a tab, selected tabs, or an entire window.',
            'hint',
          ),
        ),
      );
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const jobs of groups.slice(0, listView.limit)) {
      if (jobs.length === 1) fragment.append(jobRow(jobs[0], snapshot, openKeys));
      else fragment.append(scheduleGroup(jobs, snapshot, openKeys));
    }
    list.append(fragment);
    if (groups.length > listView.limit)
      list.append(
        button(
          `Show more (${groups.length - listView.limit} remaining)`,
          () => {
            const firstNew = listView.limit;
            listView.limit += 100;
            draw();
            focusFirstControl(list.children[firstNew]);
          },
          'small',
        ),
      );
  };
  groupSchedules.input.addEventListener('change', () => {
    void run(async () => {
      const hadFocus = document.activeElement === groupSchedules.input;
      groupSchedules.input.disabled = true;
      try {
        await viewCommands(snapshot).send({
          type: 'settings',
          patch: { groupMatchingSchedules: groupSchedules.input.checked },
        });
        draw();
      } finally {
        groupSchedules.input.checked = Boolean(state.settings.groupMatchingSchedules);
        groupSchedules.input.disabled = false;
        if (hadFocus && document.activeElement === document.body) groupSchedules.input.focus();
      }
    });
  });
  const changeScope = () => {
    listView.query = search.value;
    listView.filter = filterSelect.value;
    listView.limit = 100;
    selected.clear();
    draw();
  };
  search.addEventListener('input', changeScope);
  filterSelect.addEventListener('change', changeScope);
  selectAll.input.addEventListener('change', () => {
    for (const j of displayedJobs.filter(canManageSchedule))
      if (selectAll.input.checked) selected.set(j.id, selectedVersion(snapshot, j));
      else selected.delete(j.id);
    updateBulk();
  });
  const undoMessage = 'Restored as paused. Choose Activate in Scheduled tabs to resume wake-ups.';
  const trashNotice = node('div', '', 'trash-actions');
  let chosenDeleted: { id: string; version: string } | undefined;
  content.append(trashNotice);
  const update = (current: State) => {
    snapshot = current;
    const backupOption = filterSelect.querySelector<HTMLOptionElement>(
      '[value="backup-scheduled"]',
    );
    if (backupOption)
      backupOption.hidden =
        listView.filter !== 'backup-scheduled' &&
        !snapshot.jobs.some(
          (job) => job.status === 'paused' && job.statusBeforeRestore === 'scheduled',
        );
    groupSchedules.input.checked = Boolean(snapshot.settings.groupMatchingSchedules);
    draw();
    const expandedTrash = new Set(
      Array.from(
        trashNotice.querySelectorAll<HTMLDetailsElement>('details[open]'),
        (el) => el.dataset.rowKey!,
      ),
    );
    trashNotice.replaceChildren();
    const { mutate } = viewCommands(snapshot);
    const trash = snapshot.trash.filter((t) => t.expiresAt > Date.now());
    if (
      chosenDeleted &&
      !trash.some(
        ({ job }) =>
          job.id === chosenDeleted?.id && selectedVersion(current, job) === chosenDeleted.version,
      )
    )
      chosenDeleted = undefined;
    if (trash.length > 1) {
      const picker = select(
        [
          ['', 'Choose a snooze'],
          ...trash
            .slice()
            .reverse()
            .map(({ job }): [string, string] => [job.id, job.title + ' · ' + wakeLabel(job)]),
        ],
        chosenDeleted?.id ?? '',
      );
      const restore = button(
        'Restore as paused',
        () => mutate({ type: 'undo', ids: [picker.value] }, undoMessage),
        'small',
      );
      const preview = node('div');
      const showSelection = () => {
        const job = trash.find((row) => row.job.id === picker.value)?.job;
        restore.disabled = !job;
        preview.replaceChildren(...(job ? [memberList(job, job.id, expandedTrash)] : []));
      };
      showSelection();
      picker.addEventListener('change', () => {
        const job = trash.find((item) => item.job.id === picker.value)?.job;
        chosenDeleted = job && { id: job.id, version: selectedVersion(current, job) };
        showSelection();
      });
      trashNotice.append(group('row', label('Recently deleted snooze', picker), restore), preview);
    }
    if (trash.length === 1) {
      const { job } = trash[0];
      trashNotice.append(
        group('row', node('strong', job.title), node('small', wakeLabel(job))),
        memberList(job, job.id, expandedTrash),
      );
    }
    trashNotice.hidden = !trash.length;
    if (trash.length)
      trashNotice.append(
        group(
          'notice row split',
          node(
            'span',
            `${trash.length} recently deleted ${trash.length === 1 ? 'snooze' : 'snoozes'}. Activate restored snoozes in Scheduled tabs to resume wake-ups.`,
          ),
          button(
            trash.length === 1 ? 'Restore as paused' : 'Restore all as paused',
            () => mutate({ type: 'undo', ids: trash.map((t) => t.job.id) }, undoMessage),
            'small',
          ),
        ),
      );
  };
  watchList(update);
}

function openEditor(content: HTMLElement, title: string): HTMLFormElement {
  refreshReview = undefined;
  content.querySelector('.editor')?.remove();
  const form = node('form', '', 'editor');
  form.dataset.jobEditor = '';
  const heading = node('h2', title);
  heading.tabIndex = -1;
  form.append(
    group(
      'row split',
      heading,
      button(
        'Cancel',
        () => {
          form.remove();
        },
        'small quiet',
      ),
    ),
  );
  returnFocusOnEditorClose(root, form);
  content.prepend(form);
  heading.focus({ preventScroll: true });
  form.scrollIntoView({ behavior: 'auto', block: 'start' });
  return form;
}

function editJob(job: Job, content: HTMLElement, view: State): void {
  const { send, wake } = viewCommands(view);
  const form = openEditor(content, 'Edit snooze');
  scopeActions(form, [job.id]);
  const title = input('text', job.title);
  const originalTitle = title.value;
  title.required = true;
  title.maxLength = 500;
  const save = node('button', 'Save changes', 'primary');
  save.type = 'submit';
  const schedule = scheduleForm(job, undefined, undefined, (valid) => {
    save.disabled = !valid;
  });
  const scheduleChanged = formChanged(schedule.element);
  const members = job.members.map((member) => {
    const memberTitle = input('text', member.title);
    const url = input('url', member.url);
    url.required = true;
    const pin = checkbox('Pinned', member.pinned);
    return {
      member,
      memberTitle,
      url,
      pin,
      displayedTitle: memberTitle.value,
      displayedUrl: url.value,
    };
  });
  form.append(label('Title', title), schedule.element);
  const template = node('details');
  template.append(
    node('summary', `Edit ${members.length} saved ${members.length === 1 ? 'tab' : 'tabs'}`),
  );
  const memberFields = group('member-scroll');
  for (const m of members)
    memberFields.append(
      group('member-editor', label('Tab title', m.memberTitle), label('URL', m.url), m.pin.label),
    );
  template.append(memberFields);
  form.append(template);
  if (job.recurrence)
    form.append(
      node('p', 'Changes update the saved template. Already-open windows are not changed.', 'hint'),
    );
  form.append(
    group(
      'row',
      save,
      ...(job.recurrence
        ? [
            independentButton('Open and consume next occurrence', async () => {
              await wake({
                type: 'wake',
                ids: [job.id],
                consume: true,
                expectedWakeAt: job.wakeAt,
              });
            }),
          ]
        : []),
    ),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void run(async () => {
      const patch: Extract<Command, { type: 'edit' }>['patch'] = {};
      if (title.value !== originalTitle) patch.title = title.value.trim();
      const savedMembers: Member[] = members.map((m) => ({
        ...m.member,
        title:
          m.memberTitle.value === m.displayedTitle ? m.member.title : m.memberTitle.value.trim(),
        url: m.url.value === m.displayedUrl ? m.member.url : m.url.value.trim(),
        pinned: m.pin.input.checked,
      }));
      if (
        savedMembers.some((m, i) => {
          const original = job.members[i];
          return (
            m.title !== original.title || m.url !== original.url || m.pinned !== original.pinned
          );
        })
      ) {
        // Chrome places pinned tabs first. Keep stable order inside each partition.
        patch.members = savedMembers.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      }
      const value = scheduleChanged() ? schedule.read() : undefined;
      if (value) {
        if (value.wakeAt !== job.wakeAt && !(value.wakeOnStartup && job.wakeOnStartup))
          patch.wakeAt = value.wakeAt;
        if (
          JSON.stringify(recurrenceKey(value.recurrence)) !==
          JSON.stringify(recurrenceKey(job.recurrence))
        )
          patch.recurrence = value.recurrence ?? null;
        if (value.wakeOnStartup !== Boolean(job.wakeOnStartup))
          patch.wakeOnStartup = value.wakeOnStartup;
        if (value.startupRecurring !== Boolean(job.startupRecurring))
          patch.startupRecurring = value.startupRecurring;
      }
      await send({
        type: 'edit',
        id: job.id,
        expectedRevision: job.revision,
        wallChoice: value?.wallChoice,
        patch,
      });
      renderDashboard();
      feedback('Snooze updated.');
    }, save);
  });
  trackDraft(form, 'Edit snooze', () => form.remove());
  title.focus();
}

function recoveryPage(
  job: Job,
  index: number,
  view: State,
  title: string,
  session?: string,
): HTMLElement {
  const member = job.members[index];
  if (!canOpenRecoveryMember(job, index) || !eligibleUrl(member.url)) return node('span', title);
  const open = node('button', title, 'recovery-page quiet');
  open.type = 'button';
  open.title =
    job.kind === 'window' &&
    session &&
    job.occurrence?.session === session &&
    job.occurrence.windowId !== undefined
      ? 'Open this page in the restored window'
      : 'Open this saved page in a new tab';
  bindPageOpen(open, (active) => {
    void run(async () => {
      await viewCommands(view).send({
        type: 'open-recovery-page',
        id: job.id,
        memberId: member.id,
        active,
      });
    }, open);
  });
  return open;
}

function recoveryMemberList(job: Job, view: State, session?: string): HTMLElement {
  const list = node('ol', '', 'members recovery-members');
  const firstUnclosed = job.capture?.sources.findIndex((source) => !source.closed);
  const openingLabels: Record<NonNullable<Job['occurrence']>['progress'][number]['phase'], string> =
    {
      pending: 'Not opened yet',
      creating: 'Not opened yet',
      created: 'Not opened yet',
      navigating: 'May have opened',
      loading: 'Page not confirmed. Check your open tabs.',
      done: 'Opened',
      'manual-opening': 'Opening requested. Check your open tabs.',
      'manual-opened': 'Opened from Recovery',
    };
  for (const [i, member] of job.members.entries()) {
    const progress = job.occurrence?.progress[i];
    const source = job.capture?.sources[i];
    const outcome = source
      ? source.closed
        ? 'Original tab closed'
        : i === firstUnclosed
          ? 'May still be open'
          : 'Snoozer hasn’t tried to close it'
      : progress
        ? openingLabels[progress.phase]
        : 'Status unknown';
    const row = node('li');
    const address = recoveryPage(job, i, view, member.url, session);
    row.append(node('b', member.title || member.url), node('strong', outcome), address);
    list.append(row);
  }
  return list;
}

async function recoveryEditor(listed: Job, content: HTMLElement, view: State): Promise<void> {
  const form = openEditor(content, 'Review interrupted snooze');
  scopeActions(form, [listed.id]);
  const [current, session] = await Promise.all([send({ type: 'state' }), readBrowserSession()]);
  if (!form.isConnected) return;
  const latest = current.state!;
  const job = latest.jobs.find((item) => item.id === listed.id);
  if (datasetGeneration(view) !== datasetGeneration(latest) || job?.status !== 'recovery') {
    renderDashboard();
    feedback('Recovery has changed. Review the current list.');
    return;
  }
  const attempt = (item: Job) => item.occurrence?.id ?? item.capture?.notice?.id;
  if (attempt(listed) !== attempt(job)) {
    form.remove();
    feedback('The interrupted snooze changed. Review the current list.');
    return;
  }
  let displayed = recoveryVersion(job);
  renderRecoveryDecision(form, job, latest, session);
  refreshReview = (snapshot) => {
    if (!form.isConnected) {
      refreshReview = undefined;
      return;
    }
    const current = snapshot.jobs.find((item) => item.id === job.id);
    if (
      datasetGeneration(snapshot) !== datasetGeneration(latest) ||
      current?.status !== 'recovery' ||
      attempt(current) !== attempt(job)
    ) {
      form.remove();
      refreshReview = undefined;
      feedback('This recovery review has ended.');
      return;
    }
    const version = recoveryVersion(current);
    if (version === displayed) return;
    displayed = version;
    const focused = form.contains(document.activeElement);
    while (form.children.length > 1) form.lastElementChild!.remove();
    renderRecoveryDecision(form, current, snapshot, session);
    if (focused) form.querySelector('h2')?.focus({ preventScroll: true });
  };
}

function renderRecoveryDecision(form: HTMLFormElement, job: Job, latest: State, session?: string) {
  const commands = viewCommands(latest);
  const sessionReason = recoverySessionMessage(job, session);
  form.append(
    node('h3', job.title),
    node(
      'p',
      sessionReason || job.error || 'This snooze stopped before Snoozer could confirm the outcome.',
      'notice',
    ),
    recoveryMemberList(job, latest, session),
  );
  form.classList.add('recovery-editor');
  const capture = Boolean(job.capture);
  type RecoveryAction = Extract<Command, { type: 'recover' }>['action'];
  const repeating = Boolean(job.recurrence || job.startupRecurring);
  const futureWakes =
    job.occurrence?.returnStatus === 'paused'
      ? ' This snooze stays paused until you activate it in Scheduled tabs.'
      : ' Any remaining repeats follow the saved schedule.';
  const unconfirmed = job.occurrence?.progress.some(
    (p) => p.phase === 'navigating' || p.phase === 'loading' || p.phase === 'created',
  );
  const resumeHelp = unconfirmed
    ? 'Continue where Snoozer stopped. If you closed a tab it was opening, open the missing page from its address above. Once all pages are open, choose “These tabs are already open.”'
    : 'Continue where Snoozer stopped. Pages already confirmed stay open.';
  const options: [RecoveryAction, string, string][] = capture
    ? [
        [
          'resume',
          'Finish snoozing these tabs',
          'Close the remaining original tabs Snoozer can identify and keep the wake time.',
        ],
        [
          'complete',
          'Leave my tabs open and pause',
          'This snooze will stay paused until you activate it in Scheduled tabs.',
        ],
      ]
    : [
        [
          'complete',
          'These tabs are already open',
          'Mark this wake complete without opening another copy.' +
            (repeating ? futureWakes : ' This one-time snooze will be complete.'),
        ],
        ['resume', 'Finish opening the tabs', resumeHelp],
        [
          'retry',
          'Reopen all saved tabs',
          'Start over with a fresh copy of every saved page. Pages already open may be duplicated.',
        ],
      ];
  options.push([
    'delete',
    'Delete this snooze',
    'Remove the schedule and cancel future wakes. Open pages stay open. You can restore the schedule as paused for seven days.',
  ]);
  const choices = group('recovery-choices');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', 'Recovery actions');
  form.append(choices);

  const apply = async (action: RecoveryAction) => {
    if (form.inert) return;
    form.inert = true;
    try {
      await commands.send({ type: 'recover', id: job.id, action });
      renderDashboard();
      const current = state.jobs.find((item) => item.id === job.id);
      if (action === 'delete')
        feedback('Snooze deleted. You can restore it as paused for seven days.');
      else if (current?.status === 'recovery')
        feedback(current.error || 'Some tabs still need your help.', true);
      else if (capture && action === 'complete')
        feedback('Snooze paused. Activate it in Scheduled tabs when you want it to wake.');
      else if (current?.status === 'restoring') feedback('Chrome is opening the remaining tabs.');
      else feedback(capture ? 'Snooze saved.' : 'Recovery finished.');
    } finally {
      form.inert = false;
    }
  };

  for (const [action, title, description] of options) {
    const confirmation =
      action === 'delete'
        ? 'Delete snooze'
        : action === 'retry'
          ? 'Reopen all tabs'
          : capture && action === 'resume'
            ? 'Close remaining tabs'
            : undefined;
    const choice = button(
      '',
      async () => {
        if (!confirmation) return apply(action);
        const dialog = node('dialog', '', 'recovery-confirm');
        const heading = node('h2', confirmation + '?');
        heading.id = 'recovery-confirm-title';
        const detail = node('p', description);
        detail.id = 'recovery-confirm-detail';
        dialog.setAttribute('aria-labelledby', heading.id);
        dialog.setAttribute('aria-describedby', detail.id);
        const cancel = button('Cancel', () => dialog.close());
        cancel.autofocus = true;
        const confirm = button(
          confirmation,
          async () => {
            dialog.close();
            await apply(action);
          },
          action === 'delete' ? 'danger' : 'primary',
        );
        dialog.append(heading, node('b', job.title), detail, group('row', cancel, confirm));
        dialog.addEventListener(
          'close',
          () => {
            dialog.remove();
            if (choice.isConnected && !form.inert) choice.focus();
          },
          { once: true },
        );
        form.append(dialog);
        dialog.showModal();
      },
      'recovery-choice',
    );
    const name = node('b', title);
    name.id = 'recovery-label-' + action;
    const help = node('span', description, 'hint');
    help.id = 'recovery-help-' + action;
    choice.setAttribute('aria-labelledby', name.id);
    choice.setAttribute('aria-describedby', help.id);
    if (confirmation) choice.setAttribute('aria-haspopup', 'dialog');
    if (action === 'delete') choice.classList.add('danger');
    choice.disabled = action === 'resume' && Boolean(sessionReason);
    if (choice.disabled)
      help.textContent = 'Check the recovery message above and choose another action.';
    choice.append(name, help);
    choices.append(choice);
  }
}

function renderHistory(content: HTMLElement): void {
  content.append(
    node('h1', 'Snooze history'),
    node('p', 'Revisit a completed snooze or schedule its saved template again.', 'hint'),
  );
  const results = group('stack');
  content.append(results);
  watchList((current) => renderHistoryResults(content, results, current));
}

function renderHistoryResults(content: HTMLElement, results: HTMLElement, view: State) {
  const { send } = viewCommands(view);
  const openKeys = openRowKeys();
  results.replaceChildren();
  const list = node('div', '', 'list');
  const pageSize = 100;
  const restorable = new Map(
    view.trash
      .filter((item) => item.expiresAt > Date.now())
      .map(({ job }) => [job.id, job.revision]),
  );
  const pageCount = Math.ceil(view.history.length / pageSize);
  historyPage = Math.max(0, Math.min(historyPage, pageCount - 1));
  const offset = historyPage * pageSize;
  for (const entry of view.history.slice(offset, offset + pageSize)) {
    const row = node('article', '', 'job');
    row.dataset.historyId = entry.id;
    row.append(
      node('span', entry.action === 'woke' ? '✓' : '−', 'muted'),
      group(
        'stack compact',
        node('h2', entry.job.title, 'job-title'),
        node(
          'p',
          `${entry.action === 'woke' ? 'Opened' : 'Deleted'} ${formatTime(entry.at)}`,
          'job-meta',
        ),
        memberList(entry.job, JSON.stringify([view.generation, 'history', entry.id]), openKeys),
      ),
    );
    row.append(
      button(
        'Snooze again',
        () => {
          const form = openEditor(content, 'Snooze this template again');
          const when = input(
            'datetime-local',
            localValue(presetTime('tomorrow', state.settings), view.settings.timezone),
          );
          when.required = true;
          form.append(
            node('p', entry.job.title),
            label(`Wake at (${view.settings.timezone})`, when),
            node(
              'p',
              'This creates a new snooze. Existing recurring schedules are not changed.',
              'hint',
            ),
          );
          const save = node('button', 'Create snooze', 'primary');
          save.type = 'submit';
          const warning = node('p', '', 'date-preview error');
          warning.setAttribute('aria-live', 'polite');
          let expiry: number | undefined;
          const validate = () => {
            window.clearTimeout(expiry);
            try {
              const at = chosenWake(when.value, view.settings.timezone);
              save.disabled = false;
              warning.hidden = true;
              expiry = window.setTimeout(
                () => {
                  if (form.isConnected) validate();
                },
                Math.min(at - Date.now(), 2_147_483_647),
              );
              return at;
            } catch (error) {
              warning.textContent =
                error instanceof Error ? error.message : 'Choose a valid wake time.';
              warning.hidden = false;
              save.disabled = true;
            }
          };
          when.addEventListener('input', validate);
          form.append(warning, save);
          trackDraft(form, 'Snooze this template again', () => form.remove());
          validate();
          const submissions = new Map<number, string>();
          form.addEventListener('submit', (e) => {
            e.preventDefault();
            const at = validate();
            if (at === undefined) return;
            void run(async () => {
              const requestId = submissions.get(at) ?? crypto.randomUUID();
              submissions.set(at, requestId);
              const result = await send({
                type: 'resnooze',
                requestId,
                id: entry.id,
                wakeAt: at,
                wallChoice: { value: when.value, zone: view.settings.timezone },
              });
              const [created] = (result.data as { ids: string[] }).ids;
              revealSnooze(created, 'all');
              feedback('New snooze created.');
            }, save);
          });
        },
        'small',
      ),
    );
    if (entry.action === 'deleted' && restorable.get(entry.job.id) === entry.job.revision) {
      row.append(
        button(
          'Restore original snooze',
          () =>
            viewCommands(view).mutate(
              { type: 'undo', ids: [entry.job.id] },
              'Original schedule restored as paused.',
            ),
          'small',
        ),
      );
    }
    list.append(row);
  }
  if (!view.history.length)
    list.append(
      group(
        'empty',
        node('h2', 'Nothing has woken yet.'),
        node(
          'p',
          'Completed snoozes appear here so you can revisit their saved templates.',
          'hint',
        ),
      ),
    );
  if (pageCount > 1) {
    const turnPage = (delta: number) => {
      historyPage += delta;
      renderHistoryResults(content, results, state);
      results.querySelector<HTMLElement>('.history-pages span')?.focus();
    };
    const newer = button('Newer history', () => turnPage(-1), 'small');
    const older = button('Older history', () => turnPage(1), 'small');
    newer.disabled = historyPage === 0;
    older.disabled = historyPage === pageCount - 1;
    const position = node('span', `Page ${historyPage + 1} of ${pageCount}`);
    position.tabIndex = -1;
    results.append(group('row history-pages', newer, position, older));
  }
  results.append(list);
}

function exportFilePicker(): HTMLInputElement {
  const file = input('file');
  file.accept = '.json,.txt';
  return file;
}

function archiveFileForm(view: State | undefined): HTMLFormElement {
  const { send } = viewCommands(view);
  const archiveForm = node('form', '', 'editor');
  const file = exportFilePicker();
  file.required = true;
  const ack = checkbox(
    'I exported the recovery data and want to replace it from this Snoozer archive.',
  );
  const submit = node('button', 'Restore archive paused', 'danger');
  submit.type = 'submit';
  archiveForm.append(
    node('h2', 'Restore an independent backup'),
    node(
      'p',
      'Choose a complete Snoozer export. This replaces the current data, including settings and history. Restored schedules stay paused for review.',
      'hint',
    ),
    label('Snoozer archive', file),
    ack.label,
    submit,
  );
  let approvedFile: File | undefined;
  const resetApproval = () => {
    approvedFile = undefined;
    ack.input.checked = false;
    ack.input.disabled = !file.files?.length;
  };
  resetApproval();
  file.addEventListener('change', resetApproval);
  trackDraft(archiveForm, 'backup file restoration', () => {
    file.value = '';
    resetApproval();
  });
  ack.input.addEventListener('change', () => {
    approvedFile = ack.input.checked ? file.files?.[0] : undefined;
    ack.input.checked = Boolean(approvedFile);
  });
  archiveForm.addEventListener('submit', (e) => {
    e.preventDefault();
    void run(async () => {
      if (!ack.input.checked)
        throw new Error('Export the recovery data and confirm replacement first.');
      const chosen = file.files?.[0];
      if (!chosen || chosen !== approvedFile)
        throw new Error('Choose the archive and confirm this file first.');
      const streamed =
        (await chosen.slice(0, archiveHeader.length + 1).text()) === archiveHeader + '\n';
      if (chosen.size > ARCHIVE_FILE_LIMIT) throw new Error(ARCHIVE_LIMIT_MESSAGE);
      const url = URL.createObjectURL(chosen);
      try {
        await send({
          type: 'restore-archive-file',
          streamed,
          token: url.slice(url.lastIndexOf('/') + 1),
        });
      } finally {
        URL.revokeObjectURL(url);
      }
      reloadAfterRestore();
    }, submit);
  });
  return archiveForm;
}

function preservedRecords(records: State['quarantine'], pageSize: number) {
  const section = group('stack compact');
  const list = node('ul', '', 'preview-list');
  const previous = button('Previous records', () => show(page - 1), 'small');
  const next = button('Next records', () => show(page + 1), 'small');
  const range = node('span', '', 'hint');
  range.setAttribute('aria-live', 'polite');
  range.tabIndex = -1;
  let page = 0;
  function show(index: number) {
    page = index;
    const offset = page * pageSize;
    const visible = records.slice(offset, offset + pageSize);
    list.replaceChildren(...visible.map((item) => node('li', item.source + ': ' + item.reason)));
    range.textContent = offset + 1 + '–' + (offset + visible.length) + ' of ' + records.length;
    const focused = document.activeElement;
    previous.disabled = page === 0;
    next.disabled = offset + visible.length >= records.length;
    if ((previous.disabled && focused === previous) || (next.disabled && focused === next))
      range.focus();
  }
  section.append(list);
  const pager = group('row', previous, range, next);
  section.append(pager);
  const update = (current: State['quarantine']) => {
    records = current;
    pager.hidden = records.length <= pageSize;
    show(Math.max(0, Math.min(page, Math.ceil(records.length / pageSize) - 1)));
  };
  update(records);
  return { element: section, update };
}

function renderData(content: HTMLElement): void {
  scopeActions(content, ['import-and-backups']);
  content.append(
    node('h1', 'Import & backups'),
    node(
      'p',
      'Keep an independent copy of your snoozes. Imports stay paused until you explicitly activate them.',
      'hint',
    ),
  );
  content.append(
    group(
      'row',
      button(
        'Export everything',
        async () => {
          if (
            await saveArchiveFile(
              archivePort,
              `snoozer-${new Date().toLocaleDateString('en-CA')}.json`,
            )
          )
            feedback('Backup file saved. Keep it somewhere separate from this browser profile.');
        },
        'primary',
      ),
      button('Show local backups', () => showBackups(state)),
    ),
  );
  const backupList = group('stack');
  const confirmed = node('div');
  let showingBackups = false;
  let backupRequest = 0;
  async function showBackups(view: State) {
    showingBackups = true;
    const request = ++backupRequest;
    const { send } = viewCommands(view);
    const r = await send({ type: 'backups' });
    if (request !== backupRequest || !backupList.isConnected) return;
    const entries = Array.isArray(r.data) ? r.data : [];
    backupList.replaceChildren(
      node('h2', 'Local recovery snapshots'),
      node(
        'p',
        'A previous snapshot can bring back snoozes that have already opened or were deleted. Export the current state first. Restored jobs remain paused for review.',
        'notice',
      ),
    );
    if (!entries.length)
      backupList.append(node('p', 'No recovery snapshots are available yet.', 'hint'));
    entries.forEach((raw: unknown, i: number) => {
      const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const index = typeof v.index === 'number' ? v.index : i;
      const count = Array.isArray(v.jobs)
        ? v.jobs.length
        : typeof v.jobs === 'number'
          ? v.jobs
          : 'unknown';
      const summary = `Snapshot ${index + 1} · ${count} jobs${typeof v.revision === 'number' ? ` · revision ${v.revision}` : ''}${typeof v.at === 'number' ? ` · ${formatTime(v.at)}` : ''}`;
      backupList.append(
        group(
          'backup-row',
          node('span', summary),
          button(
            'Review restore',
            () => {
              confirmed.replaceChildren();
              const confirm = group(
                'notice stack',
                node(
                  'p',
                  `Restore ${summary.toLowerCase()}? Current schedules may differ. The current state is retained as a recovery snapshot.`,
                ),
              );
              const ack = checkbox(
                'I exported my current state and want to restore this snapshot.',
              );
              confirm.append(
                ack.label,
                button(
                  'Restore paused',
                  async () => {
                    if (!ack.input.checked)
                      throw new Error('Confirm that you exported the current state first.');
                    await send({
                      type: 'restore-backup',
                      index,
                      token: typeof v.token === 'string' ? v.token : undefined,
                    });
                    lastImportedText = '';
                    renderDashboard();
                    feedback('Snapshot restored. Review paused snoozes before activating.');
                  },
                  'danger',
                ),
              );
              trackDraft(confirm, 'snapshot restoration', () => confirm.remove());
              confirmed.append(confirm);
            },
            'small',
          ),
        ),
      );
    });
  }
  const forms = group('stack');
  const records = node('details');
  const summary = node('summary');
  const savedRecords = preservedRecords([], 100);
  records.append(
    summary,
    savedRecords.element,
    node(
      'p',
      'The complete raw records are included in Export everything. They are never silently discarded.',
      'hint',
    ),
  );
  content.append(backupList, confirmed, forms, records);
  watchList((current) => {
    const count = current.quarantine.length;
    records.hidden = !count;
    summary.textContent = `${count} preserved ${count === 1 ? 'record needs' : 'records need'} review`;
    savedRecords.update(current.quarantine);
    if (showingBackups) void run(() => showBackups(current));
    if (
      !forms.childElementCount ||
      (!hasDraft() &&
        !forms.contains(document.activeElement) &&
        !forms.querySelector('details[open]'))
    ) {
      forms.replaceChildren();
      const archive = node('details');
      archive.append(
        node('summary', 'Restore a complete Snoozer backup'),
        archiveFileForm(current),
      );
      forms.append(archive);
      renderImportForm(forms, current);
    }
  });
}

function renderImportForm(content: HTMLElement, view: State) {
  const { send } = viewCommands(view);
  const form = node('form', '', 'editor');
  form.append(node('h2', 'Import snoozes'));
  const file = exportFilePicker();
  const text = node('textarea');
  text.placeholder = 'Or paste an exported JSON file here';
  text.spellcheck = false;
  const previewArea = group('stack');
  text.value = lastImportedText;
  const reviewedGrouping = view.settings.groupMatchingSchedules;
  const groupImported = checkbox(
    'Group matching schedules in the list after import',
    Boolean(reviewedGrouping),
  );
  const importGroupingHelp = node(
    'p',
    'Display only: same wake time and repeat schedule; tabs still wake separately. This also applies to existing snoozes.',
    'hint',
  );
  importGroupingHelp.id = 'import-grouping-help';
  groupImported.input.setAttribute('aria-describedby', importGroupingHelp.id);
  let redrawPreview: (() => void) | undefined;
  groupImported.input.addEventListener('change', () => {
    redrawPreview?.();
  });
  let draftVersion = 0;
  let readingFile = false;
  const invalidatePreview = () => {
    draftVersion++;
    readingFile = false;
    previewArea.replaceChildren();
    redrawPreview = undefined;
  };
  const discardImport = () => {
    text.value = file.value = lastImportedText = '';
    groupImported.input.checked = Boolean(reviewedGrouping);
    invalidatePreview();
    feedback('');
  };
  const importDraft = trackDraft(
    form,
    'the import preview',
    discardImport,
    () =>
      text.value !== lastImportedText ||
      Boolean(file.files?.length) ||
      groupImported.input.checked !== Boolean(reviewedGrouping) ||
      Boolean(redrawPreview),
  );
  file.addEventListener('change', () => {
    void run(async () => {
      invalidatePreview();
      const version = draftVersion;
      text.value = '';
      const chosen = file.files?.[0];
      if (!chosen) return;
      if (chosen.size > IMPORT_FILE_LIMIT)
        throw new Error(
          'Additive imports support files up to 16 MiB. For a complete Snoozer export, use “Restore a complete Snoozer backup”.',
        );
      readingFile = true;
      try {
        const contents = await readExportText(chosen);
        if (version === draftVersion) text.value = contents;
      } finally {
        if (version === draftVersion) readingFile = false;
      }
    });
  });
  text.addEventListener('input', invalidatePreview);
  form.append(
    label('Choose an export', file),
    label('Export contents', text),
    group('stack compact', groupImported.label, importGroupingHelp),
  );
  const preview = node('button', 'Preview import', 'primary');
  preview.type = 'submit';
  form.append(
    group(
      'row',
      preview,
      button(
        'Clear draft',
        () => {
          discardImport();
          importDraft.clear();
        },
        'quiet',
      ),
    ),
    previewArea,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void run(async () => {
      if (readingFile) throw new Error('Wait for the file to finish loading.');
      invalidatePreview();
      const version = draftVersion;
      const approvedText = text.value;
      const r = await send({ type: 'preview-import', text: approvedText });
      if (version !== draftVersion || approvedText !== text.value || !form.isConnected) return;
      feedback('');
      const data = r.data as ImportPlan;
      if (
        !data?.clock ||
        !data.planId ||
        !Array.isArray(data.jobs) ||
        !Array.isArray(data.quarantine)
      )
        throw new Error('The import preview was invalid. Nothing was imported.');
      previewArea.replaceChildren(
        node(
          'h3',
          `${data.jobs.length} ${data.jobs.length === 1 ? 'snooze' : 'snoozes'} · ${data.quarantine.length} ${data.quarantine.length === 1 ? 'record' : 'records'} preserved for review`,
        ),
        node('p', `Detected format: ${data.format}`, 'hint'),
      );
      for (const warning of data.warnings) previewArea.append(node('p', warning, 'notice'));
      if (data.jobs.some((job) => job.recurrence))
        previewArea.append(node('p', 'First imported wake times are preserved.', 'notice'));
      const conflicts = data.conflicts ?? [];
      const allowDuplicates = checkbox('Import these as additional snoozes; keep existing records');
      if (conflicts.length) {
        const conflictList = node('ul', '', 'preview-list');
        for (const conflict of conflicts.slice(0, 10))
          conflictList.append(node('li', conflict.title || 'Untitled snooze'));
        previewArea.append(
          group(
            'notice stack compact',
            node('h3', `${conflicts.length} incoming snoozes match existing records`),
            node(
              'p',
              'This appears to overlap a previous import or saved schedule. Existing records will not be replaced or merged. Confirm only if additional copies are intended.',
              'hint',
            ),
            conflictList,
            ...(conflicts.length > 10
              ? [node('p', `Showing 10 of ${conflicts.length} matches.`, 'hint')]
              : []),
            allowDuplicates.label,
          ),
        );
      }
      const list = node('ul', '', 'preview-list import-schedule-preview');
      const previewCount = node('p', '', 'hint');
      const previewTitle = (job: Job) =>
        [
          job.title || 'Untitled snooze',
          backupStatusLabel(job),
          job.pausedInSnoozz ? 'Paused in Snoozz' : '',
        ]
          .filter(Boolean)
          .join(' · ');
      redrawPreview = (): void => {
        const groups = groupImported.input.checked
          ? groupMatchingSchedules(data.jobs)
          : data.jobs.map((job) => [job]);
        list.replaceChildren();
        for (const jobs of groups.slice(0, 10)) {
          const job = jobs[0];
          const rule = job.recurrence;
          const schedule = [
            wakeLabel(job, importDisplayZone(rule, data.clock)),
            rule && recurrenceLabel(rule, false, data.clock),
            rule && monthEndPolicy(rule.frequency, rule.missingMonthDay),
          ]
            .filter(Boolean)
            .join(' · ');
          const item = node('li');
          if (jobs.length > 1) {
            const details = node('details');
            details.append(node('summary', `${jobs.length} tabs · ${schedule}`));
            const titles = node('ul', '', 'preview-group-members');
            let titleLimit = 100;
            const renderTitles = (): void => {
              titles.replaceChildren(
                ...jobs
                  .slice(0, titleLimit)
                  .map((memberJob) => node('li', previewTitle(memberJob))),
              );
              if (jobs.length > titleLimit) {
                const more = node('li');
                more.append(
                  button(
                    `Show more titles (${jobs.length - titleLimit} remaining)`,
                    () => {
                      titleLimit += 100;
                      renderTitles();
                    },
                    'small',
                  ),
                );
                titles.append(more);
              }
            };
            details.addEventListener('toggle', () => {
              if (details.open && !titles.childElementCount) renderTitles();
            });
            details.append(titles);
            item.append(details);
          } else {
            item.textContent = `${previewTitle(job)} · ${job.members.length} ${job.members.length === 1 ? 'tab' : 'tabs'}${job.kind === 'window' ? ' · window' : ''} · ${schedule}`;
          }
          list.append(item);
        }
        previewCount.textContent = groupImported.input.checked
          ? `${data.jobs.length} independent snoozes displayed in ${groups.length} ${groups.length === 1 ? 'row' : 'rows'}.${groups.length > 10 ? ' Showing the first 10 rows.' : ''}`
          : groups.length > 10
            ? `Showing 10 of ${data.jobs.length} snoozes.`
            : '';
      };
      redrawPreview();
      importDraft.change();
      previewArea.append(list, previewCount);
      if (data.quarantine.length) previewArea.append(preservedRecords(data.quarantine, 10).element);
      previewArea.append(
        node(
          'p',
          'Before activating imported snoozes, disable the old extension so both schedulers cannot open the same tabs. Re-importing an identical file does not add duplicates.',
          'hint',
        ),
        button(
          'Import paused',
          async () => {
            if (version !== draftVersion || approvedText !== text.value)
              throw new Error('The import changed. Preview it again first.');
            const requestedGrouping = groupImported.input.checked;
            const imported = await send({
              type: 'import',
              text: approvedText,
              planId: data.planId,
              allowDuplicates: conflicts.length > 0 && allowDuplicates.input.checked,
            });
            const alreadyImported = Boolean(
              imported.data &&
              typeof imported.data === 'object' &&
              'duplicate' in imported.data &&
              imported.data.duplicate,
            );
            let groupingWarning = '';
            if (
              requestedGrouping !== Boolean(reviewedGrouping) &&
              requestedGrouping !== Boolean(state.settings.groupMatchingSchedules)
            ) {
              try {
                await send({
                  type: 'settings',
                  patch: { groupMatchingSchedules: requestedGrouping },
                  expectedSettings: { groupMatchingSchedules: reviewedGrouping ?? null },
                });
              } catch {
                groupingWarning =
                  ' The import is saved, but the display preference could not be saved. Set it in Scheduled tabs.';
              }
            }
            if (
              form.isConnected &&
              version === draftVersion &&
              groupImported.input.checked === requestedGrouping
            ) {
              lastImportedText = approvedText;
              renderDashboard();
            }
            feedback(
              (alreadyImported
                ? 'This exact file was already imported. No extra snoozes were added.'
                : 'Imported paused. Review Scheduled tabs, then activate the snoozes you want.') +
                groupingWarning,
              Boolean(groupingWarning),
            );
          },
          'primary',
        ),
      );
      if (data.format === 'Snoozer') {
        const restore = node('details');
        restore.append(node('summary', 'Replace everything from this Snoozer archive'));
        const ack = checkbox(
          'I exported my current data and want to replace it with this archive.',
        );
        restore.append(
          group(
            'stack notice',
            node(
              'p',
              'Full restore replaces current schedules, settings, history, and saved recovery data with the archive. All restored schedules remain paused. Use Import paused above to add snoozes without replacing current data.',
            ),
            ack.label,
            button(
              'Replace from archive',
              async () => {
                if (version !== draftVersion || approvedText !== text.value)
                  throw new Error('The archive changed. Preview it again first.');
                if (!ack.input.checked)
                  throw new Error('Export the current data and confirm replacement first.');
                await send({ type: 'restore-archive', text: approvedText });
                lastImportedText = '';
                section = 'pending';
                location.hash = 'pending';
                renderDashboard();
                feedback('Archive restored. Review paused schedules before activating them.');
              },
              'danger',
            ),
          ),
        );
        previewArea.append(restore);
      }
    }, preview);
  });
  content.append(form);
}

function renderSettings(content: HTMLElement): void {
  const { send } = viewCommands(state);
  content.append(
    node('h1', 'Settings'),
    node(
      'p',
      'Presets affect new snoozes. Recurring schedules linked to morning or evening follow those defaults for future occurrences.',
      'hint',
    ),
  );
  const form = node('form', '', 'settings-grid');
  const s = state.settings;
  const morning = input('time', s.morning),
    evening = input('time', s.evening),
    tomorrowTime = input('time', s.tomorrowTime ?? s.morning),
    weekendTime = input('time', s.weekendTime ?? s.morning),
    nextWeekTime = input('time', s.nextWeekTime ?? s.morning),
    later = input('number', String(s.laterHours)),
    someday = input('number', String(s.somedayDays)),
    somedayMax = input('number', String(s.somedayMaxDays ?? s.somedayDays)),
    zone = timezonePicker(s.timezone),
    history = input('number', String(s.historyLimit));
  morning.required =
    evening.required =
    zone.required =
    tomorrowTime.required =
    weekendTime.required =
    nextWeekTime.required =
      true;
  for (const field of [later, someday, somedayMax, history]) field.required = true;
  later.min = '1';
  later.max = '168';
  someday.min = '1';
  someday.max = '3650';
  somedayMax.min = '1';
  somedayMax.max = '3650';
  history.min = '0';
  history.max = '10000';
  const weekend = select(
    weekdays.map((name, i) => [String(i), name]),
    String(s.weekendDay),
  );
  const nextWeekSame = checkbox('Next week on the same weekday', s.nextWeekSameDay ?? true);
  const nextWeekDay = select(
    weekdays.map((name, i) => [String(i), name]),
    String(s.nextWeekDay ?? 1),
  );
  const nextWeekDayField = label('Next week on', nextWeekDay);
  nextWeekDayField.hidden = nextWeekSame.input.checked;
  nextWeekSame.input.addEventListener('change', () => {
    nextWeekDayField.hidden = nextWeekSame.input.checked;
  });
  const nextMonth = select(
    [
      ['date', 'Same calendar date'],
      ['weekday', 'Same weekday position (for example, second Tuesday)'],
    ],
    s.nextMonthSameDay === false ? 'weekday' : 'date',
  );
  const badge = select(
    [
      ['total', 'All pending snoozes'],
      ['today', 'Due today'],
      ['hidden', 'Hidden'],
    ],
    s.badge,
  );
  const theme = select(
    [
      ['system', 'Follow system'],
      ['light', 'Light'],
      ['dark', 'Dark'],
    ],
    s.theme,
  );
  const background = checkbox(
    'Wake scheduled tabs and windows in the background',
    s.wakeInBackground,
  );
  const notifications = checkbox('Notify me when snoozes wake or need recovery', s.notifications),
    sound = checkbox('Play a wake sound once per minute when tabs open', s.sound);
  const preview = node('button', '▶ Play', 'small');
  preview.type = 'button';
  preview.ariaLabel = 'Play wake sound preview';
  let stopPreview: (() => void) | undefined;
  preview.addEventListener('click', () => {
    if (stopPreview) {
      stopPreview();
      return;
    }
    void run(() => {
      stopPreview = playWakeSound(() => {
        stopPreview = undefined;
        preview.textContent = '▶ Play';
        preview.ariaLabel = 'Play wake sound preview';
      });
      preview.textContent = '■ Stop';
      preview.ariaLabel = 'Stop wake sound preview';
    });
  });
  const retentionHint = node(
    'span',
    'Saving 0 clears Snoozer History and stops keeping new entries.',
    'hint',
  );
  retentionHint.id = 'history-limit-help';
  history.setAttribute('aria-describedby', retentionHint.id);
  form.append(
    label('Morning', morning),
    label('Evening', evening),
    label('Tomorrow wake time', tomorrowTime),
    label('Weekend wake time', weekendTime),
    label('Later today, hours from now', later),
    label('Weekend starts on', weekend),
    label('Next week wake time', nextWeekTime),
    nextWeekSame.label,
    nextWeekDayField,
    label('Next month', nextMonth),
    label('Someday, minimum days from now', someday),
    label('Someday, maximum days from now', somedayMax),
    node(
      'p',
      'Someday chooses a date inside this range. Set the same minimum and maximum for a fixed delay.',
      'hint wide',
    ),
    label('Default timezone', zone),
    label('Appearance', theme),
    label('Toolbar badge', badge),
    group('stack compact', label('Recent history limit', history), retentionHint),
    background.label,
    notifications.label,
    group('row wide', sound.label, preview),
  );
  const save = node('button', 'Save settings', 'primary');
  save.type = 'submit';
  form.append(group('row wide', save));
  const readControls = () => ({
    morning: morning.value,
    evening: evening.value,
    tomorrowTime: tomorrowTime.value,
    weekendTime: weekendTime.value,
    nextWeekTime: nextWeekTime.value,
    nextWeekSameDay: nextWeekSame.input.checked,
    nextWeekDay: Number(nextWeekDay.value),
    nextMonthSameDay: nextMonth.value === 'date',
    laterHours: later.valueAsNumber,
    weekendDay: Number(weekend.value),
    somedayDays: someday.valueAsNumber,
    somedayMaxDays: somedayMax.valueAsNumber,
    badge: badge.value as Settings['badge'],
    timezone: zone.value.trim(),
    theme: theme.value as Settings['theme'],
    wakeInBackground: background.input.checked,
    notifications: notifications.input.checked,
    sound: sound.input.checked,
    historyLimit: history.valueAsNumber,
  });
  const original = readControls();
  const changedControls = () =>
    Object.entries(readControls()).filter(
      ([key, value]) => !Object.is(value, original[key as keyof typeof original]),
    );
  trackDraft(
    form,
    'Settings',
    () => {
      // Keep the independent action that requested the discard connected.
      const replacement = node('section');
      renderSettings(replacement);
      form.replaceWith(replacement.querySelector('form')!);
      feedback('');
    },
    () => changedControls().length > 0,
  );
  form.addEventListener('input', () => feedback(''));
  form.addEventListener('change', () => feedback(''));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void run(async () => {
      const changes = changedControls();
      const patch = Object.fromEntries(changes);
      const expectedSettings = Object.fromEntries(
        changes.map(([key]) => [key, s[key as keyof Settings] ?? null]),
      );
      await send({ type: 'settings', patch, expectedSettings });
      preserveListFocus(root, renderDashboard);
      feedback('Settings saved.');
    }, save);
  });
  content.append(
    form,
    group(
      'form-section',
      node('h2', 'Keyboard shortcuts'),
      node(
        'p',
        'Configure Snoozer shortcuts in Chrome’s extension shortcut settings. Context-menu actions are available on eligible pages.',
        'hint',
      ),
      button(
        'Configure shortcuts',
        async () => {
          await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
        },
        'small',
      ),
    ),
    group(
      'form-section',
      node('h2', 'Privacy & recovery'),
      node(
        'p',
        'Snoozer stores schedules in this browser profile. It does not require an account or send analytics. Export regularly for recovery outside the profile. Private windows and unsupported pages are left open.',
        'hint',
      ),
    ),
  );
}

async function start(): Promise<void> {
  root.append(
    group(
      'marker',
      node('span', 'Snoozer', 'wordmark'),
      node('p', 'Loading saved snoozes…', 'hint'),
    ),
    status,
  );
  try {
    await send({ type: 'state' });
  } catch (error) {
    if (error instanceof DamagedSavedData) renderStartupRecovery(error);
    else {
      root.replaceChildren(
        node('h1', 'Could not load your snoozes'),
        node('p', error instanceof Error ? error.message : 'Please try again.'),
        button('Try loading again', () => location.reload()),
      );
    }
    return;
  }
  if (popup) {
    try {
      await renderPopup();
    } catch (error) {
      root.replaceChildren(status);
      feedback(error instanceof Error ? error.message : String(error), true);
      return;
    }
  } else renderDashboard();
  chrome.runtime.onMessage.addListener((message: unknown) => {
    if (
      message &&
      typeof message === 'object' &&
      'type' in message &&
      message.type === 'state-changed'
    )
      void run(() => refresh());
  });
  if (!popup)
    window.addEventListener('hashchange', () => {
      const next = location.hash.slice(1) || 'pending';
      if (section === next) {
        sectionEntry = navigation.currentEntry?.key;
        return;
      }
      const destination = navigation.currentEntry?.key;
      beforeDraftAction(
        null,
        () => {
          if ((location.hash.slice(1) || 'pending') !== next) return;
          showSection(next);
        },
        () => {
          // Return to the original entry so cancelling Back also preserves its destination.
          if (sectionEntry && navigation.currentEntry?.key === destination)
            void navigation.traverseTo(sectionEntry).finished?.catch(() => {});
        },
      );
    });
  window.addEventListener('focus', () => {
    if (!popup) void run(() => refresh());
  });
}

function renderStartupRecovery(error: unknown): void {
  const { send } = viewCommands(undefined);
  const main = node('main', '', 'page stack');
  main.append(
    node('span', 'Snoozer', 'wordmark'),
    node('h1', 'Your saved data needs review.'),
    node(
      'p',
      'Snoozer stopped automatic actions because it could not safely read the saved state. Export the raw data before choosing a recovery snapshot.',
      'notice',
    ),
    node('p', error instanceof Error ? error.message : String(error), 'hint'),
  );
  const backups = group('stack');
  main.append(
    group(
      'row',
      button(
        'Export recovery data',
        async () => {
          if (await saveArchiveFile(recoveryPort, 'snoozer-recovery.json'))
            feedback('Recovery file saved. Keep this file before restoring a snapshot.');
        },
        'primary',
      ),
      button('Show recovery snapshots', async () => {
        const r = await send({ type: 'backups' });
        const entries = Array.isArray(r.data) ? r.data : [];
        backups.replaceChildren(node('h2', 'Available snapshots'));
        if (!entries.length)
          backups.append(
            node(
              'p',
              'No usable snapshots are available. Keep the recovery export for manual repair. Nothing has been reset.',
              'hint',
            ),
          );
        entries.forEach((raw: unknown, i: number) => {
          const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
          const index = typeof b.index === 'number' ? b.index : i;
          const count =
            typeof b.jobs === 'number' ? b.jobs : Array.isArray(b.jobs) ? b.jobs.length : 'unknown';
          const row = group(
            'stack notice',
            node(
              'h3',
              `Snapshot ${index + 1} · ${count} jobs${typeof b.revision === 'number' ? ` · revision ${b.revision}` : ''}`,
            ),
          );
          const ack = checkbox('I exported the raw data and want to restore this snapshot.');
          row.append(
            node(
              'p',
              'Previously opened or deleted snoozes may reappear. Restored schedules remain paused so you can review them.',
              'hint',
            ),
            ack.label,
            button(
              'Restore snapshot paused',
              async () => {
                if (!ack.input.checked)
                  throw new Error('Export the recovery data and confirm the choice first.');
                await send({
                  type: 'restore-backup',
                  index,
                  token: typeof b.token === 'string' ? b.token : undefined,
                });
                reloadAfterRestore();
              },
              'danger',
            ),
          );
          backups.append(row);
        });
      }),
      button(
        'Try loading again',
        () => {
          location.reload();
        },
        'small',
      ),
    ),
  );
  main.append(backups, status);
  root.replaceChildren(main);
  main.insertBefore(archiveFileForm(undefined), status);
}
installDraftGuard();
void start().catch((error) => {
  feedback(error instanceof Error ? error.message : String(error), true);
  root.append(
    status,
    button('Try again', () => start()),
  );
});
