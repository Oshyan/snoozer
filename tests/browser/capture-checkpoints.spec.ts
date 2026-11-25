import { expect, test } from './harness';
import type { State } from '../../src/core/model';

for (const point of [
  'journal saved',
  'first close returned',
  'first close saved',
  'last close returned',
  'close intent saved',
  'schedule saved',
] as const) {
  test('capture worker stops after ' + point, async ({ app }) => {
    const urls = ['https://example.com/capture/one', 'https://example.com/capture/two'];
    const source = await app.createWindow(urls);
    const worker = await app.worker();
    await worker.evaluate((point) => {
      const reached = () => Object.assign(globalThis, { captureStopped: true });
      if (point.endsWith('returned')) {
        const close = chrome.tabs.remove.bind(chrome.tabs);
        let count = 0;
        chrome.tabs.remove = (async (id: number) => {
          await close(id);
          if (++count === (point === 'first close returned' ? 1 : 2)) {
            reached();
            await new Promise<void>(() => {});
          }
        }) as typeof chrome.tabs.remove;
        return;
      }
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value: State, key) {
        const request = put.call(this, value, key);
        if (key !== 'current') return request;
        const job = value.jobs[0];
        const count = job?.capture?.sources.filter((source) => source.closed).length;
        if (
          (point === 'journal saved' && count === 0) ||
          (point === 'first close saved' && count === 1) ||
          (point === 'close intent saved' &&
            count === 0 &&
            job?.capture?.sources[0].closeAttempt) ||
          (point === 'schedule saved' && job?.status === 'scheduled')
        )
          this.transaction.oncomplete = reached;
        return request;
      };
    }, point);
    const command = {
      type: 'capture',
      request: {
        scope: 'window',
        windowId: source.id!,
        wakeAt: Date.now() + 86400000,
        requestId: 'example-request',
      },
    } as const;
    const interrupted = app.raw(command).catch(() => null);
    await expect.poll(() => worker.evaluate(() => 'captureStopped' in globalThis)).toBe(true);
    await app.stopWorker();
    await interrupted;
    await app.command({ type: 'reconcile' });
    if (point === 'close intent saved' || point === 'first close saved') {
      // A prepared close and a user's Stay look identical across a worker stop.
      const held = (await app.state()).jobs[0];
      expect(held.status).toBe('recovery');
      expect(
        (await app.tabs()).some((t) => t.url === urls[point === 'first close saved' ? 1 : 0]),
      ).toBe(true);
      await app.command({ type: 'recover', id: held.id, action: 'resume' });
    }
    await app.command(command);
    const { jobs, history } = await app.state();
    expect(jobs.map((j) => [j.status, j.members.map((m) => m.url)])).toEqual([['scheduled', urls]]);
    expect(history).toEqual([]);
    expect((await app.tabs()).filter((t) => urls.includes(t.url!))).toHaveLength(0);
  });
}
