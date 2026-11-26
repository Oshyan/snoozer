import { test, expect, type ExtensionHarness } from './harness';

// Change Chrome's selection after submission but before the worker reads window membership.
async function changeHighlightDuringCapture(app: ExtensionHarness, keepId: number) {
  await (
    await app.worker()
  ).evaluate((id) => {
    const get = chrome.windows.get.bind(chrome.windows);
    chrome.windows.get = (async (windowId: number) => {
      chrome.windows.get = get;
      const other = await chrome.tabs.get(id);
      await chrome.tabs.highlight({ windowId, tabs: [other.index] });
      return get(windowId);
    }) as typeof chrome.windows.get;
  }, keepId);
}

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
  await popup.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption('selected');
  await popup.getByLabel('Wake selected tabs together in a new window', { exact: true }).check();
  await changeHighlightDuringCapture(app, sources.tabs[1].id!);
  await popup.locator('[data-preset="tomorrow"]').click();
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

for (const bundle of [false, true]) {
  test(`Repeat last snoozes only highlighted tabs ${bundle ? 'as a window' : 'independently'}`, async ({
    app,
  }) => {
    const previous = await app.captureWindow(['https://example.com/previous'], true);
    const urls = ['first', 'keep', 'last'].map((part) => `https://example.com/selection/${part}`);
    const popup = await app.context.newPage();
    await popup.goto(`chrome-extension://${app.id}/popup.html`);
    const sources = await popup.evaluate(async (urls) => {
      const windowId = (await chrome.windows.getCurrent()).id!;
      const tabs: chrome.tabs.Tab[] = [];
      for (const url of urls) tabs.push(await chrome.tabs.create({ windowId, url, active: false }));
      await chrome.tabs.highlight({ windowId, tabs: [tabs[0].index, tabs[2].index] });
      return { windowId, keepId: tabs[1].id };
    }, urls);
    await app.waitForUrls(urls);
    await popup.reload();
    await popup.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption('selected');
    await popup
      .getByLabel('Wake selected tabs together in a new window', { exact: true })
      .setChecked(bundle);
    await changeHighlightDuringCapture(app, sources.keepId!);
    await popup.getByRole('button', { name: 'Repeat last', exact: true }).click();
    await expect(popup.getByRole('status')).toContainText('Last schedule applied');
    const jobs = (await app.state()).jobs.filter((job) => job.id !== previous.id);
    expect(jobs.map((job) => job.kind)).toEqual(bundle ? ['window'] : ['tab', 'tab']);
    expect(jobs.flatMap((job) => job.members.map((member) => member.url))).toEqual([
      urls[0],
      urls[2],
    ]);
    for (const job of jobs) expect(job.recurrence).toEqual(previous.recurrence);
    const selected = [urls[0], urls[2]];
    expect((await app.tabs()).filter((tab) => selected.includes(tab.url!))).toHaveLength(0);
    await app.command({ type: 'wake', ids: jobs.map((job) => job.id) });
    await app.waitForUrls(selected);
    const all = await app.tabs();
    const restored = all
      .filter((tab) => selected.includes(tab.url!))
      .sort((a, b) => a.index - b.index);
    expect(restored.map((tab) => tab.url)).toEqual(selected);
    expect(new Set(restored.map((tab) => tab.windowId)).size).toBe(1);
    expect(restored[0].windowId === sources.windowId).toBe(!bundle);
    expect(all.find((tab) => tab.id === sources.keepId)?.url).toBe(urls[1]);
  });
}

for (const scope of ['window', 'selected']) {
  test(scope + ' after a new tab is moved into the target window', async ({ app }) => {
    const urls = ['source', 'sibling', 'new-arrival', 'leave-open'].map(
      (s) => 'https://example.com/' + s,
    );
    const win = await app.createWindow(urls.slice(0, 2));
    const other = await app.createWindow(urls.slice(2));
    const all = await app.tabs();
    const target = all.find((t) => t.url === urls[0])!;
    const moving = all.find((t) => t.url === urls[2])!;
    const source = all.filter((t) => t.windowId === win.id);
    await app.page.evaluate(
      ({ win, indices }) => chrome.tabs.highlight({ windowId: win, tabs: indices }),
      { win: win.id!, indices: source.map((t) => t.index) },
    );
    const key = 'chooser-' + crypto.randomUUID();
    await app.page.evaluate(
      ({ key, t }) =>
        chrome.storage.session.set({ [key]: { tabId: t.id, windowId: t.windowId, url: t.url } }),
      { key, t: target },
    );
    const chooser = await app.context.newPage();
    await chooser.goto('chrome-extension://' + app.id + '/popup.html?chooser=' + key);
    await chooser.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption(scope);
    const worker = await app.worker();
    await worker.evaluate(() => {
      const get = chrome.windows.get.bind(chrome.windows);
      chrome.windows.get = (async (id: number) => {
        chrome.windows.get = get;
        await new Promise<void>((resolve) => Object.assign(globalThis, { continueRead: resolve }));
        return get(id);
      }) as typeof chrome.windows.get;
    });
    await chooser.locator('[data-preset="tomorrow"]').click();
    await expect
      .poll(() =>
        worker.evaluate(
          () =>
            typeof (globalThis as typeof globalThis & { continueRead?: () => void }).continueRead,
        ),
      )
      .toBe('function');
    await app.page.evaluate(({ id, win }) => chrome.tabs.move(id, { windowId: win, index: -1 }), {
      id: moving.id!,
      win: win.id!,
    });
    await worker.evaluate(() =>
      (globalThis as typeof globalThis & { continueRead?: () => void }).continueRead!(),
    );
    await expect(chooser.getByRole('status')).toContainText('Saved for');
    const jobs = (await app.state()).jobs;
    const actual = jobs.flatMap((j) => j.members.map((m) => m.url));
    expect(actual).toEqual(scope === 'window' ? urls.slice(0, 3) : urls.slice(0, 2));
    expect((await app.tabs()).some((t) => t.id === moving.id)).toBe(scope === 'selected');
    expect((await app.tabs()).some((t) => t.windowId === other.id && t.url === urls[3])).toBe(true);
  });
}

for (const keepOriginal of [true, false]) {
  test(`independent wakes respect group identity when the original is ${keepOriginal ? 'present' : 'gone'}`, async ({
    app,
  }) => {
    const urls = ['index', 'chapter-one', 'chapter-two', 'appendix'].map(
      (name) => 'https://example.com/' + name,
    );
    const pages = [];
    for (const url of urls) {
      const page = await app.context.newPage();
      await page.goto(url);
      pages.push(page);
    }
    const tabs = await app.tabs();
    const ids = urls.map((url) => tabs.find((tab) => tab.url === url)!.id!);
    const original = await app.page.evaluate(async (ids) => {
      const group = await chrome.tabs.group({ tabIds: [ids[0], ids[1], ids[2]] });
      const other = await chrome.tabs.group({ tabIds: ids[3] });
      for (const id of [group, other])
        await chrome.tabGroups.update(id, { title: 'Reading', color: 'blue' });
      return group;
    }, ids);
    await pages[2].bringToFront();
    const selected = (await app.tabs()).filter((tab) => [ids[1], ids[2]].includes(tab.id!));
    await app.command({
      type: 'capture',
      request: {
        scope: 'selected',
        selectedTabs: selected.map((tab) => ({ id: tab.id!, url: tab.url })),
        windowId: selected[0].windowId,
        requestId: crypto.randomUUID(),
        wakeAt: Date.now() + 3600000,
      },
    });
    await expect
      .poll(async () =>
        (await app.tabs()).some((tab) => selected.some((source) => source.id === tab.id)),
      )
      .toBe(false);
    await app.page.bringToFront();
    if (keepOriginal)
      await app.page.evaluate(
        (id) => chrome.tabGroups.update(id, { title: 'Revised', color: 'green', collapsed: true }),
        original,
      );
    else await app.page.evaluate((id) => chrome.tabs.ungroup(id), ids[0]);
    const groupOfOther = (await app.tabs()).find((tab) => tab.id === ids[3])!.groupId;
    const jobs = (await app.state()).jobs;
    expect(jobs).toHaveLength(2);
    // Wake one member, snooze it again, then wake both. Identity must survive
    // the intermediate capture even when its replacement group disappears.
    await app.command({ type: 'wake', ids: [jobs[0].id] });
    const firstUrl = jobs[0].members[0].url;
    await app.waitForUrls([firstUrl]);
    const first = (await app.tabs()).find((t) => t.url === firstUrl)!;
    await app.command({
      type: 'capture',
      request: {
        scope: 'tab',
        tabId: first.id!,
        expectedUrl: firstUrl,
        windowId: first.windowId,
        wakeAt: Date.now() + 3600000,
        requestId: crypto.randomUUID(),
      },
    });
    const pending = (await app.state()).jobs;
    expect(pending).toHaveLength(2);
    await app.command({ type: 'wake', ids: pending.map((job) => job.id) });
    await expect.poll(async () => (await app.state()).jobs.length).toBe(0);
    const returned = (await app.tabs()).filter((tab) =>
      selected.some((source) => source.url === tab.url),
    );
    expect(returned).toHaveLength(2);
    expect(new Set(returned.map((tab) => tab.groupId)).size).toBe(1);
    for (const tab of returned) {
      expect(tab.windowId).toBe(selected[0].windowId);
      expect(tab.groupId).toBeGreaterThanOrEqual(0);
      expect(tab.groupId).not.toBe(groupOfOther);
      const group = await app.page.evaluate((id) => chrome.tabGroups.get(id), tab.groupId);
      if (keepOriginal) {
        expect(group).toMatchObject({
          id: original,
          title: 'Revised',
          color: 'green',
          collapsed: true,
        });
      } else {
        expect(group.id).not.toBe(original);
        expect(group).toMatchObject({ title: 'Reading', color: 'blue' });
      }
    }
  });
}

test('a window restore preserves its group identity for members returning independently', async ({
  app,
}) => {
  const urls = ['article', 'notes'].map((name) => 'https://example.com/' + name);
  const source = await app.createWindow(urls);
  const tabs = (await app.tabs()).filter((t) => t.windowId === source.id);
  await app.page.evaluate(
    async ([first, second]) => {
      const { windowId } = await chrome.tabs.get(first);
      const id = await chrome.tabs.group({
        tabIds: [first, second],
        createProperties: { windowId },
      });
      await chrome.tabGroups.update(id, { title: 'Reading', color: 'blue' });
    },
    tabs.map((t) => t.id!),
  );
  for (const scope of ['tab', 'window'] as const) {
    await app.command({
      type: 'capture',
      request: {
        scope,
        windowId: source.id!,
        ...(scope === 'tab' ? { tabId: tabs[0].id!, expectedUrl: urls[0] } : {}),
        wakeAt: Date.now() + 3600000,
        requestId: crypto.randomUUID(),
      },
    });
  }
  const jobs = (await app.state()).jobs;
  const bundle = jobs.find((j) => j.kind === 'window')!;
  expect(bundle.members.map((m) => m.url)).toEqual([urls[1]]);
  await app.command({ type: 'wake', ids: [bundle.id] });
  await app.waitForUrls([urls[1]]);
  const destination = (await app.tabs()).find((t) => t.url === urls[1])!;
  // Leave the restored window as the sole destination in this disposable profile.
  await app.page.evaluate(async (id) => {
    const dashboard = (await chrome.tabs.getCurrent())!;
    await chrome.tabs.move(dashboard.id!, { windowId: id, index: -1 });
    if ((await chrome.windows.getAll()).some((win) => win.id === dashboard.windowId))
      await chrome.windows.remove(dashboard.windowId);
  }, destination.windowId);
  await app.command({ type: 'wake', ids: [jobs.find((j) => j.kind === 'tab')!.id] });
  await app.waitForUrls(urls);
  const returned = (await app.tabs()).filter((t) => urls.includes(t.url!));
  expect(returned).toHaveLength(2);
  expect(destination.groupId).toBeGreaterThanOrEqual(0);
  for (const tab of returned)
    expect(tab).toMatchObject({ windowId: destination.windowId, groupId: destination.groupId });
});
