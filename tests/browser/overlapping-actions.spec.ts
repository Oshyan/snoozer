import type { Page } from '@playwright/test';
import { expect, syntheticJob, test } from './harness';

// Keep the real save pending long enough to click again without depending on
// the disk speed of the test machine. Both actions still use the dashboard.
async function holdDatabase(page: Page) {
  const release = await page.evaluateHandle(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('snoozer');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction('records', 'readwrite');
    let held = true;
    const read = (): void => {
      if (held) tx.objectStore('records').count('overlap-test').onsuccess = read;
    };
    read();
    tx.oncomplete = () => db.close();
    return () => {
      held = false;
    };
  });
  return async () => {
    await release.evaluate((finish) => finish());
    await release.dispose();
  };
}

test('an activating snooze blocks a competing row or bulk wake until its result is visible', async ({
  app,
}) => {
  const page = app.page;
  const [job, other] = await app.importJobs([syntheticJob(1), syntheticJob(2)]);
  await page.reload();
  const row = page.locator('[data-job-id="' + job.id + '"]');
  await row.getByRole('checkbox').check();
  const wake = row.getByRole('button', { name: 'Wake now' });
  const bulk = page.locator('.bulk-actions').getByRole('button', { name: 'Wake now' });
  const release = await holdDatabase(page);
  try {
    await row.getByRole('button', { name: 'Activate' }).click();
    await expect(wake).toBeDisabled();
    await expect(bulk).toBeDisabled();
    await bulk.click({ force: true });
    // Filtering rebuilds the row while the same snooze is still being saved.
    await page.getByRole('searchbox', { name: 'Search snoozes' }).fill('Example');
    await expect(wake).toBeDisabled();
    await expect(
      page.locator('[data-job-id="' + other.id + '"]').getByRole('button', { name: 'Wake now' }),
    ).toBeEnabled();
    // Deliver actual mouse clicks despite Playwright seeing aria-disabled.
    await wake.click({ force: true });
  } finally {
    await release();
  }
  await expect(page.getByRole('status')).toHaveText('Snooze activated.');
  await expect(wake).toBeEnabled();
  await expect(row.getByRole('button', { name: 'Pause' })).toBeVisible();
  expect((await app.state()).history).toHaveLength(0);
  await wake.click();
  await expect(row).toHaveCount(0);
  expect((await app.state()).history.filter((entry) => entry.job.id === job.id)).toHaveLength(1);
});

test('opening backups during import cannot discard the submitted preview', async ({ app }) => {
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByLabel('Export contents').fill(
    JSON.stringify([
      {
        title: 'Example reading',
        url: 'https://example.com/read',
        when: Date.now() + 86400000,
        sleepStart: Date.now(),
      },
    ]),
  );
  await page.getByRole('button', { name: 'Preview import' }).click();
  const backups = page.getByRole('button', { name: 'Show local backups' });
  const release = await holdDatabase(page);
  try {
    await page.getByRole('button', { name: 'Import paused' }).click();
    await expect(backups).toBeDisabled();
    await backups.click({ force: true });
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally {
    await release();
  }
  await expect(page.getByRole('status')).toContainText('Imported paused.');
  await expect(backups).toBeEnabled();
  await backups.click();
  await expect(page.getByRole('button', { name: 'Review restore' }).first()).toBeVisible();
  expect((await app.state()).jobs.map((job) => job.status)).toEqual(['paused']);
});
