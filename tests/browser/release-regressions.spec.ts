import { writeFile } from 'node:fs/promises';
import { Temporal } from '@js-temporal/polyfill';
import { emptyState, type State } from '../../src/core/model';
import { test, expect, syntheticJob } from './harness';

test('a stale title edit cannot rewind a consumed occurrence', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/series'], true);
  await app.page.reload();
  const second = await app.context.newPage();
  await second.goto(app.page.url());
  for (const page of [app.page, second])
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Title', { exact: true }).fill('Updated title');
  await second.getByRole('button', { name: 'Open and consume next occurrence' }).click();
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  const advanced = (await app.state()).jobs[0].wakeAt;
  expect(advanced).toBeGreaterThan(job.wakeAt);
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(app.page.getByRole('status')).toContainText('changed while you were editing');
  expect((await app.state()).jobs[0]).toMatchObject({
    title: job.title,
    wakeAt: advanced,
  });
  await app.page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Title', { exact: true }).fill('Updated title');
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await app.state()).jobs[0].title).toBe('Updated title');
  expect((await app.state()).jobs[0].wakeAt).toBe(advanced);
});

test('a moved restore placeholder cannot redirect a whole window', async ({ app }) => {
  const urls = ['https://example.com/first', 'https://example.com/second'];
  const job = await app.captureWindow(urls);
  const target = await app.page.evaluate(async () => (await chrome.tabs.getCurrent())!.windowId);
  const worker = await app.worker();
  await worker.evaluate((id) => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      const occurrence =
        key === 'current' ? (value as State).jobs.find((j) => j.id === id)?.occurrence : undefined;
      if (occurrence?.anchorId && occurrence.progress[0].phase === 'pending') {
        IDBObjectStore.prototype.put = put;
        this.transaction.oncomplete = () => {
          Object.assign(globalThis, { heldAnchor: occurrence.anchorId });
        };
      }
      return request;
    };
  }, job.id);
  const wake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => {});
  const held = () =>
    worker.evaluate(() => (globalThis as typeof globalThis & { heldAnchor?: number }).heldAnchor);
  await expect.poll(held).toBeDefined();
  const anchor = (await held())!;
  await app.page.evaluate(
    async ({ anchor, target }) => {
      await chrome.tabs.move(anchor, { windowId: target, index: -1 });
    },
    { anchor, target },
  );
  await app.stopWorker();
  await wake;
  await app.command({ type: 'reconcile' });
  const state = await app.state();
  expect(state.jobs[0]).toMatchObject({
    status: 'recovery',
    members: job.members,
  });
  expect(state.history).toHaveLength(0);
  expect((await app.tabs()).filter((t) => urls.includes(t.url!))).toHaveLength(0);
});

test('hourly device-zone travel keeps the next matching minute across worker restarts', async ({
  app,
}) => {
  const dest = await app.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const ref = Temporal.Now.instant();
  const zones = [
    'America/New_York',
    'Europe/London',
    'Asia/Tokyo',
    'Asia/Kolkata',
    'Asia/Kathmandu',
    'Pacific/Chatham',
    'Australia/Darwin',
    'America/St_Johns',
  ];
  const source =
    zones.find((z) => {
      const diff =
        ref.toZonedDateTimeISO(z).offsetNanoseconds -
        ref.toZonedDateTimeISO(dest).offsetNanoseconds;
      return Math.abs(diff) >= 2 * 3.6e12 && diff % 3.6e12 === 0;
    }) ?? (dest === 'UTC' ? 'Asia/Tokyo' : 'UTC');
  const next = ref
    .toZonedDateTimeISO(source)
    .add({ minutes: 30 })
    .with({ second: 0, millisecond: 0, microsecond: 0, nanosecond: 0 });
  const time = next.toPlainTime().toString().slice(0, 5);
  const state = emptyState();
  state.jobs = [
    syntheticJob(0, {
      wakeAt: next.epochMilliseconds,
      deadlineBasis: {
        date: next.toPlainDate().toString(),
        time,
        zone: source,
      },
      recurrence: {
        frequency: 'hourly',
        time: '00:' + time.slice(3),
        timezone: 'local',
      },
    }),
  ];
  await app.command({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state }),
  });
  // Scan future minute boundaries independently in the destination zone.
  let expected = Math.floor(ref.epochMilliseconds / 60000) * 60000 + 60000;
  while (
    Temporal.Instant.fromEpochMilliseconds(expected).toZonedDateTimeISO(dest).minute !== next.minute
  )
    expected += 60000;
  await app.command({ type: 'reconcile' });
  await app.stopWorker();
  expect((await app.state()).jobs[0]).toMatchObject({
    wakeAt: expected,
    deadlineBasis: { zone: dest },
  });
});

test('a complete backup above the additive import limit restores through the file picker', async ({
  app,
}, info) => {
  const state = emptyState();
  const job = syntheticJob(1, {
    recurrence: { frequency: 'daily', time: '09:15', timezone: 'UTC' },
  });
  state.jobs = [job];
  state.quarantine = [
    {
      source: 'Example archive',
      reason: 'Retained metadata',
      raw: 'x'.repeat(17 * 1024 * 1024),
    },
  ];
  const path = info.outputPath('backup.json');
  await writeFile(path, JSON.stringify({ format: 'snoozer', version: 1, state }));
  await app.page.getByRole('button', { name: 'Import & backups' }).click();
  await app.page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  const form = app.page
    .locator('form')
    .filter({ has: app.page.getByLabel('Snoozer archive', { exact: true }) });
  await form.getByLabel('Snoozer archive', { exact: true }).setInputFiles(path);
  await form.getByRole('checkbox').check();
  // Restoring replaces the dataset and reloads the dashboard. Read from its new document.
  await Promise.all([
    app.page.waitForEvent('domcontentloaded'),
    form.getByRole('button', { name: 'Restore archive paused' }).click(),
  ]);
  const result = () =>
    app.page.evaluate(async () => {
      const r = await chrome.runtime.sendMessage({ type: 'state' });
      return { job: r.state.jobs[0], size: r.state.quarantine[0]?.raw.length };
    });
  await expect.poll(result).toMatchObject({
    job: { id: job.id, status: 'paused', recurrence: job.recurrence },
    size: 17 * 1024 * 1024,
  });
});

test('overlapping early and consume commands open one window and advance exactly once', async ({
  app,
}) => {
  const job = await app.captureWindow(['https://example.com/same-occurrence'], true);
  const commands = [
    { type: 'wake' as const, ids: [job.id], requestId: 'extra' },
    {
      type: 'wake' as const,
      ids: [job.id],
      requestId: 'advance',
      consume: true,
    },
  ];
  const original = await app.tabs();
  const results = await app.page.evaluate(
    async (commands) => Promise.all(commands.map((c) => chrome.runtime.sendMessage(c))),
    commands,
  );
  expect(results.map((r) => r.ok)).toEqual([true, true]);
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  const next = (await app.state()).jobs[0].wakeAt;
  expect(next).toBeGreaterThan(job.wakeAt);
  await app.stopWorker();
  for (const command of commands) await app.command(command);
  const after = await app.state();
  expect(after.jobs[0].wakeAt).toBe(next);
  expect(after.history).toHaveLength(1);
  const extra = (await app.tabs()).filter((t) => !original.some((o) => o.id === t.id));
  expect(extra.map((t) => t.url)).toEqual([job.members[0].url]);
  expect(original.some((t) => t.windowId === extra[0].windowId)).toBe(false);
});
