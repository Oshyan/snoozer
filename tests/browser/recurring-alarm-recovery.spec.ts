import { expect, test } from './harness';

test('two real due alarms wake consecutive recurring occurrences once across worker stops', async ({
  app,
}) => {
  test.setTimeout(120_000);
  const url = 'https://example.com/hourly-reading';
  const win = await app.createWindow(['https://example.com/keep-open', url]);
  const source = (await app.tabs()).find((tab) => tab.url === url)!;
  const inventory = async () =>
    (await app.tabs()).map(({ id, windowId, url, groupId, pinned }) => ({
      id,
      windowId,
      url,
      groupId,
      pinned,
    }));
  const untouched = (await inventory()).filter((tab) => tab.id !== source.id);
  const windowIds = () =>
    app.page.evaluate(async () => (await chrome.windows.getAll()).map((win) => win.id).sort());
  const originalWindows = await windowIds();

  // Observe Chrome's actual notifications from the dashboard page. This listener
  // neither contacts the worker nor triggers reconciliation.
  const delivered: number[] = [];
  await app.page.exposeFunction('recordDueAlarm', (at: number) => delivered.push(at));
  await app.page.evaluate(() => {
    const report = (window as Window & { recordDueAlarm?: (at: number) => void }).recordDueAlarm!;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === 'due') report(alarm.scheduledTime);
    });
  });

  // An explicit first deadline and the next minute on the hourly rule give
  // us two genuine consecutive occurrences without editing the series or clock.
  const minute = 60_000;
  const first = Date.now() + 7_000;
  const second = Math.ceil((first + 12_000) / minute) * minute;
  const following = second + 60 * minute;
  const recurrence = {
    frequency: 'hourly' as const,
    time: new Date(second).toISOString().slice(11, 16),
    timezone: 'UTC',
  };
  await app.command({
    type: 'capture',
    request: {
      scope: 'tab',
      tabId: source.id,
      windowId: win.id!,
      requestId: 'alarm-recovery',
      wakeAt: first,
      recurrence,
    },
  });
  const [saved] = (await app.state()).jobs;
  expect(await inventory()).toEqual(untouched);
  const restoredIds: number[] = [];
  const historyIds: string[] = [];
  for (const [index, due] of [first, second].entries()) {
    const count = index + 1;
    const next = index === 0 ? second : following;
    expect(await app.page.evaluate(() => chrome.alarms.get('due'))).toMatchObject({
      scheduledTime: due,
    });
    const oldWorker = await app.worker();
    await oldWorker.evaluate(() => {
      (globalThis as Record<string, unknown>).__beforeAlarmStop = true;
    });
    const cdp = await app.context.newCDPSession(app.page);
    try {
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
    } finally {
      await cdp.detach();
    }
    expect(Date.now()).toBeLessThan(due);
    // Do not send a runtime message: Chrome must deliver the alarm and restore
    // the tab before the test contacts the background worker again.
    // Alarm maintenance can move Chrome's timer slightly forward near a deadline.
    // History below checks the exact occurrence, independently of the delivery timer.
    await expect.poll(() => delivered.length, { timeout: 90_000, intervals: [200] }).toBe(count);
    expect(delivered[index]).toBeGreaterThanOrEqual(due);
    expect(delivered[index]).toBeLessThan(next);
    await expect
      .poll(async () => (await inventory()).filter((tab) => tab.url === url).length)
      .toBe(count);
    const newWorker = await app.worker();
    expect(
      await newWorker.evaluate(() => (globalThis as Record<string, unknown>).__beforeAlarmStop),
    ).toBeUndefined();
    const current = await app.state();
    expect(current.jobs).toHaveLength(1);
    expect(current.jobs[0]).toMatchObject({
      id: saved.id,
      status: 'scheduled',
      wakeAt: next,
      recurrence,
      members: saved.members,
    });
    expect(current.jobs[0].occurrence).toBeUndefined();
    expect(current.cleanup ?? []).toEqual([]);
    expect(current.history.map((entry) => [entry.action, entry.job.id, entry.job.wakeAt])).toEqual(
      [first, second]
        .slice(0, count)
        .reverse()
        .map((at) => ['woke', saved.id, at]),
    );
    expect(historyIds).not.toContain(current.history[0].id);
    historyIds.push(current.history[0].id);
    expect(current.history.map((entry) => entry.id)).toEqual([...historyIds].reverse());

    const tabs = await inventory();
    const restored = tabs.filter((tab) => tab.url === url).map((tab) => tab.id!);
    for (const previous of restoredIds) expect(restored).toContain(previous);
    const newIds = restored.filter((id) => !restoredIds.includes(id));
    expect(newIds).toHaveLength(1);
    restoredIds.push(newIds[0]);
    expect(tabs.filter((tab) => tab.url !== url)).toEqual(untouched);
    expect(await windowIds()).toEqual(originalWindows);

    await Promise.all([app.command({ type: 'reconcile' }), app.command({ type: 'reconcile' })]);
    const replay = await app.state();
    expect(replay.jobs).toEqual(current.jobs);
    expect(replay.history).toEqual(current.history);
    expect(await inventory()).toEqual(tabs);
    expect(await windowIds()).toEqual(originalWindows);
  }
});
