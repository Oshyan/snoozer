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
