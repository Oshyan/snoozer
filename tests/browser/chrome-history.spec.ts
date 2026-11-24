import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './harness';

test.use({ observeHistory: true });
const site = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(
    req.url === '/reading-list' ? '<title>Reading list</title>' : '<title>Field notes</title>',
  );
});
test.beforeAll(async () => {
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
});
test.afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    site.close((error) => (error ? reject(error) : resolve())),
  );
});

for (const scope of ['tab', 'window'] as const) {
  test(`ordinary ${scope} wake preserves Chrome history and Recently Closed`, async ({ app }) => {
    const observer =
      app.context.serviceWorkers().find((w) => w.url().endsWith('/observe.js')) ??
      (await app.context.waitForEvent('serviceworker', {
        predicate: (w) => w.url().endsWith('/observe.js'),
      }));
    const closed = () =>
      observer.evaluate(async () =>
        (await chrome.sessions.getRecentlyClosed()).map((s) => ({
          id: s.tab?.sessionId ?? s.window!.sessionId,
          urls: s.tab ? [s.tab.url] : s.window!.tabs!.map((t) => t.url),
          titles: s.tab ? [s.tab.title] : s.window!.tabs!.map((t) => t.title),
        })),
      );
    const history = () =>
      observer.evaluate(() => chrome.history.search({ text: '', maxResults: 1000 }));
    const origin = 'http://127.0.0.1:' + (site.address() as AddressInfo).port;
    const urls = [origin + '/field-notes'];
    if (scope === 'window') urls.push(origin + '/reading-list');
    const titles = scope === 'tab' ? ['Field notes'] : ['Field notes', 'Reading list'];
    const source = await app.createWindow(urls);
    const result = await app.command({
      type: 'capture',
      request: {
        scope,
        windowId: source.id!,
        tabId: source.tabs![0].id!,
        wakeAt: Date.now() + 3600000,
        requestId: crypto.randomUUID(),
      },
    });
    const job = result.state!.jobs[0];
    await expect
      .poll(async () => (await closed()).flatMap((s) => s.urls))
      .toEqual(expect.arrayContaining(urls));
    const before = await closed();
    const visits = await observer.evaluate(
      async (urls) =>
        Promise.all(urls.map(async (url) => (await chrome.history.getVisits({ url })).length)),
      urls,
    );
    if (scope === 'tab') await app.command({ type: 'wake', ids: [job.id] });
    else {
      await app.command({ type: 'edit', id: job.id, patch: { wakeAt: Date.now() + 1500 } });
      await app.command({ type: 'reconcile' });
    }
    await app.waitForUrls(urls);
    await expect
      .poll(async () => (await app.tabs()).filter((t) => urls.includes(t.url!)).map((t) => t.title))
      .toEqual(titles);
    await expect
      .poll(() =>
        observer.evaluate(
          async (urls) =>
            Promise.all(urls.map(async (url) => (await chrome.history.getVisits({ url })).length)),
          urls,
        ),
      )
      .toEqual(visits.map((n) => n + 1));
    const entries = await history();
    expect
      .soft(
        entries.filter(
          (h) =>
            h.url?.includes('/marker.html') ||
            h.url?.startsWith('about:blank') ||
            h.title?.includes('Snoozer · Restoring'),
        ),
      )
      .toEqual([]);
    for (const [index, url] of urls.entries()) {
      expect(entries.find((entry) => entry.url === url)?.title).toBe(titles[index]);
    }
    expect(await closed()).toEqual(before);
    const restored = (await app.tabs()).filter((t) => urls.includes(t.url!));
    if (scope === 'window')
      await app.page.evaluate((id) => chrome.windows.remove(id), restored[0].windowId);
    else await app.page.evaluate((id) => chrome.tabs.remove(id), restored[0].id!);
    await expect.poll(async () => (await closed())[0]).toMatchObject({ urls, titles: titles });
    const latest = (await closed())[0];
    expect(latest.id).not.toBe(before[0].id);
    await observer.evaluate((id) => chrome.sessions.restore(id), latest.id!);
    await app.waitForUrls(urls);
    expect((await app.tabs()).filter((t) => urls.includes(t.url!)).map((t) => t.url)).toEqual(urls);
  });
}

test('an old history marker links only to the pages in its recorded wake', async ({ app }) => {
  const origin = 'http://127.0.0.1:' + (site.address() as AddressInfo).port;
  const urls = [origin + '/notes', origin + '/reading'];
  const job = await app.captureWindow(urls);
  const state = (await app.command({ type: 'wake', ids: [job.id] })).state!;
  const page = await app.context.newPage();
  const base = `chrome-extension://${app.id}/marker.html#`;
  await page.goto(base + encodeURIComponent(state.history[0].id + ':anchor'));
  await expect(page.locator('li a')).toHaveCount(2);
  await page.goto(base + encodeURIComponent(state.history[0].id + ':' + job.members[1].id));
  await expect(page.locator('li a')).toHaveCount(1);
  await expect(page.locator('li a')).toHaveAttribute('href', urls[1]);
  await page.locator('li a').click();
  await expect(page).toHaveURL(urls[1]);
  await page.goto(base + 'expired%3Aanchor');
  await expect(
    page.getByText('Snoozer no longer has a matching wake in its saved history.'),
  ).toBeVisible();
  expect((await app.state()).history).toEqual(state.history);
});

test('imported member IDs remain distinct from the destination marker', async ({ app }) => {
  const origin = 'http://127.0.0.1:' + (site.address() as AddressInfo).port;
  const urls = [origin + '/one', origin + '/two', origin + '/three'];
  const job = await app.captureWindow(urls);
  await app.command({ type: 'delete', ids: [job.id] });
  job.members.forEach((m, i) => {
    m.id = ['A', 'anchor', 'a'][i];
  });
  const [imported] = await app.importJobs([job]);
  await app.command({ type: 'wake', ids: [imported.id] });
  await app.waitForUrls(urls);
  expect((await app.tabs()).filter((t) => urls.includes(t.url!)).map((t) => t.url)).toEqual(urls);
  expect((await app.state()).jobs).toEqual([]);
});

test('an acknowledged navigation that never commits stays recoverable', async ({ app }) => {
  const origin = 'http://127.0.0.1:' + (site.address() as AddressInfo).port;
  const url = origin + '/not-committed';
  const job = await app.captureWindow([url], true);
  await (
    await app.worker()
  ).evaluate(() => {
    const tabs = chrome.tabs as unknown as {
      update: (id: number, options: chrome.tabs.UpdateProperties) => Promise<chrome.tabs.Tab>;
    };
    const update = tabs.update.bind(tabs);
    tabs.update = async (id, options) =>
      options.url
        ? { ...(await chrome.tabs.get(id)), pendingUrl: options.url }
        : update(id, options);
  });
  await app.command({ type: 'wake', ids: [job.id] });
  const pending = await app.state();
  expect(pending.history).toHaveLength(0);
  expect(pending.jobs[0]).toMatchObject({
    status: 'recovery',
    wakeAt: job.wakeAt,
    recurrence: job.recurrence,
    occurrence: { progress: [{ phase: 'loading' }] },
  });
  const id = pending.jobs[0].occurrence!.progress[0].tabId;
  await app.stopWorker();
  await app.command({ type: 'recover', id: job.id, action: 'resume' });
  expect((await app.tabs()).filter((t) => t.url === url).map((t) => t.id)).toEqual([id]);
  expect((await app.state()).history).toHaveLength(1);
});
