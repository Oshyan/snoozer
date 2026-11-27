import { emptyState, type Recurrence } from '../../src/core/model';
import { expect, syntheticJob, test } from './harness';

function weeklyMorning() {
  const date = new Date(Date.now() + 3 * 86400000);
  date.setUTCHours(9, 0, 0, 0);
  const rule: Recurrence = {
    frequency: 'weekly',
    weekdays: [date.getUTCDay()],
    time: '09:00',
    timeSource: 'morning',
    timezone: 'UTC',
  };
  return { rule, at: date.getTime() };
}

test('an end-date edit keeps the generated next wake linked to the morning setting', async ({
  app,
}) => {
  const { rule, at } = weeklyMorning();
  const [job] = await app.importJobs([syntheticJob(1, { recurrence: rule })]);
  await app.command({ type: 'activate', ids: [job.id] });
  await app.command({ type: 'reconcile' });
  expect((await app.state()).jobs[0].wakeAt).toBe(at);
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  const until = new Date(at + 30 * 86400000).toISOString().slice(0, 10);
  await app.page.getByLabel('Last date (optional)').fill(until);
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await app.state()).jobs[0].recurrence?.until).toBe(until);
  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  await app.page.getByLabel('Morning', { exact: true }).fill('07:00');
  await app.page.getByRole('button', { name: 'Save settings' }).click();
  await expect.poll(async () => (await app.state()).jobs[0].wakeAt).toBe(at - 7200000);
  await app.stopWorker();
  expect(await app.page.evaluate(() => chrome.alarms.get('due'))).toMatchObject({
    scheduledTime: at - 7200000,
  });
});

test('an additive copy retains the exact cutoff enforced on its exported series', async ({
  app,
}) => {
  const { rule, at } = weeklyMorning();
  rule.untilInstant = at + 3600000;
  const [job] = await app.importJobs([syntheticJob(2, { recurrence: rule })]);
  await app.command({ type: 'activate', ids: [job.id] });
  await app.command({ type: 'reconcile' });
  await app.command({ type: 'settings', patch: { morning: '11:00' } });
  expect((await app.state()).jobs[0].status).toBe('paused');
  expect((await app.raw({ type: 'activate', ids: [job.id] })).ok).toBe(false);
  const archive = JSON.stringify((await app.command({ type: 'export' })).data);
  await app.command({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state: emptyState() }),
  });
  await app.command({ type: 'import', text: archive });
  await app.page.reload();
  await app.page
    .locator('article.job')
    .getByRole('button', { name: 'Activate', exact: true })
    .click();
  await expect(app.page.getByRole('status')).toContainText('cutoff');
  await app.stopWorker();
  expect((await app.state()).jobs[0].status).toBe('paused');
  expect(await app.page.evaluate(() => chrome.alarms.get('due'))).toBeUndefined();
});

test('switching a startup snooze to a date validates the displayed deadline immediately', async ({
  app,
}) => {
  const [job] = await app.importJobs([
    syntheticJob(3, { wakeAt: Date.now() - 86400000, wakeOnStartup: true }),
  ]);
  const page = app.page;
  await page.reload();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const trigger = page.getByLabel('Wake trigger');
  const save = page.getByRole('button', { name: 'Save changes' });
  await trigger.selectOption('calendar');
  await expect(page.locator('.date-preview.error')).toContainText(/future/i);
  await expect(save).toBeDisabled();
  await trigger.selectOption('startup');
  await expect(save).toBeEnabled();
  await trigger.selectOption('calendar');
  await page
    .getByLabel('Wake date', { exact: true })
    .fill(new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10));
  await expect(page.locator('.date-preview.error')).toHaveCount(0);
  await save.click();
  await expect
    .poll(async () => (await app.state()).jobs.find((j) => j.id === job.id)?.wakeOnStartup ?? false)
    .toBe(false);
  expect((await app.state()).jobs[0].wakeAt).toBeGreaterThan(Date.now());
});

test('a cutoff warning follows current eligibility while reactivation stays explicit', async ({
  app,
}) => {
  const { rule, at } = weeklyMorning();
  rule.untilInstant = at + 3600000;
  const [job] = await app.importJobs([syntheticJob(1, { recurrence: rule })]);
  const p = app.page;
  await p.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect.poll(async () => (await app.state()).jobs[0]?.wakeAt).toBe(at);
  const setMorning = async (value: string) => {
    await p.getByRole('button', { name: 'Settings', exact: true }).click();
    await p.getByLabel('Morning', { exact: true }).fill(value);
    await p.getByRole('button', { name: 'Save settings' }).click();
    await expect(p.getByRole('status')).toContainText('Settings saved');
    await p.getByRole('button', { name: 'Scheduled', exact: true }).click();
  };
  await setMorning('11:00');
  await expect(p.locator('.job .notice')).toContainText('outside this schedule');
  await setMorning('09:00');
  await expect(p.locator('.job .notice')).toHaveCount(0);
  expect((await app.state()).jobs.find((x) => x.id === job.id)?.status).toBe('paused');
  await p.getByRole('button', { name: 'Activate', exact: true }).click();
  const after = (await app.state()).jobs[0];
  expect(after.status).toBe('scheduled');
  expect(after.wakeAt).toBe(at);
});
