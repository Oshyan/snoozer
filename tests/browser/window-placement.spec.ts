import { ExtensionHarness, test, expect } from './harness';
test.use({ desktop: 'wide' });
test('whole window captured at valid wide-screen coordinates, then woken on a smaller display', async ({
  app,
}) => {
  const ids: string[] = [];
  const urls = ['https://example.com/near-display', 'https://example.com/far-display'];
  for (const [index, left] of [5, 985].entries()) {
    const source = await app.createWindow([urls[index]]);
    await app.page.evaluate(
      async ({ id, left }) => chrome.windows.update(id, { left, top: 55, width: 510, height: 420 }),
      { id: source.id!, left },
    );
    const target = (await app.tabs()).find((t) => t.url === urls[index])!;
    const key = 'chooser-' + crypto.randomUUID();
    await app.page.evaluate(
      ({ target, key }) =>
        chrome.storage.session.set({
          [key]: {
            tabId: target.id,
            windowId: target.windowId,
            url: target.url,
            title: target.title,
          },
        }),
      { target, key },
    );
    const chooser = await app.context.newPage();
    await chooser.goto('chrome-extension://' + app.id + '/popup.html?chooser=' + key);
    await chooser.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption('window');
    await chooser.locator('[data-preset="tomorrow"]').click();
    await expect(chooser.getByRole('status')).toContainText('Saved for');
    const saved = (await app.state()).jobs.find((j) => j.members[0].url === urls[index])!;
    ids.push(saved.id);
    expect(saved.bounds!.left).toBe(left);
    await chooser.close();
  }
  await app.context.close();
  const narrow = new ExtensionHarness(app.profile, 'narrow');
  try {
    await narrow.launch();
    for (const id of ids)
      await narrow.page
        .locator('[data-job-id="' + id + '"]')
        .getByRole('button', { name: 'Wake now', exact: true })
        .click();
    await expect.poll(async () => (await narrow.state()).jobs).toHaveLength(0);
    const woken = (await narrow.tabs()).filter((t) => urls.includes(t.url!));
    expect(woken.map((t) => t.url).sort()).toEqual([...urls].sort());
    expect(new Set(woken.map((t) => t.windowId)).size).toBe(2);
    expect((await narrow.state()).history.map((entry) => entry.job.id).sort()).toEqual(
      [...ids].sort(),
    );
    for (const tab of woken) {
      const win = await narrow.page.evaluate((id) => chrome.windows.get(id), tab.windowId);
      expect(win.left! + win.width!).toBeGreaterThan(0);
      expect(win.left!).toBeLessThan(580);
      if (tab.url === urls[0]) expect(win.left).toBe(5);
    }
  } finally {
    await narrow.context?.close();
  }
});
