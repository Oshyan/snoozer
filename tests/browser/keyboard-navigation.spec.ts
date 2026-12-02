import { test, expect, syntheticJob } from './harness';
test('dashboard keyboard follows section, disclosure, result and reverse tab order', async ({
  app,
}) => {
  const p = app.page;
  const jobs = await app.importJobs(
    Array.from({ length: 104 }, (_, i) =>
      syntheticJob(i + 1, { wakeAt: Date.UTC(2038, 1, 1) + i * 60000 }),
    ),
  );
  const settings = p.getByRole('button', { name: 'Settings', exact: true });
  await settings.focus();
  await p.keyboard.press('Enter');
  await expect(p.locator('#content h1')).toBeFocused();
  await p.keyboard.press('Tab');
  await expect(p.locator('.settings-grid input').first()).toBeFocused();
  const save = p.getByRole('button', { name: 'Save settings', exact: true });
  await save.focus();
  await p.keyboard.press('Enter');
  await expect(p.getByRole('status')).toContainText('Settings saved');
  await expect(save).toBeFocused();
  const scheduled = p.getByRole('button', { name: 'Scheduled', exact: true });
  await scheduled.focus();
  await scheduled.press('Enter');
  await expect(p.locator('#content h1')).toBeFocused();
  await p.keyboard.press('Tab');
  await expect(p.locator('input[type=search]')).toBeFocused();
  const more = p.getByRole('button', { name: /Show more/ });
  await more.focus();
  await more.press('Enter');
  const row = p.locator('[data-job-id="' + jobs[100].id + '"]');
  await expect(row.getByRole('checkbox')).toBeFocused();
  await p.keyboard.press('Tab');
  const link = row.getByRole('link').first();
  await expect(link).toBeFocused();
  const oldLink = await link.elementHandle();
  await app.command({ type: 'settings', patch: { sound: true } });
  await expect.poll(() => oldLink!.evaluate((el) => el.isConnected)).toBe(false);
  await expect(link).toBeFocused();
  await p.keyboard.press('Shift+Tab');
  await expect(row.getByRole('checkbox')).toBeFocused();
});
test('filtered Undo reveals and focuses the restored schedule on request', async ({ app }) => {
  const [job] = await app.importJobs([syntheticJob(16, { wakeAt: Date.now() + 86400000 })]);
  const p = app.page;
  const row = p.locator('[data-job-id="' + job.id + '"]');
  await row.getByRole('button', { name: 'Activate' }).click();
  await p.getByLabel('Filter snoozes').selectOption('scheduled');
  await row.getByRole('button', { name: 'Delete' }).click();
  await p.getByRole('button', { name: 'Restore as paused' }).click();
  await expect(p.getByLabel('Filter snoozes')).toHaveValue('scheduled');
  const show = p.getByRole('button', { name: 'Show restored snooze', exact: true });
  await expect(show).toBeFocused();
  await show.press('Enter');
  await expect(row.getByRole('button', { name: 'Activate' })).toBeFocused();
  await expect(p.getByLabel('Filter snoozes')).toHaveValue('paused');
  expect((await app.state()).jobs[0].status).toBe('paused');
});

test('keyboard expansion keeps the same schedule visible when a group member leaves', async ({
  app,
}) => {
  const jobs = await app.importJobs(
    Array.from({ length: 103 }, (_, i) => syntheticJob(i + 1, { wakeAt: Date.UTC(2038, 1, 1) })),
  );
  const p = app.page;
  const grouping = p.getByLabel('Group matching schedules');
  await grouping.press('Space');
  await expect(grouping).toBeEnabled();
  await expect(grouping).toBeFocused();
  const group = p.locator('.schedule-group');
  await group.locator('summary').first().press('Enter');
  await group.getByRole('button', { name: /Show more tabs/ }).press('Enter');
  const rows = group.locator('article.job');
  await expect(rows.nth(100).getByRole('checkbox')).toBeFocused();
  const next = await rows.nth(101).getAttribute('data-job-id');
  await rows.nth(100).getByRole('button', { name: 'Delete' }).press('Enter');
  await expect(rows).toHaveCount(jobs.length - 1);
  await expect(group.locator('[data-job-id="' + next + '"] input[type=checkbox]')).toBeFocused();
});

test('popup shortcut reference, calendar and compact schedule use logical keyboard order', async ({
  app,
}) => {
  const p = await app.context.newPage();
  await p.setViewportSize({ width: 460, height: 600 });
  await p.goto('chrome-extension://' + app.id + '/popup.html');
  const shortcuts = p.getByRole('button', { name: 'Keyboard shortcuts', exact: true });
  await shortcuts.press('Enter');
  await p.keyboard.press('Tab');
  await expect(p.getByRole('button', { name: 'Edit keyboard shortcuts' })).toBeFocused();
  await p.keyboard.press('Escape');
  await expect(shortcuts).toBeFocused();
  const day = p.locator('.month-grid button[tabindex="0"]');
  await p.getByRole('button', { name: 'Next month', exact: true }).press('Enter');
  await p.getByRole('button', { name: 'Previous month', exact: true }).press('Enter');
  await expect(day).toBeFocused();
  await p.keyboard.press('ArrowRight');
  await expect(day).toBeFocused();
  await p.keyboard.press('Enter');
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  const custom = p.locator('.custom-schedule summary');
  await custom.focus();
  await p.keyboard.press('Tab');
  const submit = p.getByRole('button', { name: 'Snooze', exact: true });
  await expect(submit).toBeFocused();
  await p.keyboard.press('Tab');
  const repeat = p.getByLabel('Repeat this snooze');
  await expect(repeat).toBeFocused();
  await p.keyboard.press('Tab');
  await expect(p.getByLabel('Wake date', { exact: true })).toBeFocused();
  await p.keyboard.press('Shift+Tab');
  await expect(repeat).toBeFocused();
  await p.keyboard.press('Shift+Tab');
  await expect(submit).toBeFocused();
});

test('an expanded window keeps keyboard focus on the same member after a dashboard update', async ({
  app,
}) => {
  const first = 'https://example.com/first',
    second = 'https://example.com/second';
  const job = await app.captureWindow([first, second]);
  const p = app.page;
  const row = p.locator('[data-job-id="' + job.id + '"]');
  await row.locator('summary').press('Enter');
  const link = row.getByRole('link', { name: second, exact: true });
  await link.focus();
  const old = await link.elementHandle();
  await app.command({ type: 'settings', patch: { sound: true } });
  await expect.poll(() => old!.evaluate((el) => el.isConnected)).toBe(false);
  await expect(link).toBeFocused();
  await p.keyboard.press('Shift+Tab');
  await expect(row.getByRole('link', { name: first, exact: true })).toBeFocused();
});
