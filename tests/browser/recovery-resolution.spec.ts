import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, expect } from './harness';
import { emptyState } from '../../src/core/model';
import { reviewedView } from '../../src/core/view-command';

for (const resolution of ['resume', 'pause', 'delete', 'source closed'] as const) {
  test('capture recovery retires visible decisions on ' + resolution, async ({ app }) => {
    const url = 'https://example.com/reading';
    const window = await app.createWindow([url]);
    const source = (await app.tabs()).find((tab) => tab.url === url)!;
    await app.command({ type: 'settings', patch: { notifications: true } });
    await (
      await app.worker()
    ).evaluate(() => {
      const remove = chrome.tabs.remove.bind(chrome.tabs);
      chrome.tabs.remove = (async () => {
        chrome.tabs.remove = remove;
        throw new Error('Example interrupted close');
      }) as typeof remove;
    });
    await app.command({
      type: 'capture',
      request: {
        scope: 'tab',
        tabId: source.id,
        windowId: window.id!,
        requestId: crypto.randomUUID(),
        wakeAt: Date.now() + 3600000,
      },
    });
    const [job] = (await app.state()).jobs;
    const notice = 'recovery:' + job.capture!.notice!.id;
    const alerts = () =>
      app.page.evaluate(async () => Object.keys(await chrome.notifications.getAll()));
    await expect.poll(alerts).toContain(notice);
    const other = await app.context.newPage();
    await other.goto('chrome-extension://' + app.id + '/dashboard.html#recovery');
    await other.getByRole('button', { name: 'Review recovery' }).click();
    await expect(other.locator('.recovery-editor')).toBeVisible();
    if (resolution === 'source closed') {
      await app.context
        .pages()
        .find((page) => page.url() === url)!
        .close();
    } else {
      await app.page.getByRole('button', { name: 'Review recovery' }).click();
      const label = {
        resume: 'Finish snoozing these tabs',
        pause: 'Leave my tabs open and pause',
        delete: 'Delete this snooze',
      }[resolution];
      await app.page.getByRole('button', { name: label, exact: true }).click();
      if (resolution !== 'pause')
        await app.page
          .getByRole('dialog')
          .getByRole('button', {
            name: resolution === 'resume' ? 'Close remaining tabs' : 'Delete snooze',
          })
          .click();
    }
    await expect(other.locator('.recovery-editor')).toHaveCount(0);
    await expect.poll(alerts).not.toContain(notice);
    expect((await app.state()).jobs[0]?.status).toBe(
      resolution === 'delete' ? undefined : resolution === 'pause' ? 'paused' : 'scheduled',
    );
  });
}

// Inject only the initial interruption. Use the real notification inventory,
// dashboard decisions, source tabs and destinations to observe the result.
for (const resolution of ['resume', 'retry', 'complete', 'delete', 'replace'] as const) {
  test(
    'wake recovery retires its notification and open reviews on ' + resolution,
    async ({ app }) => {
      const path = join(app.profile, 'recovery.html');
      await writeFile(path, '<title>Example reading</title>');
      const url = pathToFileURL(path).href;
      const source = await app.createWindow([url]);
      const tab = (await app.tabs()).find((tab) => tab.url === url)!;
      await app.command({
        type: 'capture',
        request: {
          scope: resolution === 'complete' ? 'tab' : 'window',
          windowId: source.id!,
          tabId: tab.id,
          requestId: crypto.randomUUID(),
          wakeAt: Date.now() + 3600000,
        },
      });
      const [job] = (await app.state()).jobs;
      await app.command({ type: 'settings', patch: { notifications: true } });
      await (
        await app.worker()
      ).evaluate(() => {
        const allowed = chrome.extension.isAllowedFileSchemeAccess.bind(chrome.extension);
        chrome.extension.isAllowedFileSchemeAccess = (async () => {
          chrome.extension.isAllowedFileSchemeAccess = allowed;
          return false;
        }) as typeof allowed;
      });
      await app.page.getByRole('button', { name: 'Wake now', exact: true }).click();
      const prior = await app.state();
      const occurrence = prior.jobs[0].occurrence!;
      const notice = 'recovery:' + occurrence.notice!.id;
      const notifications = () =>
        app.page.evaluate(async () => Object.keys(await chrome.notifications.getAll()));
      await expect.poll(notifications).toContain(notice);
      if (resolution === 'delete') {
        await (
          await app.worker()
        ).evaluate(() => {
          chrome.notifications.clear = (async () => {
            throw new Error('Notification service temporarily unavailable');
          }) as typeof chrome.notifications.clear;
        });
      }
      const other = await app.context.newPage();
      await other.goto('chrome-extension://' + app.id + '/dashboard.html#recovery');
      await other.getByRole('button', { name: 'Review recovery' }).click();
      await other.getByRole('button', { name: 'Delete this snooze' }).click();
      await expect(other.getByRole('dialog')).toBeVisible();
      const manual = {
        type: 'open-recovery-page' as const,
        id: job.id,
        memberId: job.members[0].id,
        active: true,
      };
      if (resolution === 'replace') {
        await app.command({
          type: 'restore-archive',
          text: JSON.stringify({ format: 'snoozer', version: 1, state: emptyState() }),
        });
      } else {
        await app.page.getByRole('button', { name: 'Review recovery' }).click();
        const labels = {
          resume: 'Finish opening the tabs',
          retry: 'Reopen all saved tabs',
          complete: 'These tabs are already open',
          delete: 'Delete this snooze',
        };
        await app.page.getByRole('button', { name: labels[resolution], exact: true }).click();
        if (resolution === 'retry' || resolution === 'delete')
          await app.page
            .getByRole('dialog')
            .getByRole('button', {
              name: resolution === 'retry' ? 'Reopen all tabs' : 'Delete snooze',
            })
            .click();
      }
      await expect(other.locator('.recovery-editor')).toHaveCount(0);
      await expect(other.getByRole('dialog')).toHaveCount(0);
      if (resolution === 'delete') {
        expect(await notifications()).toContain(notice);
        await app.stopWorker();
        await app.command({ type: 'reconcile' });
      }
      await expect.poll(notifications).not.toContain(notice);
      const count = (await app.tabs()).filter((tab) => tab.url === url).length;
      expect(await app.raw({ ...manual, reviewed: reviewedView(prior, manual) })).toMatchObject({
        ok: false,
      });
      expect((await app.tabs()).filter((tab) => tab.url === url)).toHaveLength(count);
      expect(count).toBe(resolution === 'resume' || resolution === 'retry' ? 1 : 0);
    },
  );
}

test('Recovery rows and open reviews share member eligibility and the restored window', async ({
  app,
}) => {
  const web = 'https://example.com/present';
  const p = join(app.profile, 'fixture.html');
  await writeFile(p, '<!doctype html><title>Test local file</title>');
  const local = pathToFileURL(p).href;
  const job = await app.captureWindow([web, local]);
  await (
    await app.worker()
  ).evaluate(() => {
    let reads = 0;
    const original = chrome.extension.isAllowedFileSchemeAccess.bind(chrome.extension);
    chrome.extension.isAllowedFileSchemeAccess = (async () => {
      if (++reads === 2) return false;
      return original();
    }) as typeof original;
  });
  await app.page
    .locator('[data-job-id="' + job.id + '"]')
    .getByRole('button', { name: 'Wake now' })
    .click();
  await expect(app.page.getByRole('button', { name: 'Recovery (1)' })).toBeVisible();
  const state = await app.state();
  const o = state.jobs[0].occurrence!;
  expect(o.progress.map((p) => p.phase)).toEqual(['done', 'navigating']);
  const control = {
    type: 'open-recovery-page' as const,
    id: job.id,
    memberId: job.members[0].id,
    active: true,
  };
  expect(await app.raw({ ...control, reviewed: reviewedView(state, control) })).toMatchObject({
    ok: false,
  });
  await app.page.getByRole('button', { name: 'Recovery (1)', exact: true }).click();
  await app.page.locator('.job .member-details summary').click();
  const details = app.page.locator('.job .member-details');
  await expect(details.getByText(web, { exact: true })).toBeVisible();
  await expect(details.locator('a')).toHaveCount(0);
  await expect(details.getByRole('button', { name: web })).toHaveCount(0);
  await details.getByRole('button', { name: local }).click();
  await expect
    .poll(async () => (await app.tabs()).filter((t) => t.url === local).map((t) => t.windowId))
    .toEqual([o.windowId]);
  expect((await app.tabs()).filter((t) => t.url === web)).toHaveLength(1);
  await app.page.getByRole('button', { name: 'Review recovery' }).click();
  await expect(
    app.page.locator('.recovery-members').getByRole('button', { name: web }),
  ).toHaveCount(0);
});
