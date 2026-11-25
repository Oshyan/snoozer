import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyState } from '../../src/core/model';
import { expect, syntheticJob, test } from './harness';

// Exercise the old ceiling in the real dashboard, transport, file picker and
// IndexedDB transaction. Only small verification summaries cross Playwright.
test('a 129 MiB source retained by both history and trash round trips in a streamed backup', async ({
  app,
}) => {
  test.setTimeout(180000);
  const folder = await mkdtemp(join(tmpdir(), 'snoozer-volume-archive-'));
  const size = 129 * 1024 * 1024;
  const { page } = app;
  const restore = async (file: string) => {
    await page.getByRole('button', { name: 'Import & backups', exact: true }).click();
    await page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
    const archive = page.getByLabel('Snoozer archive', { exact: true });
    const form = page.locator('form').filter({ has: archive });
    await archive.setInputFiles(file);
    await form.getByRole('checkbox').check();
    await Promise.all([
      page.waitForEvent('domcontentloaded', { timeout: 90000 }),
      form.getByRole('button', { name: 'Restore archive paused' }).click(),
    ]);
    await expect(page.getByRole('button', { name: 'Scheduled', exact: true })).toBeVisible();
  };
  try {
    const legacy = join(folder, 'source.json');
    const state = emptyState();
    state.jobs = [
      syntheticJob(711, { wakeAt: Date.now() + 86400000, provenance: { raw: 'x'.repeat(size) } }),
    ];
    await writeFile(legacy, JSON.stringify({ format: 'snoozer', version: 1, state }));
    state.jobs = [];
    await restore(legacy);
    await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
    await expect(page.getByText('Example 711', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Undo deletion' })).toBeVisible();
    await page.getByRole('button', { name: 'Import & backups', exact: true }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 90000 }),
      page.getByRole('button', { name: 'Export everything' }).click(),
    ]);
    const file = (await download.path())!;
    expect((await stat(file)).size).toBeGreaterThan(2 * size);
    await restore(file);
    // The dashboard restarts the worker over its production command port. A
    // one-shot state message would itself exceed Chrome's 64 MiB message cap.
    const cdp = await app.context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await cdp.detach();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Import & backups', exact: true })).toBeVisible();
    const actual = await page.evaluate(async (size) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('snoozer');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const saved = await new Promise<ReturnType<typeof emptyState>>((resolve, reject) => {
          const read = database.transaction('records').objectStore('records').get('current');
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
        const evidence = (job: (typeof saved.jobs)[number]) => {
          const raw = (job.provenance as { raw: string }).raw;
          const block = 'x'.repeat(8192);
          if (raw.length !== size) return false;
          for (let i = 0; i < size; i += block.length) if (!raw.startsWith(block, i)) return false;
          return true;
        };
        return {
          jobs: saved.jobs.length,
          history: saved.history.map((h) => [h.action, h.job.id, evidence(h.job)]),
          trash: saved.trash.map((t) => [t.job.status, t.job.id, evidence(t.job)]),
        };
      } finally {
        database.close();
      }
    }, size);
    expect(actual).toEqual({
      jobs: 0,
      history: [['deleted', 'fixture-job-711', true]],
      trash: [['paused', 'fixture-job-711', true]],
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
