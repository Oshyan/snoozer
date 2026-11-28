import { execFile } from 'node:child_process';
import { copyFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { emptyState } from '../../src/core/model';
import { expect, syntheticJob, test } from './harness';

// This test drives a real OS dialog. Run it explicitly on a macOS desktop.
test.skip(
  process.env.SNOOZER_NATIVE_PICKER !== '1' || process.platform !== 'darwin',
  'Requires the macOS native Open panel',
);
test('native Open filters by filename, previews external snoozes and validates complete backups separately', async ({
  app,
}) => {
  const page = app.page;
  const sourceFile = process.env.SNOOZER_EXAMPLE_EXPORT;
  const sourceName = sourceFile ? basename(sourceFile) : 'Snoozz_export_example.txt';
  const now = Date.now();
  const rows = ['active', 'paused'].map((id) => ({
    title: 'Example ' + id,
    url: 'https://example.com/' + id,
    timeCreated: now,
    wakeUpTime: now + 86400000,
    paused: id === 'paused',
    repeat: { type: 'daily', time: [9, 0] },
  }));
  // Keep the picker in a directory containing only these synthetic fixtures.
  const folder = join(app.profile, 'picker-fixtures');
  if (sourceFile) await copyFile(sourceFile, join(folder, sourceName));
  else await writeFile(join(folder, sourceName), JSON.stringify(rows));
  await copyFile(join(folder, sourceName), join(folder, 'notes.md'));
  await writeFile(join(folder, 'incomplete.json'), '[{');
  await writeFile(
    join(folder, 'mixed.json'),
    JSON.stringify([
      { ...rows[0], title: 'Reading list', url: 'https://example.com/list' },
      { ...rows[0], title: 'Internal page', url: 'about:blank' },
    ]),
  );
  const backup = emptyState();
  Reflect.deleteProperty(backup.settings, 'badge');
  backup.trash = [
    { job: syntheticJob(21), expiresAt: Date.now() - 1 },
    { job: syntheticJob(22), expiresAt: Date.now() + 86400000 },
  ];
  backup.jobs.push(
    syntheticJob(19, { title: 'Backup example', status: 'scheduled' }),
    syntheticJob(20, { title: 'Paused example', status: 'paused' }),
  );
  await writeFile(
    join(folder, 'complete.txt'),
    JSON.stringify({ format: 'snoozer', version: 1, state: backup }),
  );
  const session = await app.context.browser()!.newBrowserCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  const pid = processInfo.find((p) => p.type === 'browser')!.id;
  async function pick(label: string, name: string, expected = 'opened') {
    await page.bringToFront();
    await page.getByLabel(label, { exact: true }).click();
    const result = await promisify(execFile)('osascript', [
      resolve('tests/native/choose-export.applescript'),
      String(pid),
      name,
    ]);
    expect(result.stdout.trim()).toBe(expected);
    if (expected === 'opened')
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(
        new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'),
      );
  }
  await page.getByRole('button', { name: 'Import & backups' }).click();
  const preview = page.getByRole('button', { name: 'Preview import' });
  const commit = page.getByRole('button', { name: 'Import paused' });
  await pick('Choose an export', 'notes.md', 'filtered');
  await expect(page.getByLabel('Export contents')).toBeEmpty();
  await pick('Choose an export', sourceName);
  await preview.click();
  const list = page.locator('.import-schedule-preview');
  await expect(list).toContainText('Example paused · Paused in Snoozz');
  await expect(list).not.toContainText('Example active · Paused in Snoozz');
  const group = page.getByLabel('Group matching schedules in the list after import');
  await group.check();
  await list.locator('summary').click();
  await expect(list.getByText('Example paused · Paused in Snoozz', { exact: true })).toBeVisible();
  await group.uncheck();
  expect((await app.state()).jobs).toHaveLength(0);
  await commit.click();
  await expect(page.getByRole('status')).toContainText('Imported paused');
  await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  await expect(page.locator('article.job').filter({ hasText: 'Example paused' })).toContainText(
    'Paused in Snoozz',
  );
  await expect(page.locator('article.job').filter({ hasText: 'Example active' })).not.toContainText(
    'Paused in Snoozz',
  );
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await pick('Choose an export', 'incomplete.json');
  await preview.click();
  await expect(page.getByRole('status')).toContainText('not valid JSON');
  await expect(commit).toHaveCount(0);
  expect((await app.state()).jobs).toHaveLength(2);
  await pick('Choose an export', 'mixed.json');
  await preview.click();
  await expect(
    page.getByRole('heading', { name: '1 snooze · 1 record preserved for review' }),
  ).toBeVisible();
  await expect(page.getByText(/Unsupported or missing URL/)).toBeVisible();
  await commit.click();
  await expect(page.getByRole('status')).toContainText('Imported paused');
  const before = await app.state();
  expect(before.jobs.map((j) => [j.title, j.status])).toEqual([
    ['Example active', 'paused'],
    ['Example paused', 'paused'],
    ['Reading list', 'paused'],
  ]);
  await page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  await pick('Snoozer archive', sourceName);
  await page.getByLabel('I exported the recovery data').check();
  await page.getByRole('button', { name: 'Restore archive paused' }).click();
  await expect(page.getByRole('status')).toContainText('Choose a complete');
  expect((await app.state()).jobs).toEqual(before.jobs);
  await pick('Snoozer archive', 'complete.txt');
  await expect(page.getByLabel('I exported the recovery data')).not.toBeChecked();
  await page.getByLabel('I exported the recovery data').check();
  await page.getByRole('button', { name: 'Restore archive paused' }).click();
  await expect(page.getByRole('status')).toContainText('Backup restored');
  expect((await app.state()).jobs.map((j) => [j.title, j.status])).toEqual([
    ['Backup example', 'paused'],
    ['Paused example', 'paused'],
  ]);
  await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  await expect(page.locator('article').filter({ hasText: 'Backup example' })).toContainText(
    'In backup: scheduled',
  );
  await expect(page.locator('article').filter({ hasText: 'Paused example' })).toContainText(
    'In backup: paused',
  );
  await page.getByLabel('Filter snoozes').selectOption('backup-scheduled');
  await expect(page.locator('article.job')).toHaveCount(1);
  const restored = await app.state();
  expect(restored.trash.map((entry) => entry.job.id)).toEqual([backup.trash[1].job.id]);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByLabel('Toolbar badge')).toHaveValue('total');
  await expect.poll(() => page.evaluate(() => chrome.action.getBadgeText({}))).toBe('2');
});
