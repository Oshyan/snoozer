import { test, expect } from './harness';

test('Stay leaves the writer available and late closure settles only its original capture', async ({
  app,
}) => {
  const source = 'https://example.com/unsaved',
    reminder = 'https://example.com/independent';
  const form = await app.context.newPage();
  await form.goto(source);
  await form.evaluate(() => {
    document.body.innerHTML = '<button>Edit</button>';
    document.querySelector('button')!.onclick = () =>
      window.addEventListener('beforeunload', (event) => {
        event.preventDefault();
        event.returnValue = '';
      });
  });
  await form.getByRole('button').click();
  const tab = (await app.tabs()).find((t) => t.url === source)!;
  const request = {
    scope: 'tab' as const,
    windowId: tab.windowId,
    tabId: tab.id,
    requestId: 'form',
    wakeAt: Date.now() + 86400000,
  };
  await app.command({
    type: 'schedule-link',
    url: reminder,
    requestId: 'reminder',
    wakeAt: Date.now() + 1500,
  });
  let prompts = 0;
  form.on('dialog', async (dialog) => {
    prompts++;
    await dialog.dismiss();
  });
  const capture = app.raw({ type: 'capture', request });
  await expect.poll(() => prompts).toBe(1);
  // These must finish while Chrome still has the original open.
  expect((await app.state()).jobs.some((j) => j.capture)).toBe(true);
  await app.waitForUrls([reminder]);
  expect((await capture).ok).toBe(true);
  await expect
    .poll(async () => (await app.state()).jobs.find((j) => j.capture)?.status)
    .toBe('recovery');
  expect(
    (await app.raw({ type: 'capture', request: { ...request, requestId: 'second-chooser' } })).ok,
  ).toBe(false);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect(prompts).toBe(1);
  expect((await app.tabs()).some((t) => t.id === tab.id)).toBe(true);
  await form.close();
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => j.status))
    .toEqual(['scheduled']);
  const final = await app.state();
  expect(final.history.map((h) => h.job.members[0].url)).toEqual([reminder]);
  expect(final.jobs[0].members[0].url).toBe(source);
});

test('an interrupted capture reserves the physical source across entry points', async ({ app }) => {
  const url = 'https://example.com/shared-address';
  const win = await app.createWindow([url, url]);
  const [first, second] = (await app.tabs()).filter((t) => t.windowId === win.id && t.url === url);
  const request = {
    scope: 'tab' as const,
    windowId: win.id!,
    tabId: first.id!,
    expectedUrl: url,
    wakeAt: Date.now() + 86400000,
  };
  const worker = await app.worker();
  await worker.evaluate((id) => {
    const get = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = (async (tabId: number) => {
      if (tabId === id) {
        chrome.tabs.get = get;
        throw new Error('Temporary read failure');
      }
      return get(tabId);
    }) as typeof chrome.tabs.get;
  }, first.id!);
  expect((await app.raw({ type: 'capture', request: { ...request, requestId: 'first' } })).ok).toBe(
    false,
  );
  for (const scope of ['tab', 'window'] as const)
    expect(
      (await app.raw({ type: 'capture', request: { ...request, scope, requestId: scope } })).ok,
    ).toBe(false);
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(2);
  await app.command({
    type: 'capture',
    request: { ...request, tabId: second.id!, requestId: 'other-tab' },
  });
  await app.command({ type: 'reconcile' });
  const jobs = (await app.state()).jobs;
  expect(jobs.map((j) => j.status)).toEqual(['scheduled', 'scheduled']);
  await app.command({ type: 'wake', ids: jobs.map((j) => j.id) });
  await app.waitForUrls([url, url]);
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(2);
});

test('a full restart finalizes a pre-upgrade journal with all closures acknowledged', async ({
  app,
}) => {
  const urls = ['https://example.com/first', 'https://example.com/second'];
  const source = await app.createWindow(urls);
  await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: source.id!,
      requestId: 'legacy',
      wakeAt: Date.now() + 86400000,
    },
  });
  const session = await app.page.evaluate(
    async () => (await chrome.storage.session.get('session')).session as string,
  );
  const state = await app.state();
  const job = state.jobs[0];
  // 0.1.36 could persist this intermediate record. New captures commit the final receipt and status together.
  job.status = 'capturing';
  job.capture = {
    session,
    windowId: source.id,
    sources: source.tabs!.map((tab, i) => ({ id: tab.id!, url: urls[i], closed: true })),
  };
  await app.page.evaluate(async (state) => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open('snoozer');
      req.onsuccess = () => resolve(req.result);
    });
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').put(state, 'current');
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, state);
  await app.restartBrowser();
  await app.command({ type: 'reconcile' });
  expect((await app.state()).jobs.map((j) => [j.status, j.members.map((m) => m.url)])).toEqual([
    ['scheduled', urls],
  ]);
  expect((await app.tabs()).filter((t) => urls.includes(t.url!))).toHaveLength(0);
});
