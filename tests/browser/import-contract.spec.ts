import { emptyState, type ImportPreview } from '../../src/core/model';
import { test, expect, syntheticJob } from './harness';

const future = Date.now() + 7 * 86400000;

test('preview distinguishes browser-startup triggers and month-end policies in the same import', async ({
  app,
}) => {
  const page = app.page;
  await app.command({ type: 'settings', patch: { timezone: 'UTC' } });
  const january = Date.UTC(2040, 0, 31, 9);
  const record = {
    timeCreated: Date.UTC(2040, 0, 1),
    wakeUpTime: january,
    url: 'https://example.com/reading',
  };
  const input = [
    { ...record, title: 'Next launch', startUp: true },
    { ...record, title: 'Each launch', repeat: { type: 'startup' } },
    {
      ...record,
      title: 'Skip short months',
      repeat: { type: 'monthly', time: [9, 0], monthly: [31] },
    },
    {
      title: 'Last available day',
      when: january,
      sleepStart: record.timeCreated,
      url: record.url,
      period: { type: 'monthly', hour: 9, day: 30 },
    },
    {
      title: 'Unsupported reading',
      url: 'chrome://bookmarks/',
      when: january,
      sleepStart: record.timeCreated,
    },
    {
      title: 'Overdue reading',
      url: 'https://example.com/overdue-reading',
      when: Date.now() - 60000,
      sleepStart: Date.now() - 3600000,
    },
  ];
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByLabel('Export contents').fill(JSON.stringify(input));
  await page.getByRole('button', { name: 'Preview import' }).click();
  await expect(
    page.getByRole('heading', { name: '5 snoozes · 1 record preserved for review' }),
  ).toBeVisible();
  expect((await app.state()).jobs).toHaveLength(0);
  const rows = page.locator('.import-schedule-preview li');
  await expect(rows.nth(0)).toHaveText('Next launch · 1 tab · Next browser startup');
  await expect(rows.nth(1)).toHaveText('Each launch · 1 tab · Every browser startup');
  await expect(rows.nth(2)).toContainText('Missing dates are skipped.');
  await expect(rows.nth(3)).toContainText('Missing dates use the last day of the month.');
  await page.getByRole('button', { name: 'Import paused' }).click();
  await expect(page.getByRole('status')).toContainText('Imported paused');
  const retained = page.getByText('1 preserved record needs review', { exact: true });
  await expect(retained).toBeVisible();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(retained).toBeVisible();
  await retained.click();
  await expect(page.locator('details[open]')).toContainText('Unsupported');
  const jobs = (await app.state()).jobs;
  expect(jobs.every((job) => job.status === 'paused')).toBe(true);
  await app.command({ type: 'reconcile' });
  expect((await app.tabs()).some((tab) => tab.url === jobs[4].members[0].url)).toBe(false);
  await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
  await page.locator(`[data-job-id="${jobs[2].id}"]`).getByRole('button', { name: 'Edit' }).click();
  const form = page.locator('form.editor');
  await expect(form.getByText(/Missing dates are skipped/)).toBeVisible();
  await form.getByLabel('Pattern').selectOption('yearly');
  await expect(form.getByText(/Missing dates use the last day/)).toBeVisible();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await app.command({ type: 'wake', ids: [jobs[2].id, jobs[3].id], consume: true });
  await expect
    .poll(async () => (await app.state()).jobs.slice(2, 4).map((job) => job.wakeAt))
    .toEqual([Date.UTC(2040, 2, 31, 9), Date.UTC(2040, 1, 29, 9)]);
});
test('Snoozz preview discloses the destination change for selected tabs', async ({ app }) => {
  const selection = {
    title: 'Reading selection',
    timeCreated: future - 86400000,
    wakeUpTime: future,
    selection: true,
    tabs: [{ title: 'Article', url: 'https://example.com/article' }],
  };
  const records = [
    { ...selection, newWindow: true },
    { ...selection, selection: false },
    { ...selection, opened: true },
  ];
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  const preview = page.getByRole('button', { name: 'Preview import' });
  const warning = page.getByText(/Snoozz tab selection.*existing window/);
  await page.getByLabel('Export contents').fill(JSON.stringify(records));
  await preview.click();
  await expect(page.getByRole('button', { name: 'Import paused' })).toBeVisible();
  await expect(warning).toHaveCount(0);
  await page.getByLabel('Export contents').fill(JSON.stringify([...records, selection]));
  await preview.click();
  await expect(warning).toHaveText(
    '1 Snoozz tab selection was set to wake in an existing window. In Snoozer, the tabs in each selection will wake together in a new window.',
  );
  await expect(warning).toBeVisible();
  expect((await app.state()).jobs).toHaveLength(0);
});

const recurring = {
  title: 'Monthly reading',
  url: 'https://example.com/monthly-reading',
  when: future,
  sleepStart: future - 86400000,
  type: 'periodically',
  period: { type: 'monthly', day: 8, hour: 9 },
};

test('a settings change requires a new import preview before saving a legacy recurring schedule', async ({
  app,
}) => {
  const page = app.page;
  await app.command({ type: 'settings', patch: { timezone: 'UTC' } });
  await page.reload();
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByLabel('Export contents').fill(JSON.stringify([recurring]));
  await page.getByRole('button', { name: 'Preview import' }).click();
  await expect(page.getByText(/Monthly reading ·/)).toBeVisible();
  await app.command({ type: 'settings', patch: { timezone: 'Asia/Tokyo' } });
  await page.getByRole('button', { name: 'Import paused' }).click();
  await expect(page.getByText(/schedules or matching records changed/i)).toBeVisible();
  expect((await app.state()).jobs).toHaveLength(0);
  await page.getByRole('button', { name: 'Preview import' }).click();
  await page.getByRole('button', { name: 'Import paused' }).click();
  await expect
    .poll(async () => (await app.state()).jobs.map((job) => [job.status, job.recurrence?.timezone]))
    .toEqual([['paused', 'Asia/Tokyo']]);
});

test('editing just a monthly job title leaves changed-export overlap detection intact', async ({
  app,
}) => {
  const text = JSON.stringify([recurring]);
  await app.command({ type: 'import', text });
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Title', { exact: true }).fill('Renamed series');
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await app.state()).jobs[0].title).toBe('Renamed series');
  const changed = JSON.stringify([recurring], null, 2);
  const plan = (await app.command({ type: 'preview-import', text: changed })).data as ImportPreview;
  expect(plan.conflicts).toHaveLength(1);
  await expect(app.command({ type: 'import', text: changed, planId: plan.planId })).rejects.toThrow(
    'overlaps',
  );
  expect((await app.state()).jobs).toHaveLength(1);
});

test('conflict consent cannot widen while the import preview is open', async ({ app }) => {
  const a = syntheticJob(301, { wakeAt: future }),
    b = syntheticJob(302, { wakeAt: future });
  await app.importJobs([a]);
  const state = emptyState();
  state.jobs = [a, b];
  const text = JSON.stringify({ format: 'snoozer', version: 1, state });
  const preview = async () =>
    (await app.command({ type: 'preview-import', text })).data as ImportPreview;
  const approved = await preview();
  expect(approved.conflicts).toHaveLength(1);
  await app.importJobs([b]);
  await expect(
    app.command({ type: 'import', text, allowDuplicates: true, planId: approved.planId }),
  ).rejects.toThrow('Preview the import again');
  expect((await app.state()).jobs).toHaveLength(2);
  const current = await preview();
  expect(current.conflicts).toHaveLength(2);
  await app.stopWorker();
  await app.command({ type: 'import', text, allowDuplicates: true, planId: current.planId });
  expect((await app.state()).jobs.map((job) => job.status)).toEqual(Array(4).fill('paused'));
});

test('older deep source evidence survives native full restore, deletion and a second restore', async ({
  app,
}) => {
  const state = emptyState();
  let source: unknown = 'original metadata';
  for (let i = 0; i < 127; i++) source = { prior: source };
  const job = syntheticJob(303, { wakeAt: future, provenance: source });
  state.jobs = [job];
  const result = await app.page.evaluate(
    async ({ text, id, sourceText }) => {
      const run = async (command: object) => {
        const reply = await chrome.runtime.sendMessage(command);
        if (!reply.ok) throw new Error(reply.error);
        return reply.data;
      };
      await run({ type: 'restore-archive', text });
      await run({ type: 'delete', ids: [id] });
      const first = await run({ type: 'export' });
      await run({ type: 'restore-archive', text: JSON.stringify(first) });
      const second = await run({ type: 'export' });
      return {
        first: JSON.stringify(first.state.trash[0].job.provenance) === sourceText,
        history: JSON.stringify(second.state.history[0].job.provenance) === sourceText,
        trash: JSON.stringify(second.state.trash[0].job.provenance) === sourceText,
        status: second.state.trash[0].job.status,
      };
    },
    {
      text: JSON.stringify({ format: 'snoozer', version: 1, state }),
      id: job.id,
      sourceText: JSON.stringify(source),
    },
  );
  expect(result).toEqual({ first: true, history: true, trash: true, status: 'paused' });
});

test('preview shows the worker’s current clocks and preserves an untouched grouping preference', async ({
  app,
}) => {
  const page = app.page;
  await app.command({
    type: 'settings',
    patch: { morning: '09:00', timezone: 'UTC', groupMatchingSchedules: false },
  });
  await page.reload();
  await page.getByRole('button', { name: 'Import & backups' }).click();
  const record = {
    timeCreated: Date.UTC(2040, 0, 1),
    wakeUpTime: Date.UTC(2040, 0, 2),
    url: 'https://example.com/reading',
  };
  await page.getByLabel('Export contents').fill(
    JSON.stringify([
      { ...record, title: 'Linked clock', repeat: { type: 'daily_morning' } },
      { ...record, title: 'One-time reminder' },
    ]),
  );
  await app.command({
    type: 'settings',
    patch: { morning: '11:30', timezone: 'Asia/Tokyo', groupMatchingSchedules: true },
  });
  await page.getByRole('button', { name: 'Preview import' }).click();
  const preview = page.locator('.import-schedule-preview');
  await expect(preview.getByText(/Linked clock/)).toContainText('morning (11:30)');
  await expect(preview.getByText(/One-time reminder/)).toContainText('GMT+09:00');
  await page.getByRole('button', { name: 'Import paused' }).click();
  await expect(page.getByRole('status')).toContainText('Imported paused');
  const state = await app.state();
  expect(state.jobs.map((job) => job.status)).toEqual(['paused', 'paused']);
  expect(state.jobs[0].recurrence).toMatchObject({ timezone: 'Asia/Tokyo', timeSource: 'morning' });
  expect(state.settings).toMatchObject({ morning: '11:30', groupMatchingSchedules: true });

  const grouping = page.getByLabel('Group matching schedules in the list after import');
  await expect(grouping).toBeChecked();
  await grouping.uncheck();
  await page.getByRole('button', { name: 'Preview import' }).click();
  await page.getByRole('button', { name: 'Import paused' }).click();
  await expect(page.getByRole('status')).toContainText('already imported');
  expect((await app.state()).settings.groupMatchingSchedules).toBe(false);
});

test('a complete archive with ambiguous history identities cannot replace current data', async ({
  app,
}) => {
  await app.importJobs([syntheticJob(310)]);
  const before = await app.state();
  const archive = emptyState();
  archive.history = [311, 312].map((index) => ({
    job: syntheticJob(index),
    id: 'shared-history-id',
    action: 'woke',
    at: future,
  }));
  const page = app.page;
  await page.reload();
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page.getByText('Restore a complete Snoozer backup', { exact: true }).click();
  const file = page.getByLabel('Snoozer archive', { exact: true });
  await file.setInputFiles({
    name: 'example.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'snoozer', version: 1, state: archive })),
  });
  await page.getByLabel('I exported the recovery data and want to replace it').check();
  await page.getByRole('button', { name: 'Restore archive paused' }).click();
  await expect(page.getByRole('status')).toContainText('Duplicate history entry IDs');
  expect(await app.state()).toEqual(before);
});

test('every preserved record is reachable in preview and after import', async ({ app }) => {
  const when = Date.now() + 86400000;
  const row = {
    timeCreated: when - 172800000,
    wakeUpTime: when,
    url: 'https://example.com/reading',
  };
  const past = Array.from({ length: 100 }, (_, i) => ({
    ...row,
    title: 'Archived ' + i,
    opened: true,
  }));
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  await page
    .getByLabel('Export contents')
    .fill(
      JSON.stringify([
        ...past,
        { ...row, url: 'chrome://bookmarks/', title: 'Saved bookmarks' },
        row,
      ]),
    );
  await page.getByRole('button', { name: 'Preview import' }).click();
  const next = page.getByRole('button', { name: 'Next records' });
  for (let i = 0; i < 10; i++) await next.click();
  await expect(page.getByText('101–101 of 101')).toBeVisible();
  await expect(page.getByText(/Saved bookmarks.*chrome:\/\/bookmarks/)).toBeVisible();
  await page.getByRole('button', { name: 'Import paused' }).click();
  await page.getByText('101 preserved records need review').click();
  await next.click();
  await expect(page.getByText(/Saved bookmarks.*chrome:\/\/bookmarks/)).toBeVisible();
  await expect(next).toBeDisabled();
  await page.getByRole('button', { name: 'Previous records' }).click();
  await expect(page.getByText('1–100 of 101')).toBeVisible();
});

test('a corrected preview retires its earlier error and repeated snapshot reviews have one confirmation', async ({
  app,
}) => {
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  const text = page.getByLabel('Export contents');
  const preview = page.getByRole('button', { name: 'Preview import' });
  await text.fill('{');
  await preview.click();
  await expect(page.getByRole('status')).toContainText('not valid JSON');
  await text.fill(
    JSON.stringify([
      {
        title: 'Example reading',
        url: 'https://example.com/read',
        when: Date.now() + 86400000,
        sleepStart: Date.now(),
      },
    ]),
  );
  await preview.click();
  await expect(page.getByRole('button', { name: 'Import paused' })).toBeVisible();
  await expect(page.getByRole('status', { includeHidden: true })).not.toContainText(
    'not valid JSON',
  );
  await page.getByRole('button', { name: 'Import paused' }).click();
  await expect(page.getByRole('status')).toContainText('Imported paused.');
  await page.getByRole('button', { name: 'Show local backups' }).click();
  const review = page.getByRole('button', { name: 'Review restore' }).first();
  await review.click();
  await review.click();
  await expect(page.getByRole('button', { name: 'Restore paused', exact: true })).toHaveCount(1);
});

test('a complete restore displays matching paused schedules together before activation', async ({
  app,
}) => {
  const archive = emptyState();
  archive.settings.groupMatchingSchedules = true;
  archive.jobs = [syntheticJob(1, { wakeAt: future }), syntheticJob(2, { wakeAt: future })];
  await app.command({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state: archive }),
  });
  await app.page.reload();
  await expect(app.page.locator('.schedule-group')).toHaveCount(1);
  await expect(app.page.getByRole('button', { name: 'Wake now', exact: true })).not.toBeVisible();
  expect((await app.state()).jobs.map((j) => [j.status, j.error])).toEqual([
    ['paused', undefined],
    ['paused', undefined],
  ]);
});

test('both file pickers advertise JSON and TXT; malformed files invalidate the previous preview', async ({
  app,
}) => {
  const page = app.page;
  await page.getByRole('button', { name: 'Import & backups' }).click();
  for (const label of ['Choose an export', 'Snoozer archive']) {
    await expect(page.getByLabel(label, { exact: true })).toHaveAttribute('accept', '.json,.txt');
  }
  const file = page.getByLabel('Choose an export');
  const preview = page.getByRole('button', { name: 'Preview import' });
  const commit = page.getByRole('button', { name: 'Import paused' });
  const row = {
    title: 'Example reminder',
    url: 'https://example.com/reading',
    timeCreated: future - 86400000,
    wakeUpTime: future,
  };
  await file.setInputFiles({
    name: 'snoozes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(JSON.stringify([row])),
  });
  await preview.click();
  await expect(commit).toBeVisible();
  const invalidBytes = Buffer.concat([
    Buffer.from('[{"title":"'),
    Buffer.from([255]),
    Buffer.from('"}]'),
  ]);
  await file.setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: invalidBytes,
  });
  await expect(page.getByRole('status')).toContainText('UTF-8');
  await expect(commit).toHaveCount(0);
  await expect(page.getByLabel('Export contents')).toBeEmpty();
  await file.setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Ordinary text'),
  });
  await preview.click();
  await expect(page.getByRole('status')).toContainText('not valid JSON');
  await expect(commit).toHaveCount(0);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('native additive preview, activation and local snapshot preserve the reviewed distinction', async ({
  app,
}) => {
  const backup = emptyState();
  const page = app.page;
  for (const [index, status] of (['scheduled', 'paused'] as const).entries())
    backup.jobs.push(syntheticJob(index, { wakeAt: Date.now() + 30 * 86400000, status }));
  const data = page.getByRole('button', { name: 'Import & backups', exact: true });
  const scheduled = page.getByRole('button', { name: 'Scheduled', exact: true });
  await data.click();
  await page
    .getByLabel('Export contents')
    .fill(JSON.stringify({ format: 'snoozer', version: 1, state: backup }));
  await page.getByRole('button', { name: 'Preview import' }).click();
  const preview = page.locator('.import-schedule-preview');
  await expect(preview).toContainText('Example 0 · In backup: scheduled');
  await expect(preview).toContainText('Example 1 · In backup: paused');
  await page.getByRole('button', { name: 'Import paused' }).click();
  await scheduled.click();
  const filter = page.getByLabel('Filter snoozes');
  await filter.selectOption('backup-scheduled');
  await expect(page.locator('article.job')).toHaveCount(1);
  await page.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(page.locator('article.job')).toHaveCount(0);
  await filter.selectOption('all');
  await expect(page.locator('article.job')).toHaveCount(2);
  await app.command({ type: 'settings', patch: { sound: true } });
  await data.click();
  await page.getByRole('button', { name: 'Show local backups' }).click();
  await page
    .locator('.backup-row')
    .filter({ hasText: '2 jobs' })
    .first()
    .getByRole('button', { name: 'Review restore' })
    .click();
  await page.getByLabel('I exported my current state and want to restore this snapshot.').check();
  await page.getByRole('button', { name: 'Restore paused', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Snapshot restored');
  await scheduled.click();
  await expect(page.locator('article.job').filter({ hasText: 'Example 0' })).toContainText(
    'In backup: scheduled',
  );
  await expect(page.locator('article.job').filter({ hasText: 'Example 1' })).toContainText(
    'In backup: paused',
  );
  expect((await app.state()).jobs.map((j) => j.status)).toEqual(['paused', 'paused']);
});
