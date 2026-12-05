import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { emptyState } from '../../src/core/model';
import { reboundDeadline } from '../../src/core/recurrence';
import { test, expect, syntheticJob } from './harness';

test('older history can be re-snoozed and lowering retention takes effect on save', async ({
  app,
}) => {
  const archive = emptyState();
  archive.settings.historyLimit = 400;
  archive.history = Array.from({ length: 301 }, (_, i) => ({
    id: `history-${i}`,
    at: Date.now() - i * 60000,
    action: 'woke',
    job: syntheticJob(i, { status: 'paused' }),
  }));
  await app.command({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state: archive }),
  });
  const page = app.page;
  await page.reload();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  const older = page.getByRole('button', { name: 'Older history' });
  const newer = page.getByRole('button', { name: 'Newer history' });
  await expect(newer).toBeDisabled();
  for (let i = 0; i < 3; i++) {
    await expect(page.locator('.list article')).toHaveCount(100);
    await older.click();
  }
  await expect(older).toBeDisabled();
  await expect(page.locator('.list article')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Example 300' })).toBeVisible();
  await newer.click();
  await expect(page.getByRole('heading', { name: 'Example 200' })).toBeVisible();
  await older.click();
  await page.getByRole('button', { name: 'Snooze again' }).click();
  await page.getByRole('button', { name: 'Create snooze' }).click();
  await expect(page.getByRole('link', { name: 'Example 300' })).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Recent history limit').fill('0');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('status')).toContainText('Settings saved');
  await app.stopWorker();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nothing has woken yet.' })).toBeVisible();
  const saved = await app.state();
  expect(saved.settings.historyLimit).toBe(0);
  expect(saved.history).toEqual([]);
  expect(saved.jobs.map((job) => job.members[0].url)).toEqual([
    archive.history[300].job.members[0].url,
  ]);
});

test('a restored snooze and its archived import data survive reopening and export', async ({
  app,
}, info) => {
  const archive = emptyState();
  archive.jobs = [syntheticJob(7, { wakeAt: Date.now() + 86400000 })];
  archive.quarantine = [
    {
      source: 'Example archive',
      reason: 'Original import data',
      raw: 'x'.repeat(4 * 1024 * 1024),
    },
  ];
  const path = info.outputPath('backup.json');
  await writeFile(path, JSON.stringify({ format: 'snoozer', version: 1, state: archive }));
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  const form = page
    .locator('form')
    .filter({ has: page.getByLabel('Snoozer archive', { exact: true }) });
  await form.getByLabel('Snoozer archive', { exact: true }).setInputFiles(path);
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Restore archive paused' }).click();
  await expect(page.getByRole('status')).toContainText('Backup restored. Open Scheduled tabs');
  await expect(page.getByText('1 preserved record needs review')).toBeVisible();
  await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  await expect(page.getByText('Example 7', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Example 7', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Import & backups' }).click();
  const file = await app.saveBackupFile('Export everything', 'Backup file saved');
  const exported = JSON.parse(await readFile(file, 'utf8'));
  expect(exported.state.jobs).toMatchObject([{ id: archive.jobs[0].id, status: 'paused' }]);
  expect(exported.state.quarantine[0].raw === archive.quarantine[0].raw).toBe(true);
});

for (const replace of [false, true]) {
  test(
    'a changed preview cannot approve ' + (replace ? 'archive replacement' : 'additive import'),
    async ({ app }) => {
      const [existing] = await app.importJobs([syntheticJob(1)]);
      const page = app.page;
      await page.getByRole('button', { name: 'Import & backups' }).click();
      const archive = (n: number) =>
        JSON.stringify({
          format: 'snoozer',
          version: 1,
          state: { ...emptyState(), jobs: [syntheticJob(n)] },
        });
      const text = page.getByLabel('Export contents');
      await text.fill(archive(11));
      const worker = await app.worker();
      await worker.evaluate(() => {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        crypto.subtle.digest = async (...args) => {
          crypto.subtle.digest = digest;
          await new Promise<void>((resolve) =>
            Object.assign(globalThis, { releasePreview: resolve }),
          );
          return digest(...args);
        };
      });
      const preview = page.getByRole('button', { name: 'Preview import' });
      await preview.click();
      await expect.poll(() => worker.evaluate(() => 'releasePreview' in globalThis)).toBe(true);
      await text.fill(archive(22));
      await worker.evaluate(() =>
        (globalThis as typeof globalThis & { releasePreview: () => void }).releasePreview(),
      );
      await expect(preview).toBeEnabled();
      await expect(page.getByRole('button', { name: 'Import paused' })).toHaveCount(0);
      await expect(page.getByText('Replace everything from this Snoozer archive')).toHaveCount(0);
      expect((await app.state()).jobs.map((j) => j.id)).toEqual([existing.id]);
      await preview.click();
      await expect(page.getByText('Example 22', { exact: false }).first()).toBeVisible();
      if (replace) {
        await page.getByText('Replace everything from this Snoozer archive').click();
        await page
          .getByLabel('I exported my current data and want to replace it with this archive.')
          .check();
        await page.getByRole('button', { name: 'Replace from archive' }).click();
      } else await page.getByRole('button', { name: 'Import paused' }).click();
      await expect
        .poll(async () => (await app.state()).jobs.map((j) => j.title))
        .toEqual(replace ? ['Example 22'] : ['Example 1', 'Example 22']);
    },
  );
}

test('selecting a large matched group activates, deletes and undoes every schedule', async ({
  app,
}) => {
  const at = Date.now() + 86400000;
  const state = emptyState();
  state.settings.groupMatchingSchedules = true;
  state.settings.historyLimit = 0;
  state.jobs = Array.from({ length: 1001 }, (_, i) =>
    syntheticJob(i, {
      wakeAt: at,
      recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
    }),
  );
  await app.command({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state }),
  });
  const ids = state.jobs.map((j) => j.id);
  await app.command({ type: 'activate', ids: ids.slice(0, 1000) });
  expect((await app.state()).jobs.filter((j) => j.status === 'scheduled')).toHaveLength(1000);
  await app.command({ type: 'pause', ids: ids.slice(0, 1000), paused: true });
  await app.page.reload();
  await app.page.getByLabel('Select visible', { exact: true }).check();
  const bulk = app.page.locator('.bulk-actions');
  await bulk.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect
    .poll(async () => (await app.state()).jobs.filter((j) => j.status === 'scheduled').length)
    .toBe(1001);
  await app.page.getByLabel('Select visible', { exact: true }).check();
  await bulk.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(async () => (await app.state()).jobs.length).toBe(0);
  await app.stopWorker();
  await app.page.getByRole('button', { name: 'Restore all as paused' }).click();
  await expect.poll(async () => (await app.state()).jobs.length).toBe(1001);
  const after = await app.state();
  expect(after.jobs.map((j) => [j.id, j.recurrence, j.status])).toEqual(
    state.jobs.map((j) => [j.id, j.recurrence, 'paused']),
  );
  expect(after.trash).toHaveLength(0);
});

test('a title-only edit keeps the generated local deadline on an imported monthly schedule', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { timezone: 'local' } });
  const imported = await app.command({
    type: 'import',
    text: JSON.stringify([
      {
        type: 'periodically',
        when: Date.now() - 1000,
        sleepStart: Date.now() - 86400000,
        title: 'Monthly series',
        url: 'https://example.com/month',
        period: { type: 'monthly', day: 8, hour: 9 },
      },
    ]),
  });
  await app.command({ type: 'activate', ids: [imported.state!.jobs[0].id] });
  await app.command({ type: 'reconcile' });
  const before = (await app.state()).jobs[0];
  expect(before.deadlineBasis).toBeDefined();
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Title', { exact: true }).fill('Renamed monthly series');
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await app.state()).jobs[0].title).toBe('Renamed monthly series');
  const {
    jobs: [after],
    settings,
  } = await app.state();
  expect(after.deadlineBasis).toEqual(before.deadlineBasis);
  const newZone = before.deadlineBasis!.zone === 'Asia/Tokyo' ? 'UTC' : 'Asia/Tokyo';
  const rebound = reboundDeadline(after, settings, newZone, Date.now());
  expect(rebound?.basis).toEqual({ ...before.deadlineBasis, zone: newZone });
});

test('stale editors cannot open and consume the same displayed occurrence twice', async ({
  app,
}) => {
  const job = await app.captureWindow(['https://example.com/stale-consume'], true);
  await app.page.reload();
  const second = await app.context.newPage();
  await second.goto(app.page.url());
  for (const page of [app.page, second])
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const label = 'Open and consume next occurrence';
  await second.getByRole('button', { name: label }).click();
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  const first = (await app.state()).jobs[0].wakeAt;
  await app.page.getByRole('button', { name: label }).click();
  await expect(app.page.getByRole('status')).toContainText('occurrence has changed');
  const after = await app.state();
  expect(after.jobs[0].wakeAt).toBe(first);
  expect(after.history).toHaveLength(1);
  expect((await app.tabs()).filter((t) => t.url === job.members[0].url)).toHaveLength(1);
});

test('concurrent settings edits preserve independent fields and detect conflicts', async ({
  app,
}) => {
  const [job] = await app.importJobs([
    syntheticJob(4, {
      recurrence: { frequency: 'daily', time: '09:00', timeSource: 'morning', timezone: 'UTC' },
    }),
  ]);
  await app.command({ type: 'activate', ids: [job.id] });
  await app.command({ type: 'reconcile' });
  const other = await app.context.newPage();
  await other.goto(app.page.url());
  for (const p of [app.page, other])
    await p.getByRole('button', { name: 'Settings', exact: true }).click();
  const morning = app.page.getByLabel('Morning', { exact: true });
  await morning.fill('07:23');
  // A background write may commit while an editor is open. Only changed fields are saved.
  await app.command({ type: 'settings', patch: { theme: 'dark' } });
  await app.page.getByRole('button', { name: 'Save settings' }).click();
  await expect
    .poll(async () => {
      const s = await app.state();
      return [
        s.settings.morning,
        s.settings.theme,
        new Date(s.jobs[0].wakeAt).toISOString().slice(11, 16),
      ];
    })
    .toEqual(['07:23', 'dark', '07:23']);
  await other.getByLabel('Morning', { exact: true }).fill('08:30');
  await app.command({ type: 'settings', patch: { morning: '06:00' } });
  await other.getByRole('button', { name: 'Save settings' }).click();
  await expect(other.getByRole('status')).toContainText('changed in another window');
  expect((await app.state()).settings.morning).toBe('06:00');
});

test('restoring a deleted reminder states its paused status and activation starts its alarm', async ({
  app,
}) => {
  const deadline = Date.now() + 8500;
  for (const title of ['Undo me', 'Due control'])
    await app.command({
      type: 'schedule-link',
      url: 'https://example.com/' + (title === 'Undo me' ? 'undo-due' : 'control-due'),
      title,
      requestId: title,
      wakeAt: deadline,
    });
  await app.page.reload();
  await app.page
    .locator('article')
    .filter({ has: app.page.getByRole('link', { name: 'Undo me', exact: true }) })
    .getByRole('button', { name: 'Delete' })
    .click();
  await expect(app.page.getByText('Undo me', { exact: true })).toBeVisible();
  await app.page.getByRole('button', { name: 'Restore as paused', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Choose Activate');
  await expect
    .poll(
      async () =>
        (await app.tabs()).filter((t) => t.url === 'https://example.com/control-due').length,
      { timeout: 25000 },
    )
    .toBe(1);
  await app.command({ type: 'reconcile' });
  expect((await app.tabs()).filter((t) => t.url === 'https://example.com/undo-due')).toHaveLength(
    0,
  );
  const state = await app.state();
  expect(state.jobs.map((j) => [j.title, j.status])).toEqual([['Undo me', 'paused']]);

  await app.page.bringToFront();
  await app.page.reload();
  await app.page
    .locator('article')
    .filter({ has: app.page.getByRole('link', { name: 'Undo me', exact: true }) })
    .getByRole('button', { name: 'Activate' })
    .click();
  await expect
    .poll(
      async () => (await app.tabs()).filter((t) => t.url === 'https://example.com/undo-due').length,
      { timeout: 10000 },
    )
    .toBe(1);
});

test('hourly edits reject an empty minute and accept explicit zero', async ({ app }) => {
  await app.importJobs([
    syntheticJob(1, {
      wakeAt: Date.now() + 3600000,
      recurrence: { frequency: 'hourly', time: '00:37', timezone: 'UTC' },
    }),
  ]);
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  const minute = app.page.getByLabel('Minute past the hour');
  await expect(minute).toHaveValue('37');
  await minute.fill('');
  const save = app.page.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeDisabled();
  expect((await app.state()).jobs[0].recurrence?.time).toBe('00:37');
  await minute.fill('0');
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(async () => (await app.state()).jobs[0].recurrence?.time).toBe('00:00');
});
for (const surface of ['Scheduled', 'History'] as const) {
  test('restore a single deleted recurrence from ' + surface, async ({ app }) => {
    if (surface === 'Scheduled')
      await app.command({ type: 'settings', patch: { historyLimit: 0 } });
    const [first, second] = await app.importJobs([
      syntheticJob(81),
      syntheticJob(82, { recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
    ]);
    for (const job of [first, second]) {
      const row = app.page.locator('[data-job-id="' + job.id + '"]');
      await row.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(row).toHaveCount(0);
    }
    if (surface === 'Scheduled') {
      const picker = app.page.getByLabel('Recently deleted snooze');
      await picker.selectOption(second.id);
      const archive = (await app.command({ type: 'export' })).data;
      await app.command({ type: 'restore-archive', text: JSON.stringify(archive) });
      await expect(picker).toHaveValue('');
      await picker.selectOption(second.id);
      await app.page.getByRole('button', { name: 'Restore as paused', exact: true }).click();
    } else {
      await app.page.getByRole('button', { name: 'History', exact: true }).click();
      const row = app.page
        .locator('article')
        .filter({ has: app.page.getByRole('heading', { name: second.title, exact: true }) });
      await row.getByRole('button', { name: 'Restore original snooze' }).click();
    }
    await expect.poll(async () => (await app.state()).jobs.map((j) => j.id)).toEqual([second.id]);
    const final = await app.state();
    expect(final.jobs[0]).toMatchObject({
      status: 'paused',
      wakeAt: second.wakeAt,
      recurrence: second.recurrence,
      members: second.members,
    });
    expect(final.trash.map((item) => item.job.id)).toEqual([first.id]);
  });
}

test('captured windows keep recognizable names from the chooser through History and selective Trash restore', async ({
  app,
}) => {
  const page = app.page;
  const popupUrl = 'chrome-extension://' + app.id + '/popup.html';
  const server = createServer((req, res) => {
    const title =
      req.url === '/Fieldwork' ? 'Fieldwork' : req.url === '/Sketches' ? 'Sketches' : 'Index';
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>' + title + '</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
  try {
    const titles = [];
    for (const name of ['Fieldwork', 'Sketches']) {
      const urls = ['Index', name].map((label) => base + label);
      const win = await app.createWindow([...urls, popupUrl]);
      const target = (await app.tabs()).find((t) => t.windowId === win.id && t.url === urls[1])!;
      await page.evaluate((id) => chrome.tabs.update(id, { active: true }), target.id!);
      const popup = app.context.pages().find((p) => p.url() === popupUrl && !p.isClosed())!;
      await popup.reload();
      await popup.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption('window');
      await popup.locator('[data-preset="tomorrow"]').click();
      await expect(popup.getByRole('status')).toContainText('Saved for');
      await popup.close();
      const title = name + ' · Index';
      titles.push(title);
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    }
    await page.getByLabel('Select visible').check();
    await page
      .locator('.bulk-actions')
      .getByRole('button', { name: 'Delete', exact: true })
      .click();
    const picker = page.getByLabel('Recently deleted snooze');
    for (const title of titles) {
      const option = picker.getByRole('option', { name: new RegExp(title) });
      await picker.selectOption((await option.getAttribute('value')) as string);
      const details = page.locator('.trash-actions details');
      await details.locator('summary').click();
      await expect(details.locator('ol')).toContainText(base + title.split(' · ')[0]);
    }
    await page.getByRole('button', { name: 'Restore as paused', exact: true }).click();
    await expect(page.getByRole('heading', { name: titles[1], exact: true })).toBeVisible();
    const onlyDeleted = page.locator('.trash-actions');
    await expect(onlyDeleted.getByText(titles[0], { exact: true })).toBeVisible();
    await onlyDeleted.locator('summary').click();
    await expect(onlyDeleted.locator('ol')).toContainText(base + titles[0].split(' · ')[0]);
    await onlyDeleted.getByRole('button', { name: 'Restore as paused', exact: true }).click();
    await expect(page.getByRole('heading', { name: titles[0], exact: true })).toBeVisible();
    expect((await app.state()).jobs.map((j) => j.status)).toEqual(['paused', 'paused']);
    await page.getByRole('button', { name: 'History', exact: true }).click();
    for (const title of titles)
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
