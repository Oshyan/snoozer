import { emptyState } from '../../src/core/model';
import { expect, syntheticJob, test } from './harness';

test('a clock-rule change in one saved series leaves its neighbors, history and export accessible', async ({
  app,
}) => {
  const zone = 'Africa/Casablanca';
  const day = new Date().getUTCFullYear() + 2 + '-02-07';
  const currentInstant = await app.page.evaluate(
    ({ day, zone }) => {
      const clock = (
        globalThis as unknown as { Temporal: typeof import('@js-temporal/polyfill').Temporal }
      ).Temporal;
      return clock.PlainDateTime.from(day + 'T02:30').toZonedDateTime(zone).epochMilliseconds;
    },
    { day, zone },
  );
  // Model a saved wake computed before an offset change, independently of the installed tzdata version.
  const original = syntheticJob(1, {
    wakeAt: currentInstant - 3600000,
    recurrence: { frequency: 'daily', time: '02:30', timezone: zone },
    deadlineBasis: { date: day, time: '02:30', zone },
  });
  const neighbor = syntheticJob(2, { wakeAt: currentInstant + 10 * 86400000 });
  const state = emptyState();
  state.jobs = [original, neighbor];
  state.deadlineBasisVersion = 2;
  state.history = [
    {
      id: 'previous-wake',
      at: Date.now() - 3600000,
      action: 'woke',
      job: { ...original, status: 'paused' },
    },
  ];
  state.trash = [
    {
      expiresAt: Date.now() + 86400000,
      job: syntheticJob(3, { ...original, id: 'discarded-series', status: 'paused' }),
    },
  ];
  await app.page.evaluate(async (saved) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('snoozer', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').put(saved, 'current');
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, state);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  const next = await app.state();
  expect(next.jobs.find((j) => j.id === neighbor.id)).toMatchObject({
    wakeAt: neighbor.wakeAt,
    status: 'scheduled',
  });
  expect(next.jobs.find((j) => j.id === original.id)).toMatchObject({
    wakeAt: currentInstant,
    status: 'scheduled',
  });
  expect(await app.page.evaluate(() => chrome.alarms.get('due'))).toMatchObject({
    scheduledTime: currentInstant,
  });
  const { data } = await app.command({ type: 'export' });
  const backup = data as { state: typeof state };
  expect(backup.state.history.map((h) => h.id)).toEqual(['previous-wake']);
  expect(backup.state.trash.map((t) => t.job.id)).toEqual(['discarded-series']);
  await app.command({ type: 'restore-archive', text: JSON.stringify(backup) });
  expect((await app.state()).jobs.map((j) => j.status)).toEqual(['paused', 'paused']);
});
