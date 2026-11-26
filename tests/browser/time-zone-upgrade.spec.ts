import { Temporal } from '@js-temporal/polyfill';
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
  const neighbor = syntheticJob(2, {
    kind: 'window',
    wakeAt: currentInstant + 10 * 86400000,
    bounds: { left: 0, top: 0, width: 800, height: 600, state: 'normal' },
  });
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

test('repeated fractional-zone travel keeps a consumed hour past the Chrome alarm and survives a worker restart', async ({
  app,
}) => {
  const cdp = await app.context.newCDPSession(app.page);
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await app.command({ type: 'settings', patch: { historyLimit: 0 } });
  const minute = 60000;
  const first = Math.ceil(Date.now() / minute) * minute + 15 * minute;
  const time = new Date(first).toISOString().slice(11, 16);
  const urls = ['https://example.com/floating-hour', 'https://example.com/fixed-hour'];
  for (const [index, zone] of ['local', 'UTC'].entries()) {
    const win = await app.createWindow([urls[index]]);
    await app.command({
      type: 'capture',
      request: {
        scope: 'window',
        windowId: win.id!,
        requestId: 'hour-' + index,
        wakeAt: first,
        derivedWake: true,
        recurrence: { frequency: 'hourly', time, timezone: zone },
      },
    });
  }
  const ids = (await app.state()).jobs.map((j) => j.id);
  await app.command({ type: 'wake', ids, consume: true });
  for (const [zone, minutesAfterFirst] of [
    ['Asia/Kolkata', 30],
    ['Asia/Kathmandu', 15],
    ['UTC', 60],
  ] as const) {
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: zone });
    await app.command({ type: 'reconcile' });
    const state = await app.state();
    const expected = first + minutesAfterFirst * minute;
    expect(state.jobs.map((j) => j.wakeAt)).toEqual([expected, first + 60 * minute]);
    expect((await app.page.evaluate(() => chrome.alarms.get('due')))?.scheduledTime).toBe(expected);
    if (zone === 'Asia/Kolkata') await app.stopWorker();
  }
  expect((await app.state()).history).toHaveLength(0);
  const tabs = await app.tabs();
  expect(urls.map((url) => tabs.filter((tab) => tab.url === url).length)).toEqual([1, 1]);
  await cdp.detach();
});

test('a floating daily series finishes its final two civil dates across the date line', async ({
  app,
}) => {
  const origin = 'Pacific/Honolulu',
    target = 'Pacific/Kiritimati';
  const cdp = await app.context.newCDPSession(app.page);
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: origin });
  const date = Temporal.Now.plainDateISO(origin).add({ days: 3 });
  const tomorrow = date.add({ days: 1 });
  const at = (d: Temporal.PlainDate, z: string) =>
    d.toPlainDateTime('09:00').toZonedDateTime(z).epochMilliseconds;
  const url = 'https://example.com/daily';
  const win = await app.createWindow([url]);
  await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: win.id!,
      wakeAt: at(date, origin),
      derivedWake: true,
      requestId: 'daily',
      recurrence: {
        frequency: 'daily',
        time: '09:00',
        timezone: 'local',
        until: tomorrow.toString(),
      },
    },
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  await app.context.route(url, async (route) => {
    await promise;
    await route.fulfill({ body: 'Ready', contentType: 'text/html' });
  });
  try {
    const ids = (await app.state()).jobs.map((j) => j.id);
    await app.command({ type: 'wake', ids, consume: true });
    expect((await app.state()).jobs[0].status).toBe('restoring');
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: target });
    resolve();
    await expect.poll(async () => (await app.state()).history.length).toBe(1);
    const last = at(tomorrow, target);
    expect((await app.state()).jobs).toMatchObject([{ status: 'scheduled', wakeAt: last }]);
    expect((await app.page.evaluate(() => chrome.alarms.get('due')))?.scheduledTime).toBe(last);
    await app.command({ type: 'wake', ids, consume: true });
    await expect.poll(async () => (await app.state()).jobs.length).toBe(0);
    expect((await app.state()).history.map((h) => h.job.wakeAt)).toEqual([last, at(date, origin)]);
  } finally {
    resolve();
    await cdp.detach();
  }
});
