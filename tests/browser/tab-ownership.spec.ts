import { expect, test, type ExtensionHarness } from './harness';
import type { State } from '../../src/core/model';

type Probe = typeof globalThis & {
  heldTab?: number;
  resumeCommit?: () => void;
};

async function holdCommit(app: ExtensionHarness, phase: 'capture' | 'navigate') {
  const worker = await app.worker();
  await worker.evaluate((phase) => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = original.call(this, value, key);
      if (key !== 'current') return request;
      const [job] = (value as State).jobs;
      const progress = job?.occurrence?.progress[0];
      const tabId =
        phase === 'capture'
          ? job?.capture?.sources[1]?.id
          : progress?.phase === 'navigating'
            ? progress.tabId
            : undefined;
      if (tabId !== undefined) {
        IDBObjectStore.prototype.put = original;
        const transaction = this.transaction;
        const complete = transaction.oncomplete!;
        transaction.oncomplete = (event) =>
          Object.assign(globalThis, {
            heldTab: tabId,
            resumeCommit: () => complete.call(transaction, event),
          });
      }
      return request;
    };
  }, phase);
  return {
    async moveInto(windowId: number) {
      const held = () => worker.evaluate(() => (globalThis as Probe).heldTab);
      await expect.poll(held).toBeDefined();
      const tabId = (await held())!;
      await app.page.evaluate(
        async ({ tabId, windowId }) => {
          await chrome.tabs.move(tabId, { windowId, index: -1 });
        },
        { tabId, windowId },
      );
      return tabId;
    },
    resume: () => worker.evaluate(() => (globalThis as Probe).resumeCommit!()),
  };
}

test('capture after worker restart preserves a source moved to another window', async ({ app }) => {
  const urls = ['https://example.com/a', 'https://example.com/b'];
  const original = await app.createWindow(urls);
  const other = await app.createWindow(['https://example.com/other']);
  const journal = await holdCommit(app, 'capture');
  const capture = app
    .raw({
      type: 'capture',
      request: {
        scope: 'window',
        windowId: original.id!,
        wakeAt: Date.now() + 86400000,
        requestId: 'capture',
      },
    })
    .catch(() => {});
  const moved = await journal.moveInto(other.id!);
  await app.stopWorker();
  await capture;
  await app.command({ type: 'reconcile' });
  const [job] = (await app.state()).jobs;
  expect(job.status).toBe('recovery');
  expect(job.members.map((m) => m.url)).toEqual(urls);
  expect((await app.tabs()).find((tab) => tab.id === moved)).toMatchObject({
    url: urls[1],
    windowId: other.id,
  });
});

test('cleanup from a previous session leaves a surviving copy of a placeholder open', async ({
  app,
}) => {
  const marker = `about:blank#chrome-extension://${app.id}/marker.html#example%3aanchor`;
  const win = await app.createWindow([marker, marker]);
  const [original, copy] = (await app.tabs()).filter((tab) => tab.windowId === win.id);
  await app.page.evaluate(
    async ({ marker, original }) => {
      await chrome.tabs.remove(original.id!);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('snoozer', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction('records', 'readwrite');
        const records = tx.objectStore('records');
        const current = records.get('current');
        current.onsuccess = () =>
          records.put(
            {
              ...current.result,
              cleanup: [
                {
                  marker,
                  session: 'previous-example-session',
                  tabId: original.id,
                  windowId: original.windowId,
                },
              ],
            },
            'current',
          );
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    },
    { marker, original },
  );
  await app.command({ type: 'reconcile' });
  expect((await app.state()).cleanup ?? []).toEqual([]);
  expect((await app.tabs()).find((tab) => tab.id === copy.id)).toMatchObject({
    url: marker,
    windowId: win.id,
  });
});

test('a marker moved after the navigation intent stays blank and unpinned', async ({ app }) => {
  const [source, keep] = ['https://example.com/wake', 'https://example.com/keep'];
  const job = await app.captureWindow([source]);
  await app.command({
    type: 'edit',
    id: job.id,
    patch: {
      members: job.members.map((m) => ({ ...m, pinned: true })),
    },
  });
  const other = await app.createWindow([keep]);
  const journal = await holdCommit(app, 'navigate');
  const wake = app.command({ type: 'wake', ids: [job.id] });
  const moved = await journal.moveInto(other.id!);
  await journal.resume();
  await wake;
  expect((await app.state()).jobs[0].status).toBe('recovery');
  const tabs = await app.tabs();
  expect(tabs.find((t) => t.id === moved)).toMatchObject({
    windowId: other.id,
    url: expect.stringMatching(/^about:blank#/),
    pinned: false,
  });
  expect(tabs.some((tab) => tab.url === source || tab.pendingUrl === source)).toBe(false);
});

test('a delayed first pinned member lets siblings open and restores saved pin order across worker restart', async ({
  app,
}) => {
  const urls = [
    'https://example.com/preparing',
    'https://example.com/sibling',
    'https://example.com/unpinned',
  ];
  const job = await app.captureWindow(urls, true);
  await app.command({
    type: 'edit',
    id: job.id,
    patch: { members: job.members.map((member, i) => ({ ...member, pinned: i < 2 })) },
  });
  // Hold Chrome's readiness report for the first newly staged member only.
  // The actual tab creation, navigation, worker restart and history are real.
  await (
    await app.worker()
  ).evaluate(() => {
    const get = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = (async (id: number) => {
      const tab = await get(id);
      if (tab.url?.startsWith('about:blank#') && decodeURIComponent(tab.url).endsWith(':anchor'))
        return { ...tab, status: 'loading' };
      return tab;
    }) as typeof chrome.tabs.get;
  });
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  await app.waitForUrls(urls.slice(1));
  const before = await app.state();
  expect(before.jobs[0]).toMatchObject({
    status: 'restoring',
    occurrence: {
      progress: [
        { phase: 'created', preparingSince: expect.any(Number) },
        { phase: 'done' },
        { phase: 'done' },
      ],
    },
  });
  expect(before.history).toEqual([]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  await app.waitForUrls(urls);
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  await app.command({ type: 'reconcile' });
  const after = await app.state();
  expect(after.jobs[0]).toMatchObject({ id: job.id, status: 'scheduled' });
  expect(after.jobs[0].wakeAt).toBeGreaterThan(job.wakeAt);
  expect(after.history.map((h) => h.id)).toEqual([before.jobs[0].occurrence!.id]);
  const pages = (await app.tabs()).filter((t) => urls.includes(t.url ?? ''));
  expect(pages.sort((a, b) => a.index - b.index).map((t) => [t.url, t.pinned])).toEqual(
    urls.map((url, i) => [url, i < 2]),
  );
  expect(new Set(pages.map((t) => t.windowId)).size).toBe(1);
});

test('closing a delivered first tab leaves an independently tracked preparing sibling recoverable', async ({
  app,
}) => {
  const urls = ['https://example.com/delivered-first', 'https://example.com/preparing-second'];
  const job = await app.captureWindow(urls, true);
  await (
    await app.worker()
  ).evaluate(() => {
    const get = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = (async (id: number) => {
      const tab = await get(id);
      if (tab.url?.startsWith('about:blank#') && !decodeURIComponent(tab.url).endsWith(':anchor'))
        return { ...tab, status: 'loading' };
      return tab;
    }) as typeof chrome.tabs.get;
  });
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  const occurrence = (await app.state()).jobs[0].occurrence!;
  expect(occurrence.progress).toMatchObject([
    { phase: 'done' },
    { phase: 'created', preparingSince: expect.any(Number) },
  ]);
  await app.page.evaluate((id) => chrome.tabs.remove(id), occurrence.progress[0].tabId!);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  await expect
    .poll(async () => (await app.state()).history.map((h) => h.id))
    .toEqual([occurrence.id]);
  const tabs = await app.tabs();
  expect(tabs.some((tab) => tab.url === urls[0])).toBe(false);
  expect(tabs.filter((tab) => tab.url === urls[1])).toMatchObject([
    { id: occurrence.progress[1].tabId, windowId: occurrence.windowId },
  ]);
  expect((await app.state()).jobs[0].status).toBe('scheduled');
});
