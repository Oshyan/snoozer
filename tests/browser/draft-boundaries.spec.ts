import { test, expect, syntheticJob } from './harness';

test('an independent action requires consent before discarding an edit or spending its occurrence', async ({
  app,
}) => {
  const [job] = await app.importJobs([
    syntheticJob(1, { recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
  ]);
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Title', { exact: true }).fill('Unsubmitted change');
  const consume = app.page.getByRole('button', { name: 'Open and consume next occurrence' });
  await consume.click();
  await app.page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(app.page.getByLabel('Title', { exact: true })).toHaveValue('Unsubmitted change');
  expect((await app.state()).history).toHaveLength(0);
  await consume.click();
  await app.page.getByRole('button', { name: 'Discard and continue' }).click();
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  expect((await app.state()).jobs[0].title).toBe(job.title);
});

test('dirty forms are owned by their window and close releases the draft', async ({ app }) => {
  const p = app.page;
  const other = await app.context.newPage();
  await other.goto('chrome-extension://' + app.id + '/dashboard.html#settings');
  const morning = other.getByLabel('Morning', { exact: true });
  const saved = await morning.inputValue();
  await morning.fill('11:12');
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await expect(p.getByRole('dialog')).toContainText('another Snoozer window');
  await p.getByRole('button', { name: 'Keep editing' }).click();
  await expect(morning).toHaveValue('11:12');
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await morning.fill('11:45');
  await p.getByRole('button', { name: 'Discard and continue' }).click();
  await expect(p.getByRole('dialog')).toBeVisible();
  await expect(morning).toHaveValue('11:45');
  await p.getByRole('button', { name: 'Discard and continue' }).click();
  await expect(p.getByRole('heading', { name: 'Snooze history' })).toBeVisible();
  await expect(morning).toHaveValue(saved);
  await morning.fill('13:14');
  await other.close();
  await p.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(p.getByLabel('Morning', { exact: true })).toHaveValue(saved);
});

test('repeat modes preserve the chosen clock, and the annual preview distinguishes years', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/annual');
  await source.bringToFront();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  await popup
    .getByRole('region', { name: 'Choose a wake date' })
    .getByRole('button', { name: 'In a week', exact: true })
    .click();
  const repeat = popup.getByLabel('Repeat this snooze');
  const clock = popup.getByLabel('Wake time', { exact: true });
  const exact = popup.getByLabel('Time', { exact: true });
  await clock.fill('12:15');
  await repeat.check();
  await repeat.uncheck();
  await clock.fill('15:40');
  await repeat.check();
  await expect(exact).toHaveValue('15:40');
  await exact.fill('17:25');
  const mode = popup.getByRole('combobox', { name: 'Recurring time' });
  await mode.selectOption('morning');
  const morning = (await app.state()).settings.morning;
  await expect(exact).toHaveValue(morning);
  await mode.selectOption('custom');
  await expect(exact).toHaveValue(morning);
  await popup.getByRole('combobox', { name: 'Pattern' }).selectOption('yearly');
  const years = (await popup.locator('#schedule-preview').innerText()).match(/\b\d{4}\b/g);
  expect(new Set(years).size).toBe(2);
  await popup.getByRole('button', { name: 'Snooze with this schedule' }).click();
  await expect.poll(async () => (await app.state()).jobs[0]?.recurrence?.time).toBe(morning);
});

test('window wake restores maximization, and a completed page can be revisited from History', async ({
  app,
}) => {
  const urls = ['https://example.com/window-one', 'https://example.com/window-two'];
  const window = await app.createWindow(urls);
  await app.page.evaluate((id) => chrome.windows.update(id, { state: 'maximized' }), window.id!);
  await app.command({
    type: 'capture',
    request: {
      requestId: 'window-state',
      scope: 'window',
      windowId: window.id!,
      wakeAt: Date.now() + 3600000,
    },
  });
  const [job] = (await app.state()).jobs;
  expect(job.bounds?.state).toBe('maximized');
  await app.command({ type: 'wake', ids: [job.id] });
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => [j.status, j.error]))
    .toEqual([]);
  await app.waitForUrls(urls);
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  const restored = (await app.tabs()).find((t) => t.url === urls[0])!;
  expect(
    await app.page.evaluate(async (id) => (await chrome.windows.get(id)).state, restored.windowId),
  ).toBe('maximized');
  await app.page.getByRole('button', { name: 'History', exact: true }).click();
  await app.page.locator('.member-details summary').click();
  const opened = app.context.waitForEvent('page');
  await app.page.getByRole('link', { name: urls[1], exact: true }).click();
  await expect(await opened).toHaveURL(urls[1]);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('the final wake reports that the series ended, and re-snoozing reveals its new entry', async ({
  app,
}) => {
  const p = app.page;
  const at = Date.UTC(new Date().getUTCFullYear() + 1, 0, 13, 9);
  const day = new Date(at).toISOString().slice(0, 10);
  const [job] = await app.importJobs([
    syntheticJob(1, {
      wakeAt: at,
      recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC', until: day },
    }),
  ]);
  await p.reload();
  await p.getByRole('button', { name: 'Edit', exact: true }).click();
  await p.getByRole('button', { name: 'Open and consume next occurrence' }).click();
  await expect(p.getByRole('status')).toContainText('final occurrence');
  expect((await app.state()).history.filter((h) => h.job.id === job.id)).toHaveLength(1);
  await p.getByLabel('Search snoozes').fill('no matching title');
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await p.getByRole('button', { name: 'Snooze again' }).click();
  await p.getByRole('button', { name: 'Create snooze' }).click();
  await expect(p.getByRole('status')).toContainText('New snooze created');
  await expect(p.getByLabel('Search snoozes')).toHaveValue('');
  const newJob = (await app.state()).jobs[0];
  await expect(p.locator('[data-job-id="' + newJob.id + '"]')).toBeInViewport();
});

test('editing a focused field by keyboard resolves the other draft before the new input takes effect', async ({
  app,
}) => {
  const first = app.page;
  await first.getByRole('button', { name: 'Import & backups' }).click();
  const text = first.getByLabel('Export contents');
  await text.focus();
  const second = await app.context.newPage();
  await second.goto('chrome-extension://' + app.id + '/dashboard.html#settings');
  const morning = second.getByLabel('Morning', { exact: true });
  const saved = await morning.inputValue();
  await morning.fill('11:23');
  await first.bringToFront();
  await text.press('a');
  await first.getByRole('button', { name: 'Keep editing' }).click();
  await expect(text).toHaveValue('');
  await expect(morning).toHaveValue('11:23');
  await first.keyboard.insertText('b');
  await first.getByRole('button', { name: 'Discard and continue' }).click();
  await expect(text).toHaveValue('b');
  await expect(morning).toHaveValue(saved);
});

test('clicking the icon on a quick snooze respects an unfinished calendar choice', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  const target = await app.context.newPage();
  await target.goto('https://example.com/draft-icon');
  await target.bringToFront();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  await popup
    .getByRole('region', { name: 'Choose a wake date' })
    .getByRole('button', { name: 'In a week', exact: true })
    .click();
  const picked = await popup.getByLabel('Wake date', { exact: true }).inputValue();
  const icon = popup.locator('[data-preset="tomorrow"] svg');
  await icon.dispatchEvent('click');
  await popup.getByRole('button', { name: 'Keep editing' }).click();
  await expect(popup.getByLabel('Wake date', { exact: true })).toHaveValue(picked);
  expect((await app.state()).jobs).toHaveLength(0);
  await icon.dispatchEvent('click');
  await popup.getByRole('button', { name: 'Discard and continue' }).click();
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => j.members[0].url))
    .toEqual(['https://example.com/draft-icon']);
});

test('Back asks before abandoning the Settings form and respects both choices', async ({ app }) => {
  const p = app.page;
  await p.getByRole('button', { name: 'History', exact: true }).click();
  await p.getByRole('heading', { name: 'Snooze history' }).waitFor();
  await p.getByRole('button', { name: 'Settings', exact: true }).click();
  const morning = p.getByLabel('Morning', { exact: true });
  const saved = await morning.inputValue();
  await morning.fill('06:17');
  await p.evaluate(() => history.back());
  await p.getByRole('button', { name: 'Keep editing' }).click();
  await expect(p).toHaveURL(/#settings$/);
  await expect(morning).toHaveValue('06:17');
  expect((await app.state()).settings.morning).toBe(saved);
  await p.evaluate(() => history.back());
  await p.getByRole('button', { name: 'Discard and continue' }).click();
  await expect(p.getByRole('heading', { name: 'Snooze history' })).toBeVisible();
  expect((await app.state()).settings.morning).toBe(saved);
});
