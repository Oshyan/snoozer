import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, expect, type ExtensionHarness } from './harness';

async function disableFileAccess(app: ExtensionHarness): Promise<void> {
  if (!(await app.page.evaluate(() => chrome.extension.isAllowedFileSchemeAccess()))) return;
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
    .toBe(false);
  await settings.close();
}

// Local fixtures live inside the disposable profile and are removed with it.
async function localPage(profile: string): Promise<string> {
  const path = join(profile, 'snoozer-example page.html');
  await writeFile(path, '<!doctype html><title>Local example</title><p>Local fixture restored</p>');
  return pathToFileURL(path).href;
}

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
  await disableFileAccess(app);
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
  await app.command({ type: 'activate', ids: [job.id] });
  await app.command({ type: 'reconcile' });
  const pending = (await app.state()).jobs[0];
  expect(pending).toMatchObject({
    id: job.id,
    status: 'recovery',
    error: expect.stringContaining('Allow access to file URLs'),
  });
  expect(pending.members[0].url).toBe(url);
  expect((await app.tabs()).filter((t) => t.url === url)).toHaveLength(0);
  expect((await app.state()).history.some((h) => h.action === 'woke')).toBe(false);
});
