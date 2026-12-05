import { readFile } from 'node:fs/promises';
import { expect, syntheticJob, test } from './harness';
import { archiveHeader, archiveParts } from '../../src/core/archive-stream';
import { ARCHIVE_FILE_LIMIT, ARCHIVE_LIMIT_MESSAGE, emptyState } from '../../src/core/model';

test('a streamed complete backup restores atomically through the dashboard file picker', async ({
  app,
}) => {
  const original = await app.captureWindow(['https://example.com/preserve']);
  const archive = emptyState();
  archive.jobs = [
    syntheticJob(1),
    syntheticJob(2, {
      kind: 'window',
      bounds: { left: 0, top: 0, width: 800, height: 600, state: 'normal' },
    }),
  ];
  archive.settings.morning = '10:15';
  Reflect.deleteProperty(archive.settings, 'badge');
  archive.trash = [
    { job: syntheticJob(31), expiresAt: Date.now() - 1 },
    { job: syntheticJob(32), expiresAt: Date.now() + 86400000 },
  ];
  archive.quarantine = [
    { source: 'Example', reason: 'Preserved evidence', raw: 'Example 💤'.repeat(9000) },
  ];
  const text = [...archiveParts(archive, { partSize: 83 })].join('');
  await app.page.getByRole('button', { name: 'Import & backups' }).click();
  await app.page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  const form = app.page
    .locator('form')
    .filter({ has: app.page.getByLabel('Snoozer archive', { exact: true }) });
  const consent = form.getByRole('checkbox');
  const restore = form.getByRole('button', { name: 'Restore archive paused' });
  const choose = async (contents: string) => {
    await form.getByLabel('Snoozer archive', { exact: true }).setInputFiles({
      name: 'example.json',
      mimeType: 'application/json',
      buffer: Buffer.from(contents),
    });
  };
  const before = await app.state();
  const backups = (await app.command({ type: 'backups' })).data;
  const valid = JSON.stringify({ format: 'snoozer', version: 1, state: archive });
  const many = emptyState();
  many.requests = { example: Array(250_001).fill('saved') };
  const dense = JSON.stringify(many);
  for (const [contents, expected] of [
    [valid.padEnd(ARCHIVE_FILE_LIMIT + 1), ARCHIVE_LIMIT_MESSAGE],
    [text.padEnd(ARCHIVE_FILE_LIMIT + 1), ARCHIVE_LIMIT_MESSAGE],
    [archiveHeader + '\n' + dense + '\n}\n', 'too many saved records'],
    [JSON.stringify({ format: 'snoozer', version: 1, state: many }), 'too many saved records'],
  ]) {
    await choose(contents);
    await consent.check();
    await restore.click();
    await expect(app.page.getByRole('status')).toContainText(expected);
    expect(await app.state()).toEqual(before);
    expect((await app.command({ type: 'backups' })).data).toEqual(backups);
  }
  await choose(text.slice(0, -3));
  await consent.check();
  await restore.click();
  await expect(app.page.getByRole('status')).toContainText(/Incomplete|JSON/);
  expect((await app.state()).jobs[0].id).toBe(original.id);
  await choose(text);
  await expect(consent).not.toBeChecked();
  await restore.click();
  await expect(app.page.getByRole('status')).toContainText('confirm');
  expect((await app.state()).jobs[0].id).toBe(original.id);
  await consent.check();
  await restore.click();
  await expect(app.page.getByRole('status')).toContainText('Backup restored.');
  expect((await app.state()).settings.morning).toBe('10:15');
  expect((await app.state()).quarantine).toEqual(archive.quarantine);
  expect(
    (await app.state()).jobs.map(({ id, status, bounds }) => ({ id, status, bounds })),
  ).toEqual(archive.jobs.map(({ id, bounds }) => ({ id, status: 'paused', bounds })));
  const path = await app.saveBackupFile('Export everything', 'Backup file saved');
  const exported = JSON.parse(await readFile(path, 'utf8'));
  expect(exported.state.trash.map((entry: { job: { id: string } }) => entry.job.id)).toEqual([
    archive.trash[1].job.id,
  ]);
  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(app.page.getByLabel('Toolbar badge')).toHaveValue('total');
  const actualBadge = () => app.page.evaluate(() => chrome.action.getBadgeText({}));
  await expect.poll(actualBadge).toBe('2');
  await app.page.getByLabel('Toolbar badge').selectOption('hidden');
  await app.page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(actualBadge).toBe('');
});
