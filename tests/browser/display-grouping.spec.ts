import { test, expect } from './harness';
import type { State } from '../../src/core/model';

const wakeAt = Date.parse('2040-01-15T15:00:00Z');
const records = () =>
  [
    { title: 'Example article one', url: 'https://example.com/group-one' },
    { title: 'Example article two', url: 'https://example.com/group-two' },
    {
      title: 'Example daily one',
      url: 'https://example.com/daily-one',
      period: { type: 'daily', hour: 9 },
    },
    {
      title: 'Example daily two',
      url: 'https://example.com/daily-two',
      period: { type: 'daily', hour: 9 },
    },
    {
      title: 'Example weekly',
      url: 'https://example.com/weekly',
      period: { type: 'weekly', hour: 9, days: [1] },
    },
  ].map((record) => ({
    ...record,
    when: wakeAt,
    sleepStart: wakeAt - 86_400_000,
    type: 'custom',
    favicon: '',
  }));

test('display grouping preserves independent jobs, schedules and wake destinations', async ({
  app,
}, testInfo) => {
  await app.command({ type: 'import', text: JSON.stringify(records()) });
  const window = await app.captureWindow([
    'https://example.com/real-window-one',
    'https://example.com/real-window-two',
  ]);
  const before = (await app.state()).jobs;
  const oneTime = before.filter((job) => job.provenance && !job.recurrence);
  await app.page.reload();
  const option = app.page.getByLabel('Group matching schedules', { exact: true });
  await expect(option).not.toBeChecked();
  await expect(app.page.locator('.schedule-group')).toHaveCount(0);
  await option.check();
  await expect.poll(async () => (await app.state()).settings.groupMatchingSchedules).toBe(true);
  await expect(app.page.locator('.schedule-group')).toHaveCount(2);
  await expect(
    app.page.locator(`[data-job-id="${window.id}"]`).getByText('Window', { exact: true }),
  ).toBeVisible();
  expect((await app.state()).jobs).toEqual(before);
  await app.page.locator('.schedule-group').first().locator('summary').click();
  await expect(app.page.locator('.schedule-group').first().locator('.job')).toHaveCount(2);
  const members = app.page.locator(`[data-job-id="${window.id}"] .member-details`);
  await members.locator('summary').click();
  await app.command({ type: 'settings', patch: { theme: 'dark' } });
  await expect
    .poll(async () => app.page.evaluate(() => document.documentElement.style.colorScheme))
    .toBe('dark');
  await expect(app.page.locator('.schedule-group').first().locator('details')).toHaveAttribute(
    'open',
    '',
  );
  await expect(app.page.locator('.schedule-group').first().locator('.job')).toHaveCount(2);
  await expect(members.locator('ol a')).toHaveCount(2);
  await expect(members.locator('ol')).toBeVisible();
  await members.locator('summary').click();
  await app.page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(members).not.toHaveAttribute('open', '');
  await app.page.reload();
  await expect(option).toBeChecked();
  const firstGroup = app.page.locator('.schedule-group').first();
  await firstGroup.locator('summary').click();
  await expect(firstGroup.locator('.job')).toHaveCount(2);
  await expect(firstGroup.locator('.job').first()).toContainText('Example article one');
  await expect(firstGroup.locator('.job').nth(1)).toContainText('Example article two');
  await app.page.setViewportSize({ width: 1180, height: 850 });
  for (const theme of ['light', 'dark'] as const) {
    await app.command({ type: 'settings', patch: { theme } });
    await app.page.reload();
    await app.page.locator('.schedule-group').first().locator('summary').click();
    await expect(app.page.locator('.schedule-group').first().locator('.job')).toHaveCount(2);
    await app.page.screenshot({
      path: testInfo.outputPath(`display-groups-${theme}.png`),
      fullPage: true,
    });
  }
  const groupCheck = firstGroup.getByLabel('Select group of 2 tabs', { exact: true });
  await groupCheck.focus();
  await groupCheck.press('Space');
  await expect(groupCheck).toBeFocused();
  await groupCheck.press('Tab');
  await expect(firstGroup.locator('summary')).toBeFocused();
  await expect(firstGroup.getByLabel('Select Example article two', { exact: true })).toBeChecked();
  await expect(app.page.locator('.selection-count')).toHaveText('2 selected');
  await firstGroup.getByLabel('Select Example article one', { exact: true }).uncheck();
  await expect(app.page.locator('.selection-count')).toHaveText('1 selected');
  await expect(firstGroup.getByLabel('Select group of 2 tabs', { exact: true })).toHaveJSProperty(
    'indeterminate',
    true,
  );
  await firstGroup.getByLabel('Select group of 2 tabs', { exact: true }).check();
  expect((await app.state()).jobs).toEqual(before);
  const windowsBefore = await app.page.evaluate(async () =>
    (await chrome.windows.getAll()).map((w) => w.id).sort(),
  );
  await app.page
    .locator('.bulk-actions')
    .getByRole('button', { name: 'Wake now', exact: true })
    .click();
  try {
    await app.waitForUrls(['https://example.com/group-one', 'https://example.com/group-two']);
  } catch (failure) {
    // Read the committed journal directly. Sending a runtime message here could
    // restart the worker and change the very state we need to diagnose.
    testInfo.setTimeout(testInfo.timeout + 75_000);
    try {
      for (const delay of [0, 65_000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        const evidence = await app.page.evaluate(
          async (ids) => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const open = indexedDB.open('snoozer', 1);
              open.onsuccess = () => resolve(open.result);
              open.onerror = () => reject(open.error);
            });
            try {
              const state = await new Promise<State>((resolve, reject) => {
                const current = db.transaction('records').objectStore('records').get('current');
                current.onsuccess = () => resolve(current.result);
                current.onerror = () => reject(current.error);
              });
              return {
                at: Date.now(),
                jobs: state.jobs.filter((job) => ids.includes(job.id)),
                wakes: state.history.filter(
                  (entry) => entry.action === 'woke' && ids.includes(entry.job.id),
                ),
                tabs: (await chrome.tabs.query({})).map(
                  ({ id, windowId, url, pendingUrl, status }) => ({
                    id,
                    windowId,
                    url,
                    pendingUrl,
                    status,
                  }),
                ),
              };
            } finally {
              db.close();
            }
          },
          oneTime.map((job) => job.id),
        );
        await testInfo.attach(delay ? 'wake-after-watchdog-interval' : 'wake-at-timeout', {
          body: JSON.stringify(evidence),
          contentType: 'application/json',
        });
        if (!evidence.jobs.length) break;
      }
    } catch (error) {
      testInfo.annotations.push({ type: 'wake diagnostics', description: String(error) });
    }
    throw failure;
  }
  await expect
    .poll(
      async () =>
        (await app.state()).jobs.filter((job) => oneTime.some((item) => item.id === job.id)).length,
    )
    .toBe(0);
  const after = await app.state();
  expect(after.jobs).toEqual(before.filter((job) => !oneTime.some((item) => item.id === job.id)));
  expect(
    after.history.filter((item) => oneTime.some((job) => item.job.id === job.id)),
  ).toHaveLength(2);
  expect(
    await app.page.evaluate(async () => (await chrome.windows.getAll()).map((w) => w.id).sort()),
  ).toEqual(windowsBefore);
  for (const url of ['https://example.com/group-one', 'https://example.com/group-two']) {
    expect((await app.tabs()).filter((tab) => tab.url === url)).toHaveLength(1);
  }
});

test('import grouping is an optional display preference and replay adds no jobs', async ({
  app,
}) => {
  const text = JSON.stringify(records());
  const expected = await app.command({ type: 'preview-import', text });
  await app.page.getByRole('button', { name: 'Import & backups', exact: true }).click();
  const option = app.page.getByLabel('Group matching schedules in the list after import', {
    exact: true,
  });
  await expect(option).not.toBeChecked();
  await app.page.getByLabel('Export contents', { exact: true }).fill(text);
  await option.check();
  expect((await app.state()).settings.groupMatchingSchedules).toBe(false);
  await app.page.getByRole('button', { name: 'Preview import', exact: true }).click();
  expect((await app.state()).jobs).toHaveLength(0);
  await app.page.getByRole('button', { name: 'Import paused', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Imported paused');
  const imported = await app.state();
  expect(imported.jobs).toEqual((expected.data as { jobs: unknown[] }).jobs);
  expect(
    imported.jobs.every(
      (job) => job.kind === 'tab' && job.members.length === 1 && job.status === 'paused',
    ),
  ).toBe(true);
  expect(imported.settings.groupMatchingSchedules).toBe(true);
  expect((await app.tabs()).some((tab) => tab.url?.startsWith('https://example.com/'))).toBe(false);
  await app.page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  await expect(app.page.locator('.schedule-group')).toHaveCount(2);
  await app.page.getByLabel('Group matching schedules', { exact: true }).uncheck();
  await expect(app.page.locator('.schedule-group')).toHaveCount(0);
  expect((await app.state()).jobs).toEqual(imported.jobs);
  const replay = await app.command({ type: 'import', text });
  expect(replay.data).toEqual({ duplicate: true });
  expect((await app.state()).jobs).toEqual(imported.jobs);
});

test('large display groups paginate children without dropping selections or changing jobs', async ({
  app,
}) => {
  const source = Array.from({ length: 101 }, (_, i) => ({
    url: `https://example.com/large-group-${i}`,
    title: `Example reading ${i + 1}`,
    when: wakeAt,
    sleepStart: wakeAt - 86_400_000,
    type: 'custom',
    favicon: '',
  }));
  await app.command({ type: 'import', text: JSON.stringify(source) });
  await app.command({ type: 'settings', patch: { groupMatchingSchedules: true } });
  const before = (await app.state()).jobs;
  await app.page.reload();
  const group = app.page.locator('.schedule-group');
  await expect(group).toHaveCount(1);
  await expect(group.locator('.job')).toHaveCount(0);
  await group.locator('summary').click();
  await expect(group.locator('.job')).toHaveCount(100);
  await group.getByLabel('Select group of 101 tabs', { exact: true }).check();
  await expect(app.page.locator('.selection-count')).toHaveText('101 selected');
  await group.getByRole('button', { name: 'Show more tabs (1 remaining)', exact: true }).click();
  await expect(group.locator('.job')).toHaveCount(101);
  await expect(group.getByLabel('Select Example reading 101', { exact: true })).toBeChecked();
  await app.command({ type: 'settings', patch: { theme: 'dark' } });
  await expect
    .poll(async () => app.page.evaluate(() => document.documentElement.style.colorScheme))
    .toBe('dark');
  await expect(group.locator('.job')).toHaveCount(101);
  await expect(group.getByLabel('Select Example reading 101', { exact: true })).toBeChecked();

  await app.page.getByLabel('Select visible', { exact: true }).uncheck();
  await expect(app.page.locator('.selection-count')).toHaveText('0 selected');
  await app.page.getByLabel('Search snoozes', { exact: true }).fill('Example reading 101');
  await expect(app.page.locator('.schedule-group')).toHaveCount(0);
  await expect(app.page.locator('.job')).toHaveCount(1);
  expect((await app.state()).jobs).toEqual(before);
});
