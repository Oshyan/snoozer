import { test, expect, syntheticJob } from './harness';

test('a focused list keeps the caret and filters while new and removed snoozes appear', async ({
  app,
}) => {
  const page = app.page;
  const search = page.getByLabel('Search snoozes');
  const filter = page.getByLabel('Filter snoozes');
  await filter.selectOption('paused');
  await search.fill('Example');
  await search.press('ArrowLeft');
  const caret = await search.evaluate((field: HTMLInputElement) => field.selectionStart);
  await expect(page.locator('article.job')).toHaveCount(0);
  const [first, second] = await app.importJobs([syntheticJob(1), syntheticJob(2)]);
  await expect(page.locator('article.job')).toHaveCount(2);
  await expect(search).toBeFocused();
  expect(await search.evaluate((field: HTMLInputElement) => field.selectionStart)).toBe(caret);
  await filter.focus();
  await app.command({ type: 'delete', ids: [first.id] });
  await expect(page.locator('article.job')).toHaveCount(1);
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue('paused');
  await expect(search).toHaveValue('Example');
  const edit = page
    .locator('[data-job-id="' + second.id + '"]')
    .getByRole('button', { name: 'Edit' });
  await edit.click();
  const title = page.getByLabel('Title', { exact: true });
  await title.fill('Unsubmitted');
  await app.importJobs([syntheticJob(3)]);
  await expect(page.locator('article.job')).toHaveCount(2);
  await expect(title).toHaveValue('Unsubmitted');
  await expect(title).toBeFocused();
  await title.fill(second.title);
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Snooze history' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the current section is a no-op even while its form has edits', async ({ app }) => {
  const p = app.page;
  const settings = p.getByRole('button', { name: 'Settings', exact: true });
  await settings.click();
  const morning = p.getByLabel('Morning', { exact: true });
  const original = await morning.inputValue();
  await morning.fill('07:21');
  await settings.click();
  await expect(p.getByRole('dialog')).toHaveCount(0);
  await expect(morning).toHaveValue('07:21');
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await p.getByRole('button', { name: 'Keep editing' }).click();
  await morning.fill(original);
  await p.getByRole('button', { name: 'Import & backups' }).click();
  const contents = p.getByLabel('Export contents');
  await contents.fill('unfinished');
  await contents.fill('');
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await expect(p.getByRole('heading', { name: 'Snooze history' })).toBeVisible();
});

test('reverting a shortcut layout or cancelling a new shortcut clears its draft', async ({
  app,
}) => {
  const q = await app.context.newPage();
  await q.goto('chrome-extension://' + app.id + '/popup.html');
  const customize = q.getByRole('button', { name: 'Customize shortcuts' });
  await customize.click();
  const first = q.locator('button[data-direction="down"]').first();
  const key = await first.getAttribute('data-key');
  await first.click();
  await q.locator('button[data-key="' + key + '"][data-direction="up"]').click();
  await app.page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(app.page.getByRole('heading', { name: 'Snooze history' })).toBeVisible();
  await q.getByRole('button', { name: 'Add shortcut' }).click();
  await q.getByLabel('Shortcut name').fill('Unfinished shortcut');
  await q.getByRole('button', { name: 'Cancel', exact: true }).click();
  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(app.page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
});

test('a reverted time edit saves only the renamed title and retains the exact imported wake', async ({
  app,
}) => {
  const [original] = await app.importJobs([
    syntheticJob(4, {
      wakeAt: Date.UTC(2037, 3, 12, 17, 23, 49, 532),
      recurrence: { frequency: 'daily', time: '17:23', timezone: 'UTC' },
    }),
  ]);
  const p = app.page;
  await p.getByRole('button', { name: 'Edit', exact: true }).click();
  const clock = p.getByLabel('Wake time', { exact: true });
  const previous = await clock.inputValue();
  await clock.fill('19:47');
  await clock.fill(previous);
  await p.getByLabel('Title', { exact: true }).fill('Renamed example');
  await p.getByRole('button', { name: 'Save changes' }).click();
  await expect(p.getByRole('status')).toContainText('Snooze updated.');
  const [saved] = (await app.state()).jobs;
  expect(saved).toEqual({
    ...original,
    title: 'Renamed example',
    revision: original.revision + 1,
    updatedAt: saved.updatedAt,
  });
});

test('History shows new wakes while an open resnooze retains its reviewed date and template', async ({
  app,
}) => {
  const jobs = await app.importJobs([syntheticJob(31), syntheticJob(32)]);
  await app.command({ type: 'wake', ids: [jobs[0].id] });
  await app.waitForUrls([jobs[0].members[0].url]);
  const p = app.page;
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await p.getByRole('button', { name: 'Snooze again' }).click();
  const editor = p.locator('.editor');
  const date = editor.locator('input[type="datetime-local"]');
  await date.fill('2037-04-12T19:47');
  await app.command({ type: 'wake', ids: [jobs[1].id] });
  await app.waitForUrls([jobs[1].members[0].url]);
  await expect(p.locator('article.job')).toHaveCount(2);
  await expect(editor).toContainText(jobs[0].title);
  await expect(date).toHaveValue('2037-04-12T19:47');
  await expect(date).toBeFocused();
  await p.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(p.locator('article.job')).toHaveCount(2);
});

test('Import & backups updates saved records while preserving the input under review', async ({
  app,
}) => {
  const p = app.page;
  await p.getByRole('button', { name: 'Import & backups' }).click();
  const draft = p.getByLabel('Export contents');
  await draft.fill('Unfinished import');
  const first = (await app.state()).quarantine.length;
  await app.importJobs([syntheticJob(41)]);
  const count = (await app.state()).quarantine.length;
  expect(count).toBeGreaterThan(first);
  await expect(
    p.getByText(
      count + (count === 1 ? ' preserved record needs review' : ' preserved records need review'),
      { exact: true },
    ),
  ).toBeVisible();
  await expect(draft).toHaveValue('Unfinished import');
  await expect(draft).toBeFocused();
});

test('a live snapshot list can advance while its open restore confirmation stays bound to the reviewed backup', async ({
  app,
}) => {
  const [job] = await app.importJobs([syntheticJob(42)]);
  const p = app.page;
  await p.getByRole('button', { name: 'Import & backups' }).click();
  await p.getByRole('button', { name: 'Show local backups' }).click();
  const top = p.locator('.backup-row').first();
  const label = await top.locator('span').innerText();
  await top.getByRole('button', { name: 'Review restore' }).click();
  const acknowledge = p.getByLabel(
    'I exported my current state and want to restore this snapshot.',
  );
  await acknowledge.check();
  const confirmation = acknowledge.locator('xpath=ancestor::div[contains(@class,"notice")]');
  const description = await confirmation.locator('p').innerText();
  await app.command({ type: 'wake', ids: [job.id] });
  await app.waitForUrls([job.members[0].url]);
  await expect(top.locator('span')).not.toHaveText(label);
  await expect(confirmation.locator('p')).toHaveText(description);
  await expect(acknowledge).toBeChecked();
  await p.getByRole('button', { name: 'Restore paused' }).click();
  await expect(p.getByRole('status')).toContainText(/changed|review/i);
  expect((await app.state()).history).toHaveLength(1);
});

test('list actions retain keyboard position through status changes, filtering and bulk updates', async ({
  app,
}) => {
  const jobs = await app.importJobs(
    [10, 11, 12].map((i) => syntheticJob(i, { wakeAt: Date.now() + i * 86_400_000 })),
  );
  await app.command({ type: 'activate', ids: jobs.map((j) => j.id) });
  const p = app.page;
  const row = p.locator('[data-job-id="' + jobs[1].id + '"]');
  const pause = row.getByRole('button', { name: 'Pause', exact: true });
  const activate = row.getByRole('button', { name: 'Activate', exact: true });
  await pause.press('Enter');
  await expect(activate).toBeFocused();
  await activate.press('Space');
  await expect(pause).toBeFocused();
  await pause.press('Tab');
  await expect(row.getByRole('button', { name: 'Delete', exact: true })).toBeFocused();
  await p.getByLabel('Filter snoozes').selectOption('scheduled');
  await pause.press('Enter');
  await expect(row).toHaveCount(0);
  const remaining = p.locator('article.job');
  await expect(remaining.nth(1).getByRole('checkbox')).toBeFocused();
  await p.getByLabel('Select visible').check();
  await p
    .locator('.bulk-actions')
    .getByRole('button', { name: 'Pause', exact: true })
    .press('Enter');
  await expect(p.getByRole('status')).toContainText('Selected snoozes paused');
  const bulkPause = p.locator('.bulk-actions').getByRole('button', { name: 'Pause', exact: true });
  await expect(bulkPause).toBeHidden();
  await expect(p.getByLabel('Search snoozes')).toBeFocused();
  await p.getByLabel('Filter snoozes').selectOption('paused');
  await p.getByLabel('Select visible').check();
  await p
    .locator('.bulk-actions')
    .getByRole('button', { name: 'Activate', exact: true })
    .press('Enter');
  await expect(p.getByRole('status')).toContainText('Selected snoozes activated');
  await p.getByLabel('Filter snoozes').selectOption('all');
  await p.getByLabel('Select visible').check();
  await bulkPause.press('Enter');
  await expect(bulkPause).toBeHidden();
  await expect(p.getByLabel('Select visible')).toBeFocused();
});
