import { type ExtensionHarness, test, expect } from './harness';
import type { Job, State } from '../../src/core/model';

const boundaries = [
  'waiting',
  'before destination',
  'after destination',
  'destination recorded',
  'first tab bound',
  'before member creation',
  'after member creation',
  'member bound',
  'before navigation',
  'between members',
  'after navigation',
  'before finalization',
  'after layout',
  'after finalization',
] as const;
type Boundary = (typeof boundaries)[number];
const duplicate = 'https://example.com/recovery/same';
const urls = [
  duplicate,
  duplicate,
  'https://example.com/recovery/group',
  'https://example.com/recovery/tail',
];

async function inventory(app: ExtensionHarness) {
  return app.page.evaluate(async () => {
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    return windows
      .map((win) => ({
        id: win.id!,
        tabs: win
          .tabs!.sort((a, b) => a.index - b.index)
          .map((tab) => ({
            id: tab.id!,
            url: tab.url,
            index: tab.index,
            pinned: tab.pinned,
            active: tab.active,
            group: tab.groupId,
          })),
      }))
      .sort((a, b) => a.id - b.id);
  });
}

async function capture(app: ExtensionHarness, recurring: boolean): Promise<Job> {
  const source = await app.createWindow(urls);
  await app.page.evaluate(async (windowId) => {
    const tabs = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
    await chrome.tabs.update(tabs[0].id!, { pinned: true });
    await chrome.tabs.update(tabs[3].id!, { active: true });
    const group = await chrome.tabs.group({
      tabIds: [tabs[1].id!, tabs[2].id!],
      createProperties: { windowId },
    });
    await chrome.tabGroups.update(group, {
      title: 'Example group',
      color: 'blue',
      collapsed: true,
    });
  }, source.id!);
  const result = await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: source.id!,
      wakeAt: Date.now() + 3_600_000,
      requestId: crypto.randomUUID(),
      ...(recurring ? { recurrence: { frequency: 'daily', timezone: 'UTC', time: '08:17' } } : {}),
    },
  });
  const [job] = result.state!.jobs;
  expect(job.status).toBe('scheduled');
  expect(job.members.map((m) => m.url)).toEqual(urls);
  expect(job.members.map((m) => m.pinned)).toEqual([true, false, false, false]);
  expect(job.members.map((m) => m.active)).toEqual([false, false, false, true]);
  expect(job.members.slice(1, 3).every((m) => m.group?.collapsed && m.group.color === 'blue')).toBe(
    true,
  );
  return job;
}

// Hold acknowledgement of a real Chrome operation or of a committed IndexedDB
// transaction. A replacement worker has the original packaged implementation.
async function interrupt(app: ExtensionHarness, boundary: Exclude<Boundary, 'waiting'>) {
  const worker = await app.worker();
  await worker.evaluate((boundary) => {
    type Probe = typeof globalThis & { recoveryMatrixReached?: boolean };
    const reached = () => {
      (globalThis as Probe).recoveryMatrixReached = true;
    };
    if (boundary === 'after destination') {
      const api = chrome.windows as unknown as {
        create(options: chrome.windows.CreateData): Promise<chrome.windows.Window>;
      };
      const create = api.create.bind(api);
      api.create = async (options) => {
        const destination = await create(options);
        reached();
        await new Promise<void>(() => {});
        return destination;
      };
    } else if (boundary === 'after member creation') {
      const create = chrome.tabs.create.bind(chrome.tabs);
      chrome.tabs.create = (async (options: chrome.tabs.CreateProperties) => {
        const tab = await create(options);
        reached();
        await new Promise<void>(() => {});
        return tab;
      }) as typeof chrome.tabs.create;
    } else if (boundary === 'after navigation' || boundary === 'after layout') {
      const api = chrome.tabs as unknown as {
        update(id: number, options: chrome.tabs.UpdateProperties): Promise<chrome.tabs.Tab>;
      };
      const update = api.update.bind(api);
      let navigations = 0;
      api.update = async (id, options) => {
        const tab = await update(id, options);
        if (
          (boundary === 'after navigation' && options.url && ++navigations === 2) ||
          (boundary === 'after layout' && options.active)
        ) {
          reached();
          await new Promise<void>(() => {});
        }
        return tab;
      };
    } else {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (key !== 'current') return request;
        const state = value as State;
        const occurrence = state.jobs[0]?.occurrence;
        const first = occurrence?.progress[0]?.phase;
        const second = occurrence?.progress[1]?.phase;
        const stops = {
          'before destination': occurrence?.phase === 'opening',
          'destination recorded': occurrence?.phase === 'restoring' && first === 'pending',
          'first tab bound': first === 'created' && second === 'pending',
          'before member creation': second === 'creating',
          'member bound': second === 'created' && first === 'created',
          'before navigation': first === 'navigating',
          'between members': first === 'loading' && second === 'created',
          'before finalization': occurrence?.phase === 'finalizing',
          'after finalization': state.history.length === 1,
        };
        if (stops[boundary]) this.transaction.oncomplete = reached;
        return request;
      };
    }
  }, boundary);
  return () =>
    expect
      .poll(() =>
        worker.evaluate(
          () =>
            (globalThis as typeof globalThis & { recoveryMatrixReached?: boolean })
              .recoveryMatrixReached,
        ),
      )
      .toBe(true);
}

for (const recurring of [false, true]) {
  for (const boundary of boundaries) {
    test(`${recurring ? 'recurring' : 'one-time'} window interrupted ${boundary}`, async ({
      app,
    }) => {
      // The control includes the same URL as two members. Preserve its identity
      // and placement along with the rest of the unrelated browser state.
      await app.createWindow([duplicate, 'https://example.com/recovery/control']);
      const controls = await inventory(app);
      const controlIds = new Set(controls.map((win) => win.id));
      const job = await capture(app, recurring);
      expect(await inventory(app)).toEqual(controls);

      let interruptedWindow: Awaited<ReturnType<typeof inventory>>[number] | undefined;
      if (boundary === 'waiting') {
        await app.stopWorker();
        await app.command({ type: 'reconcile' });
        expect((await app.state()).jobs).toEqual([job]);
        expect(await inventory(app)).toEqual(controls);
      }
      const waitForBoundary = boundary === 'waiting' ? undefined : await interrupt(app, boundary);
      const due = Date.now() + 750;
      await app.command({ type: 'edit', id: job.id, patch: { wakeAt: due } });
      await expect.poll(() => Date.now()).toBeGreaterThanOrEqual(due);
      const waking = app.raw({ type: 'reconcile' }).catch(() => undefined);
      if (waitForBoundary) {
        await waitForBoundary();
        const during = await inventory(app);
        expect(during.filter((win) => controlIds.has(win.id))).toEqual(controls);
        const extra = during.filter((win) => !controlIds.has(win.id));
        expect(extra).toHaveLength(boundary === 'before destination' ? 0 : 1);
        interruptedWindow = extra[0];
        await app.stopWorker();
      }
      await waking;
      await app.command({ type: 'reconcile' });

      if (boundary === 'before destination' || boundary === 'before member creation') {
        // Durable intent without an anchor is indistinguishable from a lost
        // destination. Retry only after checking there is no partial window.
        const ambiguous = (await app.state()).jobs;
        expect(ambiguous).toHaveLength(1);
        expect(ambiguous[0]).toMatchObject({
          id: job.id,
          status: 'recovery',
          members: job.members,
          occurrence: { scheduledAt: due, consume: true },
        });
        expect(ambiguous[0].error).toBeTruthy();
        expect((await inventory(app)).filter((w) => controlIds.has(w.id))).toEqual(controls);
        interruptedWindow = undefined;
        await app.command({ type: 'recover', id: job.id, action: 'retry' });
      }

      const all = await inventory(app);
      expect(all.filter((win) => controlIds.has(win.id))).toEqual(controls);
      const restored = all.filter((win) => !controlIds.has(win.id));
      expect(restored).toHaveLength(1);
      const [destination] = restored;
      const tabs = destination.tabs;
      expect(tabs.map((t) => t.url)).toEqual(urls);
      expect(tabs.map((t) => t.active)).toEqual([false, false, false, true]);
      expect(tabs.map((t) => t.pinned)).toEqual([true, false, false, false]);
      expect(tabs[0].group).toBe(-1);
      expect(tabs[1].group).toBeGreaterThanOrEqual(0);
      expect(tabs[2].group).toBe(tabs[1].group);
      expect(tabs[3].group).toBe(-1);
      expect(
        await app.page.evaluate((id) => chrome.tabGroups.get(id), tabs[1].group),
      ).toMatchObject({ title: 'Example group', color: 'blue', collapsed: true });
      if (interruptedWindow) {
        expect(destination.id).toBe(interruptedWindow.id);
        const navigated = interruptedWindow.tabs.filter((t) => urls.includes(t.url!));
        expect(tabs.slice(0, navigated.length).map((t) => t.id)).toEqual(
          navigated.map((t) => t.id),
        );
      }

      const completed = await app.state();
      expect(completed.cleanup ?? []).toEqual([]);
      expect(completed.history).toHaveLength(1);
      const [entry] = completed.history;
      expect(entry).toMatchObject({
        action: 'woke',
        job: { id: job.id, wakeAt: due, members: job.members },
      });
      expect(completed.jobs).toHaveLength(recurring ? 1 : 0);
      if (recurring) {
        const next = new Date(entry.at);
        next.setUTCHours(8, 17, 0, 0);
        if (next.getTime() <= entry.at) next.setUTCDate(next.getUTCDate() + 1);
        expect(completed.jobs[0]).toMatchObject({
          id: job.id,
          status: 'scheduled',
          wakeAt: next.getTime(),
          recurrence: job.recurrence,
        });
        expect(completed.jobs[0].occurrence).toBeUndefined();
      }
      await app.stopWorker();
      await Promise.all([app.command({ type: 'reconcile' }), app.command({ type: 'reconcile' })]);
      expect(await inventory(app)).toEqual(all);
      const replayed = await app.state();
      expect(replayed.jobs).toEqual(completed.jobs);
      expect(replayed.history).toEqual(completed.history);
      expect(replayed.cleanup ?? []).toEqual([]);
    });
  }
}
