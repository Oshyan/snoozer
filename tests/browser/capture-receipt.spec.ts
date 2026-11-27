import { expect, test } from './harness';

test('a chooser retry reports a pending receipt and updates when Chrome finishes the same capture', async ({
  app,
}) => {
  const url = 'https://example.com/receipt';
  const win = await app.createWindow([url]);
  const tab = (await app.tabs()).find((t) => t.windowId === win.id && t.url === url)!;
  const key = 'chooser-' + crypto.randomUUID();
  await app.page.evaluate(
    ({ key, tab }) =>
      chrome.storage.session.set({
        [key]: { tabId: tab.id, windowId: tab.windowId, url: tab.url },
      }),
    { key, tab },
  );
  const chooser = await app.context.newPage();
  await chooser.goto('chrome-extension://' + app.id + '/popup.html?chooser=' + key);
  const tomorrow = chooser.locator('[data-preset="tomorrow"]');
  await expect(tomorrow).toBeVisible();
  await (
    await app.worker()
  ).evaluate((id) => {
    const get = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = (async (tabId: number) => {
      if (tabId === id) {
        chrome.tabs.get = get;
        throw new Error('Interrupted capture lookup');
      }
      return get(tabId);
    }) as typeof chrome.tabs.get;
  }, tab.id!);
  await tomorrow.click();
  await expect(chooser.getByRole('status')).toContainText('Interrupted capture lookup');
  await tomorrow.click();
  await expect(chooser.getByRole('status')).toContainText('Capture is pending');
  expect((await app.state()).jobs.map((item) => item.status)).toEqual(['capturing']);
  await expect(chooser.getByRole('link', { name: /Review interrupted snoozes/ })).toHaveCount(0);
  await expect(app.page.getByRole('button', { name: 'Recovery', exact: true })).toBeVisible();
  await app.command({ type: 'reconcile' });
  await expect(chooser.getByRole('status')).toContainText('Saved for');
  expect((await app.state()).jobs.map((item) => item.status)).toEqual(['scheduled']);
  expect((await app.tabs()).some((item) => item.id === tab.id)).toBe(false);
});
