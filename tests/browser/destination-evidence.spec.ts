import { expect, test, type ExtensionHarness } from './harness';

// Chrome still creates the real tab. Only the create reply is lost when this worker stops.
async function loseTabCreateReply(app: ExtensionHarness) {
  const worker = await app.worker();
  await worker.evaluate(() => {
    const create = chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create = (async (options: chrome.tabs.CreateProperties) => {
      await create(options);
      return new Promise(() => {});
    }) as typeof chrome.tabs.create;
  });
}

async function markers(app: ExtensionHarness) {
  return (await app.tabs()).filter((t) =>
    t.url?.startsWith('about:blank#' + 'chrome-extension://' + app.id + '/marker.html#'),
  );
}

for (const recovery of ['reconcile', 'fresh retry'] as const) {
  test('a surviving member copy keeps its identity through ' + recovery, async ({ app }) => {
    const urls = ['https://example.com/first', 'https://example.com/second'];
    const job = await app.captureWindow(urls, true);
    await loseTabCreateReply(app);
    const wake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
    await expect.poll(async () => (await markers(app)).length).toBe(2);
    const original = (await markers(app)).find(
      (t) => !decodeURIComponent(t.url!).endsWith(':anchor'),
    )!;
    const copy = await app.page.evaluate(
      async (id) => (await chrome.tabs.duplicate(id))!.id!,
      original.id!,
    );
    await expect.poll(async () => (await markers(app)).length).toBe(3);
    if (recovery === 'reconcile')
      await app.page.evaluate((id) => chrome.tabs.remove(id), original.id!);
    await app.stopWorker();
    await wake;
    await app.command({ type: 'reconcile' });
    expect((await app.state()).jobs[0].status).toBe('recovery');
    if (recovery === 'fresh retry') {
      await app.page.evaluate((id) => chrome.tabs.remove(id), original.id!);
      await app.command({ type: 'recover', id: job.id, action: 'retry' });
      await app.waitForUrls(urls);
      expect((await app.state()).history).toHaveLength(1);
    } else expect((await app.state()).history).toHaveLength(0);
    expect((await app.tabs()).find((tab) => tab.id === copy)).toMatchObject({
      windowId: original.windowId,
      url: original.url,
    });
  });
}

for (const disposition of ['original', 'moved copy', 'unproved original'] as const) {
  test('single-tab creation recovery with ' + disposition, async ({ app }) => {
    const url = 'https://example.com/standalone';
    const response = await app.command({
      type: 'schedule-link',
      url,
      wakeAt: Date.now() + 86400000,
      requestId: 'example-single',
    });
    const job = response.state!.jobs[0];
    await loseTabCreateReply(app);
    const wake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
    await expect.poll(async () => (await markers(app)).length).toBe(1);
    const [original] = await markers(app);
    let survivor = original.id!;
    if (disposition === 'moved copy') {
      const other = await app.createWindow(['https://example.com/unrelated']);
      expect(other.id).not.toBe(original.windowId);
      survivor = await app.page.evaluate(
        async ({ id, windowId }) => {
          const copy = (await chrome.tabs.duplicate(id))!;
          await chrome.tabs.move(copy.id!, { windowId, index: -1 });
          await chrome.tabs.remove(id);
          return copy.id!;
        },
        { id: original.id!, windowId: other.id! },
      );
    } else if (disposition === 'unproved original') {
      // Model Chrome withholding the independent creation receipt as well as the API reply.
      await app.page.evaluate(
        async (marker) => chrome.storage.session.remove('birth:' + marker),
        original.url!,
      );
    }
    await app.stopWorker();
    await wake;
    await app.command({ type: 'reconcile' });
    const state = await app.state();
    const tab = (await app.tabs()).find((t) => t.id === survivor);
    if (disposition === 'original') {
      expect(state.history).toHaveLength(1);
      expect(tab?.url).toBe(url);
    } else {
      expect(state.jobs[0].status).toBe('recovery');
      expect(state.history).toHaveLength(0);
      expect(tab?.url).toBe(original.url);
    }
  });
}

test('a later navigation rejection preserves every confirmed sibling', async ({ app }) => {
  const urls = ['https://example.com/delivered', 'https://example.com/retry'];
  const job = await app.captureWindow(urls, true);
  const worker = await app.worker();
  await worker.evaluate((urls) => {
    const update = chrome.tabs.update.bind(chrome.tabs);
    chrome.tabs.update = (async (id: number, props: chrome.tabs.UpdateProperties) => {
      if (props.url !== urls[1]) return update(id, props);
      chrome.tabs.update = update;
      const first = await chrome.tabs.query({ url: urls[0], status: 'complete' });
      if (!first.length)
        await new Promise<void>((resolve) => {
          const listener = (
            _id: number,
            _change: chrome.tabs.OnUpdatedInfo,
            tab: chrome.tabs.Tab,
          ) => {
            if (tab.url === urls[0] && tab.status === 'complete') {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          // Subscribe before this snapshot so completion between the two snapshots is included.
          void chrome.tabs.query({ url: urls[0], status: 'complete' }).then((tabs) => {
            if (tabs.length) {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          });
        });
      throw new Error('Synthetic rejection before the second navigation');
    }) as typeof chrome.tabs.update;
  }, urls);
  await app.command({ type: 'wake', ids: [job.id] });
  const interrupted = (await app.state()).jobs[0];
  expect(interrupted.status).toBe('recovery');
  expect(interrupted.occurrence?.progress.map((p) => p.phase)).toEqual(['done', 'navigating']);
  await app.page.evaluate(
    (id) => chrome.tabs.remove(id),
    interrupted.occurrence!.progress[0].tabId!,
  );
  await app.command({ type: 'recover', id: job.id, action: 'resume' });
  await app.waitForUrls([urls[1]]);
  const after = await app.state();
  expect(after.history.map((entry) => entry.id)).toEqual([interrupted.occurrence!.id]);
  expect(after.jobs[0].status).toBe('scheduled');
  expect((await app.tabs()).some((tab) => tab.url === urls[0])).toBe(false);
});

test('a lost post-navigation checkpoint can be confirmed after an earlier marker changes', async ({
  app,
}) => {
  const urls = ['https://example.com/preparing', 'https://example.com/already-delivered'];
  const job = await app.captureWindow(urls, true);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const get = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = (async (id: number) => {
      const tab = await get(id);
      if (tab.url?.startsWith('about:blank#') && decodeURIComponent(tab.url).endsWith(':anchor'))
        return { ...tab, status: 'loading' };
      return tab;
    }) as typeof chrome.tabs.get;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      if (key === 'current' && value.jobs[0]?.occurrence?.progress[1].phase === 'loading') {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
      }
      return request;
    };
  });
  expect((await app.raw({ type: 'wake', ids: [job.id] })).ok).toBe(false);
  await app.waitForUrls([urls[1]]);
  const attempt = (await app.state()).jobs[0].occurrence!;
  expect(attempt.progress.map((p) => p.phase)).toEqual(['created', 'navigating']);
  const changed = 'https://example.com/user-changed';
  await app.page.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), {
    id: attempt.progress[0].tabId!,
    url: changed,
  });
  await app.waitForUrls([changed]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  const after = (await app.state()).jobs[0];
  expect(after.status).toBe('recovery');
  expect(after.occurrence?.progress.map((p) => p.phase)).toEqual(['created', 'done']);
  expect((await app.tabs()).filter((t) => t.url === urls[1]).map((t) => t.id)).toEqual([
    attempt.progress[1].tabId,
  ]);
  expect((await app.tabs()).find((t) => t.id === attempt.progress[0].tabId)?.url).toBe(changed);
});

test('a later copy cannot supply a missing original creation event URL', async ({ app }) => {
  const url = 'https://example.com/missing-address';
  const reply = await app.command({
    type: 'schedule-link',
    url,
    wakeAt: Date.now() + 86400000,
    requestId: 'example-missing-address',
  });
  const job = reply.state!.jobs[0];
  await loseTabCreateReply(app);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const event = chrome.tabs.onCreated;
    const add = event.addListener.bind(event);
    event.addListener = (listener) => {
      let first = true;
      add((tab) => {
        // Some creation events lack an address. Chrome still creates and identifies both real tabs.
        if (first) {
          first = false;
          listener({ ...tab, url: undefined, pendingUrl: undefined });
        } else listener(tab);
      });
    };
  });
  const wake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
  await expect.poll(async () => (await markers(app)).length).toBe(1);
  const [original] = await markers(app);
  const copy = await app.page.evaluate(
    async (id) => (await chrome.tabs.duplicate(id))!.id!,
    original.id!,
  );
  await expect.poll(async () => (await markers(app)).length).toBe(2);
  await app.page.evaluate((id) => chrome.tabs.remove(id), original.id!);
  await app.stopWorker();
  await wake;
  await app.command({ type: 'reconcile' });
  expect((await app.state()).jobs).toMatchObject([{ id: job.id, status: 'recovery' }]);
  expect((await app.tabs()).find((t) => t.id === copy)?.url).toBe(original.url);
});
