import { test, expect } from './harness';

test('keyboard tooltips follow the assigned command and selected scope', async ({ app }) => {
  await app.captureWindow(['https://example.com/prior-shortcut']);
  const popup = await app.context.newPage();
  await popup.addInitScript(() => {
    Object.defineProperty(chrome.commands, 'getAll', {
      value: async () => [
        { name: '_execute_action', shortcut: 'Alt+Shift+Y' },
        { name: 'open-dashboard', shortcut: 'Ctrl+Shift+9' },
        { name: 'snooze-tab-tomorrow', shortcut: 'Alt+T' },
        { name: 'snooze-window-tomorrow', shortcut: 'Alt+W' },
        { name: 'repeat-last', shortcut: 'Alt+R' },
      ],
    });
  });
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await expect(popup.getByRole('link', { name: 'Scheduled tabs' })).toHaveAttribute(
    'title',
    /Ctrl\+Shift\+9/,
  );
  await expect
    .poll(() => popup.evaluate(() => chrome.action.getTitle({})))
    .toBe('Snoozer (Alt+Shift+Y)');
  const tomorrow = popup.locator('[data-preset="tomorrow"]');
  const repeat = popup.getByRole('button', { name: 'Repeat last' });
  const scope = popup.getByLabel('Tabs to snooze');
  await expect(tomorrow).toHaveAttribute('title', /Alt\+T/);
  await expect(repeat).toHaveAttribute('title', /.+ \(Alt\+R\)/);
  await scope.selectOption('window');
  await expect(tomorrow).toHaveAttribute('title', /Alt\+W/);
  await expect(repeat).not.toHaveAttribute('title', /Alt\+R/);
  await scope.selectOption('selected');
  await expect(tomorrow).toHaveAttribute('title', 'Tomorrow');
  await expect(
    popup
      .getByRole('region', { name: 'Choose a wake date' })
      .getByRole('button', { name: 'Tomorrow', exact: true }),
  ).not.toHaveAttribute('title', /Alt/);
});

test('shortcuts show the wake time before capture, expose additional times, and save the displayed time', async ({
  app,
}) => {
  await app.command({
    type: 'settings',
    patch: { laterHours: 2, tomorrowTime: '07:45', timezone: 'local' },
  });
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/shortcut-preview');
  await source.bringToFront();
  const now = await source.evaluate(() => new Date(2040, 2, 14, 10, 15).valueOf());
  await popup.clock.setFixedTime(now);
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const later = popup.locator('[data-preset="later"]');
  await expect(later).toContainText(/12:15/);
  await expect(later).not.toContainText(/Wed|Mar|GMT|UTC/);
  await expect(popup.locator('[data-preset="tomorrow"] small strong')).toHaveText('Thu');
  await expect(popup.locator('[data-preset="tomorrow"]')).toContainText(/Mar\s+15/i);
  await expect(popup.locator('[data-preset="tomorrow"]')).toContainText(/7:45/);
  await expect(popup.locator('[data-preset="someday"]')).toBeHidden();
  await popup.getByText('More times', { exact: true }).click();
  await expect(popup.locator('[data-preset="someday"]')).toBeVisible();
  await expect(popup.locator('[data-preset="tonight"]')).toBeVisible();
  await later.click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  expect((await app.state()).jobs).toMatchObject([
    { wakeAt: now + 2 * 3600000, members: [{ url: 'https://example.com/shortcut-preview' }] },
  ]);
});

test('dated shortcuts use the wake zone and omit a weekday already named in the title', async ({
  app,
}) => {
  await app.command({
    type: 'settings',
    patch: {
      timezone: 'UTC',
      customShortcuts: [
        {
          id: 'custom-named',
          name: 'Next Monday',
          schedule: { kind: 'weekday', weekday: 1, time: '09:00' },
        },
        {
          id: 'custom-reading',
          name: 'Reading break',
          schedule: {
            kind: 'recurring',
            rule: { frequency: 'daily', time: '00:15', timezone: 'Asia/Tokyo' },
          },
        },
      ],
    },
  });
  const popup = await app.context.newPage();
  // Still Sunday in UTC when the early Monday wake in Tokyo occurs.
  await popup.clock.setFixedTime(new Date('2034-12-31T14:45:00Z'));
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await popup.getByText('More times', { exact: true }).click();
  const named = popup.locator('[data-preset="custom-named"] small');
  await expect(named).toContainText(/Jan 1,? 2035/);
  await expect(named.locator('strong')).toHaveCount(0);
  const recurring = popup.locator('[data-preset="custom-reading"] small');
  await expect(recurring.locator('strong')).toHaveText('Mon');
  await expect(recurring).toContainText(/Jan 1,? 2035/);
  await expect(recurring).toContainText(/12:15.*Repeats/);
});

test('customizing shortcut visibility and order survives reopening and cancelling edits', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const customize = popup.getByRole('button', { name: 'Customize shortcuts' });
  await customize.click();
  await popup.locator('input[data-key="later"]').uncheck();
  await popup.locator('input[data-key="tonight"]').check();
  await popup.locator('button[data-key="tonight"][data-direction="up"]').click();
  await popup.getByRole('button', { name: 'Save shortcuts' }).click();
  await expect(popup.getByRole('button', { name: 'Save shortcuts' })).toBeHidden();
  const saved = (await app.state()).settings.popupShortcuts!;
  expect(saved).toContain('tonight');
  expect(saved).not.toContain('later');
  expect(saved.indexOf('tonight')).toBeLessThan(saved.length - 1);
  await popup.reload();
  const visible = popup.locator('[data-preset]:visible');
  await expect(visible).toHaveCount(saved.length);
  expect(
    await visible.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-preset'))),
  ).toEqual(saved);
  await customize.click();
  await popup.locator('input[data-key="someday"]').check();
  await popup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(popup.locator('[data-preset="someday"]')).toBeHidden();
  expect((await app.state()).settings.popupShortcuts).toEqual(saved);
});

test('a named custom delay can be created, reordered, used, edited, hidden and deleted', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/custom-delay');
  await source.bringToFront();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const customize = popup.getByRole('button', { name: 'Customize shortcuts' });
  const save = async () => {
    await popup.getByRole('button', { name: 'Save shortcuts' }).click();
    await expect(popup.getByRole('button', { name: 'Save shortcuts' })).toBeHidden();
  };
  await customize.click();
  await popup.getByRole('button', { name: 'Add shortcut', exact: true }).click();
  await popup.getByLabel('Shortcut name', { exact: true }).fill('Reading break');
  await popup.getByLabel('Amount', { exact: true }).fill('17');
  await popup.getByRole('combobox', { name: 'Unit', exact: true }).selectOption('minutes');
  await popup.getByRole('button', { name: 'Add to shortcuts', exact: true }).click();
  await popup.getByRole('button', { name: 'Change icon for Reading break', exact: true }).click();
  await popup.getByRole('button', { name: 'Book', exact: true }).click();
  await popup.getByRole('button', { name: 'Move Reading break up', exact: true }).click();
  await save();
  const before = await app.state();
  const item = before.settings.customShortcuts!.find((s) => s.name === 'Reading break')!;
  expect(before.settings.popupShortcuts!.indexOf(item.id)).toBe(
    before.settings.popupShortcuts!.length - 2,
  );
  await popup.reload();
  const card = popup.getByRole('button', { name: /^Reading break/ });
  await expect(card).toBeVisible();
  await expect(card.locator('.shortcut-icon')).toHaveAttribute('data-icon', 'book');
  const earliest = Date.now() - 3000;
  await card.click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const job = (await app.state()).jobs.find(
    (j) => j.members[0]?.url === 'https://example.com/custom-delay',
  )!;
  expect(job.wakeAt).toBeGreaterThanOrEqual(earliest + 17 * 60000);
  expect(job.wakeAt).toBeLessThanOrEqual(Date.now() + 17 * 60000);
  await popup.reload();
  await customize.click();
  await popup.getByRole('button', { name: 'Edit Reading break', exact: true }).click();
  await popup.getByLabel('Shortcut name', { exact: true }).fill('Afternoon reading');
  await popup.getByRole('button', { name: 'Apply changes', exact: true }).click();
  await popup.getByRole('checkbox', { name: 'Afternoon reading', exact: true }).uncheck();
  await save();
  await popup.reload();
  const edited = popup.getByRole('button', { name: /^Afternoon reading/ });
  await expect(edited).toBeHidden();
  await popup.getByText('More times', { exact: true }).click();
  await expect(edited).toBeVisible();
  await customize.click();
  await popup.getByRole('button', { name: 'Delete Afternoon reading', exact: true }).click();
  await save();
  const after = await app.state();
  expect(after.settings.customShortcuts).toEqual([]);
  expect(after.settings.shortcutIcons).not.toHaveProperty(item.id);
  expect(after.settings.popupShortcuts).not.toContain(item.id);
  expect(after.jobs.find((j) => j.id === job.id)).toEqual(job);
});

test('popup links to its Settings and shows the keyboard assignments reported by Chrome', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await expect(popup.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute(
    'href',
    `chrome-extension://${app.id}/dashboard.html#settings`,
  );
  await popup.getByRole('button', { name: 'Keyboard shortcuts', exact: true }).click();
  const commands = await popup.evaluate(() => chrome.commands.getAll());
  const reference = popup.getByRole('region', { name: 'Keyboard shortcuts' });
  for (const command of commands) {
    const name =
      command.name === '_execute_action' ? 'Open Snoozer' : command.description || command.name;
    const definition = reference.locator('dt').filter({ hasText: name });
    await expect(definition.locator('xpath=following-sibling::dd[1]')).toHaveText(
      command.shortcut || 'Unassigned',
    );
  }
  await popup.getByText('Edit keyboard shortcuts', { exact: true }).click();
  await expect
    .poll(async () => (await app.tabs()).some((t) => t.url === 'chrome://extensions/shortcuts'))
    .toBe(true);
});

test('named recurring shortcut creates a recurring snooze through the popup', async ({ app }) => {
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/daily-reading');
  await source.bringToFront();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  await popup.getByRole('button', { name: 'Customize shortcuts' }).click();
  await popup.getByRole('button', { name: 'Add shortcut', exact: true }).click();
  await popup.getByLabel('Shortcut name', { exact: true }).fill('Daily reading');
  await popup
    .getByRole('combobox', { name: 'Schedule type', exact: true })
    .selectOption('recurring');
  const fields = popup.locator('form.shortcut-fields');
  await fields.getByRole('combobox', { name: 'Time zone', exact: true }).selectOption('Asia/Tokyo');
  await fields.getByRole('combobox', { name: 'Pattern', exact: true }).selectOption('daily');
  const pattern = fields.getByLabel('Pattern');
  await expect(fields.getByLabel('Start on or after')).toHaveValue('');
  await pattern.selectOption('interval');
  await expect(fields.getByLabel('Starting date')).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  await fields.getByLabel('Starting date').fill('');
  await pattern.selectOption('daily');
  await pattern.selectOption('interval');
  await expect(fields.getByLabel('Starting date')).toHaveValue('');
  await expect(fields.locator('.date-preview')).toHaveClass(/error/);
  await pattern.selectOption('daily');
  await fields.getByLabel('Start on or after').fill('2035-11-24');
  await fields.getByRole('combobox', { name: 'Pattern', exact: true }).selectOption('yearly');
  await expect(fields.getByRole('combobox', { name: 'Month', exact: true })).toHaveValue('11');
  await expect(fields.getByLabel('Day of month', { exact: true })).toHaveValue('24');
  await fields.getByRole('combobox', { name: 'Pattern', exact: true }).selectOption('daily');
  await fields.getByLabel('Time', { exact: true }).fill('13:17');
  await popup.getByRole('button', { name: 'Add to shortcuts', exact: true }).click();
  await popup.getByRole('button', { name: 'Save shortcuts', exact: true }).click();
  await expect(popup.getByRole('button', { name: 'Save shortcuts', exact: true })).toBeHidden();
  await popup.reload();
  await popup.getByRole('button', { name: /^Daily reading/ }).click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const job = (await app.state()).jobs.find(
    (j) => j.members[0]?.url === 'https://example.com/daily-reading',
  )!;
  expect(job.recurrence).toMatchObject({
    frequency: 'daily',
    time: '13:17',
    timezone: 'Asia/Tokyo',
  });
  expect(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Tokyo',
      hour: '2-digit',
      minute: '2-digit',
    }).format(job.wakeAt),
  ).toBe('13:17');
  await popup.reload();
  await expect(popup.getByRole('button', { name: 'Repeat last', exact: true })).toHaveAttribute(
    'title',
    /daily.*13:17/i,
  );
});

test('built-in shortcut icons support draft cancellation, saving and automatic defaults', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const customize = popup.getByRole('button', { name: 'Customize shortcuts' });
  const iconButton = popup.getByRole('button', { name: 'Change icon for Tomorrow', exact: true });
  const icon = popup.locator('[data-preset="tomorrow"] .shortcut-icon');
  const save = popup.getByRole('button', { name: 'Save shortcuts' });
  await expect(icon).toHaveAttribute('data-icon', 'sunrise');
  await customize.click();
  await iconButton.click();
  await popup.getByRole('button', { name: 'Star', exact: true }).click();
  await popup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(icon).toHaveAttribute('data-icon', 'sunrise');
  await customize.click();
  await iconButton.click();
  await popup.getByRole('button', { name: 'Coffee', exact: true }).click();
  await save.click();
  await expect(icon).toHaveAttribute('data-icon', 'coffee');
  await popup.reload();
  await expect(icon).toHaveAttribute('data-icon', 'coffee');
  await customize.click();
  await iconButton.click();
  await popup.getByRole('button', { name: 'Automatic', exact: true }).click();
  await save.click();
  await expect(icon).toHaveAttribute('data-icon', 'sunrise');
  expect((await app.state()).settings.shortcutIcons).toEqual({});
});

test('editing a saved interval shortcut preserves its independent anchor and start bound', async ({
  app,
}) => {
  const rule = {
    frequency: 'interval' as const,
    intervalDays: 3,
    anchorDate: '2035-06-01',
    startDate: '2035-06-08',
    time: '13:47',
    timezone: 'UTC',
  };
  await app.command({
    type: 'settings',
    patch: {
      customShortcuts: [
        { id: 'custom-reading', name: 'Reading', schedule: { kind: 'recurring', rule } },
      ],
      popupShortcuts: ['custom-reading'],
    },
  });
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/interval-reading');
  await source.bringToFront();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  await popup.getByRole('button', { name: 'Customize shortcuts' }).click();
  await popup.getByRole('button', { name: 'Edit Reading' }).click();
  const form = popup.locator('form.shortcut-fields');
  await form.getByLabel('Shortcut name').fill('Reading day');
  await form.getByLabel('Pattern').selectOption('daily');
  await expect(form.getByLabel('Start on or after')).toHaveValue(rule.startDate);
  await form.getByLabel('Pattern').selectOption('interval');
  await expect(form.getByLabel('Starting date', { exact: true })).toHaveValue(rule.anchorDate);
  await expect(form.locator('.date-preview')).toContainText(/Next: Jun 10.*1:47 PM/);
  await form.getByRole('button', { name: 'Apply changes' }).click();
  await popup.getByRole('button', { name: 'Save shortcuts' }).click();
  await popup.getByRole('button', { name: /^Reading day/ }).click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const [saved] = (await app.state()).jobs;
  expect(saved.recurrence).toEqual(rule);
  expect(saved.wakeAt).toBe(Date.parse('2035-06-10T13:47Z'));
  await expect
    .poll(() => app.page.evaluate(async () => (await chrome.alarms.get('due'))?.scheduledTime))
    .toBe(saved.wakeAt);
});
