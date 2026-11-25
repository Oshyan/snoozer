import { emptyState } from '../../src/core/model';
import { test, expect, syntheticJob } from './harness';

test('an open recovery decision cannot complete a later recurring window after a worker restart', async ({
  app,
}) => {
  const url = 'https://example.com/series';
  const job = await app.captureWindow([url], true);
  const failNextCreate = async () => {
    await (
      await app.worker()
    ).evaluate(() => {
      const api = chrome.windows as unknown as {
        create: (info: chrome.windows.CreateData) => Promise<chrome.windows.Window>;
      };
      const create = api.create.bind(api);
      api.create = async () => {
        api.create = create;
        throw new Error('Synthetic window creation failure');
      };
    });
  };
  await failNextCreate();
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  const first = (await app.state()).jobs[0];
  expect(first.status).toBe('recovery');
  await app.page.goto('chrome-extension://' + app.id + '/dashboard.html#recovery');
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await app.page.getByRole('radio', { name: 'These tabs are already open', exact: true }).check();
  await app.page.getByRole('checkbox', { name: 'I checked my open tabs' }).check();
  await app.command({ type: 'recover', id: job.id, action: 'retry' });
  expect((await app.state()).jobs[0].wakeAt).toBeGreaterThan(first.wakeAt);
  await failNextCreate();
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  const second = await app.state();
  expect(second.jobs[0].occurrence!.id).not.toBe(first.occurrence!.id);
  expect(second.jobs[0].status).toBe('recovery');
  await app.stopWorker();
  await app.page.getByRole('button', { name: 'These tabs are already open', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('occurrence has changed');
  const final = await app.state();
  expect(final.jobs).toEqual(second.jobs);
  expect(final.history).toEqual(second.history);
  expect((await app.tabs()).filter((tab) => tab.url === url)).toHaveLength(1);
});

test('equal job revisions on different archive branches cannot authorize an old edit', async ({
  app,
}) => {
  const [job] = await app.importJobs([syntheticJob(27, { wakeAt: Date.now() + 86400000 })]);
  const backup = JSON.stringify((await app.command({ type: 'export' })).data);
  const setUrl = async (url: string) => {
    const current = (await app.state()).jobs[0];
    await app.command({
      type: 'edit',
      id: job.id,
      patch: { members: [{ ...current.members[0], url }] },
    });
  };
  await setUrl('https://example.com/branch-one');
  const old = (await app.state()).jobs[0];
  await app.page.reload();
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByLabel('Title', { exact: true }).fill('Example rename');
  await app.command({ type: 'restore-archive', text: backup });
  await setUrl('https://example.com/branch-two');
  expect((await app.state()).jobs[0].revision).toBe(old.revision);
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(app.page.getByRole('status')).toContainText('saved data was replaced');
  expect((await app.state()).jobs[0]).toMatchObject({
    title: old.title,
    members: [{ url: 'https://example.com/branch-two' }],
  });
});

test('two archives with the same revision redraw the list and invalidate the old selection', async ({
  app,
}) => {
  const fixture = emptyState();
  const original = syntheticJob(1, { title: 'Original visible', wakeAt: Date.now() + 86400000 });
  original.members[0].url = 'https://example.com/original';
  fixture.jobs = [original];
  const replace = () =>
    app.command({
      type: 'restore-archive',
      text: JSON.stringify({ format: 'snoozer', version: 1, state: fixture }),
    });
  const first = (await replace()).state!;
  await app.page.reload();
  await expect(app.page.getByText('Original visible', { exact: true })).toBeVisible();
  await app.page.getByRole('checkbox', { name: 'Select visible' }).check();
  // Preserve the exact old control even when notification redraws the full dashboard.
  const oldWake = await app.page
    .locator('.job-actions')
    .getByRole('button', { name: 'Wake now' })
    .elementHandle();
  await app.page.getByRole('heading', { name: 'Scheduled tabs' }).click();
  original.title = 'Replacement visible';
  original.members[0].url = 'https://example.com/replacement';
  const second = (await replace()).state!;
  expect(second.revision).toBe(first.revision);
  expect(second.generation).not.toBe(first.generation);
  await expect(app.page.getByText('Replacement visible', { exact: true })).toBeVisible();
  await expect(app.page.getByText('0 selected', { exact: true })).toBeVisible();
  await oldWake!.evaluate((button) => (button as HTMLButtonElement).click());
  await expect(app.page.getByRole('status')).toContainText('saved data was replaced');
  expect((await app.state()).jobs[0].members[0].url).toBe(original.members[0].url);
  expect((await app.tabs()).filter((tab) => tab.url === original.members[0].url)).toHaveLength(0);
});

test('a title-only save preserves original recurrence representation and startup deadline', async ({
  app,
}) => {
  const [monthly, startup] = await app.importJobs([
    syntheticJob(6, {
      wakeAt: Date.now() + 86400000,
      recurrence: { frequency: 'monthly', time: '09:00', timezone: 'UTC', day: 9 },
    }),
    syntheticJob(7, { wakeAt: Date.now() + 86400000, wakeOnStartup: true, startupRecurring: true }),
  ]);
  await app.page.reload();
  for (const job of [monthly, startup]) {
    await app.page
      .locator('[data-job-id="' + job.id + '"]')
      .getByRole('button', { name: 'Edit', exact: true })
      .click();
    await app.page.getByLabel('Title', { exact: true }).fill('Renamed ' + job.title);
    await app.page.getByRole('button', { name: 'Save changes' }).click();
    await expect(app.page.getByRole('status')).toContainText('Snooze updated.');
    const current = (await app.state()).jobs.find((j) => j.id === job.id)!;
    expect(current.title).toBe('Renamed ' + job.title);
    expect(current.wakeAt).toBe(job.wakeAt);
    expect(current.recurrence).toEqual(job.recurrence);
    expect(current.startupSession).toBe(job.startupSession);
    expect(current.members).toEqual(job.members);
  }
});

test('a newly snoozed tab survives an older full-replacement confirmation on the same branch', async ({
  app,
}) => {
  await app.importJobs([syntheticJob(2)]);
  const backup = JSON.stringify((await app.command({ type: 'export' })).data);
  await app.page.getByRole('button', { name: 'Import & backups' }).click();
  await app.page.getByLabel('Export contents').fill(backup);
  await app.page.getByRole('button', { name: 'Preview import' }).click();
  await app.page.getByText('Replace everything from this Snoozer archive').click();
  await app.page
    .getByRole('checkbox', {
      name: 'I exported my current data and want to replace it with this archive.',
    })
    .check();
  const captured = await app.captureWindow(['https://example.com/new-capture']);
  await app.page.getByRole('button', { name: 'Replace from archive' }).click();
  await expect(app.page.getByRole('status')).toContainText('saved data changed');
  expect((await app.state()).jobs).toContainEqual(captured);
  expect((await app.tabs()).filter((tab) => tab.url === captured.members[0].url)).toHaveLength(0);
});

test('Repeat last keeps a startup schedule usable after the chooser stays open', async ({
  app,
}) => {
  const baseUrl = 'https://example.com/startup-template';
  const targetUrl = 'https://example.com/startup-target';
  const window = await app.createWindow([baseUrl, targetUrl]);
  const tabs = await app.tabs();
  await app.command({
    type: 'capture',
    request: {
      scope: 'tab',
      windowId: window.id!,
      tabId: tabs.find((tab) => tab.url === baseUrl)!.id,
      wakeAt: Date.now() + 60000,
      wakeOnStartup: true,
      startupRecurring: true,
      requestId: 'create-startup-template',
    },
  });
  const target = tabs.find((tab) => tab.url === targetUrl)!;
  const key = 'chooser-' + crypto.randomUUID();
  await app.page.evaluate(
    ({ key, target }) =>
      chrome.storage.session.set({
        [key]: { tabId: target.id, windowId: target.windowId, url: target.url },
      }),
    { key, target },
  );
  const chooser = await app.context.newPage();
  // Render two minutes in the past, then click at the worker's real wall clock.
  await chooser.clock.setFixedTime(new Date(Date.now() - 120000));
  await chooser.goto('chrome-extension://' + app.id + '/popup.html?chooser=' + key);
  const repeat = chooser.getByRole('button', { name: 'Repeat last', exact: true });
  await expect(repeat).toHaveAttribute('title', /Every browser startup/);
  await chooser.clock.setFixedTime(new Date());
  await repeat.click();
  await expect(chooser.getByRole('status')).toContainText('Last schedule applied');
  const saved = (await app.state()).jobs.find((j) => j.members[0].url === targetUrl);
  expect(saved).toMatchObject({ wakeOnStartup: true, startupRecurring: true, status: 'scheduled' });
  expect((await app.tabs()).some((tab) => tab.id === target.id)).toBe(false);
});
