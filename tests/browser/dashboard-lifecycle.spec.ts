import { expect, syntheticJob, test } from './harness';

test('only an explicit settings limit may trim retained history', async ({ app }) => {
  const [job] = await app.importJobs([syntheticJob(1)]);
  await app.command({ type: 'delete', ids: [job.id] });
  const before = await app.state();
  expect(before.history).toHaveLength(1);
  const page = app.page;
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const history = page.getByLabel('Recent history limit');
  const save = page.getByRole('button', { name: 'Save settings' });
  for (const field of await page.getByRole('spinbutton').all()) {
    const original = await field.inputValue();
    await field.fill('');
    await save.click();
    await expect(field).toBeFocused();
    expect((await app.state()).settings).toEqual(before.settings);
    expect((await app.state()).history).toEqual(before.history);
    await field.fill(original);
  }
  await history.fill('0');
  await save.click();
  await expect(page.getByRole('status')).toContainText('Settings saved');
  await page.reload();
  await expect(history).toHaveValue('0');
  expect((await app.state()).history).toEqual([]);
});

for (const paused of [false, true]) {
  test(
    'reopened Recovery reads current evidence for a ' +
      (paused ? 'paused' : 'scheduled') +
      ' repeat',
    async ({ app }) => {
      const url = 'https://example.com/library/article';
      const other = 'https://example.com/library/index';
      const replacement = 'https://example.com/other-page';
      const job = await app.captureWindow([url, other], true);
      const release = Promise.withResolvers<void>();
      await app.context.route(url, async (route) => {
        await release.promise;
        await route.fulfill({ contentType: 'text/html', body: '<title>Article</title>' });
      });
      if (paused) {
        await app.command({ type: 'pause', ids: [job.id], paused: true });
        await app.page.getByRole('button', { name: 'Wake now', exact: true }).click();
      } else {
        await app.command({ type: 'edit', id: job.id, patch: { wakeAt: Date.now() + 1500 } });
      }
      try {
        await expect
          .poll(async () => (await app.state()).jobs[0].occurrence?.progress.map((p) => p.phase))
          .toEqual(['loading', 'done']);
        const restoringTab = (await app.state()).jobs[0].occurrence!.progress[0].tabId!;
        await app.page.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), {
          id: restoringTab,
          url: replacement,
        });
        await app.waitForUrls([replacement]);
      } finally {
        release.resolve();
      }
      await expect.poll(async () => (await app.state()).jobs[0]?.status).toBe('recovery');
      const page = app.page;
      await page.goto('chrome-extension://' + app.id + '/dashboard.html#recovery');
      const review = page.getByRole('button', { name: 'Review recovery' });
      await review.focus();
      await review.press('Enter');
      const editor = page.locator('.recovery-editor');
      await expect(
        editor.getByRole('heading', { name: 'Review interrupted snooze' }),
      ).toBeFocused();
      const complete = editor.getByRole('button', { name: 'These tabs are already open' });
      await expect(complete).toHaveAccessibleDescription(
        paused ? /stays paused/ : /remaining repeats/,
      );
      const missing = editor.getByRole('button', { name: url, exact: true });
      await expect(missing).toBeVisible();
      const diverted = app.context.pages().find((p) => p.url() === replacement)!;
      if (paused) {
        const destination = (await app.state()).jobs[0].occurrence!.windowId;
        await diverted.close();
        await expect(
          editor.getByRole('button', { name: 'Finish opening the tabs' }),
        ).toHaveAccessibleDescription(/open the missing page/);
        await missing.click();
        await expect
          .poll(async () => (await app.tabs()).filter((t) => t.url === url).length)
          .toBe(1);
        const windows = (await app.tabs())
          .filter((t) => t.url === url || t.url === other)
          .map((t) => t.windowId);
        expect(windows).toEqual([destination, destination]);
      } else {
        await diverted.goto(url);
        await expect
          .poll(async () => (await app.state()).jobs[0].occurrence!.progress.map((p) => p.phase))
          .toEqual(['done', 'done']);
        await page.bringToFront();
        await expect(editor.locator('.recovery-members strong')).toHaveText(['Opened', 'Opened']);
        await expect(missing).toHaveCount(0);
      }
      await complete.click();
      await expect
        .poll(async () => (await app.state()).jobs[0].status)
        .toBe(paused ? 'paused' : 'scheduled');
      expect((await app.state()).history).toHaveLength(1);
      const restored = (await app.tabs())
        .map((tab) => tab.url)
        .filter((u) => u === url || u === other);
      expect(restored.sort()).toEqual([url, other].sort());
    },
  );
}

test('leaving an edit reads the newly committed section on the first visit', async ({ app }) => {
  const [notebook, reading] = await app.importJobs([syntheticJob(1), syntheticJob(2)]);
  const page = app.page;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page
    .locator('[data-job-id="' + notebook.id + '"]')
    .getByRole('button', { name: 'Edit', exact: true })
    .click();
  await page.getByLabel('Title', { exact: true }).fill('Draft title');
  await app.command({ type: 'wake', ids: [reading.id] });
  await expect.poll(async () => (await app.state()).history.length).toBe(1);
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Draft title');
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: 'Discard and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Snooze history', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: reading.title, exact: true })).toBeVisible();
});

test('the Undo picker distinguishes ordinary startup captures by their actual trigger', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { historyLimit: 0, timezone: 'UTC' } });
  for (const [trigger, key] of [
    ['startup', 'a'],
    ['startup-recurring', 'b'],
  ] as const) {
    const p = await app.context.newPage();

    const source = await app.context.newPage();
    await source.goto('https://example.com/' + key);
    await source.bringToFront();
    await p.goto('chrome-extension://' + app.id + '/popup.html');
    await p.getByText('Custom date or recurring snooze', { exact: true }).click();
    await p.getByLabel('Wake trigger').selectOption(trigger);
    await p.getByRole('button', { name: 'Snooze', exact: true }).click();
    await expect(p.getByRole('status')).toContainText('Saved for');
    await p.close();
  }
  await expect(app.page.getByText('Next browser startup', { exact: true })).toBeVisible();
  await expect(app.page.getByText('Every browser startup', { exact: true })).toBeVisible();
  for (const job of (await app.state()).jobs) {
    const row = app.page.locator('[data-job-id="' + job.id + '"]');
    await row.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(row).toHaveCount(0);
  }
  const picker = app.page.getByLabel('Recently deleted snooze');
  await expect(picker.locator('option')).toHaveCount(3);
  const options = await picker.locator('option').allTextContents();
  expect(options).toHaveLength(3);
  expect(options.find((text) => text.endsWith('Every browser startup'))).toBeTruthy();
  await picker.selectOption({
    label: options.find((text) => text.endsWith('Next browser startup'))!,
  });
  await app.page.getByRole('button', { name: 'Restore as paused', exact: true }).click();
  await expect.poll(async () => (await app.state()).jobs).toHaveLength(1);
  expect((await app.state()).jobs[0]).toMatchObject({
    wakeOnStartup: true,
    startupRecurring: false,
    status: 'paused',
  });
});

test('both editor exits return keyboard focus to the invoking action', async ({ app }) => {
  const to = await app.captureWindow(['https://example.com/second']);
  await app.page.reload();
  const row = app.page.locator('[data-job-id="' + to.id + '"]');
  const edit = row.getByRole('button', { name: 'Edit', exact: true });
  for (const close of ['Cancel', 'Save changes']) {
    await edit.focus();
    await edit.press('Enter');
    const form = app.page.locator('[data-job-editor]');
    if (close === 'Save changes')
      await form.getByRole('textbox', { name: 'Title', exact: true }).fill('Updated example');
    await form.getByRole('button', { name: close, exact: true }).press('Enter');
    await expect(form).toHaveCount(0);
    await expect(edit).toBeFocused();
    await app.page.keyboard.press('Tab');
    await expect(row.getByRole('button', { name: 'Pause' })).toBeFocused();
  }
});

test('Wake now reports the saved series outcome for a due last date and an early bulk wake', async ({
  app,
}) => {
  const due = Date.now() + 5000;
  const until = new Date(due).toISOString().slice(0, 10);
  const rule = { frequency: 'daily' as const, time: '00:00', timezone: 'UTC', until };
  const save = async (name: string, wakeAt: number) => {
    const job = await app.captureWindow(['https://example.com/' + name], true);
    await app.command({ type: 'edit', id: job.id, patch: { recurrence: rule, wakeAt } });
    return app.page.locator('[data-job-id="' + job.id + '"]');
  };
  const last = await save('last', due);
  await last.getByRole('button', { name: 'Pause', exact: true }).click();
  const explicit = await save('explicit', due + 60000);
  await explicit.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByRole('button', { name: 'Open and consume next occurrence' }).click();
  await expect(app.page.getByRole('status')).toContainText('final occurrence');
  const early = await save('early', due + 60000);
  await app.page.getByLabel('Select visible', { exact: true }).check();
  await app.page
    .locator('.bulk-actions')
    .getByRole('button', { name: 'Wake now', exact: true })
    .click();
  await expect(app.page.getByRole('status')).toContainText('1 paused, 1 scheduled');
  await expect(early.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(last.getByRole('button', { name: 'Activate', exact: true })).toBeVisible();
  await new Promise((done) => setTimeout(done, Math.max(0, due - Date.now() + 50)));
  await last.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(app.page.getByRole('status')).toHaveText('Snooze activated.');
  await last.getByRole('button', { name: 'Wake now', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('final occurrence');
  const state = await app.state();
  expect(state.jobs.map((j) => j.members[0].url)).toEqual(['https://example.com/early']);
  expect(
    state.history.filter((h) => h.job.members[0].url === 'https://example.com/last'),
  ).toHaveLength(2);
});
