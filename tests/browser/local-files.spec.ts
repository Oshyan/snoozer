import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, expect, syntheticJob, type ExtensionHarness } from './harness';

async function setFileAccess(app: ExtensionHarness, allowed: boolean): Promise<void> {
  if ((await app.page.evaluate(() => chrome.extension.isAllowedFileSchemeAccess())) === allowed)
    return;
  const settings = await app.context.newPage();
  await settings.goto(`chrome://extensions/?id=${app.id}`);
  const developerMode = settings.getByRole('switch', { name: 'Developer mode', exact: true });
  if (!(await developerMode.isChecked())) await developerMode.click();
  const toggle = settings.getByRole('switch', { name: /^Allow access to file URLs/ });
  await expect(toggle).toBeVisible();
  await toggle.click();
  // Changing file access reloads the extension and closes its existing pages.
  await expect.poll(() => app.page.isClosed()).toBe(true);
  app.page = await app.context.newPage();
  await expect(async () => {
    await app.page.goto(`chrome-extension://${app.id}/dashboard.html`);
  }).toPass({ timeout: 10_000 });
  await expect
    .poll(() => app.page.evaluate(() => chrome.extension.isAllowedFileSchemeAccess()))
    .toBe(allowed);
  await settings.close();
}

// Local fixtures live inside the disposable profile and are removed with it.
async function localPage(profile: string): Promise<string> {
  const path = join(profile, 'snoozer-example page.html');
  await writeFile(path, '<!doctype html><title>Local example</title><p>Local fixture restored</p>');
  return pathToFileURL(path).href;
}

test('changing a destination or opening a saved file respects current Chrome permission', async ({
  app,
}) => {
  const fileUrl = await localPage(app.profile);
  await setFileAccess(app, false);
  const [job] = await app.importJobs([syntheticJob(45)]);
  await app.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await app.page.getByText('Edit 1 saved tab', { exact: true }).click();
  const address = app.page.getByLabel('URL', { exact: true });
  await address.fill(fileUrl);
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(app.page.getByRole('status')).toContainText('Allow access to file URLs');
  expect((await app.state()).jobs[0].members).toEqual(job.members);
  await address.fill('https://example.com/updated');
  await app.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(app.page.getByRole('status')).toContainText('Snooze updated');

  const saved = syntheticJob(46, { title: 'Local reading' });
  saved.members[0].url = fileUrl;
  const [imported] = await app.importJobs([saved]);
  expect(imported.status).toBe('paused');
  const local = () => app.page.getByRole('button', { name: 'Local reading', exact: true });
  await expect(local()).toBeVisible();
  await local().click();
  await expect(app.page.getByRole('status')).toContainText('Allow access to file URLs');
  expect((await app.tabs()).filter((t) => t.url === fileUrl)).toHaveLength(0);
  await setFileAccess(app, true);
  await local().click();
  await app.waitForUrls([fileUrl]);
  expect((await app.state()).jobs.every((item) => item.status === 'paused')).toBe(true);
});

test('local file capture and restore open the actual file once', async ({ app }) => {
  const url = await localPage(app.profile);
  const source = await app.context.newPage();
  await source.goto(url);
  await expect(source.getByText('Local fixture restored')).toBeVisible();
  const tab = (await app.tabs()).find((t) => t.url === url)!;
  expect(tab).toBeTruthy();
  await app.command({
    type: 'capture',
    request: {
      scope: 'tab',
      windowId: tab.windowId,
      tabId: tab.id,
      requestId: 'local-file-capture',
      wakeAt: Date.now() + 3_600_000,
    },
  });
  const job = (await app.state()).jobs[0];
  expect(job.members[0].url).toBe(url);
  expect((await app.tabs()).some((t) => t.id === tab.id)).toBe(false);
  await app.command({ type: 'wake', ids: [job.id] });
  await app.waitForUrls([url]);
  const restored = app.context.pages().find((p) => p.url() === url)!;
  await expect(restored.getByText('Local fixture restored')).toBeVisible();
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(1);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('local file legacy import stays paused, restores actual file once and retains recurrence', async ({
  app,
}) => {
  const url = await localPage(app.profile);
  const record = {
    title: 'Local example',
    url,
    when: Date.now() - 1_000,
    sleepStart: Date.now() - 3_600_000,
    type: 'periodically',
    period: { type: 'daily', hour: 9.5 },
  };
  const text = JSON.stringify([record]);
  await app.command({ type: 'import', text });
  await app.command({ type: 'import', text });
  let state = await app.state();
  expect(state.quarantine).toHaveLength(0);
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0].status).toBe('paused');
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(0);
  const id = state.jobs[0].id;
  await app.command({ type: 'activate', ids: [id] });
  await app.command({ type: 'reconcile' });
  await app.waitForUrls([url]);
  const restored = app.context.pages().find((p) => p.url() === url)!;
  await expect(restored.getByText('Local fixture restored')).toBeVisible();
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(1);
  state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0]).toMatchObject({
    id,
    status: 'scheduled',
    recurrence: { frequency: 'daily', time: '09:30' },
  });
  expect(state.jobs[0].wakeAt).toBeGreaterThan(Date.now());
});

test('denied file access preserves source tabs and imported records for recovery', async ({
  app,
}) => {
  const url = await localPage(app.profile);
  const source = await app.context.newPage();
  await source.goto(url);
  const tab = (await app.tabs()).find((t) => t.url === url)!;
  await setFileAccess(app, false);
  const response = await app.raw({
    type: 'capture',
    request: {
      scope: 'tab',
      windowId: tab.windowId,
      tabId: tab.id,
      requestId: 'denied-file-capture',
      wakeAt: Date.now() + 3_600_000,
    },
  });
  expect(response).toMatchObject({
    ok: false,
    error: expect.stringContaining('Allow access to file URLs'),
  });
  expect((await app.tabs()).some((t) => t.id === tab.id && t.url === url)).toBe(true);
  expect((await app.state()).jobs).toHaveLength(0);
  await source.close();
  await app.command({
    type: 'import',
    text: JSON.stringify([
      {
        title: 'Local example',
        url,
        when: Date.now() - 1_000,
        sleepStart: Date.now() - 60_000,
        type: 'custom',
      },
    ]),
  });
  const job = (await app.state()).jobs[0];
  await app.page.getByRole('button', { name: 'Activate', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Allow access to file URLs');
  expect((await app.state()).jobs[0]).toEqual(job);
  // An immediate wake still records a delivery failure for review.
  await app.page.getByRole('button', { name: 'Wake now', exact: true }).click();
  const pending = (await app.state()).jobs[0];
  expect(pending).toMatchObject({
    id: job.id,
    status: 'recovery',
    error: expect.stringContaining('Allow access to file URLs'),
  });
  expect(pending.members[0].url).toBe(url);
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(0);
  expect((await app.state()).history.some((h) => h.action === 'woke')).toBe(false);
  await app.page.getByRole('button', { name: /^Recovery/ }).click();
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await app.page.getByRole('button', { name: url, exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Allow access to file URLs');
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(0);
  const opened = await app.context.newPage();
  await opened.goto(url);
  await app.page.getByRole('button', { name: 'These tabs are already open', exact: true }).click();
  await expect(app.page.getByRole('status')).toContainText('Recovery finished');
  await app.page.getByRole('button', { name: 'History', exact: true }).click();
  await app.page.getByRole('button', { name: 'Snooze again' }).click();
  await app.page.getByRole('button', { name: 'Create snooze' }).click();
  await expect(app.page.getByRole('status')).toContainText('Allow access to file URLs');
  expect((await app.state()).jobs).toHaveLength(0);
  await setFileAccess(app, true);
  await app.page.getByRole('button', { name: 'History', exact: true }).click();
  await app.page.getByRole('button', { name: 'Snooze again' }).click();
  await app.page.getByRole('button', { name: 'Create snooze' }).click();
  await expect(app.page.getByRole('status')).toContainText('New snooze created');
  const [fresh] = (await app.state()).jobs;
  expect(fresh.members).toEqual(pending.members);
  expect(fresh.error).toBeUndefined();
  await expect(app.page.locator('.job .notice')).toHaveCount(0);
  await opened.close();
  await app.page.getByRole('button', { name: 'Wake now', exact: true }).click();
  await app.waitForUrls([url]);
  await expect.poll(async () => (await app.state()).jobs.length).toBe(0);
});

test('a mixed recurring window waits for file access before opening any member, then resumes once after permission reload', async ({
  app,
}) => {
  const local = await localPage(app.profile);
  const web = 'https://example.com/mixed-window';
  const job = await app.captureWindow([web, local], true);
  await setFileAccess(app, false);
  const before = (await app.tabs()).map((t) => t.id);
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  const pending = (await app.state()).jobs[0];
  expect(pending).toMatchObject({ status: 'recovery', occurrence: { phase: 'queued' } });
  expect((await app.tabs()).map((t) => t.id)).toEqual(before);
  await setFileAccess(app, true);
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await expect(
    app.page.getByRole('button', { name: 'Finish opening the tabs', exact: true }),
  ).toBeEnabled();
  await app.page.getByRole('button', { name: 'Finish opening the tabs', exact: true }).click();
  await app.waitForUrls([web, local]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  const saved = await app.state();
  expect(saved.history.map((h) => h.id)).toEqual([pending.occurrence!.id]);
  expect(saved.jobs[0].status).toBe('scheduled');
  const tabs = (await app.tabs()).filter((t) => t.url === web || t.url === local);
  expect(tabs.map((t) => t.url)).toEqual([web, local]);
  expect(new Set(tabs.map((t) => t.windowId)).size).toBe(1);
});

test('a permission reload after partial delivery offers actions that work in the new session', async ({
  app,
}) => {
  const local = await localPage(app.profile);
  const web = 'https://example.com/old-session';
  const job = await app.captureWindow([web, local], true);
  // Grant the window-level check, then reject the local member at its navigation check.
  const worker = await app.worker();
  await worker.evaluate(() => {
    let reads = 0;
    const allowed = chrome.extension.isAllowedFileSchemeAccess.bind(chrome.extension);
    chrome.extension.isAllowedFileSchemeAccess = (async () =>
      ++reads === 2 ? false : allowed()) as typeof allowed;
  });
  await app.command({ type: 'wake', ids: [job.id], consume: true });
  const interrupted = (await app.state()).jobs[0];
  expect(interrupted.status).toBe('recovery');
  expect(interrupted.occurrence!.progress.map((p) => p.phase)).toEqual(['done', 'navigating']);
  await setFileAccess(app, false);
  await setFileAccess(app, true);
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await expect(
    app.page.getByRole('button', { name: 'Finish opening the tabs', exact: true }),
  ).toBeDisabled();
  await expect(app.page.getByText(/You can open any missing pages yourself/)).toBeVisible();
  const missing = await app.context.newPage();
  await missing.goto(local);
  await app.page.getByRole('button', { name: 'These tabs are already open', exact: true }).click();
  await expect
    .poll(async () => (await app.state()).history.map((h) => h.id))
    .toEqual([interrupted.occurrence!.id]);
  expect(
    (await app.tabs())
      .filter((t) => t.url === web || t.url === local)
      .map((t) => t.url)
      .sort(),
  ).toEqual([web, local].sort());
});

test('Finish uses each Recovery member once, including equal URLs across file permission reload', async ({
  app,
}) => {
  const local = await localPage(app.profile);
  const web = 'https://example.com/repeated';
  const job = await app.captureWindow([web, local, web], true);
  await setFileAccess(app, false);
  await app.page
    .locator('[data-job-id="' + job.id + '"]')
    .getByRole('button', { name: 'Wake now' })
    .click();
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  const review = app.page.locator('.recovery-members');
  await review.getByRole('button', { name: web, exact: true }).first().click();
  await expect(review.getByText('Opened from Recovery')).toHaveCount(1);
  await expect(review.getByRole('button', { name: web, exact: true })).toHaveCount(1);
  await setFileAccess(app, true);
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await app.page.getByRole('button', { name: 'Finish opening the tabs' }).click();
  await app.waitForUrls([web, local, web]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect((await app.tabs()).filter((t) => t.url === web)).toHaveLength(2);
  expect((await app.tabs()).filter((t) => t.url === local)).toHaveLength(1);
  const state = await app.state();
  expect(state.history.map((h) => h.job.id)).toEqual([job.id]);
  expect(state.jobs[0].status).toBe('scheduled');
});
