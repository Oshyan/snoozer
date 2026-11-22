import {
  eligibleUrl,
  defaultSettings,
  defaultPopupShortcuts,
  type CaptureRequest,
  type CleanupEntry,
  type Command,
  type Job,
  type Member,
  type Response,
  type State,
} from './model';
import {
  nextOccurrence,
  presetTime,
  validateRecurrence,
  validateCustomSchedule,
  resolveCustomSchedule,
} from './recurrence';
import { findImportConflicts, parseImport, parseNativeRestore } from './migration';
import { validateJob, validateState } from './validation';
import type { Store } from '../platform/store';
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
  private completed = new Map<string, number>();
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
    return task.then((value) => value).catch((e) => ({ ok: false, error: errorText(e) }));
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
    await this.browser.alarm(
      active.length
        ? Math.min(...active.map((j) => (j.status === 'restoring' ? this.now() + 1000 : j.wakeAt)))
        : undefined,
    );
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
          token: `${b.at}:${b.state.revision}`,
        })),
      };
    }
    if (c.type === 'restore-archive') {
      const state = parseNativeRestore(c.text);
      state.revision++;
      await this.store.save(state, true);
      await this.alarms(state);
      return { ok: true, state };
    }
    if (c.type === 'restore-backup') {
      const state = await this.store.restore(c.index, c.token);
      await this.alarms(state);
      return { ok: true, state };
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
    let data: unknown;
    switch (c.type) {
      case 'state':
        return { ok: true, state: s };
      case 'export':
        return { ok: true, data: { format: 'snoozer', version: 1, state: s } };
      case 'preview-import': {
        const preview = await parseImport(c.text, s.settings.timezone);
        preview.conflicts = s.imports.includes(preview.batchId)
          ? []
          : findImportConflicts(preview.jobs, s.jobs);
        if (s.imports.includes(preview.batchId))
          preview.warnings.push(
            'This exact file has already been imported. Importing it again adds no records.',
          );
        return { ok: true, data: preview };
      }
      case 'import': {
        const preview = await parseImport(c.text, s.settings.timezone);
        if (s.imports.includes(preview.batchId))
          return { ok: true, state: s, data: { duplicate: true } };
        if (!c.allowDuplicates && findImportConflicts(preview.jobs, s.jobs).length)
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
        const previous = s.lastSnooze;
        if (!previous) throw new Error('No previous snooze schedule is available.');
        const wakeAt = previous.customSchedule
          ? resolveCustomSchedule(previous.customSchedule, s.settings, this.now()).wakeAt
          : previous.wakeOnStartup
            ? this.now() + 60000
            : previous.recurrence
              ? nextOccurrence(previous.recurrence, this.now(), s.settings)
              : previous.preset
                ? presetTime(previous.preset, s.settings, this.now())
                : this.now() + previous.delayMs;
        if (wakeAt === null)
          throw new Error('The previous recurrence has ended. Choose a new schedule.');
        data = await this.capture(s, {
          scope: c.scope,
          bundle: c.scope === 'selected' && c.bundle === true,
          windowId: c.windowId,
          tabId: c.tabId,
          requestId: c.requestId,
          wakeAt,
          ...(previous.customSchedule ? { customSchedule: previous.customSchedule } : {}),
          ...(previous.recurrence ? { recurrence: previous.recurrence } : {}),
          ...(previous.preset ? { preset: previous.preset } : {}),
          wakeOnStartup: previous.wakeOnStartup,
          startupRecurring: previous.startupRecurring,
        });
        break;
      }
      case 'capture':
        data = await this.capture(s, c.request);
        break;
      case 'wake':
        if (
          c.requestId !== undefined &&
          (typeof c.requestId !== 'string' || !c.requestId || c.requestId.length > 100)
        )
          throw new Error('Invalid wake request identity');
        for (const job of this.select(s, c.ids)) {
          const requestKey = c.requestId
            ? `wake:${c.requestId}:${await digest(job.id)}`
            : undefined;
          if (requestKey && Object.hasOwn(s.requests, requestKey)) continue;
          if ((this.completed.get(job.id) ?? 0) > receivedAtCompletion) continue;
          if (job.status === 'capturing' || job.status === 'recovery' || job.status === 'restoring')
            throw new Error('Resolve the unfinished operation in Recovery first.');
          // Persist the claim in the same commit as occurrence intent.
          if (requestKey) s.requests[requestKey] = [job.id];
          await this.beginWake(
            s,
            job,
            (c.consume ?? false) || (job.status === 'scheduled' && job.wakeAt <= this.now()),
          );
        }
        break;
      case 'reconcile': {
        await this.cleanup(s);
        const session = await this.browser.session();
        const pending = [...s.jobs]
          .filter(
            (j) =>
              j.status === 'capturing' ||
              j.status === 'restoring' ||
              (j.status === 'scheduled' &&
                (j.wakeOnStartup ? j.startupSession !== session : j.wakeAt <= this.now())),
          )
          .slice(0, 20);
        for (const job of pending) {
          if (job.status === 'capturing') await this.finishCapture(s, job);
          else if (job.status === 'restoring') await this.resume(s, job);
          else await this.beginWake(s, job, true);
        }
        break;
      }
      case 'pause':
      case 'activate': {
        for (const j of this.select(s, c.ids)) {
          this.mutable(j);
          j.status = c.type === 'pause' && c.paused ? 'paused' : 'scheduled';
          if (j.wakeOnStartup) j.startupSession = await this.browser.session();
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
        for (const j of jobs) {
          s.trash.push({ job: structuredClone(j), expiresAt: this.now() + 7 * 86400000 });
          s.history.unshift({
            id: id(),
            at: this.now(),
            action: 'deleted',
            job: structuredClone(j),
          });
        }
        s.jobs = s.jobs.filter((j) => !c.ids.includes(j.id));
        this.prune(s);
        await this.save(s);
        break;
      }
      case 'undo': {
        for (const jobId of c.ids) {
          const entry = s.trash.find((t) => t.job.id === jobId);
          if (!entry || entry.expiresAt < this.now()) continue;
          if (s.jobs.some((j) => j.id === jobId)) throw new Error('This job already exists.');
          const restored = structuredClone(entry.job);
          restored.status = 'paused';
          s.jobs.push(restored);
          s.trash = s.trash.filter((t) => t !== entry);
        }
        await this.save(s);
        break;
      }
      case 'edit': {
        const j = s.jobs.find((j) => j.id === c.id);
        if (!j) throw new Error('Snooze not found');
        this.mutable(j);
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
        Object.assign(j, c.patch, { revision: j.revision + 1, updatedAt: this.now() });
        if (!j.recurrence) delete j.recurrence;
        if (j.wakeOnStartup) j.startupSession = await this.browser.session();
        validateJob(j);
        await this.save(s);
        break;
      }
      case 'resnooze': {
        const entry = s.history.find((h) => h.id === c.id);
        if (!entry) throw new Error('History entry not found');
        const job = structuredClone(entry.job);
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
        Object.assign(s.settings, c.patch);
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
              (s.cleanup ??= []).push({ occurrenceId: j.occurrence.id, memberId: member.memberId });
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
          if (interrupted) (s.cleanup ??= []).push(interrupted.anchor);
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
            await this.resume(s, j);
          } else throw new Error('No operation to resume');
        } else throw new Error('Unknown recovery action');
        break;
      }
      default:
        throw new Error('Unknown command');
    }
    // Alarm repair is independent of committed jobs. A failed alarm is retried on activation/watchdog.
    try {
      await this.alarms(s);
    } catch (e) {
      return {
        ok: true,
        state: s,
        data: { warning: 'Saved, but Chrome could not schedule the alarm: ' + errorText(e) },
      };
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
    return { ok: true, state: s, ...(data ? { data } : {}) };
  }
  private select(s: State, ids: string[]) {
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some((x) => typeof x !== 'string'))
      throw new Error('Invalid selection');
    return s.jobs.filter((j) => ids.includes(j.id));
  }
  private mutable(j: Job) {
    if (['capturing', 'restoring', 'recovery'].includes(j.status))
      throw new Error('Resolve this unfinished operation before editing or deleting it.');
  }
  private prune(s: State) {
    s.history = s.history.slice(0, s.settings.historyLimit);
    s.trash = s.trash.filter((t) => t.expiresAt > this.now()).slice(-300);
    const keys = Object.keys(s.requests);
    for (const k of keys.slice(0, Math.max(0, keys.length - 1000))) delete s.requests[k];
  }
  private async capture(s: State, r: CaptureRequest) {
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
    if (r.recurrence) validateRecurrence(r.recurrence);
    const window = await this.browser.window(r.windowId);
    if (window.incognito || window.type !== 'normal')
      throw new Error('Only normal, non-private browser windows can be snoozed.');
    let tabs = (await this.browser.tabs(r.windowId)).sort((a, b) => a.index - b.index);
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
          sources: source.map((t) => ({ id: t.id!, url: t.url!, closed: false })),
        },
        ...(r.recurrence ? { recurrence: r.recurrence } : {}),
        ...(r.wakeOnStartup
          ? {
              wakeOnStartup: true,
              startupRecurring: r.startupRecurring ?? false,
              startupSession: session,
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
    s.lastSnooze = {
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
        (tab.url !== source.url ||
          (tab.pendingUrl && tab.pendingUrl !== source.url) ||
          tab.incognito)
      ) {
        await this.recovery(s, j, 'A source tab changed while snoozing. It was left open.');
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
          await this.browser.close(source.id);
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
    const occurrenceId = id();
    const returnStatus = j.status === 'paused' ? 'paused' : 'scheduled';
    j.status = 'restoring';
    j.occurrence = {
      id: occurrenceId,
      scheduledAt: j.wakeAt,
      consume,
      returnStatus,
      session: await this.browser.session(),
      phase: 'opening',
      anchor: this.browser.marker(occurrenceId + ':anchor'),
      progress: j.members.map((m) => ({
        memberId: m.id,
        phase: 'pending',
        marker: this.browser.marker(occurrenceId + ':' + m.id),
      })),
    };
    await this.save(s);
    let anchor;
    try {
      anchor = await this.browser.createAnchor(j.kind, j.occurrence.anchor, j.bounds);
    } catch (e) {
      await this.recovery(s, j, 'Destination creation was not acknowledged: ' + errorText(e));
      return;
    }
    j.occurrence.windowId = anchor.windowId;
    j.occurrence.anchorId = anchor.tabId;
    j.occurrence.phase = 'restoring';
    await this.save(s);
    await this.resume(s, j);
  }
  private async resume(s: State, j: Job) {
    const o = j.occurrence;
    if (!o) return;
    const sameSession = o.session === (await this.browser.session());
    const anchors = await this.browser.find(o.anchor);
    if (anchors.length !== 1) {
      await this.recovery(
        s,
        j,
        'The destination cannot be identified unambiguously. Review the open tabs before choosing a recovery action.',
      );
      return;
    }
    o.windowId = anchors[0].windowId;
    o.anchorId = anchors[0].id;
    if (!sameSession && o.progress.some((p) => p.phase === 'done' || p.phase === 'navigating')) {
      await this.recovery(
        s,
        j,
        'The browser restarted after some tabs opened. Review them before completing or retrying this occurrence.',
      );
      return;
    }
    if (!sameSession) {
      for (const p of o.progress) {
        if (p.phase === 'created') {
          const matches = await this.browser.find(p.marker);
          if (matches.length !== 1 || matches[0].windowId !== o.windowId) {
            await this.recovery(
              s,
              j,
              'A saved placeholder could not be found after browser restart. Review the occurrence before retrying.',
            );
            return;
          }
          p.tabId = matches[0].id;
        }
      }
    }
    o.session = await this.browser.session();
    o.phase = 'restoring';
    await this.save(s);
    for (let index = 0; index < o.progress.length; index++) {
      const p = o.progress[index],
        member = j.members[index];
      if (p.phase === 'done') continue;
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
      let tab = p.tabId === undefined ? undefined : await this.browser.tab(p.tabId);
      if (!tab || tab.windowId !== o.windowId) {
        await this.recovery(
          s,
          j,
          'A destination tab was closed or moved before restoration finished.',
        );
        return;
      }
      if (
        p.phase === 'navigating' &&
        sameSession &&
        (tab.url === member.url || tab.pendingUrl === member.url)
      ) {
        p.phase = 'done';
        await this.save(s);
        continue;
      }
      if (tab.url !== p.marker && tab.pendingUrl !== p.marker) {
        await this.recovery(
          s,
          j,
          'A destination tab changed before restoration finished. It was left untouched.',
        );
        return;
      }
      p.phase = 'navigating';
      await this.save(s);
      try {
        await this.browser.navigate(p.tabId!, member);
      } catch (e) {
        await this.recovery(s, j, 'Could not open a saved page: ' + errorText(e));
        return;
      }
      p.phase = 'done';
      await this.save(s);
    }
    o.phase = 'finalizing';
    await this.save(s);
    try {
      await this.browser.finish(
        j,
        o.progress.map((p) => p.tabId!),
      );
    } catch (e) {
      j.error = 'Pages opened, but some window details could not be restored: ' + errorText(e);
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
    let next: number | null = null;
    if (j.recurrence)
      next = o.consume
        ? nextOccurrence(j.recurrence, Math.max(this.now(), o.scheduledAt), s.settings)
        : j.wakeAt;
    if (j.wakeOnStartup && j.startupRecurring) {
      next = this.now();
      j.startupSession = await this.browser.session();
    }
    if ((j.recurrence || j.startupRecurring) && next !== null) {
      j.wakeAt = next;
      j.status = o.returnStatus ?? 'scheduled';
      j.updatedAt = this.now();
      j.revision++;
      delete j.occurrence;
      delete j.error;
    } else s.jobs = s.jobs.filter((x) => x.id !== j.id);
    (s.cleanup ??= []).push(o.anchor);
    this.prune(s);
    await this.save(s);
    this.completed.set(j.id, ++this.completionSerial);
    this.notices.push(saved.members.length);
    await this.cleanup(s);
  }
  private async cleanup(s: State) {
    if (!s.cleanup?.length) return;
    const tabs = await this.browser.tabs();
    const resolved = new Set<CleanupEntry>();
    const markerBase = this.browser.marker('');
    for (const entry of s.cleanup.slice(0, 100)) {
      const marker =
        typeof entry === 'string'
          ? entry
          : this.browser.marker(entry.occurrenceId + ':' + entry.memberId);
      const matches = marker.startsWith(markerBase)
        ? tabs.filter((tab) => (tab.pendingUrl || tab.url) === marker)
        : [];
      let success = true;
      for (const tab of matches) {
        if (tab.id !== undefined)
          try {
            await this.browser.close(tab.id);
          } catch {
            success = false;
          }
      }
      if (success) resolved.add(entry);
    }
    if (resolved.size) {
      s.cleanup = s.cleanup.filter((marker) => !resolved.has(marker));
      await this.save(s);
    }
  }
}
