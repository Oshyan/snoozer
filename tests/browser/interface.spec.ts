import { test, expect } from './harness';

test('popup preset captures the originally active page through the real interface', async ({
  app,
}) => {
  console.log(
    'Browser capability:',
    await app.page.evaluate(() => ({
      userAgent: navigator.userAgent,
      nativeTemporal: typeof (globalThis as unknown as { Temporal?: unknown }).Temporal,
    })),
  );
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const source = await app.context.newPage();
  await source.goto('https://example.com/popup-flow');
  await source.bringToFront();
  const sourceTab = (await app.tabs()).find((tab) => tab.url === source.url() && tab.active);
  expect(sourceTab?.id).toBeDefined();
  // Reload in the background so the popup captures the actual active web tab.
  await popup.reload();
  await expect(popup.getByRole('heading', { name: 'Snoozer' })).toBeVisible();
  await popup.locator('[data-preset="tomorrow"]').click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const job = (await app.state()).jobs.find((item) =>
    item.members.some((member) => member.url === 'https://example.com/popup-flow'),
  );
  expect(job).toBeTruthy();
  expect(job!.wakeAt).toBeGreaterThan(Date.now());
  expect((await app.tabs()).some((tab) => tab.id === sourceTab!.id)).toBe(false);
});

test('dashboard renders literal source text, readable controls and both themes', async ({
  app,
}) => {
  const job = await app.captureWindow(['https://example.com/interface']);
  await app.command({
    type: 'edit',
    id: job.id,
    patch: { title: '<img src=x onerror=alert(1)> Example' },
  });
  await app.page.reload();
  await expect(app.page.getByRole('heading', { name: 'Scheduled tabs' })).toBeVisible();
  await expect(
    app.page.getByText('<img src=x onerror=alert(1)> Example', { exact: true }),
  ).toBeVisible();
  expect(await app.page.locator('img[src="x"]').count()).toBe(0);
  for (const theme of ['light', 'dark'] as const) {
    await app.command({ type: 'settings', patch: { theme } });
    await app.page.reload();
    await expect
      .poll(async () => app.page.evaluate(() => document.documentElement.style.colorScheme))
      .toBe(theme);
    await app.page.setViewportSize({ width: 650, height: 760 });
    expect(await app.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  const unlabeled = await app.page
    .locator('button')
    .evaluateAll(
      (buttons) =>
        buttons.filter(
          (button) => !button.textContent?.trim() && !button.getAttribute('aria-label'),
        ).length,
    );
  expect(unlabeled).toBe(0);
});

test('editing through the dashboard can end recurrence without losing the snooze', async ({
  app,
}) => {
  const job = await app.captureWindow(['https://example.com/edit-recurrence'], true);
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Repeat this snooze', { exact: true }).uncheck();
  await app.page.getByLabel('Title', { exact: true }).fill('Example one-time reminder');
  await app.page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Snooze updated');
  const updated = (await app.state()).jobs.find((item) => item.id === job.id)!;
  expect(updated.recurrence).toBeUndefined();
  expect(updated.title).toBe('Example one-time reminder');
  expect(updated.wakeAt).toBe(job.wakeAt);
});

test('representative popup and dashboard visual captures', async ({ app }, testInfo) => {
  const window = await app.captureWindow([
    'https://example.com/reading/one',
    'https://example.com/reading/two',
    'https://example.com/reading/three',
  ]);
  await app.command({ type: 'edit', id: window.id, patch: { title: 'Read over the weekend' } });
  const repeating = await app.captureWindow(['https://example.com/weekly-review'], true);
  await app.command({ type: 'edit', id: repeating.id, patch: { title: 'Weekly reading review' } });
  await app.page.setViewportSize({ width: 1180, height: 850 });
  for (const theme of ['light', 'dark'] as const) {
    await app.command({ type: 'settings', patch: { theme } });
    await app.page.reload();
    await expect(app.page.getByRole('heading', { name: 'Scheduled tabs' })).toBeVisible();
    await app.page.screenshot({
      path: testInfo.outputPath(`dashboard-${theme}.png`),
      fullPage: true,
    });
  }
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/reading');
  await source.bringToFront();
  await source.evaluate(() => {
    document.title = 'A field guide to autumn trees';
  });
  for (const theme of ['light', 'dark'] as const) {
    await app.command({ type: 'settings', patch: { theme } });
    await popup.setViewportSize({ width: 580, height: 600 });
    await popup.goto(`chrome-extension://${app.id}/popup.html`);
    await expect(popup.getByRole('heading', { name: 'Snoozer', exact: true })).toBeVisible();
    const main = popup.getByRole('main');
    await expect(main.getByText('A field guide to autumn trees')).toBeVisible();
    expect((await main.boundingBox())!.height).toBeLessThan(420);
    await main.screenshot({ path: testInfo.outputPath(`popup-${theme}.png`) });
    await popup.setViewportSize({ width: 320, height: 500 });
    expect(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
});

test('unsaved import and settings drafts survive unrelated background changes', async ({ app }) => {
  await app.page.getByRole('button', { name: 'Import & backups', exact: true }).click();
  const draft = '[{"url":"https://example.com/unfinished-draft"';
  await app.page.getByLabel('Export contents').fill(draft);
  await app.page.getByRole('heading', { name: 'Import & backups', exact: true }).click();
  await app.command({
    type: 'schedule-link',
    url: 'https://example.com/background-change-one',
    title: 'Example background change',
    wakeAt: Date.now() + 3_600_000,
    requestId: 'draft-change-one',
  });
  await app.page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(app.page.getByLabel('Export contents')).toHaveValue(draft);
  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  await app.page.getByRole('button', { name: 'Discard and continue' }).click();
  await app.page.getByLabel('Morning', { exact: true }).fill('08:25');
  await app.page.getByRole('heading', { name: 'Settings', exact: true }).click();
  await app.command({
    type: 'schedule-link',
    url: 'https://example.com/background-change-two',
    title: 'Another example change',
    wakeAt: Date.now() + 3_600_000,
    requestId: 'draft-change-two',
  });
  await app.page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(app.page.getByLabel('Morning', { exact: true })).toHaveValue('08:25');
  expect((await app.state()).settings.morning).not.toBe('08:25');
});

test('changed export overlap requires explicit additional-copy confirmation and exact replay stays idempotent', async ({
  app,
}) => {
  const records = [
    {
      url: 'https://example.com/overlap-review',
      title: 'Example overlap review',
      when: Date.now() + 3_600_000,
      sleepStart: Date.now() - 3_600_000,
      type: 'custom',
    },
  ];
  const original = JSON.stringify(records);
  const formatted = JSON.stringify(records, null, 2);
  await app.page.getByRole('button', { name: 'Import & backups', exact: true }).click();
  const upload = async (name: string, contents: string): Promise<void> => {
    await app.page
      .getByLabel('Choose an export', { exact: true })
      .setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(contents) });
    await expect(app.page.getByLabel('Export contents')).toHaveValue(contents);
    await app.page.getByRole('button', { name: 'Preview import', exact: true }).click();
    await expect(
      app.page.getByRole('heading', { name: '1 snooze · 0 records preserved for review' }),
    ).toBeVisible();
  };
  await upload('sample-export.json', original);
  await app.page.getByRole('button', { name: 'Import paused', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Imported paused');
  expect((await app.state()).jobs).toHaveLength(1);

  await upload('sample-export-formatted.json', formatted);
  await expect(
    app.page.getByRole('heading', { name: '1 incoming snoozes match existing records' }),
  ).toBeVisible();
  const confirmation = app.page.getByLabel(
    'Import these as additional snoozes; keep existing records',
    { exact: true },
  );
  await expect(confirmation).not.toBeChecked();
  await app.page.getByRole('button', { name: 'Import paused', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('explicitly confirm additional copies');
  expect((await app.state()).jobs).toHaveLength(1);
  await confirmation.check();
  await app.page.getByRole('button', { name: 'Import paused', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Imported paused');
  expect((await app.state()).jobs).toHaveLength(2);

  await upload('sample-export-formatted.json', formatted);
  await expect(confirmation).toHaveCount(0);
  await app.page.getByRole('button', { name: 'Import paused', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('This exact file was already imported');
  const state = await app.state();
  expect(state.jobs).toHaveLength(2);
  expect(state.jobs.every((job) => job.status === 'paused')).toBe(true);
});

test('compact rows retain URLs, named zones and window membership without single-tab disclosure', async ({
  app,
}) => {
  const wakeAt = Date.parse('2040-01-15T15:00:00Z');
  await app.command({ type: 'settings', patch: { timezone: 'America/New_York' } });
  await app.command({
    type: 'schedule-link',
    url: 'https://example.com/compact-single',
    title: 'Example reading reminder',
    wakeAt,
    requestId: 'compact-single',
  });
  const window = await app.captureWindow([
    'https://example.com/window-one',
    'https://example.com/window-two',
  ]);
  const oneTabWindow = await app.captureWindow(['https://example.com/single-window']);
  await app.page.setViewportSize({ width: 1180, height: 850 });
  await app.page.reload();
  const single = app.page
    .locator('.job')
    .filter({ has: app.page.getByRole('heading', { name: 'Example reading reminder' }) });
  await expect(single.locator('details')).toHaveCount(0);
  await expect(single.getByText('One time', { exact: true })).toHaveCount(0);
  await expect(single.getByRole('link', { name: 'Example reading reminder' })).toHaveAttribute(
    'href',
    'https://example.com/compact-single',
  );
  await expect(single.locator('.wake-time')).toContainText('Eastern Standard Time (GMT-05:00)');
  expect((await single.boundingBox())!.height).toBeLessThan(95);
  const multi = app.page.locator(`[data-job-id="${window.id}"]`);
  await expect(multi.getByText('Window', { exact: true })).toBeVisible();
  await multi.locator('summary').click();
  await expect(multi.locator('.members li')).toHaveCount(2);
  await expect(multi.locator('.members li').first()).toContainText(
    'https://example.com/window-one',
  );
  await expect(multi.locator('.members li').nth(1)).toContainText('https://example.com/window-two');
  const singleWindow = app.page.locator(`[data-job-id="${oneTabWindow.id}"]`);
  await expect(singleWindow.getByText('Window', { exact: true })).toBeVisible();
  await expect(singleWindow.locator('details')).toHaveCount(0);
});

test('search, filtering and selection keep the list in place and leave schedules unchanged', async ({
  app,
}) => {
  for (const [index, title] of ['Example reading', 'Example weekly review'].entries()) {
    await app.command({
      type: 'schedule-link',
      url: `https://example.com/filter-${index}`,
      title,
      wakeAt: Date.parse('2040-01-15T15:00:00Z'),
      requestId: `filter-${index}`,
    });
  }
  const repeating = (await app.state()).jobs.find((job) => job.title === 'Example weekly review')!;
  await app.command({
    type: 'edit',
    id: repeating.id,
    patch: { recurrence: { frequency: 'weekly', time: '09:00', weekdays: [1], timezone: 'local' } },
  });
  const before = (await app.state()).jobs;
  for (const theme of ['light', 'dark'] as const) {
    await app.command({ type: 'settings', patch: { theme } });
    for (const width of [1180, 650, 400]) {
      await app.page.setViewportSize({ width, height: 900 });
      await app.page.reload();
      const list = app.page.locator('#content > .list');
      await expect(list.locator('.job')).toHaveCount(2);
      const top = (await list.boundingBox())!.y;
      const staysInPlace = async (): Promise<void> => {
        expect((await list.boundingBox())!.y).toBeCloseTo(top, 0);
        expect(
          await app.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        ).toBe(true);
      };
      await app.page.getByLabel('Filter snoozes', { exact: true }).selectOption('recurring');
      await expect(list.locator('.job')).toHaveCount(1);
      await staysInPlace();
      await app.page.getByLabel('Select visible', { exact: true }).check();
      await expect(app.page.locator('.selection-count')).toHaveText('1 selected');
      await staysInPlace();
      await app.page.getByLabel('Filter snoozes', { exact: true }).selectOption('all');
      await expect(app.page.getByLabel('Select visible', { exact: true })).not.toBeChecked();
      await staysInPlace();
      await app.page.getByLabel('Select visible', { exact: true }).check();
      await app.page.getByLabel('Search snoozes', { exact: true }).fill('reading');
      await expect(app.page.locator('.selection-count')).toHaveText('0 selected');
      await expect(list.locator('.job')).toHaveCount(1);
      await staysInPlace();
      await app.page.getByLabel('Search snoozes', { exact: true }).fill('no matching fixture');
      await expect(list.getByRole('heading', { name: 'No matching snoozes.' })).toBeVisible();
      await staysInPlace();
      await app.page.getByLabel('Search snoozes', { exact: true }).fill('');
    }
  }
  expect((await app.state()).jobs).toEqual(before);
  await app.page.getByLabel('Select visible', { exact: true }).check();
  await app.page.getByLabel('Search snoozes', { exact: true }).fill('weekly review');
  await expect(app.page.locator('.selection-count')).toHaveText('0 selected');
  await app.page.getByLabel('Select visible', { exact: true }).check();
  await app.page
    .locator('.bulk-actions')
    .getByRole('button', { name: 'Pause', exact: true })
    .click();
  await expect
    .poll(async () => (await app.state()).jobs.map((job) => job.status))
    .toEqual(['scheduled', 'paused']);
});

test('Settings reports only changes belonging to the current draft', async ({ app }) => {
  const go = (name: string) => app.page.getByRole('button', { name, exact: true }).click();
  await go('Settings');
  const appearance = app.page.getByLabel('Appearance');
  const status = app.page.getByRole('status', { includeHidden: true });
  await appearance.selectOption('dark');
  await expect(status).toContainText('unsaved changes');
  await appearance.selectOption('system');
  await expect(status).toBeEmpty();
  await appearance.selectOption('dark');
  await go('Scheduled');
  await go('Discard and continue');
  await expect(status).toBeEmpty();
  await go('Settings');
  await expect(appearance).toHaveValue('system');
  await expect(status).toBeEmpty();
  await appearance.selectOption('dark');
  await go('Save settings');
  await expect(status).toHaveText('Settings saved.');
  await app.page.reload();
  await expect(appearance).toHaveValue('dark');
});

test('the editor and saved list agree with Chrome about pinned group members', async ({ app }) => {
  const win = await app.createWindow(['https://example.com/group-member']);
  const [tab] = (await app.tabs()).filter((t) => t.windowId === win.id);
  await app.page.evaluate(
    async ({ id, windowId }) => {
      const groupId = await chrome.tabs.group({ tabIds: id!, createProperties: { windowId } });
      await chrome.tabGroups.update(groupId, { title: 'Example group' });
    },
    { id: tab.id, windowId: tab.windowId },
  );
  await app.command({
    type: 'capture',
    request: {
      scope: 'tab',
      tabId: tab.id!,
      windowId: win.id!,
      wakeAt: Date.now() + 3600000,
      requestId: crypto.randomUUID(),
    },
  });
  const row = app.page.locator('article.job');
  await expect(row).toContainText('Group: Example group');
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByText('Edit 1 saved tab', { exact: true }).click();
  await app.page.getByLabel('Pinned', { exact: true }).check();
  await app.page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(row.getByText('Pinned', { exact: true })).toBeVisible();
  await expect(row).not.toContainText('Group:');
  await row.getByRole('button', { name: 'Wake now', exact: true }).click();
  await expect
    .poll(async () =>
      (await app.tabs()).filter((t) => t.url === tab.url).map((t) => [t.pinned, t.groupId]),
    )
    .toEqual([[true, -1]]);
});
