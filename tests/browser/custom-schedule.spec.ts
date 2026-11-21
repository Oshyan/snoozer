import { test, expect } from './harness';

test('custom scheduling picks a city, changes days in one click and saves the selected wall time', async ({
  app,
}, testInfo) => {
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await popup.evaluate(async () => {
    await chrome.tabs.create({ active: true, url: 'https://example.com/custom-schedule' });
  });
  await app.waitForUrls(['https://example.com/custom-schedule']);
  await popup.reload();
  await popup
    .locator('summary')
    .filter({ hasText: /custom/i })
    .click();
  const zone = popup.getByRole('combobox', { name: 'Time zone', exact: true });
  await zone.selectOption('Asia/Tokyo');
  const custom = popup.locator('form').filter({ has: zone });
  await custom.getByRole('button', { name: 'In a week', exact: true }).click();
  const date = custom.getByLabel('Wake date', { exact: true });
  const dateInTokyo = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(
    Date.now() + 7 * 86400000,
  );
  await expect(date).toHaveValue(dateInTokyo);
  await custom.getByLabel('Wake time', { exact: true }).fill('13:17');
  const repeat = custom.getByLabel('Repeat this snooze', { exact: true });
  await repeat.check();
  await expect(date).toBeHidden();
  await expect(custom.getByLabel('Time', { exact: true })).toHaveValue('13:17');
  await repeat.uncheck();
  await expect(date).toHaveValue(dateInTokyo);
  await popup.getByRole('main').screenshot({ path: testInfo.outputPath('custom-schedule.png') });
  await custom.locator('button[type="submit"]').click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const jobs = (await app.state()).jobs;
  expect(jobs).toHaveLength(1);
  expect(jobs[0].wakeAt).toBe(Date.parse(`${dateInTokyo}T13:17:00+09:00`));
});

test('editing retains a saved time zone alias and exact first instant', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/custom-edit'], true);
  const rule = { ...job.recurrence!, timezone: 'US/Eastern' };
  await app.command({ type: 'edit', id: job.id, patch: { recurrence: rule } });
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(app.page.getByRole('combobox', { name: 'Time zone', exact: true })).toHaveValue(
    'US/Eastern',
  );
  await app.page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Snooze updated');
  const edited = (await app.state()).jobs[0];
  expect(edited.wakeAt).toBe(job.wakeAt);
  expect(edited.recurrence).toEqual(rule);
});
