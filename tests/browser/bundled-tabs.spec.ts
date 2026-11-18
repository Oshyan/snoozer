import { test, expect } from './harness';

test('popup saves selected tabs as one bundle regardless of display grouping and restores their own window', async ({
  app,
}, testInfo) => {
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const sources = await popup.evaluate(async () => {
    const windowId = (await chrome.windows.getCurrent()).id!;
    const tabs: chrome.tabs.Tab[] = [];
    for (const suffix of ['one', 'leave-open', 'two']) {
      tabs.push(
        await chrome.tabs.create({
          windowId,
          url: `https://example.com/bundle/${suffix}`,
          active: false,
        }),
      );
    }
    await chrome.tabs.highlight({ windowId, tabs: [tabs[0].index, tabs[2].index] });
    return { windowId, tabs };
  });
  await app.waitForUrls([
    'https://example.com/bundle/one',
    'https://example.com/bundle/leave-open',
    'https://example.com/bundle/two',
  ]);
  await popup.reload();
  await popup.getByRole('button', { name: 'Selected tabs', exact: true }).click();
  await popup.getByLabel('Wake selected tabs together in a new window', { exact: true }).check();
  await popup.getByRole('button', { name: 'Tomorrow', exact: true }).click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  const captured = (await app.state()).jobs;
  expect(captured).toHaveLength(1);
  const bundle = captured[0];
  expect(bundle.kind).toBe('window');
  expect(bundle.members.map((member) => member.url)).toEqual([
    'https://example.com/bundle/one',
    'https://example.com/bundle/two',
  ]);
  expect((await app.tabs()).some((tab) => tab.id === sources.tabs[1].id)).toBe(true);
  expect(
    (await app.tabs()).some((tab) => [sources.tabs[0].id, sources.tabs[2].id].includes(tab.id)),
  ).toBe(false);
  for (const suffix of ['one', 'two']) {
    await app.command({
      type: 'schedule-link',
      url: `https://example.com/independent/${suffix}`,
      title: `Example independent ${suffix}`,
      wakeAt: bundle.wakeAt,
      requestId: `independent-${suffix}`,
    });
  }
  const before = (await app.state()).jobs;
  await app.page.reload();
  const option = app.page.getByLabel('Group matching schedules', { exact: true });
  const actual = app.page.locator(`[data-job-id="${bundle.id}"]`);
  await expect(option).not.toBeChecked();
  await expect(actual.getByText('Window', { exact: true })).toBeVisible();
  await expect(actual.locator('summary')).toHaveText('2 tabs · separate window');
  await expect(app.page.locator('.list > .job')).toHaveCount(3);
  await option.check();
  await expect(app.page.locator('.schedule-group')).toHaveCount(1);
  await expect(
    app.page.locator('.schedule-group').getByText('Auto-grouped', { exact: true }),
  ).toBeVisible();
  await expect(actual.getByText('Window', { exact: true })).toBeVisible();
  expect((await app.state()).jobs).toEqual(before);
  await app.page.setViewportSize({ width: 1180, height: 850 });
  for (const theme of ['light', 'dark'] as const) {
    await app.command({ type: 'settings', patch: { theme } });
    await app.page.reload();
    await expect(actual.getByText('Window', { exact: true })).toBeVisible();
    await app.page.screenshot({
      path: testInfo.outputPath(`bundle-and-auto-group-${theme}.png`),
      fullPage: true,
    });
  }
  for (const width of [1180, 650, 400]) {
    await app.page.setViewportSize({ width, height: 850 });
    expect(await app.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  await app.page.setViewportSize({ width: 1180, height: 850 });
  const search = (await app.page.getByLabel('Search snoozes', { exact: true }).boundingBox())!;
  const filter = (await app.page.getByLabel('Filter snoozes', { exact: true }).boundingBox())!;
  const grouping = (await app.page.locator('.grouping-toggle').boundingBox())!;
  expect(filter.y + filter.height / 2).toBeCloseTo(search.y + search.height / 2, 0);
  expect(grouping.y + grouping.height / 2).toBeCloseTo(search.y + search.height / 2, 0);
  await option.uncheck();
  await expect(app.page.locator('.schedule-group')).toHaveCount(0);
  await expect(actual.locator('summary')).toHaveText('2 tabs · separate window');
  expect((await app.state()).jobs).toEqual(before);
  await actual.getByRole('button', { name: 'Wake now', exact: true }).click();
  await app.waitForUrls(bundle.members.map((member) => member.url));
  const restored = (await app.tabs())
    .filter((tab) => bundle.members.some((member) => member.url === tab.url))
    .sort((a, b) => a.index - b.index);
  expect(restored).toHaveLength(2);
  expect(restored.map((tab) => tab.url)).toEqual(bundle.members.map((member) => member.url));
  expect(new Set(restored.map((tab) => tab.windowId)).size).toBe(1);
  expect(restored[0].windowId).not.toBe(sources.windowId);
  expect((await app.tabs()).find((tab) => tab.id === sources.tabs[1].id)?.url).toBe(
    'https://example.com/bundle/leave-open',
  );
  expect((await app.state()).jobs).toEqual(before.filter((job) => job.id !== bundle.id));
});
