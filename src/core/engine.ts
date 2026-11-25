import {
  recurrenceKey,
  MAX_JOBS,
  eligibleUrl,
  matchesDestination,
  matchesSource,
  restoreMemberToken,
  defaultSettings,
  defaultPopupShortcuts,
  type CaptureRequest,
  type CleanupEntry,
  type Command,
  type Job,
  type LastSchedule,
  type Member,
  type Progress,
  type Response,
  type State,
} from './model';
import {
  nextOccurrence,
  chosenWake,
  deadlineBasis,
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
const id = () => crypto.randomUUID();
const digest = async (value: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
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
  ) {}
  dispatch(command: Command): Promise<Response> {
    const receivedAtCompletion = this.completionSerial;
    const task = this.tail.then(() => this.execute(command, receivedAtCompletion));
    this.tail = task.catch(() => undefined);
    return task.catch((e) => ({
      ok: false,
      error: errorText(e),
      ...(e instanceof DamagedStateError ? { damagedState: true as const } : {}),
      ...(e instanceof StaleViewError ? { staleView: true as const } : {}),
    }));
  }
  private async save(s: State) {
    s.revision++;
    validateState(s);
    await this.store.save(s);
  }
  private async alarms(s: State) {
    const active = s.jobs.filter(
      (j) => (j.status === 'scheduled' && !j.wakeOnStartup) || j.status === 'restoring',
    );
    this.browser.watchPending?.(
      s.jobs.flatMap((j) =>
        j.status === 'restoring'
          ? (j.occurrence?.progress ?? [])
              .filter((p) => p.phase === 'loading' || p.preparingSince !== undefined)
              .map((p) => p.tabId!)
          : [],
      ),
    );
    await this.browser.alarm(
      active.length
        ? Math.min(
            ...active.map((j) => (j.status === 'restoring' ? this.now() + 30_000 : j.wakeAt)),
          )
        : undefined,
    );
  }
  private adoptLegacyDeadlines(s: State): void {
    // A prior completed wake is evidence that this deadline was generated. Preserve
    // migrated first instants and manual edits whenever the old data is ambiguous.
    const last = new Map<string, State['history'][number]>();
    for (const entry of s.history)
      if (entry.action === 'woke' && !last.has(entry.job.id)) last.set(entry.job.id, entry);
    for (const job of s.jobs) {
      const rule = job.recurrence,
        entry = last.get(job.id);
      if (
        !rule ||
        job.deadlineBasis ||
        !entry ||
        job.revision !== entry.job.revision + 1 ||
        entry.job.wakeAt >= job.wakeAt ||
        job.occurrence ||
        job.capture
      )
        continue;
      if (nextOccurrence(rule, Math.max(entry.at, entry.job.wakeAt), s.settings) === job.wakeAt)
        job.deadlineBasis = deadlineBasis(rule, job.wakeAt, s.settings);
    }
    s.deadlineVersion = 1;
  }
  private refreshDeadlines(s: State): boolean {
    let changed = false;
    const local = resolveTimezone('local');
    for (const job of s.jobs) {
      if (job.status !== 'scheduled' && job.status !== 'paused') continue;
      const next = reboundDeadline(job, s.settings, local, this.now());
      if (!next) continue;
      job.deadlineBasis = next.basis;
      job.wakeAt = next.wakeAt;
      if (!withinCutoff(job.recurrence!, next.wakeAt, next.basis.date)) {
        // Keep the saved tabs available for editing when a new clock exceeds the cutoff.
        job.status = 'paused';
        job.error =
          'This recurrence ends before its adjusted next wake. Edit the schedule to continue.';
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
  private async execute(c: Command, receivedAtCompletion: number): Promise<Response> {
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
        'archiveState' in c ? prepareNativeState(c.archiveState) : parseNativeRestore(c.text);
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
    if (c.type === 'wake') {
      if (await this.reviewWake(s, c, receivedAtCompletion)) return { ok: true, state: s };
    } else assertReviewedView(s, c);
    if (s.deadlineVersion === undefined && ['reconcile', 'settings', 'wake'].includes(c.type)) {
      this.adoptLegacyDeadlines(s);
      await this.save(s);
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
        if (
          !eligibleUrl(c.url) ||
          !Number.isFinite(c.wakeAt) ||
          c.wakeAt <= this.now() ||
          typeof c.requestId !== 'string' ||
          !c.requestId ||
          c.requestId.length > 100 ||
          ['__proto__', 'constructor', 'prototype'].includes(c.requestId)
        )
          throw new Error('Invalid link snooze');
        if (Object.hasOwn(s.requests, c.requestId)) break;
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
        s.jobs.push(job);
        s.requests[c.requestId] = [job.id];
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
            bundle: c.scope === 'selected' && c.bundle === true,
            windowId: c.windowId,
            tabId: c.tabId,
            expectedUrl: c.expectedUrl,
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
          previous,
        );
        break;
      }
      case 'capture':
        data = await this.capture(s, c.request);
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
        if (
          c.expectedWakeAt !== undefined &&
          (!c.consume ||
            c.ids.length !== 1 ||
            (!selected.size &&
              this.overlappingCompletion(c.ids[0], receivedAtCompletion)?.retained !== false))
        )
          throw new Error('The displayed occurrence is no longer available. Reopen the editor.');
        const acceptedAt = this.now();
        const queued: Job[] = [];
        const advances: string[] = [];
        let claimed = false;
        for (const jobId of new Set(c.ids)) {
          const job = selected.get(jobId);
          const overlapping = this.overlappingCompletion(jobId, receivedAtCompletion);
          if (!job && overlapping?.retained !== false) continue;
          const requestKey = c.requestId ? `wake:${c.requestId}:${await digest(jobId)}` : undefined;
          if (requestKey && Object.hasOwn(s.requests, requestKey)) continue;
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
            this.queueWake(job, consume, session);
          }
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
        let changed = this.refreshDeadlines(s);
        if (c.browserStarted) {
          const session = await this.browser.session();
          if (s.browserStartup !== session) {
            s.browserStartup = session;
            changed = true;
          }
        }
        if (changed) await this.save(s);
        // In-flight sites can stay pending. They must never occupy the quota for new due work.
        const inFlight = s.jobs.filter((j) => j.status === 'restoring');
        const pending = s.jobs
          .filter(
            (j) =>
              j.status === 'capturing' ||
              (j.status === 'scheduled' &&
                (j.wakeOnStartup
                  ? Boolean(s.browserStartup && j.startupSession !== s.browserStartup)
                  : j.wakeAt <= this.now())),
          )
          .slice(0, 20);
        for (const job of [...pending, ...inFlight]) {
          if (job.status === 'capturing') await this.finishCapture(s, job);
          else if (job.status === 'restoring') await this.resume(s, job);
          else await this.beginWake(s, job, true);
        }
        break;
      }
      case 'pause':
      case 'activate': {
        let session = s.browserStartup;
        for (const j of this.select(s, c.ids)) {
          this.mutable(j);
          if (
            (c.type === 'activate' || !c.paused) &&
            j.deadlineBasis &&
            j.recurrence &&
            !withinCutoff(j.recurrence, j.wakeAt, j.deadlineBasis.date)
          )
            throw new Error('Edit the next wake or its cutoff before activating this schedule.');
          j.status = c.type === 'pause' && c.paused ? 'paused' : 'scheduled';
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
        await this.save(s);
        break;
      }
      case 'undo': {
        const requested = new Set(c.ids);
        const present = new Set(s.jobs.map((j) => j.id));
        const recovered = new Set<State['trash'][number]>();
        for (const entry of s.trash) {
          if (!requested.has(entry.job.id) || entry.expiresAt <= this.now()) continue;
          if (present.has(entry.job.id)) throw new Error('This job already exists.');
          present.add(entry.job.id);
          const restored = structuredClone(entry.job);
          restored.status = 'paused';
          restored.revision++;
          s.jobs.push(restored);
          recovered.add(entry);
        }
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
        const ruleChanged =
          JSON.stringify(recurrenceKey(newRule ?? undefined)) !==
          JSON.stringify(recurrenceKey(j.recurrence));
        if (
          c.wallChoice &&
          chosenWake(c.wallChoice.value, c.wallChoice.zone, this.now()) !== newTime
        )
          throw new Error('The wake date and time do not match the selected time zone.');
        if (
          newTime !== j.wakeAt ||
          ruleChanged ||
          (j.wakeOnStartup && c.patch.wakeOnStartup === false)
        ) {
          if (newTime !== j.wakeAt || j.wakeOnStartup) validateChosenInstant(newTime, this.now());
          if (newRule && !withinCutoff(newRule, newTime))
            throw new Error('The next wake must be on or before the schedule’s end.');
          delete j.deadlineBasis;
        }
        Object.assign(j, c.patch, { revision: j.revision + 1, updatedAt: this.now() });
        if (!j.recurrence) delete j.recurrence;
        if (j.wakeOnStartup && (c.patch.wakeOnStartup || c.patch.startupRecurring !== undefined))
          j.startupSession = s.browserStartup ?? (await this.browser.session());
        validateJob(j);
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
        const job = structuredClone(entry.job);
        delete job.deadlineBasis;
        Object.assign(job, {
          id: id(),
          revision: 0,
          status: 'scheduled',
          wakeAt: c.wakeAt,
          createdAt: this.now(),
          updatedAt: this.now(),
        });
        delete job.occurrence;
        delete job.capture;
        delete job.recurrence;
        delete job.wakeOnStartup;
        delete job.startupRecurring;
        delete job.startupSession;
        s.jobs.push(job);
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
        this.refreshDeadlines(s);
        await this.save(s);
        break;
      }
      case 'recover': {
        const j = s.jobs.find((j) => j.id === c.id);
        if (!j || j.status !== 'recovery') throw new Error('No recovery operation found');
        if (j.occurrence && (c.action === 'complete' || c.action === 'retry')) {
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
        if (c.action === 'complete') {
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
          // beginWake atomically replaces the old occurrence before opening a destination.
          // Older occurrences without returnStatus use the same default as finalize.
          j.status = interrupted ? (interrupted.returnStatus ?? 'scheduled') : 'paused';
          await this.beginWake(s, j, interrupted?.consume ?? true);
        } else if (c.action === 'resume') {
          delete j.error;
          if (j.capture) {
            j.status = 'capturing';
            await this.save(s);
            await this.finishCapture(s, j);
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
    return this.afterCommit(s, data);
  }
  private async afterCommit(s: State, data?: unknown): Promise<Response> {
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
    for (const job of s.jobs) {
      const notice = (job.occurrence ?? job.capture)?.notice;
      if (job.status !== 'recovery' || !notice || notice.delivered) continue;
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
      const total = this.notices.reduce((a, b) => a + b, 0);
      if (s.settings.sound)
        try {
          await this.browser.sound?.();
        } catch {}
      if (s.settings.notifications)
        try {
          await this.browser.notify(
            'Snoozer',
            `${total} ${total === 1 ? 'tab is' : 'tabs are'} ready across ${this.notices.length} ${this.notices.length === 1 ? 'snooze' : 'snoozes'}.`,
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
  private mutable(j: Job) {
    if (['capturing', 'restoring', 'recovery'].includes(j.status))
      throw new Error('Wait for the current operation to finish, or resolve it in Recovery.');
  }
  private prune(s: State) {
    s.history = s.history.slice(0, s.settings.historyLimit);
    s.trash = s.trash.filter((t) => t.expiresAt > this.now());
    const keys = Object.keys(s.requests);
    if (keys.length <= 1000) return;
    // Keep receipts for a recent bulk wake together. A partial receipt set could
    // reopen the first members if Chrome replays a large, acknowledged request.
    const batch = (key: string) =>
      key.startsWith('wake:') ? key.slice(0, key.lastIndexOf(':')) : key;
    const recent = new Set(keys.slice(-1000).map(batch));
    for (const key of keys.slice(0, -1000)) if (!recent.has(batch(key))) delete s.requests[key];
  }
  private async capture(s: State, r: CaptureRequest, repeated?: LastSchedule) {
    if (
      !r ||
      !['tab', 'selected', 'window'].includes(r.scope) ||
      typeof r.requestId !== 'string' ||
      r.requestId.length > 100 ||
      !r.requestId ||
      !Number.isInteger(r.windowId) ||
      !Number.isFinite(r.wakeAt) ||
      r.wakeAt <= this.now()
    )
      throw new Error('Choose a valid future time and browser window.');
    if (['__proto__', 'constructor', 'prototype'].includes(r.requestId))
      throw new Error('Invalid request identity');
    if (Object.hasOwn(s.requests, r.requestId))
      return { ids: s.requests[r.requestId], excluded: 0 };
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
    if (r.tabId !== undefined && !tabs.some((tab) => tab.id === r.tabId))
      throw new Error('The selected tab closed or moved. Choose the target again.');
    if (
      r.expectedUrl !== undefined &&
      !tabs.some((tab) => tab.id === r.tabId && matchesSource(tab, r.windowId, r.expectedUrl!))
    )
      throw new Error('The selected page changed. Open Snoozer again on the page you want.');
    if (r.scope === 'tab') tabs = tabs.filter((t) => t.id === r.tabId);
    else if (r.scope === 'selected') tabs = tabs.filter((t) => t.highlighted);
    const eligible = tabs.filter(
      (t) =>
        t.id !== undefined &&
        !t.incognito &&
        eligibleUrl(t.url ?? '') &&
        (!t.pendingUrl || t.pendingUrl === t.url),
    );
    if (!eligible.length)
      throw new Error('No eligible pages. Internal, private, and unsupported pages remain open.');
    if (
      eligible.some((tab) => new URL(tab.url!).protocol === 'file:') &&
      !(await this.browser.fileAccessAllowed())
    )
      throw new Error(
        'Enable “Allow access to file URLs” in Snoozer’s Chrome extension details before snoozing local files. All selected tabs were left open.',
      );
    const session = await this.browser.session();
    const members: Member[] = [];
    for (const tab of eligible) {
      let group: Member['group'];
      if (tab.groupId !== undefined && tab.groupId >= 0) {
        const g = await this.browser.group(tab.groupId);
        group = { id: String(g.id), title: g.title ?? '', color: g.color, collapsed: g.collapsed };
      }
      members.push({
        id: id(),
        url: tab.url!,
        title: tab.title ?? tab.url!,
        pinned: tab.pinned ?? false,
        active: tab.active ?? false,
        ...(group ? { group } : {}),
      });
    }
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
        title: bundle ? `${part.length} snoozed tabs` : part[0].title,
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
    s.jobs.push(...created);
    s.requests[r.requestId] = created.map((j) => j.id);
    s.lastSnooze = repeated ?? {
      delayMs: r.wakeAt - this.now(),
      ...(r.preset ? { preset: r.preset } : {}),
      ...(r.customSchedule
        ? { customSchedule: r.customSchedule }
        : r.recurrence
          ? { recurrence: r.recurrence }
          : {}),
      wakeOnStartup: r.wakeOnStartup,
      startupRecurring: r.startupRecurring,
    };
    this.prune(s);
    await this.save(s);
    for (const job of created) await this.finishCapture(s, job);
    return { ids: created.map((j) => j.id), excluded: tabs.length - eligible.length };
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
  private async finishCapture(s: State, j: Job) {
    if (!j.capture) return;
    const capture = j.capture;
    if (capture.session !== (await this.browser.session())) {
      await this.recovery(
        s,
        j,
        'Capture was interrupted by a browser restart. Source tabs may still be open. Review before retrying.',
      );
      return;
    }
    for (const source of capture.sources) {
      if (source.closed) continue;
      const tab = await this.browser.tab(source.id);
      if (
        tab &&
        (capture.windowId === undefined || !matchesSource(tab, capture.windowId, source.url))
      ) {
        await this.recovery(
          s,
          j,
          'A source tab changed or its original window could not be verified. It was left open.',
        );
        return;
      }
      if (tab) {
        if (new URL(source.url).protocol === 'file:' && !(await this.browser.fileAccessAllowed())) {
          await this.recovery(
            s,
            j,
            'File URL access was disabled. The original local file tab was left open. Enable access in Chrome before retrying capture.',
          );
          return;
        }
        try {
          await this.browser.close(source.id, capture.windowId!, source.url);
        } catch (e) {
          await this.recovery(s, j, 'Could not close an original tab: ' + errorText(e));
          return;
        }
      }
      source.closed = true;
      await this.save(s);
    }
    delete j.capture;
    j.status = 'scheduled';
    delete j.error;
    await this.save(s);
  }
  private async beginWake(s: State, j: Job, consume: boolean) {
    this.queueWake(j, consume, await this.browser.session());
    await this.openDestination(s, j);
  }
  private queueWake(j: Job, consume: boolean, session: string) {
    const occurrenceId = id();
    const returnStatus = j.status === 'paused' ? 'paused' : 'scheduled';
    j.status = 'restoring';
    const anchorMarker = this.browser.marker(occurrenceId + ':anchor');
    j.occurrence = {
      id: occurrenceId,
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
    occurrence.phase = 'opening';
    await this.save(s);
    let anchor;
    try {
      anchor = await this.browser.createAnchor(j.kind, occurrence.anchor, j.bounds);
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
    occurrence.windowId = anchor.windowId;
    occurrence.anchorId = anchor.tabId;
    occurrence.phase = 'restoring';
    await this.save(s);
    await this.resume(s, j);
  }
  private async resume(s: State, j: Job, explicitResume = false) {
    const o = j.occurrence;
    if (!o) return;
    // Queued proves creation never started. Opening still requires an anchor lookup.
    if (o.phase === 'queued') {
      o.session = await this.browser.session();
      await this.openDestination(s, j);
      return;
    }
    const sameSession = o.session === (await this.browser.session());
    // Once every page has opened, only the journal still needs finishing.
    // Chrome IDs from a previous session cannot be used to reapply layout.
    if (!sameSession && o.progress.every((p) => p.phase === 'done')) {
      await this.finalize(s, j);
      return;
    }
    const first = o.progress[0];
    const sharedAnchor = o.anchor.startsWith('about:blank#');
    const knownWindow = sameSession && o.windowId !== undefined;
    // A delivered tab may have been closed. Its ID is never a prerequisite for its siblings.
    if (
      !sameSession &&
      o.progress.some((p) => ['done', 'loading', 'navigating'].includes(p.phase))
    ) {
      await this.recovery(
        s,
        j,
        'Chrome restarted after some pages may have opened. Check the listed tabs before continuing.',
      );
      return;
    }
    if (!knownWindow || (sharedAnchor && first.phase === 'pending')) {
      const matches = await this.browser.find(o.anchor);
      const anchor = matches.length === 1 ? matches[0] : undefined;
      const birth =
        !knownWindow && j.kind === 'window' && sameSession
          ? await this.browser.windowBirth?.(o.anchor)
          : undefined;
      const expectedWindow = knownWindow ? o.windowId : birth?.windowId;
      const expectedTab = knownWindow ? o.anchorId : birth?.tabId;
      if (
        !anchor ||
        anchor.id === undefined ||
        (j.kind === 'window' && expectedWindow === undefined) ||
        (expectedWindow !== undefined && anchor.windowId !== expectedWindow) ||
        (expectedTab !== undefined && anchor.id !== expectedTab)
      ) {
        await this.recovery(
          s,
          j,
          'Snoozer could not tell which tab or window belongs to this wake. Check your open tabs before continuing.',
        );
        return;
      }
      if (!sameSession) {
        for (const p of o.progress.filter((p) => p.phase === 'created')) {
          const markers = await this.browser.find(
            sharedAnchor && p === first ? o.anchor : p.marker,
          );
          if (markers.length !== 1 || markers[0].windowId !== anchor.windowId) {
            await this.recovery(
              s,
              j,
              'A tab prepared before Chrome restarted could not be found. Check your open tabs before continuing.',
            );
            return;
          }
          p.tabId = markers[0].id;
        }
      }
      o.windowId = anchor.windowId;
      o.anchorId = anchor.id;
      if (sharedAnchor && first.phase === 'pending') {
        first.tabId = anchor.id;
        first.phase = 'created';
      }
      o.session = await this.browser.session();
      o.phase = 'restoring';
      await this.save(s);
    }
    for (const p of o.progress) {
      if (p.phase === 'pending') {
        p.phase = 'creating';
        await this.save(s);
        let tabId;
        try {
          tabId = await this.browser.createTab(o.windowId!, p.marker);
        } catch (e) {
          await this.recovery(s, j, 'A tab could not be created: ' + errorText(e));
          return;
        }
        p.tabId = tabId;
        p.phase = 'created';
        await this.save(s);
      } else if (p.phase === 'creating') {
        const matches = await this.browser.find(p.marker);
        if (matches.length !== 1 || matches[0].windowId !== o.windowId) {
          await this.recovery(s, j, 'A tab creation was interrupted and its result is uncertain.');
          return;
        }
        p.tabId = matches[0].id;
        p.phase = 'created';
        await this.save(s);
      }
    }
    // Observe each request as soon as Chrome accepts it. Collect the results after
    // all members have been dispatched, so one site's latency cannot hold up its siblings.
    const observe = (p: Progress, marker: string, destination: string, justRequested: boolean) =>
      this.browser
        .confirmNavigation(p.tabId!, o.windowId!, marker, destination, justRequested)
        .then(
          (committed) => ({ p, committed }),
          (error) => ({ p, error: errorText(error) }),
        );
    const awaiting = [];
    let failure: string | undefined;
    for (const [index, p] of o.progress.entries()) {
      if (p.phase === 'done') continue;
      const member = j.members[index];
      const expectedMarker = sharedAnchor && index === 0 ? o.anchor : p.marker;
      if (p.phase === 'loading' && !explicitResume) {
        awaiting.push(observe(p, expectedMarker, member.url, false));
        continue;
      }
      const tab = p.tabId === undefined ? undefined : await this.browser.tab(p.tabId);
      if (!tab || tab.windowId !== o.windowId) {
        await this.recovery(
          s,
          j,
          'A destination tab was closed or moved before restoration finished.',
        );
        return;
      }
      const alreadyRequested =
        (p.phase === 'navigating' || p.phase === 'loading') &&
        sameSession &&
        (matchesDestination(tab.url, member.url) || matchesDestination(tab.pendingUrl, member.url));
      if (!alreadyRequested && (tab.pendingUrl || tab.url) !== expectedMarker) {
        await this.recovery(
          s,
          j,
          'A destination tab changed before restoration finished. It was left untouched.',
        );
        return;
      }
      if (!alreadyRequested) {
        p.phase = 'navigating';
        await this.save(s);
      }
      let dispatched: void | false = undefined;
      try {
        if (!alreadyRequested)
          dispatched = await this.browser.navigate(p.tabId!, member, expectedMarker, o.windowId!);
      } catch (e) {
        await this.recovery(s, j, 'Could not open a saved page: ' + errorText(e));
        return;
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
      awaiting.push(observe(p, expectedMarker, member.url, !alreadyRequested));
      p.phase = 'loading';
      await this.save(s);
    }
    let changed = false;
    for (const result of await Promise.all(awaiting)) {
      if ('error' in result) failure ??= result.error;
      else if (result.committed) {
        result.p.phase = 'done';
        changed = true;
      }
    }
    if (failure !== undefined) {
      await this.recovery(s, j, 'Could not open a saved page: ' + failure);
      return;
    }
    const pending = o.progress.some((p) => p.phase !== 'done');
    if (!pending) {
      o.phase = 'finalizing';
      await this.save(s);
    }
    // Apply the window layout when it opens. Late network activity must never
    // reapply a layout once its completion has been saved.
    if (!o.layoutApplied && o.progress.every((p) => p.phase === 'loading' || p.phase === 'done')) {
      try {
        await this.browser.finish(
          j,
          o.progress.map((p) => p.tabId!),
        );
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
    const adjusted =
      consume && reboundDeadline(j, s.settings, resolveTimezone('local'), this.now());
    if (j.recurrence)
      next = consume
        ? nextOccurrence(
            j.recurrence,
            Math.max(this.now(), scheduledAt, adjusted ? adjusted.wakeAt : 0),
            s.settings,
          )
        : j.wakeAt;
    if (j.wakeOnStartup && j.startupRecurring) {
      next = this.now();
    }
    if ((j.recurrence || j.startupRecurring) && next !== null) {
      if (j.recurrence && consume) j.deadlineBasis = deadlineBasis(j.recurrence, next, s.settings);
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
      ['pending', 'created'].includes(o.progress[0].phase)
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
    const tabs = await this.browser.tabs();
    const resolved = new Set<CleanupEntry>();
    const session = await this.browser.session();
    const markerBase = this.browser.marker('');
    const legacyBase = markerBase.replace(/^about:blank#/, '');
    for (const entry of s.cleanup.slice(0, 100)) {
      let identity = typeof entry === 'object' && 'marker' in entry ? entry : undefined;
      // Chrome's tab/window IDs expire across browser sessions. A unique remaining
      // marker can be the user's copy from the old session, so retire this receipt.
      if (identity && identity.session !== session) {
        resolved.add(entry);
        continue;
      }
      if (identity && identity.tabId === undefined && identity.windowId === undefined) {
        const birth = await this.browser.windowBirth?.(identity.marker);
        if (!birth) {
          resolved.add(entry);
          continue;
        }
        identity = { ...identity, ...birth };
      }
      const candidates = new Set<string>();
      if (typeof entry === 'string') candidates.add(entry);
      else if ('marker' in entry) candidates.add(entry.marker);
      else {
        // Earlier member records stored IDs only and used either marker format.
        candidates.add(
          this.browser.marker(restoreMemberToken(markerBase, entry.occurrenceId, entry.memberId)),
        );
        candidates.add(legacyBase + encodeURIComponent(entry.occurrenceId + ':' + entry.memberId));
      }
      const matches = tabs.filter((tab) => {
        const url = tab.pendingUrl || tab.url || '';
        if (!(url.startsWith(markerBase) || url.startsWith(legacyBase)) || !candidates.has(url))
          return false;
        return (
          !identity ||
          ((identity.windowId === undefined || identity.windowId === tab.windowId) &&
            (identity.tabId === undefined || identity.tabId === tab.id))
        );
      });
      // A copied placeholder is user-owned. Without a unique match, abandon
      // cleanup rather than closing copies or guessing on a later watchdog run.
      if (matches.length === 1 && matches[0].id !== undefined) {
        const [tab] = matches;
        try {
          await this.browser.close(tab.id!, tab.windowId, tab.pendingUrl || tab.url!);
        } catch {
          continue;
        }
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
