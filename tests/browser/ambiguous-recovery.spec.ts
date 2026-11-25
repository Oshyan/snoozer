import { expect, test } from './harness';

test('an ambiguous destination stays visible in Recovery and resumes once the duplicate marker is removed', async ({
  app,
}) => {
  const url = 'https://example.com/recovery/shared';
  const job = await app.captureWindow([url, url], true);
  await app.page.goto(`chrome-extension://${app.id}/dashboard.html#recovery`);
  await app.createWindow([url]);
  const tabs = () =>
    app.page.evaluate(async () =>
      (await chrome.tabs.query({})).map(({ id, index, windowId, url }) => ({
        id,
        index,
        windowId,
        url,
      })),
    );
  const originalTabs = await tabs();

  // Duplicate the real destination placeholder while Chrome's creation acknowledgement is pending.
  const worker = await app.worker();
  await worker.evaluate(() => {
    const api = chrome.windows as unknown as {
      create: (info: chrome.windows.CreateData) => Promise<chrome.windows.Window>;
    };
    const create = api.create.bind(api);
    api.create = async (info) => {
      await create(info);
      return new Promise(() => {});
    };
  });
  const wake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
  const markerUrl = `about:blank#chrome-extension://${app.id}/marker.html#`;
  const markers = async () => (await tabs()).filter((tab) => tab.url?.startsWith(markerUrl));
  await expect.poll(async () => (await markers()).length).toBe(1);
  const [anchor] = await markers();
  const duplicate = await app.page.evaluate(async (id) => {
    const tab = await chrome.tabs.duplicate(id);
    if (tab?.id === undefined) throw new Error('Chrome did not create the duplicate marker');
    return tab.id;
  }, anchor.id!);
  await expect
    .poll(async () => (await markers()).map((tab) => tab.url))
    .toEqual([anchor.url, anchor.url]);
  const ambiguousTabs = await tabs();
  await app.stopWorker();
  await wake;
  await app.command({ type: 'reconcile' });

  const interrupted = (await app.state()).jobs[0];
  expect(interrupted).toMatchObject({
    id: job.id,
    status: 'recovery',
    members: job.members,
    recurrence: job.recurrence,
    wakeAt: job.wakeAt,
    error: expect.stringMatching(/could not tell which tab or window/),
  });
  expect(interrupted.occurrence?.id).toBeTruthy();
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect((await app.state()).jobs).toEqual([interrupted]);
  expect(await tabs()).toEqual(ambiguousTabs);

  const review = app.page.getByRole('button', { name: 'Review recovery' });
  const resume = async () => {
    await review.click();
    await expect(
      app.page.getByRole('heading', { name: 'Review interrupted snooze' }),
    ).toBeVisible();
    await expect(
      app.page.getByRole('radio', { name: 'Finish opening the tabs', exact: true }),
    ).toBeChecked();
    await app.page.getByRole('checkbox', { name: 'I checked my open tabs' }).check();
    await app.page.getByRole('button', { name: 'Finish opening the tabs', exact: true }).click();
    await expect(app.page.getByRole('heading', { name: 'Review interrupted snooze' })).toHaveCount(
      0,
    );
  };
  await expect(review).toBeVisible();
  await resume();
  // The same uncertain journal must require a new, separately reviewed decision.
  const repeated = (await app.state()).jobs;
  expect(repeated).toEqual([{ ...interrupted, revision: interrupted.revision + 1 }]);
  expect(await tabs()).toEqual(ambiguousTabs);

  await app.page.evaluate((id) => chrome.tabs.remove(id), duplicate);
  await resume();
  await expect(review).toHaveCount(0);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });

  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0]).toMatchObject({
    id: job.id,
    status: 'scheduled',
    wakeAt: job.wakeAt,
    recurrence: job.recurrence,
    members: job.members,
  });
  expect(state.jobs[0].occurrence).toBeUndefined();
  expect(state.history.filter((entry) => entry.action === 'woke').map((entry) => entry.id)).toEqual(
    [interrupted.occurrence!.id],
  );
  await app.waitForUrls([url, url, url]);
  const all = await tabs();
  expect(all.filter((tab) => tab.windowId !== anchor.windowId)).toEqual(originalTabs);
  expect(all.filter((tab) => tab.windowId === anchor.windowId).map((tab) => tab.url)).toEqual([
    url,
    url,
  ]);
  expect(await markers()).toHaveLength(0);
});

for (const missing of ['anchor', 'member']) {
  test(`fresh recovery retires abandoned placeholders after a missing ${missing} marker`, async ({
    app,
  }) => {
    const urls = ['https://example.com/retry/first', 'https://example.com/retry/second'];
    const job = await app.captureWindow(urls, true);
    const baseline = await app.tabs();
    const worker = await app.worker();
    await worker.evaluate(() => {
      const api = chrome.tabs as unknown as {
        create: (info: chrome.tabs.CreateProperties) => Promise<chrome.tabs.Tab>;
      };
      const create = api.create.bind(api);
      api.create = async (info) => {
        await create(info);
        return new Promise(() => {});
      };
    });
    const pending = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
    const markers = async () =>
      (await app.tabs()).filter((tab) =>
        tab.url?.startsWith(`about:blank#chrome-extension://${app.id}/marker.html#`),
      );
    await expect.poll(async () => (await markers()).length).toBe(2);
    const markerTabs = await markers();
    const missingTab = markerTabs.find(
      (tab) => decodeURIComponent(tab.url!).endsWith(':anchor') === (missing === 'anchor'),
    )!;
    // Clearing just one placeholder leaves the old window alive with its other placeholder.
    await app.page.evaluate((id) => chrome.tabs.remove(id), missingTab.id!);
    await app.stopWorker();
    await pending;
    await app.command({ type: 'reconcile' });
    expect((await app.state()).jobs[0]).toMatchObject({ id: job.id, status: 'recovery' });
    await app.command({ type: 'recover', id: job.id, action: 'retry' });
    await app.stopWorker();
    await app.command({ type: 'reconcile' });
    await app.waitForUrls(urls);
    const all = await app.tabs();
    expect(all.filter((tab) => urls.includes(tab.url!)).map((tab) => tab.url)).toEqual(urls);
    expect(await markers()).toHaveLength(0);
    expect(new Set(all.map((tab) => tab.windowId)).size).toBe(
      new Set(baseline.map((tab) => tab.windowId)).size + 1,
    );
    expect(all).toHaveLength(baseline.length + urls.length);
    const state = await app.state();
    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0]).toMatchObject({
      id: job.id,
      status: 'scheduled',
      wakeAt: job.wakeAt,
      recurrence: job.recurrence,
    });
    expect(state.history.filter((entry) => entry.action === 'woke')).toHaveLength(1);
  });
}
