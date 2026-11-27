import { expect, test } from './harness';

test('independent wakes share one sound per clock minute across batches and a worker restart', async ({
  app,
}) => {
  test.setTimeout(130_000);
  const sounds: number[] = [];
  await app.page.exposeFunction('recordWakeChime', () => sounds.push(Date.now()));
  await app.page.evaluate(() => {
    chrome.runtime.onMessage.addListener((message) => {
      if (message.type === 'sound')
        void (window as unknown as { recordWakeChime(): Promise<void> }).recordWakeChime();
    });
  });
  const schedule = (name: string, wakeAt: number) =>
    app.command({
      type: 'schedule-link',
      url: 'https://example.com/' + name,
      wakeAt,
      requestId: crypto.randomUUID(),
    });
  const historyCount = async () => (await app.state()).history.length;
  await schedule('silent', Date.now() + 2_000);
  await expect.poll(historyCount).toBe(1);
  expect(sounds).toEqual([]);

  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  await app.page.getByLabel('Play a wake sound once per minute when tabs open').check();
  await app.page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect.poll(async () => (await app.state()).settings.sound).toBe(true);

  // Leave enough time to restart the worker and complete another batch in the same minute.
  const now = Date.now();
  const minute = Math.floor((now + 20_000) / 60_000);
  const first = Math.max(minute * 60_000 + 1_000, now + 2_000);
  await schedule('first', first);
  await schedule('also-first', first);
  await schedule('next-minute', (minute + 1) * 60_000 + 1_000);
  await expect.poll(() => sounds.length, { timeout: 30_000 }).toBe(1);
  await app.stopWorker();
  await schedule('after-restart', Date.now() + 1_500);
  await expect.poll(historyCount).toBe(4);
  expect(sounds).toHaveLength(1);
  await expect.poll(historyCount, { timeout: 65_000 }).toBe(5);
  await expect.poll(() => sounds.map((t) => Math.floor(t / 60_000))).toEqual([minute, minute + 1]);
});

test('Settings can audition and stop the actual chime before enabling it', async ({ app }) => {
  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  const play = app.page.getByRole('button', { name: 'Play wake sound preview' });
  const stop = app.page.getByRole('button', { name: 'Stop wake sound preview' });
  const enabled = app.page.getByLabel('Play a wake sound once per minute when tabs open');
  await expect(enabled).not.toBeChecked();
  await play.focus();
  await play.press('Space');
  await expect(stop).toBeFocused();
  await stop.press('Enter');
  await expect(play).toBeFocused();
  await enabled.check();
  await play.click();
  await expect(stop).toBeVisible();
  await expect(play).toBeVisible();
  await expect(enabled).toBeChecked();
  expect((await app.state()).settings.sound).toBe(false);
});
