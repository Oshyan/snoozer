import { emptyState } from '../../src/core/model';
import { expect, test, syntheticJob } from './harness';

test('file restore keeps its commit and shows the alarm warning after the dashboard reloads', async ({
  app,
}) => {
  const state = emptyState();
  state.jobs = [syntheticJob(23)];
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  const input = page.getByLabel('Snoozer archive', { exact: true });
  await input.setInputFiles({
    name: 'example.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'snoozer', version: 1, state })),
  });
  const form = input.locator('xpath=ancestor::form');
  await form.getByRole('checkbox').check();
  await (
    await app.worker()
  ).evaluate(() => {
    const original = chrome.alarms.clear.bind(chrome.alarms);
    chrome.alarms.clear = (() => {
      chrome.alarms.clear = original;
      throw new Error('Alarm unavailable during restore');
    }) as typeof chrome.alarms.clear;
  });
  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    form.getByRole('button', { name: 'Restore archive paused' }).click(),
  ]);
  await expect(page.getByRole('status')).toContainText('Backup restored. Open Scheduled tabs');
  await expect(page.getByRole('status')).toContainText(
    'Saved. Chrome could not update the wake alarm.',
  );
  expect((await app.state()).jobs).toMatchObject([{ id: state.jobs[0].id, status: 'paused' }]);
});

test('Recovery has independent filters and distinguishes hidden matches from an empty queue', async ({
  app,
}) => {
  const job = await app.captureWindow(['https://example.com/review']);
  await (
    await app.worker()
  ).evaluate(() => {
    chrome.windows.create = (async () => {
      throw new Error('Destination unavailable');
    }) as typeof chrome.windows.create;
  });
  await app.command({ type: 'wake', ids: [job.id] });
  const page = app.page;
  await page.reload();
  await page.getByLabel('Filter snoozes', { exact: true }).selectOption('scheduled');
  await page.getByRole('button', { name: 'Recovery (1)', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Review recovery' })).toBeVisible();
  await page.getByLabel('Search snoozes').fill('unrelated search');
  await expect(page.getByRole('heading', { name: 'No matching snoozes.' })).toBeVisible();
  await expect(page.getByText('Nothing needs recovery.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  await expect(page.getByLabel('Filter snoozes', { exact: true })).toHaveValue('scheduled');
  await expect(page.getByLabel('Search snoozes')).toHaveValue('');
});

test('a toolbar badge failure leaves open dashboards subscribed to journal changes', async ({
  app,
}) => {
  await expect(app.page.getByRole('heading', { name: 'Scheduled tabs' })).toBeVisible();
  await (
    await app.worker()
  ).evaluate(() => {
    chrome.action.setBadgeText = (async () => {
      throw new Error('Toolbar unavailable');
    }) as typeof chrome.action.setBadgeText;
  });
  await app.command({
    type: 'schedule-link',
    url: 'https://example.com/badge',
    title: 'Example link',
    wakeAt: Date.now() + 86400000,
    requestId: 'example-badge',
  });
  await expect(app.page.getByRole('link', { name: 'Example link' })).toBeVisible();
});

for (const outcome of ['opened', 'recovery'] as const) {
  test('manual wake feedback follows a delayed page into ' + outcome, async ({ app }) => {
    const page = app.page,
      url = 'https://example.com/delayed-reading';
    await app.command({
      type: 'schedule-link',
      url,
      title: 'Reading',
      wakeAt: Date.now() + 3600000,
      requestId: 'delayed-reading',
    });
    const release = Promise.withResolvers<void>();
    await app.context.route(url, async (route) => {
      await release.promise;
      await route
        .fulfill({ contentType: 'text/html', body: '<title>Reading</title>' })
        .catch(() => {});
    });
    try {
      const row = page.locator('article.job');
      if (outcome === 'opened') await row.getByRole('button', { name: 'Wake now' }).click();
      else {
        await row.getByRole('checkbox').check();
        await page.locator('.bulk-actions').getByRole('button', { name: 'Wake now' }).click();
      }
      const status = page.getByRole('status');
      await expect(status).toContainText('still opening');
      if (outcome === 'opened') {
        await page.getByRole('button', { name: 'History', exact: true }).click();
        release.resolve();
        await expect(page.locator('[data-history-id]')).toContainText('Opened');
        await expect(status).toContainText('Snooze opened');
      } else {
        const tabId = (await app.state()).jobs[0].occurrence!.progress[0].tabId!;
        await page.evaluate((id) => chrome.tabs.remove(id), tabId);
        await expect(status).toContainText('need recovery');
        await page.getByRole('button', { name: 'Recovery (1)' }).click();
        await expect(page.getByRole('button', { name: 'Review recovery' })).toBeVisible();
      }
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect(status).not.toContainText('still opening');
    } finally {
      release.resolve();
    }
  });
}

test('bulk Pause preserves already paused backup rows when the selection mixes states', async ({
  app,
}) => {
  const page = app.page;
  const backup = emptyState();
  backup.jobs = [syntheticJob(71), syntheticJob(72)];
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  const file = page.getByLabel('Snoozer archive', { exact: true });
  await file.setInputFiles({
    name: 'schedules.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'snoozer', version: 1, state: backup })),
  });
  const form = file.locator('xpath=ancestor::form');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Restore archive paused' }).click();
  await expect(page.getByRole('status')).toContainText('Backup restored');
  await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  const [original, other] = (await app.state()).jobs;
  const rows = page.locator('article.job');
  await page.getByLabel('Select visible').check();
  const pause = page.locator('.bulk-actions').getByRole('button', { name: 'Pause', exact: true });
  await expect(pause).toBeDisabled();
  await rows
    .filter({ hasText: other.title })
    .getByRole('button', { name: 'Activate', exact: true })
    .click();
  // Activation replaces the row and invalidates its earlier selection.
  const activeRow = rows.filter({ hasText: other.title });
  await expect(activeRow.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await activeRow.getByRole('checkbox').check();
  await expect(pause).toBeEnabled();
  await pause.click();
  await page.getByLabel('Filter snoozes').selectOption('backup-scheduled');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(original.title);
  expect((await app.state()).jobs.find((j) => j.id === original.id)).toEqual(original);
});
