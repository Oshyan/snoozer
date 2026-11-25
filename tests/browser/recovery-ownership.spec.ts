import { test, expect } from './harness';

test('an interrupted capture explains which source tabs closed and how to pause safely', async ({
  app,
}) => {
  const url = 'https://example.com/source-stays-open';
  const source = await app.createWindow([
    'https://example.com/closed',
    url,
    'https://example.com/unattempted',
  ]);
  const w = await app.worker();
  await w.evaluate(() => {
    const remove = chrome.tabs.remove.bind(chrome.tabs);
    let n = 0;
    chrome.tabs.remove = (async (tab: number) => {
      if (++n === 1) return remove(tab);
      chrome.tabs.remove = remove;
      throw new Error('Synthetic rejection before closing the source');
    }) as typeof chrome.tabs.remove;
  });
  await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: source.id!,
      requestId: 'example-capture',
      wakeAt: Date.now() + 3600_000,
    },
  });
  const id = (await app.state()).jobs[0].id;
  await app.page.goto(`chrome-extension://${app.id}/dashboard.html#recovery`);
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await expect(app.page.locator('form ol.members strong')).toHaveText([
    'Original tab closed',
    'May still be open',
    'Snoozer hasn’t tried to close it',
  ]);
  await app.page.getByRole('button', { name: 'Finish snoozing these tabs' }).click();
  const confirm = app.page.getByRole('dialog', { name: 'Close remaining tabs?' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  expect((await app.tabs()).filter((tab) => tab.url === url)).toHaveLength(1);
  await expect(app.page.getByText('This snooze will stay paused', { exact: false })).toBeVisible();
  await app.page.getByRole('button', { name: 'Leave my tabs open and pause', exact: true }).click();
  await expect.poll(async () => (await app.state()).jobs[0].status).toBe('paused');
  const after = await app.state();
  expect(after.history).toEqual([]);
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(1);
  expect(after.jobs[0].id).toBe(id);
});

test('a missing delivered anchor does not strand an independently verifiable navigating sibling', async ({
  app,
}) => {
  const urls = ['https://example.com/already-delivered', 'https://example.com/still-preparing'];
  const job = await app.captureWindow(urls, true);
  const w = await app.worker();
  await w.evaluate(() => {
    // Keep a local marker preparing while the first destination commits.
    const get = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = (async (id: number) => {
      const t = await get(id);
      if (t.url?.startsWith('about:blank#') && !decodeURIComponent(t.url).endsWith(':anchor'))
        return { ...t, status: 'loading' };
      return t;
    }) as typeof chrome.tabs.get;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const req = put.call(this, value, key);
      if (key !== 'current') return req;
      const o = value.jobs[0]?.occurrence;
      if (o?.progress[0]?.phase === 'done' && o.progress[1]?.phase === 'navigating') {
        IDBObjectStore.prototype.put = put;
        this.transaction.oncomplete = () => Object.assign(globalThis, { held: true });
      }
      return req;
    };
  });
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  const first = (await app.tabs()).find((t) => t.url === urls[0])!;
  const pending = app.raw({ type: 'reconcile' }).catch(() => null);
  await expect.poll(() => w.evaluate(() => 'held' in globalThis)).toBe(true);
  await app.page.evaluate((id) => chrome.tabs.remove(id), first.id!);
  await app.stopWorker();
  await pending;
  await app.command({ type: 'reconcile' });
  await app.waitForUrls([urls[1]]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  const after = await app.state();
  expect(after.jobs[0].status).toBe('scheduled');
  expect(after.history).toHaveLength(1);
  expect((await app.tabs()).filter((t) => urls.includes(t.url!)).map((t) => t.url)).toEqual([
    urls[1],
  ]);
});

test('a whole-window wake leaves an unrelated window alone after the placeholder moves into it', async ({
  app,
}) => {
  const urls = ['https://example.com/a', 'https://example.com/b'];
  const job = await app.captureWindow(urls, true);
  const unrelated = await app.createWindow(['https://example.com/unrelated']);
  const w = await app.worker();
  await w.evaluate(() => {
    const create = chrome.windows.create.bind(chrome.windows);
    chrome.windows.create = (async (info: chrome.windows.CreateData) => {
      await create(info);
      return new Promise(() => {});
    }) as typeof chrome.windows.create;
  });
  const wake = app.raw({ type: 'wake', ids: [job.id], consume: true }).catch(() => null);
  const anchor = async () =>
    (await app.tabs()).find((t) => t.url?.startsWith('about:blank#chrome-extension://'));
  await expect.poll(async () => Boolean(await anchor())).toBe(true);
  const t = (await anchor())!;
  await app.page.evaluate(
    async ({ id, windowId }) => {
      await chrome.tabs.move(id, { windowId, index: -1 });
    },
    { id: t.id!, windowId: unrelated.id! },
  );
  await app.stopWorker();
  await wake;
  await app.command({ type: 'reconcile' });

  const state = await app.state();
  const children = (await app.tabs()).filter((t) => t.windowId === unrelated.id);
  expect(children.map((t) => t.url)).toEqual(['https://example.com/unrelated', t.url]);
  expect(state.history).toHaveLength(0);
  expect(state.jobs[0].status).toBe('recovery');
  await app.command({ type: 'recover', id: job.id, action: 'retry' });
  await app.waitForUrls(urls);
  expect(
    (await app.tabs()).filter((tab) => tab.windowId === unrelated.id).map((tab) => tab.id),
  ).toEqual(children.map((tab) => tab.id));
});

test('a full browser restart after every page opened completes the recurring occurrence once', async ({
  app,
}) => {
  const urls = ['https://example.com/relaunch-one', 'https://example.com/relaunch-two'];
  const job = await app.captureWindow(urls, true);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      const o = key === 'current' && value.jobs[0]?.occurrence;
      if (o?.phase === 'finalizing')
        this.transaction.oncomplete = () =>
          Object.assign(globalThis, { confirmedOccurrence: o.id });
      return request;
    };
  });
  const wake = app.raw({ type: 'wake', ids: [job.id], consume: true }).catch(() => null);
  const occurrence = () =>
    worker.evaluate(
      () =>
        (globalThis as typeof globalThis & { confirmedOccurrence?: string }).confirmedOccurrence,
    );
  await expect.poll(occurrence).toBeTruthy();
  const id = await occurrence();
  await app.waitForUrls(urls);
  await app.restartBrowser();
  await wake;
  await app.command({ type: 'reconcile' });
  const { history, jobs } = await app.state();
  expect(history.map((e) => e.id)).toEqual([id]);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ id: job.id, status: 'scheduled' });
  expect(jobs[0].wakeAt).toBeGreaterThan(job.wakeAt);
  const inventory = (await app.tabs()).filter((t) => urls.includes(t.url!));
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect((await app.state()).history.map((e) => e.id)).toEqual([id]);
  expect((await app.tabs()).filter((t) => urls.includes(t.url!)).map((t) => t.id)).toEqual(
    inventory.map((t) => t.id),
  );
});
