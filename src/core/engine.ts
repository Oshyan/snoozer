import {
  MAX_JOBS,
  windowTitle,
  canManageSchedule,
  canOpenRecoveryMember,
  memberDelivered,
  discardExpiredTrash,
  needsRecovery,
  eligibleUrl,
  matchesSource,
  restoreMemberToken,
  recoverySessionMessage,
  defaultSettings,
  defaultPopupShortcuts,
  type CaptureRequest,
  type CleanupEntry,
  type Command,
  type Job,
  type LastSchedule,
  type Member,
  type Occurrence,
  type Progress,
  type Response,
  type State,
  type WakeFocus,
} from './model';
import {
  nextOccurrence,
  chosenWake,
  deadlineBasis,
  validateEditedDeadline,
  eligibleDeadline,
  inferredDeadlineBases,
  reboundDeadline,
  resolveTimezone,
  withinCutoff,
  validateChosenInstant,
  repeatWakeAt,
  validateRecurrence,
  validateCustomSchedule,
} from './recurrence';
import { planImport, parseNativeRestore, prepareNativeState } from './migration';
import { validateJob, validateLastSchedule, validateState } from './validation';
import {
  assertReviewedView,
  datasetGeneration,
  jobVersion,
  snapshotToken,
  StaleViewError,
} from './view-command';
import { DamagedStateError, type Store } from '../platform/store';
import type { Browser } from '../platform/browser';
import { requirePageAccess } from '../platform/page-access';
import { inspectSource, observeSourceClose, sourceClaims } from './source-close';
const id = () => crypto.randomUUID();
const digest = async (value: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const awaitingDelivery = (p: Progress) => p.phase === 'navigating' || p.phase === 'loading';
const hasRecoveryDeliveries = (j: Job) =>
  j.status === 'recovery' &&
  j.occurrence?.windowId !== undefined &&
  j.occurrence.progress.some(awaitingDelivery);
// Both alarm repair and dispatch use the same earliest allowed opening time.
function nextOpening(job: Job, state: State, wakeAfter: number, now: number): number | undefined {
  if (job.status === 'restoring' && job.occurrence?.phase === 'queued')
    return job.occurrence.focus === 'as-captured' ? now : Math.max(wakeAfter, now);
  if (job.status !== 'scheduled') return;
  if (!job.wakeOnStartup) return Math.max(wakeAfter, job.wakeAt);
  if (state.browserStartup && job.startupSession !== state.browserStartup)
    return Math.max(wakeAfter, now);
}
export class Engine {
  private tail: Promise<unknown> = Promise.resolve();
  private completionSerial = 0;
  private completed = new Map<
    string,
    {
      serial: number;
      consumed: boolean;
      revision: number;
      before: string;
      scheduledAt: number;
      retained: boolean;
    }
  >();
  private notices: number[] = [];
  constructor(
    private store: Store,
    private browser: Browser,
    private now: () => number = Date.now,
    private automaticWakesAfter: () => Promise<number> = async () => 0,
  ) {}
  private readonly activeCloses = new Set<string>();
  private write<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.tail.then(operation);
    this.tail = task.catch(() => undefined);
    return task;
  }
  async dispatch(command: Command): Promise<Response> {
    const received = this.completionSerial;
    const closes: Promise<void>[] = [];
    try {
      const result = await this.write(() => this.execute(command, received, closes));
      if (!result.ok) return result;
      let response = result;
      if (closes.length) {
        // New closes may be appended as each acknowledgement settles.
        for (const close of closes) await close;
        response = await this.write(async () => {
          const current = await this.store.load();
          if (datasetGeneration(current) !== datasetGeneration(result.state))
            throw new StaleViewError(
              'The saved data was replaced while Chrome was closing tabs. Review the current schedules before trying again.',
            );
          return this.afterCommit(current, result.data);
        });
      }
      // Capture receipts carry the same partial outcome on initial delivery and replay.
      if (
        (command.type === 'capture' || command.type === 'repeat-last') &&
        response.data &&
        typeof response.data === 'object' &&
        'excluded' in response.data
      ) {
        const count = response.data.excluded;
        if (typeof count === 'number' && count > 0)
          response.warning = [
            response.warning,
            count === 1
              ? '1 ineligible tab was left open.'
              : count + ' ineligible tabs were left open.',
          ]
            .filter(Boolean)
            .join(' ');
      }
      return response;
    } catch (e) {
      return {
        ok: false,
        error: errorText(e),
        ...(e instanceof DamagedStateError ? { damagedState: true as const } : {}),
        ...(e instanceof StaleViewError ? { staleView: true as const } : {}),
      };
    }
  }
  private async save(s: State) {
    s.revision++;
    validateState(s);
    await this.store.save(s);
  }
  private async alarms(s: State) {
    const wakeAfter = await this.automaticWakesAfter();
    const now = this.now();
    let nextAlarm: number | undefined;
    for (const job of s.jobs) {
      const at =
        nextOpening(job, s, wakeAfter, now) ??
        (job.status === 'restoring' ? now + 30_000 : undefined);
      if (at !== undefined) nextAlarm = Math.min(nextAlarm ?? at, at);
    }
    const recoverySession = s.jobs.some(
      (j) => hasRecoveryDeliveries(j) || (j.status === 'recovery' && j.capture),
    )
      ? await this.browser.session()
      : undefined;
    await this.browser.watchPending?.(
      s.jobs.flatMap((j) => {
        if (j.status === 'restoring')
          return (j.occurrence?.progress ?? [])
            .filter((p) => awaitingDelivery(p) || p.preparingSince !== undefined)
            .map((p) => p.tabId!);
        if (j.status !== 'recovery') return [];
        if (j.capture && j.capture.session === recoverySession)
          return j.capture.sources.filter((source) => !source.closed).map((source) => source.id);
        const occurrence = j.occurrence;
        return occurrence &&
          occurrence.windowId !== undefined &&
          occurrence.session === recoverySession
          ? occurrence.progress.filter(awaitingDelivery).map((p) => p.tabId!)
          : [];
      }),
    );
    await this.browser.alarm(nextAlarm);
  }
  private refreshDeadlines(s: State): boolean {
    let changed = false;
    const local = resolveTimezone('local');
    for (const job of s.jobs) {
      if (job.status !== 'scheduled' && job.status !== 'paused') continue;
      const next = reboundDeadline(job, s.settings, local, this.now());
      if (next) {
        job.deadlineBasis = next.basis;
        job.wakeAt = next.wakeAt;
      }
      const outsideCutoff = !eligibleDeadline(job);
      if (!next && !(outsideCutoff && job.status === 'scheduled')) continue;
      if (outsideCutoff) {
        // Keep the saved tabs available for editing when a new clock exceeds the cutoff.
        job.status = 'paused';
      }
      job.revision++;
      job.updatedAt = this.now();
      changed = true;
    }
    return changed;
  }
  private overlappingCompletion(id: string, received: number) {
    const completion = this.completed.get(id);
    return completion && completion.serial > received ? completion : undefined;
  }
  // A reviewed wake may already have begun or finished in the queue. Only its
  // exact pre-wake row can join it. Later clicks against an old row still fail.
  private async reviewWake(
    s: State,
    c: Extract<Command, { type: 'wake' }>,
    received: number,
  ): Promise<boolean> {
    try {
      assertReviewedView(s, c);
      return false;
    } catch (error) {
      if (!(error instanceof StaleViewError) || c.reviewed?.generation !== datasetGeneration(s))
        throw error;
      if (!c.ids.length || c.ids.length > MAX_JOBS) throw error;
      const current = new Map(s.jobs.map((job) => [job.id, job]));
      const overlapping = new Map<string, string>();
      let allAcknowledged = true;
      let session: string | undefined;
      for (const jobId of c.ids) {
        if (allAcknowledged) {
          const key =
            c.requestId && c.requestId.length <= 100
              ? `wake:${c.requestId}:${await digest(jobId)}`
              : '';
          allAcknowledged = Boolean(key && Object.hasOwn(s.requests, key));
        }
        const job = current.get(jobId);
        if (job?.status === 'restoring' && job.occurrence) {
          session ??= await this.browser.session();
          if (job.occurrence.session === session)
            overlapping.set(
              jobId,
              jobVersion({
                revision: job.revision,
                status: job.occurrence.returnStatus ?? 'scheduled',
              }),
            );
        } else {
          const completion = this.overlappingCompletion(jobId, received);
          if (completion && (completion.retained ? job?.revision === completion.revision : !job))
            overlapping.set(jobId, completion.before);
        }
      }
      // A lost response may be acknowledged after a restart or after every row has disappeared.
      if (allAcknowledged) return true;
      assertReviewedView(s, c, overlapping);
      return false;
    }
  }
  private async execute(
    c: Command,
    receivedAtCompletion: number,
    closes: Promise<void>[],
  ): Promise<Response> {
    this.notices = [];
    if (!c || typeof c !== 'object' || typeof c.type !== 'string')
      throw new Error('Invalid command');
    if (c.type === 'backups') {
      return {
        ok: true,
        data: (await this.store.backups()).map((b, index) => ({
          index,
          at: b.at,
          revision: b.state.revision,
          jobs: b.state.jobs.length,
          token: snapshotToken(b),
        })),
      };
    }
    if ((c.type === 'restore-backup' || c.type === 'restore-archive') && c.reviewed) {
      let current: State | undefined;
      try {
        current = await this.store.load();
      } catch (error) {
        if (!(error instanceof DamagedStateError) || c.reviewed.generation !== null) throw error;
      }
      assertReviewedView(current, c);
    }
    if (c.type === 'restore-archive') {
      const state =
        'readVerifiedState' in c
          ? prepareNativeState(c.readVerifiedState())
          : parseNativeRestore(c.text);
      state.revision++;
      await this.store.save(state, true, c.reviewed);
      this.completed.clear();
      return this.afterCommit(state);
    }
    if (c.type === 'restore-backup') {
      const state = await this.store.restore(c.index, c.token, c.reviewed);
      this.completed.clear();
      return this.afterCommit(state);
    }
    let s: State;
    try {
      s = await this.store.load();
    } catch (e) {
      if (c.type === 'export' && this.store.raw)
        return {
          ok: true,
          data: { format: 'snoozer-recovery', version: 1, data: await this.store.raw() },
        };
      throw e;
    }
    const trashExpired = discardExpiredTrash(s, this.now());
    if (c.type === 'wake') {
      if (await this.reviewWake(s, c, receivedAtCompletion)) return { ok: true, state: s };
    } else assertReviewedView(s, c);
    if (c.type === 'capture' || c.type === 'repeat-last' || c.type === 'schedule-link') {
      const requestId = c.type === 'capture' ? c.request?.requestId : c.requestId;
      if (
        typeof requestId !== 'string' ||
        !requestId ||
        requestId.length > 100 ||
        ['__proto__', 'constructor', 'prototype'].includes(requestId)
      )
        throw new Error('Invalid request identity');
      if (Object.hasOwn(s.requests, requestId)) {
        const ids = s.requests[requestId];
        const exclusions = s.captureExclusions;
        const excluded =
          exclusions && Object.hasOwn(exclusions, requestId) ? exclusions[requestId] : 0;
        const data = c.type === 'schedule-link' ? { ids } : { ids, excluded };
        return { ok: true, state: s, data };
      }
    }
    // Normalize this detached read. Persist it with the next journal write or reconcile.
    const upgradeDeadlines = s.deadlineBasisVersion !== 2;
    if (upgradeDeadlines) {
      const inferred = inferredDeadlineBases(s);
      for (const job of s.jobs) {
        const basis = inferred.get(job.id);
        if (basis) job.deadlineBasis = basis;
      }
      s.deadlineVersion = 1;
      s.deadlineBasisVersion = 2;
    }
    let data: unknown;
    switch (c.type) {
      case 'state':
        return { ok: true, state: s };
      case 'export':
        return { ok: true, data: { format: 'snoozer', version: 1, state: s } };
      case 'preview-import':
        return { ok: true, data: await planImport(c.text, s) };
      case 'import': {
        const preview = await planImport(c.text, s);
        if (s.imports.includes(preview.batchId))
          return { ok: true, state: s, data: { duplicate: true } };
        if (c.planId !== undefined && c.planId !== preview.planId)
          throw new Error('The schedules or matching records changed. Preview the import again.');
        if (preview.conflicts.length && (!c.allowDuplicates || c.planId !== preview.planId))
          throw new Error(
            'This file overlaps existing snoozes. Preview it and explicitly confirm additional copies before importing.',
          );
        const occupied = new Set(s.jobs.map((j) => j.id));
        for (const j of preview.jobs) {
          if (occupied.has(j.id))
            throw new Error(
              'Import identity conflict. Export current data before resolving this file.',
            );
          s.jobs.push(j);
        }
        s.quarantine.push(...preview.quarantine);
        s.imports.push(preview.batchId);
        await this.save(s);
        break;
      }
      case 'schedule-link': {
        if (!eligibleUrl(c.url)) throw new Error('Invalid link snooze');
        validateChosenInstant(c.wakeAt, this.now());
        const job: Job = {
          id: id(),
          revision: 0,
          title: c.title || c.url,
          kind: 'tab',
          members: [{ id: id(), url: c.url, title: c.title || c.url, pinned: false, active: true }],
          wakeAt: c.wakeAt,
          createdAt: this.now(),
          updatedAt: this.now(),
          status: 'scheduled',
        };
        await this.recordSnooze(s, [job], { wakeAt: c.wakeAt, preset: c.preset, exact: !c.preset });
        s.requests[c.requestId] = [job.id];
        data = { ids: [job.id] };
        this.prune(s);
        await this.save(s);
        break;
      }
      case 'repeat-last': {
        const previous = c.displayed?.schedule ?? s.lastSnooze;
        if (!previous) throw new Error('No previous snooze schedule is available.');
        if (c.displayed) validateLastSchedule(previous);
        // A startup trigger has no displayed instant. Give it a fresh bookkeeping
        // deadline even if the chooser has been open since before its old placeholder.
        const wakeAt =
          !previous.wakeOnStartup && c.displayed
            ? c.displayed.wakeAt
            : repeatWakeAt(previous, s.settings, this.now());
        data = await this.capture(
          s,
          {
            scope: c.scope,
            selectedTabs: c.selectedTabs,
            bundle: c.scope === 'selected' && c.bundle === true,
            windowId: c.windowId,
            tabId: c.tabId,
            expectedUrl: c.expectedUrl,
            activeTabId: c.activeTabId,
            requestId: c.requestId,
            wakeAt,
            derivedWake: Boolean(
              previous.recurrence || previous.customSchedule?.kind === 'recurring',
            ),
            ...(previous.customSchedule ? { customSchedule: previous.customSchedule } : {}),
            ...(previous.recurrence ? { recurrence: previous.recurrence } : {}),
            ...(previous.preset ? { preset: previous.preset } : {}),
            wakeOnStartup: previous.wakeOnStartup,
            startupRecurring: previous.startupRecurring,
          },
          closes,
          previous,
        );
        break;
      }
      case 'capture':
        data = await this.capture(s, c.request, closes);
        break;
      case 'wake': {
        if (this.refreshDeadlines(s)) {
          await this.save(s);
          if (await this.reviewWake(s, c, receivedAtCompletion)) return { ok: true, state: s };
        }
        if (
          c.requestId !== undefined &&
          (typeof c.requestId !== 'string' || !c.requestId || c.requestId.length > 100)
        )
          throw new Error('Invalid wake request identity');
        if (c.consume !== undefined && typeof c.consume !== 'boolean')
          throw new Error('Invalid wake consumption option.');
        const selected = new Map(this.select(s, c.ids).map((j) => [j.id, j]));
        if (c.expectedWakeAt !== undefined && (!c.consume || c.ids.length !== 1))
          throw new Error('The displayed occurrence is no longer available. Reopen the editor.');
        const acceptedAt = this.now();
        const queued: Job[] = [];
        const advances: string[] = [];
        let claimed = false;
        for (const jobId of new Set(c.ids)) {
          const job = selected.get(jobId);
          const overlapping = this.overlappingCompletion(jobId, receivedAtCompletion);
          const requestKey = c.requestId ? `wake:${c.requestId}:${await digest(jobId)}` : undefined;
          if (requestKey && Object.hasOwn(s.requests, requestKey)) continue;
          if (!job && overlapping?.retained !== false) {
            if (c.expectedWakeAt !== undefined)
              throw new Error(
                'The displayed occurrence is no longer available. Reopen the editor.',
              );
            continue;
          }
          if (
            c.expectedWakeAt !== undefined &&
            c.expectedWakeAt !== (overlapping?.scheduledAt ?? job?.wakeAt)
          )
            throw new Error(
              'The displayed occurrence has changed. Reopen the editor to see the next wake.',
            );
          if (requestKey) {
            // An overlapping completion satisfies this request too, even when its job was removed.
            s.requests[requestKey] = [jobId];
            claimed = true;
          }
          if (!job) continue;
          if (overlapping) {
            if (c.consume && !overlapping.consumed && job.recurrence) {
              if (job.revision !== overlapping.revision)
                throw new Error(
                  'This schedule changed during the wake. Review its next occurrence before advancing it.',
                );
              this.advanceAfterWake(
                s,
                job,
                job.wakeAt,
                true,
                job.status === 'paused' ? 'paused' : 'scheduled',
              );
              advances.push(job.id);
            }
            continue;
          }
          // A slow site may still be loading after the first command returned.
          if (job.status === 'restoring' && job.occurrence) {
            if (c.consume && !job.occurrence.consume) {
              job.occurrence.consume = true;
              claimed = true;
            }
            continue;
          }
          this.mutable(job);
          queued.push(job);
        }
        if (queued.length) {
          const session = await this.browser.session();
          for (const job of queued) {
            const consume =
              c.consume === true || (job.status === 'scheduled' && job.wakeAt <= acceptedAt);
            this.queueWake(job, consume, session, 'as-captured');
          }
          await this.planWorkingWindow(queued, session);
        }
        // One transaction accepts the entire selection before any destination can open.
        if (queued.length || claimed || advances.length) await this.save(s);
        if (advances.length) {
          const current = new Map(s.jobs.map((j) => [j.id, j]));
          for (const id of advances) {
            const completed = this.completed.get(id)!;
            const job = current.get(id);
            completed.consumed = true;
            completed.retained = Boolean(job);
            if (job) completed.revision = job.revision;
          }
        }
        for (const job of queued) await this.openDestination(s, job);
        break;
      }
      case 'reconcile': {
        let changed = this.refreshDeadlines(s) || upgradeDeadlines || trashExpired;
        if (c.browserStarted) {
          const session = await this.browser.session();
          if (s.browserStartup !== session) {
            s.browserStartup = session;
            changed = true;
          }
        }
        if (changed) await this.save(s);
        // In-flight sites can stay pending. They must never occupy the quota for new due work.
        const inFlight = s.jobs.filter(
          (j) =>
            (j.status === 'restoring' && j.occurrence?.phase !== 'queued') ||
            j.status === 'capturing' ||
            (j.status === 'recovery' && j.capture),
        );
        const wakeAfter = await this.automaticWakesAfter();
        const now = this.now();
        const queued = s.jobs.filter((j) => (nextOpening(j, s, wakeAfter, now) ?? Infinity) <= now);
        // The first destination checkpoint saves all routes before Chrome can
        // change focus. A later pass can safely open the next group of 20.
        if (queued.length) {
          const session = await this.browser.session();
          const focus = s.settings.wakeInBackground ? 'background' : 'foreground';
          for (const job of queued) {
            if (job.status === 'scheduled') this.queueWake(job, true, session, focus);
          }
          await this.planWorkingWindow(queued, session);
        }
        const conflicts = inFlight.some((job) => job.capture)
          ? sourceClaims(s.jobs, await this.browser.session()).conflicts
          : new Set<string>();
        for (const job of queued.slice(0, 20)) await this.openDestination(s, job);
        for (const job of inFlight) {
          if (conflicts.has(job.id)) {
            if (job.status !== 'recovery')
              await this.recovery(
                s,
                job,
                'Two unfinished snoozes claim the same original tab. Keep one paused before finishing the other.',
              );
            continue;
          }
          if (job.capture) await this.finishCapture(s, job, closes);
          else await this.resume(s, job);
        }
        await this.recordLateDeliveries(s);
        break;
      }
      case 'pause':
      case 'activate': {
        const status = c.type === 'pause' && c.paused ? 'paused' : 'scheduled';
        if (status === 'scheduled' && this.refreshDeadlines(s)) {
          await this.save(s);
          assertReviewedView(s, c);
        }
        let session = s.browserStartup;
        const jobs = this.select(s, c.ids).filter((job) => job.status !== status);
        if (!jobs.length) break;
        if (status === 'scheduled')
          await this.requireDestinationAccess(jobs.flatMap((job) => job.members));
        for (const j of jobs) {
          this.mutable(j);
          if (status === 'scheduled' && !eligibleDeadline(j))
            throw new Error('Edit the next wake or its cutoff before activating this schedule.');
          delete j.statusBeforeRestore;
          j.status = status;
          if (j.wakeOnStartup) j.startupSession = session ??= await this.browser.session();
          j.revision++;
          j.updatedAt = this.now();
          delete j.error;
        }
        await this.save(s);
        break;
      }
      case 'delete': {
        const jobs = this.select(s, c.ids);
        jobs.forEach((j) => this.mutable(j));
        this.moveToTrash(s, jobs);
        await this.save(s);
        break;
      }
      case 'undo': {
        const requested = new Set(c.ids);
        const present = new Set(s.jobs.map((j) => j.id));
        const recovered = new Set<State['trash'][number]>();
        for (const entry of s.trash) {
          if (!requested.has(entry.job.id)) continue;
          if (present.has(entry.job.id)) throw new Error('This job already exists.');
          present.add(entry.job.id);
          const restored = structuredClone(entry.job);
          delete restored.statusBeforeRestore;
          restored.status = 'paused';
          restored.revision++;
          s.jobs.push(restored);
          recovered.add(entry);
        }
        if (recovered.size !== requested.size)
          throw new StaleViewError(
            'Some deleted snoozes are no longer available. Refresh and review the remaining items.',
          );
        s.trash = s.trash.filter((entry) => !recovered.has(entry));
        await this.save(s);
        break;
      }
      case 'edit': {
        const j = s.jobs.find((j) => j.id === c.id);
        if (!j) throw new Error('Snooze not found');
        this.mutable(j);
        if (c.expectedRevision !== undefined && c.expectedRevision !== j.revision)
          throw new Error(
            'This snooze changed while you were editing it. Cancel and reopen Edit to review the current schedule.',
          );
        const allowed = [
          'title',
          'wakeAt',
          'recurrence',
          'members',
          'wakeOnStartup',
          'startupRecurring',
        ];
        if (Object.keys(c.patch).some((k) => !allowed.includes(k)))
          throw new Error('Unsupported edit');
        const newTime = c.patch.wakeAt ?? j.wakeAt;
        const newRule = c.patch.recurrence === undefined ? j.recurrence : c.patch.recurrence;
        if (
          c.wallChoice &&
          chosenWake(c.wallChoice.value, c.wallChoice.zone, this.now()) !== newTime
        )
          throw new Error('The wake date and time do not match the selected time zone.');
        if (newTime !== j.wakeAt || (j.wakeOnStartup && c.patch.wakeOnStartup === false))
          validateChosenInstant(newTime, this.now());
        j.deadlineBasis = validateEditedDeadline(
          j,
          newRule ?? undefined,
          newTime,
          s.settings,
          Boolean(c.wallChoice),
        );
        const oldMembers = j.members;
        Object.assign(j, c.patch, { revision: j.revision + 1, updatedAt: this.now() });
        if (!j.recurrence) delete j.recurrence;
        if (j.wakeOnStartup && (c.patch.wakeOnStartup || c.patch.startupRecurring !== undefined))
          j.startupSession = s.browserStartup ?? (await this.browser.session());
        validateJob(j);
        if (c.patch.members) {
          const prior = new Set(oldMembers.map((member) => member.url));
          await this.requireDestinationAccess(j.members.filter((member) => !prior.has(member.url)));
        }
        await this.save(s);
        break;
      }
      case 'resnooze': {
        if (
          c.requestId !== undefined &&
          (typeof c.requestId !== 'string' || !c.requestId || c.requestId.length > 100)
        )
          throw new Error('Invalid request identity');
        const receipt = c.requestId && 'history:' + c.requestId;
        if (receipt && Object.hasOwn(s.requests, receipt))
          return { ok: true, state: s, data: { ids: s.requests[receipt] } };
        const entry = s.history.find((h) => h.id === c.id);
        if (!entry) throw new Error('History entry not found');
        validateChosenInstant(c.wakeAt, this.now());
        if (
          c.wallChoice &&
          chosenWake(c.wallChoice.value, c.wallChoice.zone, this.now()) !== c.wakeAt
        )
          throw new Error('The wake date and time do not match the selected time zone.');
        const { kind, title, members, bounds } = entry.job;
        const now = this.now();
        const job: Job = {
          id: id(),
          revision: 0,
          kind,
          title,
          members: structuredClone(members),
          ...(bounds && { bounds: structuredClone(bounds) }),
          status: 'scheduled',
          wakeAt: c.wakeAt,
          createdAt: now,
          updatedAt: now,
        };
        await this.recordSnooze(s, [job], { wakeAt: c.wakeAt, exact: true });
        if (receipt) {
          s.requests[receipt] = [job.id];
          this.prune(s);
        }
        data = { ids: [job.id] };
        await this.save(s);
        break;
      }
      case 'settings': {
        const original = c.expectedShortcuts;
        if (
          original &&
          (JSON.stringify(original.popupShortcuts) !==
            JSON.stringify(s.settings.popupShortcuts ?? defaultPopupShortcuts) ||
            JSON.stringify(original.customShortcuts) !==
              JSON.stringify(s.settings.customShortcuts ?? []) ||
            JSON.stringify(original.shortcutIcons ?? {}) !==
              JSON.stringify(s.settings.shortcutIcons ?? {}))
        ) {
          throw new Error(
            'Shortcuts changed in another window. Reopen the editor to use the latest list.',
          );
        }
        const known = Object.keys(defaultSettings());
        if (Object.keys(c.patch).some((k) => !known.includes(k)))
          throw new Error('Unknown setting');
        for (const key of Object.keys(c.expectedSettings ?? {}) as (keyof typeof s.settings)[]) {
          if (
            !Object.hasOwn(c.patch, key) ||
            (s.settings[key] ?? null) !== c.expectedSettings![key]
          )
            throw new Error(
              'A setting you edited changed in another window. Reopen Settings to review it.',
            );
        }
        Object.assign(s.settings, c.patch);
        if (c.patch.historyLimit !== undefined && s.history.length > s.settings.historyLimit)
          s.history = s.history.slice(0, s.settings.historyLimit);
        this.refreshDeadlines(s);
        await this.save(s);
        break;
      }
      case 'open-recovery-page': {
        const job = s.jobs.find((item) => item.id === c.id);
        const occurrence = job?.occurrence;
        const index = job?.members.findIndex((member) => member.id === c.memberId) ?? -1;
        if (!c.reviewed || !job || !canOpenRecoveryMember(job, index))
          throw new StaleViewError('This page no longer needs recovery. Review the current tabs.');
        const member = job.members[index];
        const destination =
          job.kind === 'window' &&
          occurrence &&
          occurrence.session === (await this.browser.session())
            ? occurrence.windowId
            : undefined;
        // A capture review opens a copy of a closed source, not a delivery of a wake.
        if (!occurrence)
          return {
            ok: true,
            warning: await this.browser.openReviewedPage(member.url, c.active, destination),
          };
        await this.requireDestinationAccess([member]);
        const progress = occurrence.progress[index];
        const previous = progress.phase;
        progress.phase = 'manual-opening';
        job.revision++;
        await this.save(s);
        let warning: string | undefined;
        try {
          warning = await this.browser.openReviewedPage(member.url, c.active, destination);
        } catch (error) {
          progress.phase = previous;
          job.revision++;
          await this.save(s);
          throw error;
        }
        // Only retire a placeholder whose journal proves navigation never started.
        const isAnchor =
          index === (occurrence.anchorMember ?? 0) && occurrence.anchor.startsWith('about:blank#');
        if (
          previous === 'created' ||
          previous === 'creating' ||
          (isAnchor && previous === 'pending' && occurrence.phase !== 'queued')
        ) {
          (s.cleanup ??= []).push({
            marker: isAnchor ? occurrence.anchor : progress.marker,
            session: occurrence.session,
            windowId: occurrence.windowId,
            tabId: isAnchor ? occurrence.anchorId : progress.tabId,
          });
        }
        progress.phase = 'manual-opened';
        job.revision++;
        await this.save(s);
        return { ok: true, warning };
      }
      case 'recover': {
        const j = s.jobs.find((j) => j.id === c.id);
        if (!j || j.status !== 'recovery') throw new Error('No recovery operation found');
        if (j.occurrence && ['complete', 'retry', 'delete'].includes(c.action)) {
          // A navigated tab may still report its old placeholder URL. Only
          // retire members whose journal proves navigation never started.
          for (const member of j.occurrence.progress) {
            if (member.phase === 'creating' || member.phase === 'created') {
              (s.cleanup ??= []).push({
                marker: member.marker,
                session: j.occurrence.session,
                windowId: j.occurrence.windowId,
                tabId: member.tabId,
              });
            }
          }
        }
        if (c.action === 'delete') {
          if (j.occurrence) this.retireAnchor(s, j.occurrence);
          delete j.capture;
          delete j.occurrence;
          delete j.error;
          j.status = 'paused';
          this.moveToTrash(s, [j]);
          await this.save(s);
        } else if (c.action === 'complete') {
          if (j.occurrence) await this.finalize(s, j);
          else {
            j.status = 'paused';
            delete j.capture;
            delete j.error;
            await this.save(s);
          }
        } else if (c.action === 'retry') {
          const interrupted = j.occurrence;
          if (interrupted) this.retireAnchor(s, interrupted);
          delete j.capture;
          delete j.error;
          // Save the replacement occurrence before opening its destination.
          // Older occurrences without returnStatus use the same default as finalize.
          j.status = interrupted ? (interrupted.returnStatus ?? 'scheduled') : 'paused';
          const session = await this.browser.session();
          this.queueWake(
            j,
            interrupted?.consume ?? true,
            session,
            interrupted?.focus ?? 'background',
          );
          if (interrupted?.session === session)
            j.occurrence!.workingWindowId = interrupted.workingWindowId;
          await this.resume(s, j);
        } else if (c.action === 'resume') {
          const reason = recoverySessionMessage(j, await this.browser.session());
          if (reason) {
            await this.recovery(s, j, reason);
            break;
          }
          delete j.error;
          if (j.capture) {
            if (sourceClaims(s.jobs, j.capture.session).conflicts.has(j.id))
              throw new Error(
                'Another unfinished snooze claims this tab. Keep one paused before finishing the other.',
              );
            j.status = 'capturing';
            await this.save(s);
            await this.finishCapture(s, j, closes, true);
          } else if (j.occurrence) {
            j.status = 'restoring';
            await this.save(s);
            await this.resume(s, j, true);
          } else throw new Error('No operation to resume');
        } else throw new Error('Unknown recovery action');
        break;
      }
      default:
        throw new Error('Unknown command');
    }
    if (closes.length && !this.notices.length) return { ok: true, state: s, data };
    return this.afterCommit(s, data);
  }
  private async afterCommit(s: State, data?: unknown): Promise<Extract<Response, { ok: true }>> {
    // The journal is authoritative. The watchdog and next activation retry alarm maintenance.
    const warnings: string[] = [];
    try {
      await this.alarms(s);
    } catch (e) {
      warnings.push(
        'Saved. Chrome could not update the wake alarm. Snoozer will retry. ' + errorText(e),
      );
    }
    try {
      await this.cleanup(s);
    } catch (error) {
      warnings.push('Saved. Snoozer will retry placeholder cleanup. ' + errorText(error));
    }
    const recoveryNotices = s.jobs.flatMap((job) => {
      const notice = (job.occurrence ?? job.capture)?.notice;
      return needsRecovery(job) && notice ? [notice] : [];
    });
    try {
      await this.browser.retireRecoveryNotices(
        new Set(
          s.settings.notifications ? recoveryNotices.map((notice) => 'recovery:' + notice.id) : [],
        ),
      );
    } catch {
      warnings.push('Saved. Snoozer will retry clearing old Recovery notifications.');
    }
    for (const notice of recoveryNotices) {
      if (notice.delivered) continue;
      try {
        if (s.settings.notifications)
          await this.browser.notify(
            'A snooze needs your attention',
            'Open Recovery to check which tabs need help.',
            'recovery:' + notice.id,
          );
      } catch {
        continue;
      }
      // A worker interrupted here retries with the same Chrome notification ID.
      notice.delivered = true;
      try {
        await this.save(s);
      } catch {
        notice.delivered = false;
        warnings.push('Saved. Snoozer will check the recovery notification again.');
        break;
      }
    }
    if (this.notices.length) {
      const notices = this.notices.splice(0);
      const total = notices.reduce((a, b) => a + b, 0);
      if (s.settings.sound)
        try {
          await this.browser.sound?.();
        } catch {}
      if (s.settings.notifications)
        try {
          await this.browser.notify(
            'Snoozer',
            `${total} ${total === 1 ? 'tab is' : 'tabs are'} ready across ${notices.length} ${notices.length === 1 ? 'snooze' : 'snoozes'}.`,
          );
        } catch {}
    }
    return {
      ok: true,
      state: s,
      ...(data !== undefined ? { data } : {}),
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    };
  }
  private select(s: State, ids: string[]) {
    if (!Array.isArray(ids) || ids.length > MAX_JOBS || ids.some((x) => typeof x !== 'string'))
      throw new Error('Invalid selection');
    const selected = new Set(ids);
    return s.jobs.filter((j) => selected.has(j.id));
  }
  private moveToTrash(s: State, jobs: Job[]) {
    const at = this.now();
    for (const job of jobs) s.trash.push({ job, expiresAt: at + 7 * 86400000 });
    const historyCount = Math.min(jobs.length, s.settings.historyLimit);
    if (historyCount) {
      const entries = jobs
        .slice(-historyCount)
        .reverse()
        .map((job) => ({
          id: id(),
          at,
          action: 'deleted' as const,
          job: structuredClone(job),
        }));
      s.history = [...entries, ...s.history];
    }
    const deleted = new Set(jobs);
    s.jobs = s.jobs.filter((j) => !deleted.has(j));
    this.prune(s);
  }
  private mutable(j: Job) {
    if (!canManageSchedule(j))
      throw new Error('Wait for the current operation to finish, or resolve it in Recovery.');
  }
  private prune(s: State) {
    s.history = s.history.slice(0, s.settings.historyLimit);
    const keys = Object.keys(s.requests);
    if (keys.length <= 1000) return;
    // Keep receipts for a recent bulk wake together. A partial receipt set could
    // reopen the first members if Chrome replays a large, acknowledged request.
    const batch = (key: string) =>
      key.startsWith('wake:') ? key.slice(0, key.lastIndexOf(':')) : key;
    const recent = new Set(keys.slice(-1000).map(batch));
    for (const key of keys.slice(0, -1000)) {
      if (recent.has(batch(key))) continue;
      delete s.requests[key];
      if (s.captureExclusions) delete s.captureExclusions[key];
    }
  }
  private async requireDestinationAccess(members: Pick<Member, 'url'>[]) {
    await requirePageAccess(
      members.map((member) => member.url),
      () => this.browser.fileAccessAllowed(),
    );
  }
  // The new jobs and the reusable schedule are committed in the same save.
  private async recordSnooze(
    s: State,
    jobs: Job[],
    r: Pick<
      CaptureRequest,
      'wakeAt' | 'preset' | 'customSchedule' | 'recurrence' | 'wakeOnStartup' | 'startupRecurring'
    > & { exact: boolean },
    repeated?: LastSchedule,
  ) {
    await this.requireDestinationAccess(jobs.flatMap((job) => job.members));
    s.jobs.push(...jobs);
    s.lastSnooze = repeated ?? {
      delayMs: Math.max(0, r.wakeAt - this.now()),
      ...(r.exact ? { at: r.wakeAt } : {}),
      ...(r.preset ? { preset: r.preset } : {}),
      ...(r.customSchedule
        ? { customSchedule: r.customSchedule }
        : r.recurrence
          ? { recurrence: r.recurrence }
          : {}),
      wakeOnStartup: r.wakeOnStartup,
      startupRecurring: r.startupRecurring,
    };
  }
  private async capture(
    s: State,
    r: CaptureRequest,
    closes: Promise<void>[],
    repeated?: LastSchedule,
  ) {
    if (
      !r ||
      !['tab', 'selected', 'window'].includes(r.scope) ||
      !Number.isInteger(r.windowId) ||
      !Number.isFinite(r.wakeAt) ||
      r.wakeAt <= this.now()
    )
      throw new Error('Choose a valid future time and browser window.');
    if (r.customSchedule !== undefined) {
      validateCustomSchedule(r.customSchedule);
      if (r.preset || r.wakeOnStartup || r.startupRecurring)
        throw new Error('Conflicting shortcut schedule.');
      r = {
        ...r,
        recurrence: r.customSchedule.kind === 'recurring' ? r.customSchedule.rule : undefined,
      };
    }
    if (r.wallChoice && chosenWake(r.wallChoice.value, r.wallChoice.zone, this.now()) !== r.wakeAt)
      throw new Error('The wake date and time do not match the selected time zone.');
    if (r.recurrence) {
      validateRecurrence(r.recurrence);
      if (r.derivedWake || r.customSchedule?.kind === 'recurring') {
        if (nextOccurrence(r.recurrence, r.wakeAt - 1, s.settings) !== r.wakeAt)
          throw new Error('The recurring shortcut has changed. Choose its updated wake time.');
      } else if (!withinCutoff(r.recurrence, r.wakeAt))
        throw new Error('The next wake must be on or before the schedule’s end.');
    }
    const window = await this.browser.window(r.windowId);
    if (window.incognito || window.type !== 'normal')
      throw new Error('Only normal, non-private browser windows can be snoozed.');
    let tabs = (await this.browser.tabs(r.windowId)).sort((a, b) => a.index - b.index);
    const active =
      tabs.find((tab) => r.activeTabId !== undefined && tab.id === r.activeTabId) ??
      tabs.find((tab) => tab.active);
    if (r.scope === 'tab') {
      const tab = tabs.find((t) => t.id === r.tabId);
      if (!tab) throw new Error('The selected tab closed or moved. Choose the target again.');
      if (r.expectedUrl !== undefined && !matchesSource(tab, r.windowId, r.expectedUrl))
        throw new Error('The selected page changed. Open Snoozer again on the page you want.');
      tabs = [tab];
    } else if (r.scope === 'selected') {
      if (!Array.isArray(r.selectedTabs) || !r.selectedTabs.length)
        throw new Error('Select the tabs to snooze and try again.');
      const available = new Map(tabs.map((tab) => [tab.id, tab]));
      tabs = r.selectedTabs.map((selected) => {
        const tab = available.get(selected.id);
        if (
          !tab ||
          tab.url !== selected.url ||
          (tab.pendingUrl || tab.url) !== (selected.pendingUrl || selected.url)
        )
          throw new Error(
            'A selected page changed, closed, or moved. Review the selection and try again.',
          );
        available.delete(selected.id);
        return tab;
      });
    }
    const eligible = tabs.filter(
      (t) =>
        t.id !== undefined &&
        !t.incognito &&
        eligibleUrl(t.url ?? '') &&
        (!t.pendingUrl || t.pendingUrl === t.url),
    );
    if (!eligible.length)
      throw new Error('No eligible pages. Internal, private, and unsupported pages remain open.');
    const session = await this.browser.session();
    const { owners } = sourceClaims(s.jobs, session);
    if (eligible.some((tab) => owners.has(tab.id!)))
      throw new Error(
        'One of these tabs already belongs to an unfinished snooze. Check Recovery or wait for it to finish.',
      );
    const groupIds = [...new Set(eligible.map((tab) => tab.groupId).filter((id) => id >= 0))];
    const groups = await this.browser.captureGroups(session, r.windowId, groupIds);
    const members = eligible.map((tab): Member => {
      const group = groups.get(tab.groupId);
      return {
        id: id(),
        url: tab.url!,
        title: tab.title ?? tab.url!,
        pinned: tab.pinned ?? false,
        active: tab.id === active?.id,
        ...(group ? { group } : {}),
      };
    });
    const bundle = r.scope === 'window' || r.bundle;
    const parts = bundle ? [members] : members.map((m) => [m]);
    const created: Job[] = [];
    let offset = 0;
    for (const part of parts) {
      const source = eligible.slice(offset, offset + part.length);
      offset += part.length;
      const job: Job = {
        id: id(),
        revision: 0,
        kind: bundle ? 'window' : 'tab',
        title: bundle ? windowTitle(part) : part[0].title,
        members: part,
        wakeAt: r.wakeAt,
        createdAt: this.now(),
        updatedAt: this.now(),
        status: 'capturing',
        capture: {
          session,
          windowId: r.windowId,
          sources: source.map((t) => ({ id: t.id!, url: t.url!, closed: false })),
        },
        ...(r.recurrence
          ? {
              recurrence: r.recurrence,
              deadlineBasis:
                r.derivedWake || r.customSchedule?.kind === 'recurring'
                  ? deadlineBasis(r.recurrence, r.wakeAt, s.settings)
                  : undefined,
            }
          : {}),
        ...(r.wakeOnStartup
          ? {
              wakeOnStartup: true,
              startupRecurring: r.startupRecurring ?? false,
              startupSession: s.browserStartup ?? session,
            }
          : {}),
        ...(bundle && window.width && window.height
          ? {
              bounds: {
                width: window.width,
                ...(window.state === 'maximized' ? { state: 'maximized' as const } : {}),
                height: window.height,
                left: window.left ?? 0,
                top: window.top ?? 0,
              },
            }
          : {}),
      };
      validateJob(job);
      created.push(job);
    }
    await this.recordSnooze(
      s,
      created,
      { ...r, exact: Boolean(r.wallChoice && !r.recurrence) },
      repeated,
    );
    const receipt = { ids: created.map((j) => j.id), excluded: tabs.length - eligible.length };
    s.requests[r.requestId] = receipt.ids;
    if (receipt.excluded) (s.captureExclusions ??= {})[r.requestId] = receipt.excluded;
    else if (s.captureExclusions) delete s.captureExclusions[r.requestId];
    this.prune(s);
    await this.save(s);
    for (const job of created) await this.finishCapture(s, job, closes);
    return receipt;
  }
  private async recovery(s: State, j: Job, message: string) {
    // Each new decision, even a failed resume of the same journal, needs fresh consent.
    j.revision++;
    const attempt = j.occurrence ?? j.capture;
    if (attempt && !attempt.notice)
      attempt.notice = { id: id(), delivered: !s.settings.notifications };
    j.status = 'recovery';
    j.error = message;
    await this.save(s);
  }
  private async finishCapture(
    s: State,
    j: Job,
    closes: Promise<void>[],
    explicitResume = false,
    receiptPending = false,
  ) {
    const capture = j.capture!;
    for (const source of capture.sources) {
      if (source.closed) continue;
      if (source.closeAttempt && this.activeCloses.has(source.closeAttempt)) return;
      let decision;
      try {
        decision = await inspectSource(
          this.browser,
          capture,
          source,
          j.status === 'recovery',
          explicitResume,
        );
      } catch (error) {
        if (receiptPending) await this.save(s);
        throw error;
      }
      if (decision === 'wait') continue;
      if (typeof decision === 'object') {
        await this.recovery(s, j, decision.review);
        return;
      }
      if (decision === 'close') {
        const attempt = id();
        source.closeAttempt = attempt;
        await this.save(s);
        let requested;
        try {
          requested = await this.browser.requestClose(source.id, capture.windowId!, source.url);
        } catch (error) {
          await this.recovery(s, j, 'Could not close an original tab: ' + errorText(error));
          return;
        }
        this.activeCloses.add(attempt);
        const generation = datasetGeneration(s);
        const jobId = j.id;
        const settled = observeSourceClose(requested.closed).then((error) =>
          this.write(async () => {
            this.activeCloses.delete(attempt);
            const current = await this.store.load();
            const job = current.jobs.find((candidate) => candidate.id === jobId);
            const original = job?.capture?.sources.find(
              (candidate) => candidate.closeAttempt === attempt,
            );
            if (datasetGeneration(current) !== generation || !job || !original) return;
            if (error) {
              await this.recovery(current, job, error);
              return;
            }
            original.closed = true;
            delete original.closeAttempt;
            // Commit this receipt together with the next intent or final status.
            await this.finishCapture(current, job, closes, false, true);
          }),
        );
        // An independent job may still settle even if this caller loses its reply.
        void settled.catch(() => {});
        closes.push(settled);
        return;
      }
      source.closed = true;
      delete source.closeAttempt;
      receiptPending = true;
    }
    // Observation may confirm later siblings while an earlier source is still open.
    if (capture.sources.some((source) => !source.closed)) {
      if (receiptPending) await this.save(s);
      return;
    }
    delete j.capture;
    j.status = 'scheduled';
    delete j.error;
    await this.save(s);
  }
  private async planWorkingWindow(queued: Job[], session: string) {
    let workingWindowId: number | null | undefined;
    for (const job of queued) {
      const o = job.occurrence!;
      if (job.kind === 'tab' && (o.workingWindowId === undefined || o.session !== session)) {
        if (workingWindowId === undefined) workingWindowId = await this.browser.workingWindow();
        o.workingWindowId = workingWindowId;
        delete o.wakeFocusedWindowId;
      }
      o.session = session;
    }
  }
  private queueWake(j: Job, consume: boolean, session: string, focus: WakeFocus) {
    const occurrenceId = id();
    const returnStatus = j.status === 'paused' ? 'paused' : 'scheduled';
    j.status = 'restoring';
    const anchorMarker = this.browser.marker(occurrenceId + ':anchor');
    j.occurrence = {
      id: occurrenceId,
      focus,
      scheduledAt: j.wakeAt,
      consume,
      returnStatus,
      session,
      phase: 'queued',
      anchor: anchorMarker,
      progress: j.members.map((m) => ({
        memberId: m.id,
        phase: 'pending',
        marker: this.browser.marker(restoreMemberToken(anchorMarker, occurrenceId, m.id)),
      })),
    };
  }
  private async openDestination(s: State, j: Job) {
    const occurrence = j.occurrence!;
    const pending = j.members.filter((_, i) => !memberDelivered(occurrence.progress[i]));
    if (!pending.length) return this.finalize(s, j);
    try {
      await this.requireDestinationAccess(pending);
    } catch (error) {
      await this.recovery(
        s,
        j,
        errorText(error) +
          ' Then return to Recovery and choose Finish opening the tabs. Automatic restoration has not opened any tabs.',
      );
      return;
    }
    let workingWindowId: number | null = null;
    if (j.kind === 'tab') {
      workingWindowId = this.resolveWorkingWindow(occurrence, await this.browser.workingWindow());
      occurrence.workingWindowId = workingWindowId;
      delete occurrence.wakeFocusedWindowId;
    }
    const first = occurrence.progress.findIndex((p) => !memberDelivered(p));
    if (first > 0) occurrence.anchorMember = first;
    occurrence.phase = 'opening';
    await this.save(s);
    let anchor;
    try {
      anchor = await this.browser.createAnchor(
        j.kind,
        occurrence.anchor,
        workingWindowId,
        j.bounds,
      );
    } catch (e) {
      await this.recovery(
        s,
        j,
        'Chrome could not confirm that the ' +
          (j.kind === 'window' ? 'window' : 'tab') +
          ' opened. ' +
          errorText(e),
      );
      return;
    }
    this.recordDestination(s, j, anchor);
    occurrence.phase = 'restoring';
    await this.save(s);
    await this.browser.forgetBirth?.(occurrence.anchor);
    await this.resume(s, j);
  }
  private resolveWorkingWindow(o: Occurrence, current: number | null) {
    return current !== null && current !== o.wakeFocusedWindowId
      ? current
      : (o.workingWindowId ?? null);
  }
  private recordDestination(s: State, job: Job, anchor: { windowId: number; tabId: number }) {
    const o = job.occurrence!;
    o.windowId = anchor.windowId;
    o.anchorId = anchor.tabId;
    if (job.kind !== 'tab' || o.workingWindowId === anchor.windowId) return;
    // If the working window was absent or closed, remaining tabs share the
    // replacement. Record that choice together with the creation receipt.
    for (const next of s.jobs) {
      const q = next.occurrence;
      if (
        next.kind === 'tab' &&
        next.status === 'restoring' &&
        q?.phase === 'queued' &&
        q.session === o.session &&
        q.workingWindowId === o.workingWindowId
      )
        q.workingWindowId = anchor.windowId;
    }
    o.workingWindowId = anchor.windowId;
  }
  private async originalDestination(
    identity: Extract<CleanupEntry, { marker: string }>,
    currentSession: string,
  ) {
    if (identity.session !== currentSession) return;
    const { windowId, tabId } = identity;
    if (windowId !== undefined && tabId !== undefined) return { windowId, tabId };
    const birth = await this.browser.birth?.(identity.marker);
    if (
      birth &&
      (windowId === undefined || windowId === birth.windowId) &&
      (tabId === undefined || tabId === birth.tabId)
    )
      return birth;
  }
  private async originalMarker(
    identity: Extract<CleanupEntry, { marker: string }>,
    session: string,
  ) {
    const original = await this.originalDestination(identity, session);
    if (!original) return;
    const matches = await this.browser.find(identity.marker);
    if (
      matches.length === 1 &&
      matches[0].id === original.tabId &&
      matches[0].windowId === original.windowId
    )
      return original;
  }
  private memberMarker(occurrence: NonNullable<Job['occurrence']>, index: number) {
    return occurrence.anchor.startsWith('about:blank#') && index === (occurrence.anchorMember ?? 0)
      ? occurrence.anchor
      : occurrence.progress[index].marker;
  }
  // Every automatic delivery is verified against this same journaled request.
  // Callers decide whether to send a staged request or simply record evidence.
  private delivery(job: Job, index: number, justRequested = false) {
    const occurrence = job.occurrence!;
    return this.browser.confirmNavigation(
      occurrence.progress[index].tabId!,
      occurrence.windowId!,
      this.memberMarker(occurrence, index),
      job.members[index].url,
      justRequested,
    );
  }
  private async recordLateDeliveries(s: State) {
    const recovering = s.jobs.filter(hasRecoveryDeliveries);
    if (!recovering.length) return;
    const session = await this.browser.session();
    const current = recovering.filter((j) => j.occurrence!.session === session);
    if (!current.length) return;
    let changed = false;
    for (const job of current) {
      const occurrence = job.occurrence!;
      const confirmed = await Promise.all(
        occurrence.progress.map(async (progress, index) => {
          if (!awaitingDelivery(progress)) return false;
          // An unavailable or diverted member stays in Recovery; its siblings may still arrive.
          if ((await this.delivery(job, index).catch(() => undefined)) !== 'delivered')
            return false;
          progress.phase = 'done';
          return true;
        }),
      );
      if (confirmed.includes(true)) {
        // The member evidence used by an open Recovery decision has changed.
        job.revision++;
        changed = true;
      }
    }
    if (changed) await this.save(s);
  }
  private async resume(s: State, j: Job, explicitResume = false) {
    const o = j.occurrence;
    if (!o) return;
    if (o.progress.every((p) => p.phase === 'manual-opened')) return this.finalize(s, j);
    // Queued proves creation never started. Opening still requires an anchor lookup.
    if (o.phase === 'queued') {
      await this.planWorkingWindow([j], await this.browser.session());
      await this.openDestination(s, j);
      return;
    }
    const session = await this.browser.session();
    if (o.session !== session) {
      // Previously confirmed pages need only a journal commit; their Chrome IDs have expired.
      const reason = recoverySessionMessage(j, session);
      if (reason) await this.recovery(s, j, reason);
      else await this.finalize(s, j);
      return;
    }
    const anchorIndex = o.anchorMember ?? 0;
    const first = o.progress[anchorIndex];
    const sharedAnchor = o.anchor.startsWith('about:blank#');
    // A delivered tab may have been closed. Its ID is never a prerequisite for its siblings.
    if (
      o.windowId === undefined ||
      (sharedAnchor && first.phase === 'pending') ||
      (o.anchorId === undefined && o.progress.some((p) => p.phase === 'pending'))
    ) {
      const anchor = await this.originalMarker(
        { marker: o.anchor, session: o.session, windowId: o.windowId, tabId: o.anchorId },
        session,
      );
      if (!anchor) {
        await this.recovery(
          s,
          j,
          'Snoozer could not tell which tab or window belongs to this wake. Check your open tabs before continuing.',
        );
        return;
      }
      this.recordDestination(s, j, anchor);
      if (sharedAnchor && first.phase === 'pending') {
        first.tabId = anchor.tabId;
        first.phase = 'created';
      }
      o.phase = 'restoring';
      await this.save(s);
      await this.browser.forgetBirth?.(o.anchor);
    }
    let failure: string | undefined;
    for (const p of o.progress) {
      if (p.phase === 'pending') {
        p.phase = 'creating';
        await this.save(s);
        let tabId;
        try {
          tabId = await this.browser.createTab(o.windowId!, p.marker);
        } catch (e) {
          failure = 'A tab could not be created: ' + errorText(e);
          break;
        }
        p.tabId = tabId;
        p.phase = 'created';
        await this.save(s);
        await this.browser.forgetBirth?.(p.marker);
      } else if (p.phase === 'creating') {
        const original = await this.originalMarker(
          { marker: p.marker, session: o.session, windowId: o.windowId, tabId: p.tabId },
          session,
        );
        if (!original) {
          failure = 'A tab creation was interrupted and its result is uncertain.';
          break;
        }
        p.tabId = original.tabId;
        p.phase = 'created';
        await this.save(s);
        await this.browser.forgetBirth?.(p.marker);
      }
    }
    const observe = (p: Progress, index: number, justRequested: boolean) =>
      this.delivery(j, index, justRequested).then(
        (state) => {
          if (state === 'staged')
            failure ??=
              'Chrome has no confirmed or pending destination. Check the tab before resuming.';
          return { p, committed: state === 'delivered' };
        },
        (error) => {
          failure ??= errorText(error);
          return { p, committed: false };
        },
      );
    const observations = new Map<Progress, ReturnType<typeof observe>>();
    // Watch earlier accepted requests while dispatching the rest of the window.
    if (!explicitResume)
      for (const [index, p] of o.progress.entries())
        if (p.phase === 'loading') observations.set(p, observe(p, index, false));
    for (const [index, p] of o.progress.entries()) {
      if (failure !== undefined) break;
      if (memberDelivered(p) || observations.has(p)) continue;
      const member = j.members[index];
      const expectedMarker = this.memberMarker(o, index);
      let dispatched: void | false;
      const evidence = await this.delivery(j, index).catch((error) => {
        failure ??= errorText(error);
      });
      if (!evidence) break;
      if (evidence !== 'staged') {
        // Before the first attempt, only the original placeholder authorizes an open.
        if (!awaitingDelivery(p)) {
          failure = 'The destination tab changed before Snoozer could open the saved page.';
          break;
        }
        observations.set(p, Promise.resolve({ p, committed: evidence === 'delivered' }));
        if (p.phase !== 'loading') {
          p.phase = 'loading';
          await this.save(s);
        }
        continue;
      }
      if (failure !== undefined) break;
      p.phase = 'navigating';
      await this.save(s);
      if (failure !== undefined) break;
      try {
        dispatched = await this.browser.navigate(p.tabId!, member, expectedMarker, o.windowId!);
      } catch (e) {
        failure = errorText(e);
        break;
      }
      if (dispatched === false) {
        p.phase = 'created';
        if (p.preparingSince === undefined || explicitResume) p.preparingSince = this.now();
        if (this.now() - p.preparingSince >= 120_000)
          failure ??=
            'Chrome has not finished preparing the destination tab. Resume to check it again.';
        await this.save(s);
        continue;
      }
      delete p.preparingSince;
      // Chrome accepted the request for this exact tab. Reconciliation of this
      // phase only observes it, including after a service worker restart.
      observations.set(p, observe(p, index, true));
      p.phase = 'loading';
      await this.save(s);
    }
    // Even after a failure, observe every previously issued operation by its saved IDs.
    // A navigating intent may already have landed before its loading checkpoint was saved.
    for (const [index, p] of o.progress.entries())
      if (!observations.has(p) && awaitingDelivery(p))
        observations.set(p, observe(p, index, false));
    let changed = false;
    for (const result of await Promise.all(observations.values())) {
      if (result.committed) {
        result.p.phase = 'done';
        changed = true;
      }
    }
    if (failure !== undefined) {
      await this.recovery(s, j, failure);
      return;
    }
    const pending = o.progress.some((p) => !memberDelivered(p));
    if (!pending) {
      o.phase = 'finalizing';
      await this.save(s);
    }
    // Apply the window layout when it opens. Late network activity must never
    // reapply a layout once its completion has been saved.
    if (!o.layoutApplied && o.progress.every((p) => p.phase === 'loading' || memberDelivered(p))) {
      try {
        // Manually opened pages may be outside the automatic destination.
        const members = j.members.filter((_, i) => o.progress[i].phase !== 'manual-opened');
        const ids = o.progress.filter((p) => p.phase !== 'manual-opened').map((p) => p.tabId!);
        const focus = ids.length ? await this.browser.finish({ ...j, members }, ids) : undefined;
        if (focus) {
          for (const next of s.jobs) {
            const queued = next.occurrence;
            if (next.kind !== 'tab' || queued?.phase !== 'queued' || queued.session !== o.session)
              continue;
            queued.workingWindowId = this.resolveWorkingWindow(queued, focus.from);
            queued.wakeFocusedWindowId = focus.to;
          }
        }
      } catch (e) {
        j.error = 'Pages opened, but some window details could not be restored: ' + errorText(e);
      }
      o.layoutApplied = true;
      changed = true;
    }
    if (pending) {
      if (changed) await this.save(s);
      return;
    }
    await this.finalize(s, j);
  }
  private async finalize(s: State, j: Job) {
    const o = j.occurrence;
    if (!o) throw new Error('Missing occurrence');
    const saved = structuredClone(j);
    delete saved.capture;
    delete saved.occurrence;
    saved.status = 'paused';
    s.history.unshift({ id: o.id, at: this.now(), action: 'woke', job: saved });
    if (j.wakeOnStartup && j.startupRecurring)
      j.startupSession = s.browserStartup ?? (await this.browser.session());
    this.advanceAfterWake(s, j, o.scheduledAt, o.consume, o.returnStatus ?? 'scheduled');
    this.retireAnchor(s, o);
    this.prune(s);
    await this.save(s);
    this.completed.set(j.id, {
      serial: ++this.completionSerial,
      consumed: o.consume,
      revision: j.revision,
      before: jobVersion({ revision: saved.revision, status: o.returnStatus ?? 'scheduled' }),
      scheduledAt: o.scheduledAt,
      retained: j.status === 'scheduled' || j.status === 'paused',
    });
    this.notices.push(saved.members.length);
  }
  private advanceAfterWake(
    s: State,
    j: Job,
    scheduledAt: number,
    consume: boolean,
    returnStatus: 'paused' | 'scheduled',
  ) {
    let next: number | null = null;
    if (j.recurrence) {
      next = j.wakeAt;
      if (consume) {
        const now = this.now();
        const adjusted = reboundDeadline(j, s.settings, resolveTimezone('local'), now);
        // Calendar series consume the nominal day in the current zone. An hourly
        // series must also stay past the real instant which was already claimed.
        const consumedAt = adjusted?.wakeAt ?? scheduledAt;
        const after = Math.max(
          now,
          consumedAt,
          j.recurrence.frequency === 'hourly' ? scheduledAt : 0,
        );
        next = nextOccurrence(j.recurrence, after, s.settings);
        if (next !== null) j.deadlineBasis = deadlineBasis(j.recurrence, next, s.settings, after);
      }
    }
    if (j.wakeOnStartup && j.startupRecurring) next = this.now();
    if ((j.recurrence || j.startupRecurring) && next !== null) {
      j.wakeAt = next;
      j.status = returnStatus;
      j.updatedAt = this.now();
      j.revision++;
      delete j.occurrence;
      delete j.error;
    } else s.jobs = s.jobs.filter((x) => x.id !== j.id);
  }
  private retireAnchor(s: State, o: NonNullable<Job['occurrence']>) {
    // A current-format anchor becomes a real tab. Retire it only if the
    // journal proves navigation never began, including an explicit retry.
    if (
      !o.anchor.startsWith('about:blank#') ||
      ['pending', 'created'].includes(o.progress[o.anchorMember ?? 0].phase)
    )
      (s.cleanup ??= []).push({
        marker: o.anchor,
        session: o.session,
        windowId: o.windowId,
        tabId: o.anchorId,
      });
  }
  private async cleanup(s: State) {
    if (!s.cleanup?.length) return;
    const resolved = new Set<CleanupEntry>();
    const session = await this.browser.session();
    const markerBase = this.browser.marker('');
    const legacyBase = markerBase.replace(/^about:blank#/, '');
    for (const entry of s.cleanup.slice(0, 100)) {
      // Old marker-only cleanup cannot distinguish an original from its last surviving copy.
      if (
        typeof entry === 'object' &&
        'marker' in entry &&
        (entry.marker.startsWith(markerBase) || entry.marker.startsWith(legacyBase))
      ) {
        const original = await this.originalDestination(entry, session);
        if (original) {
          const tab = await this.browser.tab(original.tabId);
          if (
            tab &&
            (tab.pendingUrl || tab.url) === entry.marker &&
            tab.windowId === original.windowId
          ) {
            try {
              const request = await this.browser.requestClose(
                original.tabId,
                original.windowId,
                entry.marker,
              );
              if (await observeSourceClose(request.closed)) continue;
            } catch {
              continue;
            }
          }
        }
        await this.browser.forgetBirth?.(entry.marker);
      }
      resolved.add(entry);
    }
    if (resolved.size) {
      const next = { ...s, cleanup: s.cleanup.filter((marker) => !resolved.has(marker)) };
      await this.save(next);
      s.cleanup = next.cleanup;
      s.revision = next.revision;
    }
  }
}
