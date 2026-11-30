import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect } from './harness';

test.use({ observeHistory: true });

for (const scenario of [
  'worker restart',
  'close delivered tab',
  'replace pending navigation',
  'late redirect',
  'late redirect across worker restart',
  'replace then delete',
] as const) {
  test('slow window wake during ' + scenario, async ({ app }) => {
    const release = Promise.withResolvers<void>();
    let delay = false;
    let firstSlowRequestAt = 0;
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      if (delay) requests.push(req.url!);
      if (delay && req.url === '/') {
        firstSlowRequestAt ||= Date.now();
        await release.promise;
        if (scenario.startsWith('late redirect')) {
          res.writeHead(302, { Location: '/authorize' }).end();
          return;
        }
      }
      if (req.url === '/authorize') {
        res
          .writeHead(302, {
            Location: 'http://localhost:' + (server.address() as AddressInfo).port + '/login',
          })
          .end();
        return;
      }
      if (req.url === '/different' && scenario === 'replace then delete') {
        res.writeHead(302, { Location: '/unrelated' }).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Example reading</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const login = base.replace('127.0.0.1', 'localhost') + '/login';
      const slow = base + '/',
        fast = base + '/fast';
      const urls = scenario === 'close delivered tab' ? [fast, slow] : [slow, fast];
      const job = await app.captureWindow(urls, true);
      // Include an independent tab already open at the same URL.
      const control = await app.createWindow([slow]);
      // An extension page keeps the observer available when the test stops all workers.
      const observerWorker = app.context
        .serviceWorkers()
        .find((w) => w.url().endsWith('/observe.js'))!;
      const observer = await app.context.newPage();
      await observer.goto(new URL('observe.html', observerWorker.url()).href);
      const originals = (await app.tabs()).map((t) => t.id!);
      const windows = async () =>
        app.page.evaluate(async () => (await chrome.windows.getAll()).map((w) => w.id!));
      const originalWindows = await windows();
      const closed = () => observer.evaluate(() => chrome.sessions.getRecentlyClosed());
      const visits = (url: string) =>
        observer.evaluate(async (url) => (await chrome.history.getVisits({ url })).length, url);
      await expect.poll(async () => (await closed()).length).toBeGreaterThan(0);
      const before = await closed(),
        fastVisits = await visits(fast),
        slowVisits = await visits(slow);
      delay = true;
      // Allow the real due alarm to start a scheduled (consuming) occurrence.
      const due = Date.now() + 2000;
      await app.command({
        type: 'edit',
        id: job.id,
        patch: {
          wakeAt: due,
          members: job.members.map((m) => (m.url === slow ? { ...m, url: base } : m)),
        },
      });
      const restored = async () => (await app.tabs()).filter((t) => !originals.includes(t.id!));
      await expect.poll(async () => (await restored()).map((t) => t.url)).toContain(fast);
      const loading = (await app.state()).jobs[0];
      expect(loading.status).toBe('restoring');
      const occurrence = loading.occurrence!;
      const slowId = occurrence.progress[urls.indexOf(slow)].tabId!;
      expect(occurrence.progress[urls.indexOf(fast)].phase).toBe('done');
      expect(occurrence.progress[urls.indexOf(slow)].phase).toBe('loading');
      expect((await restored()).map((t) => t.id)).toEqual(occurrence.progress.map((p) => p.tabId));
      const destination = occurrence.windowId!;
      expect((await windows()).filter((id) => !originalWindows.includes(id))).toEqual([
        destination,
      ]);

      if (scenario === 'worker restart') {
        await app.stopWorker();
        // Pass the old deadline while the fast sibling is usable, and prove that
        // state reads, reconcile, and another worker wake do not reissue any GET.
        await expect.poll(() => firstSlowRequestAt).toBeGreaterThan(0);
        const wait = firstSlowRequestAt + 17_000 - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        await app.command({ type: 'reconcile' });
        expect((await app.state()).jobs[0].occurrence).toEqual(occurrence);
        expect(await closed()).toEqual(before);
      } else if (scenario === 'late redirect across worker restart') {
        await app.stopWorker();
      } else if (scenario === 'close delivered tab') {
        await app.page.evaluate((id) => chrome.tabs.remove(id), occurrence.progress[0].tabId!);
      } else if (scenario.startsWith('replace')) {
        await app.page.evaluate(async ({ id, url }) => chrome.tabs.update(id, { url }), {
          id: slowId,
          url: base + '/different',
        });
        await expect
          .poll(async () => (await restored()).map((t) => t.url))
          .toContain(base + (scenario === 'replace then delete' ? '/unrelated' : '/different'));
      }
      release.resolve();
      if (scenario.startsWith('replace')) {
        await expect.poll(async () => (await app.state()).jobs[0].status).toBe('recovery');
        expect((await app.state()).history).toHaveLength(0);
        expect((await app.state()).jobs[0].wakeAt).toBe(due);
        await app.page.goto('chrome-extension://' + app.id + '/dashboard.html#recovery');
        await expect(app.page.getByLabel('Select visible')).toHaveCount(0);
        await expect(app.page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
        await app.page.getByRole('button', { name: 'Review recovery' }).click();
        await expect(app.page.locator('.recovery-members strong')).toHaveText([
          'Page not confirmed. Check your open tabs.',
          'Opened',
        ]);
        const deleteSchedule = scenario === 'replace then delete';
        if (deleteSchedule) {
          for (const width of [1160, 390]) {
            await app.page.setViewportSize({ width, height: 850 });
            const layout = await app.page.locator('.recovery-choices').evaluate((el) => ({
              columns: getComputedStyle(el).gridTemplateColumns.split(' ').length,
              fits: document.documentElement.scrollWidth <= innerWidth,
            }));
            expect(layout).toEqual({ columns: width === 390 ? 1 : 2, fits: true });
          }
        }
        const choice = deleteSchedule ? 'Delete this snooze' : 'These tabs are already open';
        const priorTabs = (await app.tabs()).map((tab) => [tab.id, tab.url]);
        if (!deleteSchedule) {
          await app.page.getByRole('button', { name: 'Reopen all saved tabs' }).click();
          const confirm = app.page.getByRole('dialog', { name: 'Reopen all tabs?' });
          await confirm.getByRole('button', { name: 'Cancel' }).click();
          expect((await app.tabs()).map((tab) => [tab.id, tab.url])).toEqual(priorTabs);
        }
        const submit = app.page.getByRole('button', { name: choice, exact: true });
        await expect(submit).toBeEnabled();
        await submit.click();
        if (deleteSchedule) {
          const confirm = app.page.getByRole('dialog', { name: 'Delete snooze?' });
          await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
          await app.page.keyboard.press('Escape');
          await expect(confirm).toHaveCount(0);
          expect((await app.state()).jobs[0].status).toBe('recovery');
          await expect(submit).toBeFocused();
          await submit.press('Enter');
          await confirm.getByRole('button', { name: 'Delete snooze', exact: true }).click();
        }
        await expect(
          app.page.getByRole('heading', { name: 'Nothing needs recovery.' }),
        ).toBeVisible();
        const state = await app.state();
        if (deleteSchedule) {
          expect(state.jobs).toHaveLength(0);
          expect(state.history.map((entry) => entry.action)).toEqual(['deleted']);
          await app.page.getByRole('button', { name: 'Restore as paused' }).click();
          await expect.poll(async () => (await app.state()).jobs[0]?.status).toBe('paused');
          const recovered = (await app.state()).jobs[0];
          expect(recovered.recurrence).toEqual(job.recurrence);
          expect(recovered.occurrence).toBeUndefined();
          expect(recovered.capture).toBeUndefined();
        } else {
          expect(state.history.map((entry) => entry.id)).toEqual([occurrence.id]);
          expect(state.jobs[0].status).toBe('scheduled');
          expect(state.jobs[0].wakeAt).toBeGreaterThan(due);
        }
        await app.stopWorker();
        await app.command({ type: 'reconcile' });
        expect((await app.tabs()).map((tab) => [tab.id, tab.url])).toEqual(priorTabs);
        return;
      }

      await expect.poll(async () => (await app.state()).jobs[0].status).toBe('scheduled');
      const finished = await app.state();
      expect(finished.history.map((h) => [h.id, h.job.wakeAt])).toEqual([[occurrence.id, due]]);
      expect(finished.jobs[0].recurrence).toEqual(job.recurrence);
      const tomorrow = new Date(finished.history[0].at);
      tomorrow.setUTCHours(9, 0, 0, 0);
      if (tomorrow.getTime() <= finished.history[0].at)
        tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      expect(finished.jobs[0].wakeAt).toBe(tomorrow.getTime());
      expect(finished.jobs[0].occurrence).toBeUndefined();
      await app.stopWorker();
      await app.command({ type: 'reconcile' });
      expect((await app.state()).jobs).toEqual(finished.jobs);
      expect((await app.state()).history).toEqual(finished.history);
      expect((await windows()).filter((id) => !originalWindows.includes(id))).toEqual([
        destination,
      ]);
      expect((await restored()).map((t) => t.id)).toEqual(
        scenario !== 'close delivered tab' ? occurrence.progress.map((p) => p.tabId) : [slowId],
      );
      expect((await restored()).map((t) => t.url)).toEqual(
        scenario === 'close delivered tab'
          ? [slow]
          : scenario.startsWith('late redirect')
            ? [login, fast]
            : urls,
      );
      expect((await app.tabs()).find((t) => t.id === control.tabs![0].id)?.url).toBe(slow);
      expect(requests.filter((p) => p === '/')).toHaveLength(1);
      expect(requests.filter((p) => p === '/fast')).toHaveLength(1);
      expect(await visits(fast)).toBe(fastVisits + 1);
      if (scenario.startsWith('late redirect')) expect(await visits(login)).toBe(1);
      else expect(await visits(slow)).toBe(slowVisits + 1);
      const history = await observer.evaluate(() =>
        chrome.history.search({ text: '', maxResults: 1000 }),
      );
      expect(
        history.filter((h) => h.url?.startsWith('about:blank') || h.url?.includes('/marker.html')),
      ).toEqual([]);
      if (scenario === 'worker restart') expect(await closed()).toEqual(before);
    } finally {
      release.resolve();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}

for (const redirectType of ['server', 'client'])
  test(
    'an immediate ' + redirectType + ' redirect completes the original wake',
    async ({ app }) => {
      let redirect = false;
      const server = createServer((req, res) => {
        if (redirect && req.url === '/article') {
          if (redirectType === 'server') res.writeHead(302, { Location: '/edition' }).end();
          else
            res
              .writeHead(200, { 'Content-Type': 'text/html' })
              .end('<script>location.replace("/edition")</script>');
        } else
          res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Example edition</title>');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
        const job = await app.captureWindow([base + '/article']);
        redirect = true;
        await app.command({ type: 'wake', ids: [job.id] });
        await app.waitForUrls([base + '/edition']);
        expect((await app.state()).history.map((h) => h.job.id)).toEqual([job.id]);
        expect((await app.state()).jobs).toHaveLength(0);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

for (const inRecovery of [false, true]) {
  for (const diverted of [false, true]) {
    test(`a cold worker verifies the ${diverted ? 'replacement' : 'original'} redirect during ${inRecovery ? 'Recovery' : 'restoration'}`, async ({
      app,
    }) => {
      const release = Promise.withResolvers<void>();
      const requests: string[] = [];
      let waking = false;
      const server = createServer(async (req, res) => {
        if (waking) requests.push(req.url!);
        if (waking && (req.url === '/report' || req.url === '/notes')) {
          await release.promise;
          if (req.url === '/report') {
            res.writeHead(302, { Location: '/login' }).end();
            return;
          }
        }
        if (req.url === '/elsewhere') {
          // Both chains land on the very same sign-in page.
          res.writeHead(302, { Location: '/login' }).end();
          return;
        }
        res
          .writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
          .end('<title>Reading</title>');
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      try {
        const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
        const job = await app.captureWindow([base + '/report', base + '/notes'], true);
        const control = await app.createWindow([base + '/unrelated']);
        waking = true;
        await app.command({ type: 'wake', ids: [job.id], consume: true });
        const occurrence = (await app.state()).jobs[0].occurrence!;
        const [report, notes] = occurrence.progress.map((p) => p.tabId!);
        const move = (windowId: number) =>
          app.page.evaluate(({ id, windowId }) => chrome.tabs.move(id, { windowId, index: -1 }), {
            id: notes,
            windowId,
          });
        if (inRecovery) {
          await move(control.id!);
          await app.command({ type: 'reconcile' });
          await expect.poll(async () => (await app.state()).jobs[0].status).toBe('recovery');
        }
        await app.suspendWorker();
        // Chrome dispatches the next navigation while the worker is stopped.
        // Do not restart it by querying Snoozer before the landing.
        if (diverted)
          await app.page.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), {
            id: report,
            url: base + '/elsewhere',
          });
        release.resolve();
        await app.waitForUrls([base + '/login', base + '/notes']);
        if (inRecovery) {
          await move(occurrence.windowId!);
          await app.command({ type: 'reconcile' });
        }
        if (inRecovery || diverted) {
          await app.page.goto('chrome-extension://' + app.id + '/dashboard.html#recovery');
          await app.page.getByRole('button', { name: 'Review recovery' }).click();
          await expect(app.page.locator('.recovery-members strong')).toHaveText([
            diverted ? 'Page not confirmed. Check your open tabs.' : 'Opened',
            'Opened',
          ]);
          expect((await app.state()).history).toHaveLength(0);
          if (!diverted)
            await app.page
              .getByRole('button', { name: 'Finish opening the tabs', exact: true })
              .click();
        }
        if (!diverted) {
          await expect
            .poll(async () => (await app.state()).history.map((h) => h.id))
            .toEqual([occurrence.id]);
          const [series] = (await app.state()).jobs;
          expect(series.status).toBe('scheduled');
          expect(series.wakeAt).toBeGreaterThan(job.wakeAt);
        }
        expect(requests.filter((url) => url === '/report')).toHaveLength(1);
        expect(requests.filter((url) => url === '/notes')).toHaveLength(1);
        expect(requests.filter((url) => url === '/login')).toHaveLength(1);
        expect(requests.includes('/elsewhere')).toBe(diverted);
        const pages = (await app.tabs()).filter((t) => t.windowId === occurrence.windowId);
        expect(pages.map((t) => t.id).sort()).toEqual([report, notes].sort());
      } finally {
        release.resolve();
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    });
  }
}
