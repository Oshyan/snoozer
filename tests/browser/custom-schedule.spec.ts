import { test, expect, syntheticJob } from './harness';

for (const pattern of ['daily', 'weekly', 'monthly', 'yearly', 'interval', 'hourly'] as const) {
  test(`Repeat previews and saves the same ${pattern} schedule from the calendar, default and named shortcut`, async ({
    app,
  }) => {
    await app.command({ type: 'settings', patch: { timezone: 'UTC' } });
    const day = '2035-06-15'; // Friday, away from the first of the month.
    const firstTime = pattern === 'hourly' ? '00:25' : '19:25';
    const results = [];
    for (const path of ['prefilled', 'clicked', 'shortcut']) {
      const popup = await app.context.newPage();
      await popup.clock.setFixedTime(new Date('2035-06-14T12:00Z'));
      const source = await app.context.newPage();
      await source.goto('https://example.com/' + path);
      await source.bringToFront();
      await popup.goto(`chrome-extension://${app.id}/popup.html`);
      const shortcut = path === 'shortcut';
      const fields = shortcut
        ? popup.locator('form.shortcut-fields')
        : popup.locator('#popup-schedule');
      if (shortcut) {
        await popup.getByRole('button', { name: 'Customize shortcuts' }).click();
        await popup.getByRole('button', { name: 'Add shortcut', exact: true }).click();
        await fields.getByLabel('Shortcut name').fill('Reading reminder');
        const kind = fields.getByLabel('Schedule type');
        await kind.selectOption('weekday');
        await fields.getByLabel('Wake time', { exact: true }).fill('19:17');
        await kind.selectOption('recurring');
        await fields.getByLabel('Pattern').selectOption('interval');
        await fields.getByLabel('Starting date', { exact: true }).fill(day);
        await expect(fields.getByLabel('Time', { exact: true })).toHaveValue('19:17');
        await fields.getByLabel('Pattern').selectOption('hourly');
        await fields.getByLabel('Minute past the hour').fill('25');
        await kind.selectOption('days-at');
        await expect(fields.getByLabel('Wake time', { exact: true })).toHaveValue('19:25');
        await kind.selectOption('recurring');
      } else {
        if (path === 'prefilled') {
          await popup.getByText('Custom date or recurring snooze', { exact: true }).click();
        } else {
          await popup
            .getByRole('region', { name: 'Choose a wake date' })
            .getByRole('button', { name: 'Tomorrow', exact: true })
            .click();
        }
        await expect(fields.getByLabel('Wake date', { exact: true })).toHaveValue(day);
        await fields.getByLabel('Wake time', { exact: true }).fill('19:25');
        await fields.getByLabel('Repeat this snooze').check();
      }
      await fields.getByLabel('Pattern').selectOption(pattern);
      const preview = await (
        shortcut ? fields.locator('.date-preview') : popup.locator('#schedule-preview')
      ).innerText();
      expect(preview).toMatch(/^Next: Jun 15\b/);
      if (shortcut) {
        await fields.getByRole('button', { name: 'Add to shortcuts', exact: true }).click();
        await popup.getByRole('button', { name: 'Save shortcuts', exact: true }).click();
        await popup.getByRole('button', { name: /^Reading reminder/ }).click();
      } else {
        await popup.getByRole('button', { name: 'Snooze with this schedule' }).click();
      }
      await expect(popup.getByRole('status')).toContainText('Saved for');
      const job = (await app.state()).jobs.find((j) => j.members[0].url === source.url())!;
      expect(job.wakeAt).toBe(Date.parse(`${day}T${firstTime}Z`));
      expect(job.recurrence?.frequency).toBe(pattern);
      results.push({ preview, firstWake: job.wakeAt, rule: job.recurrence });
      await popup.close();
    }
    for (const result of results.slice(1)) expect(result).toEqual(results[0]);
  });
}

test('a custom wake warns immediately, keeps the chosen time, and expires while open', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  await popup.setViewportSize({ width: 580, height: 600 });
  await app.command({ type: 'settings', patch: { timezone: 'UTC', morning: '09:00' } });
  await popup.clock.install({ time: new Date('2030-06-10T12:00:00Z') });
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const calendar = popup.getByRole('region', { name: 'Choose a wake date' });
  await calendar.getByRole('button', { name: 'Today', exact: true }).click();
  const date = popup.getByLabel('Wake date', { exact: true });
  const time = popup.getByLabel('Wake time', { exact: true });
  const submit = popup.getByRole('button', { name: 'Snooze with this schedule' });
  const warning = popup.locator('.schedule-confirmation .date-preview.error');
  await expect(time).toHaveValue('09:00');
  await expect(date).toHaveValue('2030-06-10');
  await expect(warning).toHaveText('Choose a wake time in the future.');
  await expect(warning).toBeInViewport();
  await expect(submit).toBeDisabled();
  await time.press('Enter');
  expect((await app.state()).jobs).toHaveLength(0);

  await calendar.getByRole('button', { name: 'Tomorrow', exact: true }).click();
  await expect(warning).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await calendar.locator('[data-date="2030-06-10"]').click();
  await expect(warning).toBeVisible();
  await expect(time).toHaveValue('09:00');
  await time.fill('12:02');
  await expect(warning).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await popup.clock.fastForward(120_000);
  await expect(warning).toBeVisible();
  await expect(time).toHaveValue('12:02');
  await expect(submit).toBeDisabled();

  await popup.getByLabel('Wake trigger').selectOption('startup');
  await expect(warning).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await popup.getByLabel('Wake trigger').selectOption('calendar');
  await expect(warning).toBeVisible();
  await time.fill('');
  await expect(warning).toHaveText('Choose a wake date and time.');
  await expect(submit).toBeDisabled();
  await time.fill('09:00');
  await popup
    .getByRole('combobox', { name: 'Time zone', exact: true })
    .selectOption('America/Los_Angeles');
  await expect(warning).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await date.fill('2031-03-09');
  await time.fill('02:30');
  await expect(warning).toContainText('does not exist');
  await expect(time).toHaveValue('02:30');
  await expect(submit).toBeDisabled();
  await time.fill('03:30');
  await expect(warning).toHaveCount(0);
  await expect(submit).toBeEnabled();

  await popup.getByLabel('Repeat this snooze').check();
  const until = popup.getByLabel('Last date (optional)');
  await until.fill('2030-06-09');
  await expect(warning).toHaveText('The last date must be on or after the start date.');
  await expect(submit).toBeDisabled();
  await popup.getByLabel('Start on or after').fill('');
  await expect(warning).toContainText('no future occurrence');
  await expect(submit).toBeDisabled();
  await until.fill('');
  await expect(warning).toHaveCount(0);
  await expect(submit).toBeEnabled();
  expect((await app.state()).jobs).toHaveLength(0);
});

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
  const calendar = popup.getByRole('region', { name: 'Choose a wake date' });
  await calendar.getByRole('button', { name: 'In a week', exact: true }).click();
  await expect(popup.getByLabel('Repeat this snooze')).toBeVisible();
  expect((await app.state()).jobs).toHaveLength(0);
  const zone = popup.getByRole('combobox', { name: 'Time zone', exact: true });
  await zone.selectOption('Asia/Tokyo');
  const custom = popup.locator('form').filter({ has: zone });
  await popup
    .getByRole('region', { name: 'Choose a wake date' })
    .getByRole('button', { name: 'In a week', exact: true })
    .click();
  const date = custom.getByLabel('Wake date', { exact: true });
  const dateInTokyo = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(
    Date.now() + 7 * 86400000,
  );
  await expect(date).toHaveValue(dateInTokyo);
  await custom.getByLabel('Wake time', { exact: true }).fill('13:17');
  const repeat = custom.getByLabel('Repeat this snooze', { exact: true });
  await repeat.check();
  await expect(date).toBeHidden();
  await expect(custom.getByLabel('Start on or after')).toHaveValue(dateInTokyo);
  await expect(custom.getByLabel('Time', { exact: true })).toHaveValue('13:17');
  await repeat.uncheck();
  await expect(date).toHaveValue(dateInTokyo);
  await repeat.check();
  await custom.getByLabel('Time', { exact: true }).fill('14:37');
  await custom.getByLabel('Pattern').selectOption('hourly');
  await expect(custom.getByLabel('Minute past the hour')).toHaveValue('37');
  await custom.getByLabel('Minute past the hour').fill('51');
  await repeat.uncheck();
  await expect(custom.getByLabel('Wake time', { exact: true })).toHaveValue('14:51');
  await popup.getByRole('main').screenshot({ path: testInfo.outputPath('custom-schedule.png') });
  await popup.getByRole('button', { name: 'Snooze with this schedule' }).click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const jobs = (await app.state()).jobs;
  expect(jobs).toHaveLength(1);
  expect(jobs[0].wakeAt).toBe(Date.parse(`${dateInTokyo}T14:51:00+09:00`));
  // A saved one-time reminder can also acquire a repeat in the dashboard.
  await popup.close();
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page
    .getByRole('combobox', { name: 'Time zone', exact: true })
    .selectOption('Asia/Tokyo');
  await app.page.getByLabel('Wake date', { exact: true }).fill(dateInTokyo);
  await app.page.getByLabel('Repeat this snooze').check();
  await app.page.getByLabel('Pattern').selectOption('monthly');
  await expect(app.page.getByLabel('Days of month (comma-separated)')).toHaveValue(
    String(Number(dateInTokyo.slice(-2))),
  );
});

test('editing retains a saved time zone alias and exact first instant', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/custom-edit'], true);
  const rule = {
    ...job.recurrence!,
    frequency: 'weekly' as const,
    weekdays: [0, 3, 6],
    timezone: 'US/Eastern',
  };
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

test('shortcuts preview their actual month and calendar picks edit a draft until submitted', async ({
  app,
}, testInfo) => {
  await app.command({
    type: 'settings',
    patch: {
      timezone: 'UTC',
      morning: '08:15',
      somedayDays: 90,
      somedayMaxDays: 90,
      popupShortcuts: [
        'later',
        'tomorrow',
        'tonight',
        'weekend',
        'next-week',
        'next-month',
        'someday',
      ],
    },
  });
  const popup = await app.context.newPage();
  await popup.setViewportSize({ width: 580, height: 600 });
  const source = await app.context.newPage();
  await source.goto('https://example.com/field-notes');
  await source.bringToFront();
  await source.evaluate(() => {
    document.title = 'Field notes on migrating shorebirds';
  });
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const calendar = popup.getByRole('region', { name: 'Choose a wake date' });
  const heading = calendar.getByRole('heading');
  const original = await heading.innerText();
  await expect(popup.locator('.quick-column > .presets button')).toHaveCount(6);
  await popup.getByText('More times', { exact: true }).click();
  const far = popup.locator('[data-preset="someday"]');
  await far.focus();
  await expect(far).toHaveAttribute('data-distance', 'later');
  const future = new Date();
  future.setUTCDate(future.getUTCDate() + 90);
  await expect(calendar.locator('.preview-day')).toHaveAttribute(
    'data-date',
    future.toISOString().slice(0, 10),
  );
  await expect(heading).not.toHaveText(original);
  const tomorrow = popup.locator('[data-preset="tomorrow"]');
  await tomorrow.hover();
  await expect(calendar.locator('.preview-day')).toHaveCount(1);
  await expect(tomorrow).toHaveAttribute('data-distance', 'soon');
  await popup.getByText('More times', { exact: true }).click();
  const next = calendar.getByRole('button', { name: 'Next month', exact: true });
  await next.click();
  const day = calendar.locator('button[data-date]:not(.adjacent)').nth(11);
  const iso = (await day.getAttribute('data-date'))!;
  await day.focus();
  await day.press('ArrowRight');
  await calendar.locator('button:focus').press('Enter');
  const date = popup.getByLabel('Wake date', { exact: true });
  const requested = new Date(iso + 'T00:00Z');
  requested.setUTCDate(requested.getUTCDate() + 1);
  await expect(date).toHaveValue(requested.toISOString().slice(0, 10));
  await expect(popup.getByLabel('Wake time', { exact: true })).toHaveValue('08:15');
  expect((await app.state()).jobs).toHaveLength(0);
  await date.fill(iso);
  await expect(calendar.locator('[aria-pressed="true"]')).toHaveAttribute('data-date', iso);
  const disclosure = popup.locator('.custom-schedule summary');
  const confirm = popup.getByRole('button', { name: 'Snooze with this schedule' });
  await disclosure.click();
  await expect(confirm).toBeHidden();
  await tomorrow.hover();
  await popup.getByRole('main').screenshot({ path: testInfo.outputPath('calendar-preview.png') });
  await disclosure.click();
  await expect(date).toHaveValue(iso);
  await popup.setViewportSize({ width: 420, height: 350 });
  await popup.evaluate(() => window.scrollTo(0, 0));
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await confirm.click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  expect((await app.state()).jobs).toMatchObject([
    {
      wakeAt: Date.parse(iso + 'T08:15:00Z'),
      members: [{ url: 'https://example.com/field-notes' }],
    },
  ]);
});

test('dashboard and history validate changed wall times and hold an inclusive end', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { timezone: 'America/New_York' } });
  const at = Date.parse('2031-03-07T14:00Z');
  await app.command({
    type: 'schedule-link',
    requestId: 'calendar-validation',
    url: 'https://example.com/reading',
    wakeAt: at,
  });
  const job = (await app.state()).jobs[0];
  await app.command({
    type: 'edit',
    id: job.id,
    patch: {
      recurrence: {
        frequency: 'daily',
        time: '09:00',
        timezone: 'America/New_York',
        untilInstant: at,
      },
    },
  });
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  const save = app.page.getByRole('button', { name: 'Save changes' });
  const date = app.page.getByLabel('Wake date', { exact: true }),
    time = app.page.getByLabel('Wake time', { exact: true });
  await date.fill('2031-03-09');
  await time.fill('02:30');
  await expect(app.page.locator('.date-preview.error')).toContainText('does not exist');
  await expect(save).toBeDisabled();
  await date.fill('2031-03-07');
  await time.fill('09:01');
  await expect(app.page.locator('.date-preview.error')).toContainText('schedule’s end');
  await expect(save).toBeDisabled();
  expect((await app.raw({ type: 'edit', id: job.id, patch: { wakeAt: at + 60_000 } })).ok).toBe(
    false,
  );
  await time.fill('09:00');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(app.page.getByRole('status')).toContainText('updated');
  expect((await app.state()).jobs[0].wakeAt).toBe(at);
  await app.command({ type: 'delete', ids: [job.id] });
  await app.page.goto(`chrome-extension://${app.id}/dashboard.html#history`);
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Snooze again' }).click();
  const when = app.page.locator('input[type=datetime-local]'),
    create = app.page.getByRole('button', { name: 'Create snooze' });
  await when.fill('2020-01-01T09:00');
  await expect(create).toBeDisabled();
  await when.fill('2031-03-09T02:30');
  await expect(create).toBeDisabled();
  await expect(app.page.locator('.date-preview.error')).toContainText('does not exist');
  await when.fill('2031-03-09T03:30');
  await expect(create).toBeEnabled();
  await create.click();
  await expect(app.page.getByRole('status')).toContainText('New snooze created');
  expect((await app.state()).jobs.some((j) => j.wakeAt === Date.parse('2031-03-09T07:30Z'))).toBe(
    true,
  );
});

test('expired Tonight disables in place and preserves other quick picks', async ({ app }) => {
  await app.command({ type: 'settings', patch: { timezone: 'UTC', evening: '19:00' } });
  const popup = await app.context.newPage();
  await popup.clock.install({ time: new Date('2031-06-07T18:59:00Z') });
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await popup.getByText('More times', { exact: true }).click();
  const tonight = popup.locator('[data-preset="tonight"]');
  const random = popup.locator('[data-preset="someday"]');
  const previous = await random.innerText();
  await expect(tonight).toBeEnabled();
  await popup.clock.fastForward(61000);
  await expect(tonight).toBeDisabled();
  await expect(tonight).toContainText('Time has passed');
  expect(await random.innerText()).toBe(previous);
});

test('a linked morning is reviewed before capture and its alarm follows later changes across a restart', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { morning: '08:00', timezone: 'UTC' } });
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/linked-time');
  await source.bringToFront();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await popup.getByText('Custom date or recurring snooze', { exact: true }).click();
  await popup.getByLabel('Wake date', { exact: true }).fill(date);
  await popup.getByLabel('Repeat this snooze').check();
  await popup
    .getByRole('combobox', { name: 'Recurring time', exact: true })
    .selectOption('morning');
  const clock = popup.getByLabel('Time', { exact: true });
  await expect(clock).toHaveValue('08:00');
  const submit = popup.getByRole('button', { name: 'Snooze with this schedule' });
  await app.command({ type: 'settings', patch: { morning: '09:00' } });
  await submit.click();
  await expect(popup.getByRole('status')).toContainText('updated wake time');
  expect((await app.state()).jobs).toHaveLength(0);
  expect((await app.tabs()).some((t) => t.url === 'https://example.com/linked-time')).toBe(true);
  await expect(clock).toHaveValue('09:00');
  await submit.click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  expect((await app.state()).jobs[0].wakeAt).toBe(Date.parse(date + 'T09:00Z'));
  await app.command({ type: 'settings', patch: { morning: '10:00' } });
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0].wakeAt).toBe(Date.parse(date + 'T10:00Z'));
  expect(await app.page.evaluate(async () => (await chrome.alarms.get('due'))?.scheduledTime)).toBe(
    state.jobs[0].wakeAt,
  );
  await popup.close();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = app.page.locator('.editor');
  const time = editor.getByLabel('Time', { exact: true });
  await expect(time).toHaveValue('10:00');
  await editor.getByLabel('Recurring time').selectOption('custom');
  await expect(time).toHaveValue('10:00');
  await expect(editor.locator('.date-preview')).toContainText(/Following:.*10:00 AM/);
  await editor.getByRole('button', { name: 'Save changes' }).click();
  await expect(app.page.getByRole('status')).toContainText('Snooze updated');
  const [edited] = (await app.state()).jobs;
  expect(edited.wakeAt).toBe(state.jobs[0].wakeAt);
  expect(edited.recurrence?.time).toBe('10:00');
  expect(edited.recurrence?.timeSource).toBeUndefined();
});

test('a chosen start day supplies repeat patterns and preserves explicit edits', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  await app.command({ type: 'settings', patch: { timezone: 'Asia/Tokyo' } });
  await popup.clock.setFixedTime(new Date('2035-11-16T18:00Z'));
  const source = await app.context.newPage();
  await source.goto('https://example.com/calendar-series');
  await source.bringToFront();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  await popup
    .getByRole('region', { name: 'Choose a wake date' })
    .getByRole('button', { name: 'In a week', exact: true })
    .click();
  const day = await popup.getByLabel('Wake date', { exact: true }).inputValue();
  await popup.getByLabel('Wake time', { exact: true }).fill('09:00');
  await popup.getByLabel('Repeat this snooze').check();
  await popup.getByRole('combobox', { name: 'Time zone', exact: true }).selectOption('UTC');
  await expect(popup.getByLabel('Start on or after')).toHaveValue(day);
  const pattern = popup.getByLabel('Pattern');
  const start = popup.getByLabel('Start on or after');
  expect(day).toBe('2035-11-24');
  await pattern.selectOption('weekly');
  const weekdays = popup.getByRole('group', { name: 'On these days' });
  await expect(weekdays.locator('input:checked')).toHaveCount(1);
  await expect(weekdays.getByLabel('Sat')).toBeChecked();
  await weekdays.getByLabel('Tue').check();
  await pattern.selectOption('monthly');
  const dates = popup.getByLabel('Days of month (comma-separated)');
  await expect(dates).toHaveValue('24');
  await dates.fill('2, 24');
  await pattern.selectOption('yearly');
  await expect(popup.getByRole('combobox', { name: 'Month', exact: true })).toHaveValue('11');
  await expect(popup.getByLabel('Day of month', { exact: true })).toHaveValue('24');
  await pattern.selectOption('interval');
  await expect(popup.getByLabel('Starting date')).toHaveValue('2035-11-24');
  await pattern.selectOption('daily');
  await start.fill('2035-11-30');
  await pattern.selectOption('monthly');
  await expect(dates).toHaveValue('2, 24');
  await pattern.selectOption('weekly');
  await expect(weekdays.locator('input:checked')).toHaveCount(2);
  await expect(weekdays.getByLabel('Tue')).toBeChecked();
  await expect(weekdays.getByLabel('Sat')).toBeChecked();
  await pattern.selectOption('daily');
  await start.fill(day);
  await popup.getByRole('button', { name: 'Snooze with this schedule' }).click();
  await expect
    .poll(async () => (await app.state()).jobs[0]?.wakeAt)
    .toBe(Date.parse(day + 'T09:00Z'));
  expect((await app.state()).lastSnooze?.recurrence).toMatchObject({
    startDate: day,
    frequency: 'daily',
  });
});

test('typing, shortcuts and calendar cells all edit the active start date across repeat modes', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { timezone: 'UTC', morning: '09:00' } });
  const popup = await app.context.newPage();
  await popup.clock.setFixedTime(new Date('2035-06-14T12:00Z'));
  const source = await app.context.newPage();
  await source.goto('https://example.com/start-day');
  await source.bringToFront();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  const calendar = popup.getByRole('region', { name: 'Choose a wake date' });
  await calendar.getByRole('button', { name: 'Tomorrow', exact: true }).click();
  const repeat = popup.getByLabel('Repeat this snooze');
  await repeat.check();
  const pattern = popup.getByLabel('Pattern');
  await pattern.selectOption('interval');
  const start = popup.getByLabel('Starting date', { exact: true });
  const preview = popup.locator('#schedule-preview');
  const expectDay = async (day: number) => {
    const iso = '2035-06-' + day;
    await expect(start).toHaveValue(iso);
    await expect(calendar.locator('[aria-pressed="true"]')).toHaveAttribute('data-date', iso);
    await expect(preview).toContainText('Next: Jun ' + day + ', 9:00 AM');
  };
  await start.fill('2035-06-25');
  await expectDay(25);
  await calendar.getByRole('button', { name: 'In a week' }).click();
  await expectDay(21);
  await start.fill('2035-06-16');
  await calendar.locator('[data-date="2035-06-24"]').click();
  await expectDay(24);
  await pattern.selectOption('daily');
  await expect(popup.getByLabel('Start on or after')).toHaveValue('2035-06-24');
  await repeat.uncheck();
  await expect(popup.getByLabel('Wake date', { exact: true })).toHaveValue('2035-06-24');
  await repeat.check();
  await pattern.selectOption('interval');
  await expectDay(24);
  await popup.getByRole('button', { name: 'Snooze with this schedule' }).click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const [saved] = (await app.state()).jobs;
  expect(saved.recurrence).toMatchObject({
    frequency: 'interval',
    anchorDate: '2035-06-24',
    intervalDays: 2,
  });
  expect(saved.wakeAt).toBe(Date.parse('2035-06-24T09:00Z'));
});

test('editing the next wake of an existing interval keeps its cadence and earliest permitted date', async ({
  app,
}) => {
  const recurrence = {
    frequency: 'interval' as const,
    time: '09:00',
    timezone: 'UTC',
    intervalDays: 3,
    anchorDate: '2035-06-01',
    startDate: '2035-06-08',
  };
  await app.importJobs([syntheticJob(18, { wakeAt: Date.parse('2035-06-10T09:00Z'), recurrence })]);
  const p = app.page;
  await p.getByRole('button', { name: 'Edit', exact: true }).click();
  await p.getByLabel('Wake date', { exact: true }).fill('2035-06-13');
  await expect(p.getByLabel('Starting date', { exact: true })).toHaveValue(recurrence.anchorDate);
  await expect(p.getByLabel('Start on or after')).toHaveValue(recurrence.startDate);
  await p.getByRole('button', { name: 'Save changes' }).click();
  await expect(p.getByRole('status')).toContainText('Snooze updated');
  const [saved] = (await app.state()).jobs;
  expect(saved.wakeAt).toBe(Date.parse('2035-06-13T09:00Z'));
  expect(saved.recurrence).toEqual(recurrence);
});

test('calendar selection stays on the chosen weekly start while preview and save use the matching day', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { timezone: 'UTC' } });
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/weekly');
  await source.bringToFront();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  await popup.getByText('Custom date or recurring snooze', { exact: true }).click();
  await popup.getByLabel('Wake date', { exact: true }).fill('2035-06-18');
  await popup.getByLabel('Repeat this snooze').check();
  await popup.getByLabel('Pattern').selectOption('weekly');
  const week = popup.getByRole('group', { name: 'On these days' });
  await week.getByLabel('Tue').check();
  await week.getByLabel('Mon').uncheck();
  const cal = popup.getByRole('region', { name: 'Choose a wake date' });
  await expect(popup.getByLabel('Start on or after')).toHaveValue('2035-06-18');
  await expect(popup.locator('#schedule-preview')).toContainText('Jun 19');
  await expect(cal.locator('[aria-pressed=true]')).toHaveAttribute('data-date', '2035-06-18');
  await cal.locator('[data-date="2035-06-25"]').click();
  await expect(popup.getByLabel('Start on or after')).toHaveValue('2035-06-25');
  await expect(cal.locator('[aria-pressed=true]')).toHaveAttribute('data-date', '2035-06-25');
  await expect(cal.locator('[data-date="2035-06-25"]')).toBeFocused();
  await popup.getByRole('button', { name: 'Snooze with this schedule' }).click();
  await expect
    .poll(async () => (await app.state()).jobs[0]?.recurrence?.startDate)
    .toBe('2035-06-25');
  const [job] = (await app.state()).jobs;
  expect(new Date(job.wakeAt).toISOString().slice(0, 10)).toBe('2035-06-26');
});
