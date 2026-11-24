import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect, syntheticJob } from './harness';
import type { State } from '../../src/core/model';

for (const boundary of [
  'selection committed',
  'first destination saved',
  'first job completed',
] as const) {
  test('bulk Wake now survives worker termination after ' + boundary, async ({ app }) => {
    test.setTimeout(120_000);
    const server = createServer((_req, res) =>
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Example page</title>'),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const shared = base + '/shared',
        last = base + '/last';
      const future = Date.now() + 86_400_000;
      const rule = { frequency: 'daily' as const, time: '09:00', timezone: 'UTC' };
      const [first, win, third] = [0, 1, 2].map((i) => syntheticJob(i, { wakeAt: future }));
      for (const job of [first, win, third]) job.members[0].url = shared;
      win.kind = 'window';
      win.members[0].pinned = true;
      win.members.push({
        ...win.members[0],
        id: 'last-member',
        url: last,
        pinned: false,
        active: false,
      });
      win.recurrence = third.recurrence = rule;
      const imported = await app.importJobs([first, win, third]);
      const [a, b, c] = imported.map((j) => j.id);
      await app.command({ type: 'activate', ids: [b] });
      await app.createWindow([shared]);
      const originals = await app.tabs(),
        originalIds = new Set(originals.map((t) => t.id));
      const originalWindows = new Set(originals.map((t) => t.windowId));
      await app.page.reload();
      await app.page.getByLabel('Select visible', { exact: true }).check();

      const worker = await app.worker();
      await worker.evaluate(
        ({ boundary, a }) => {
          // Hold only the acknowledgement. IndexedDB has already committed when
          // the harness stops the worker; its replacement runs the packaged code.
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, key) {
            const request = put.call(this, value, key);
            if (key !== 'current') return request;
            const state = value as State;
            const first = state.jobs.find((j) => j.id === a);
            const reached =
              boundary === 'selection committed'
                ? state.jobs.length === 3 &&
                  state.jobs.every((j) => j.occurrence?.phase === 'queued')
                : boundary === 'first destination saved'
                  ? first?.occurrence?.anchorId !== undefined
                  : state.history.some((h) => h.job.id === a && h.action === 'woke');
            if (reached) {
              IDBObjectStore.prototype.put = put;
              this.transaction.oncomplete = () => {
                (globalThis as typeof globalThis & { batchHeld?: boolean }).batchHeld = true;
              };
            }
            return request;
          };
        },
        { boundary, a },
      );
      await app.page
        .locator('.bulk-actions')
        .getByRole('button', { name: 'Wake now', exact: true })
        .click();
      await expect
        .poll(() =>
          worker.evaluate(
            () => (globalThis as typeof globalThis & { batchHeld?: boolean }).batchHeld,
          ),
        )
        .toBe(true);
      const opened = async () => (await app.tabs()).filter((t) => !originalIds.has(t.id));
      const beforeStop = await opened();
      expect(beforeStop).toHaveLength(boundary === 'selection committed' ? 0 : 1);
      const cdp = await app.context.newCDPSession(app.page);
      try {
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
      } finally {
        await cdp.detach();
      }
      // For the original failure, leave reactivation entirely up to Chrome.
      if (boundary !== 'first destination saved') await app.command({ type: 'reconcile' });
      await expect
        .poll(async () => (await opened()).map((t) => t.url).sort(), { timeout: 85_000 })
        .toEqual([shared, shared, shared, last].sort());
      const restored = await opened();
      for (const t of beforeStop)
        expect(restored.some((r) => r.id === t.id && r.url === shared)).toBe(true);
      const windowTabs = restored
        .filter((t) => !originalWindows.has(t.windowId))
        .sort((x, y) => x.index - y.index);
      expect(new Set(windowTabs.map((t) => t.windowId)).size).toBe(1);
      expect(windowTabs.map((t) => [t.url, t.pinned])).toEqual([
        [shared, true],
        [last, false],
      ]);
      await expect.poll(async () => (await app.state()).history.length).toBe(3);
      const state = await app.state();
      expect(state.history.map((h) => h.job.id).sort()).toEqual([a, b, c].sort());
      expect(state.jobs.map((j) => [j.id, j.status, j.wakeAt, j.recurrence])).toEqual([
        [b, 'scheduled', future, rule],
        [c, 'paused', future, rule],
      ]);
      const wakeKeys = Object.keys(state.requests).filter((key) => key.startsWith('wake:'));
      expect(wakeKeys).toHaveLength(3);
      const requestIds = new Set(wakeKeys.map((key) => key.split(':')[1]));
      expect(requestIds.size).toBe(1);
      await app.stopWorker();
      await Promise.all([
        app.command({ type: 'wake', ids: [a, b, c], requestId: [...requestIds][0] }),
        app.command({ type: 'reconcile' }),
      ]);
      expect((await app.state()).history).toEqual(state.history);
      expect((await opened()).map((t) => t.id)).toEqual(restored.map((t) => t.id));
      expect(
        (await app.tabs())
          .filter((t) => originalIds.has(t.id))
          .map((t) => [t.id, t.url, t.windowId]),
      ).toEqual(originals.map((t) => [t.id, t.url, t.windowId]));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}
