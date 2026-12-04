import { test, expect } from './harness';

const notesUrl = 'https://example.com/notes';
const singleUrl = 'https://example.com/article';
const savedWindow = ['https://example.com/outline', 'https://example.com/chapter'];

for (const background of [true, false]) {
  test(`scheduled tab and window wakes ${background ? 'preserve typing' : 'focus each destination in wake order'}`, async ({
    app,
  }) => {
    await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
    const pref = app.page.getByLabel('Wake scheduled tabs and windows in the background');
    await expect(pref).toBeChecked();
    if (!background) {
      await pref.uncheck();
      await app.page.getByRole('button', { name: 'Save settings' }).click();
      await expect.poll(async () => (await app.state()).settings.wakeInBackground).toBe(false);
    }
    const notes = await app.context.newPage();
    await notes.goto(notesUrl);
    await notes.setContent('<label>Notes <textarea></textarea></label>');
    const original = await app.context.newPage();
    await original.goto(singleUrl);
    const source = (await app.tabs()).find((t) => t.url === singleUrl)!;
    const win = await app.createWindow(savedWindow);
    await app.page.evaluate(
      async ({ windowId, url }) => {
        const [tab] = await chrome.tabs.query({ windowId, url });
        await chrome.tabs.update(tab.id!, { active: true });
        await chrome.windows.update(windowId, { state: 'maximized' });
      },
      { windowId: win.id!, url: savedWindow[1] },
    );
    const wakeAt = Date.now() + 3500;
    for (const request of [
      { scope: 'tab' as const, windowId: source.windowId, tabId: source.id! },
      { scope: 'window' as const, windowId: win.id! },
    ])
      await app.command({
        type: 'capture',
        request: { ...request, wakeAt, requestId: crypto.randomUUID() },
      });
    const captures = (await app.state()).jobs;
    expect(captures.map((j) => j.members.find((m) => m.active)?.url)).toEqual([
      singleUrl,
      savedWindow[1],
    ]);

    await notes.bringToFront();
    await notes.getByLabel('Notes').click();
    const editor = (await app.tabs()).find((t) => t.url === notesUrl)!;
    await app.page.evaluate(
      ({ id, windowId }) => {
        const events = { windowChanges: [] as number[], tabChanges: [] as number[] };
        Object.assign(window, { wakeFocusEvents: events });
        chrome.windows.onFocusChanged.addListener((next) => {
          if (next !== windowId) events.windowChanges.push(next);
        });
        chrome.tabs.onActivated.addListener((info) => {
          if (info.windowId === windowId && info.tabId !== id) events.tabChanges.push(info.tabId);
        });
      },
      { id: editor.id!, windowId: editor.windowId },
    );
    const phrase = 'keep writing ';
    let typed = '';
    await notes.keyboard.type(phrase);
    typed += phrase;
    expect(Date.now()).toBeLessThan(wakeAt);
    // Do not refocus the editor between keystrokes. Chrome's own activation
    // events catch a transient switch even if the final window looks correct.
    await expect
      .poll(
        async () => {
          if (background) {
            await notes.keyboard.type(phrase, { delay: 20 });
            typed += phrase;
          }
          return (await app.state()).history.filter((h) => h.action === 'woke').length;
        },
        { intervals: [100], timeout: 20000 },
      )
      .toBe(2);
    const tabs = await app.tabs();
    const returned = tabs.find((t) => t.url === singleUrl)!;
    expect(returned.windowId).toBe(editor.windowId);
    const restored = tabs.find((t) => t.url === savedWindow[1])!;
    expect(restored.windowId).not.toBe(editor.windowId);
    expect(restored.active).toBe(true);
    const events = await app.page.evaluate(
      () =>
        (
          window as unknown as {
            wakeFocusEvents: { windowChanges: number[]; tabChanges: number[] };
          }
        ).wakeFocusEvents,
    );
    const focused = await app.page.evaluate(async () => (await chrome.windows.getLastFocused()).id);
    if (background) {
      expect(events).toEqual({ windowChanges: [], tabChanges: [] });
      expect(focused).toBe(editor.windowId);
      expect(tabs.find((t) => t.id === editor.id)?.active).toBe(true);
      await notes.keyboard.type('done');
      await expect(notes.getByLabel('Notes')).toHaveValue(typed + 'done');
    } else {
      expect(events.tabChanges).toContain(returned.id);
      expect(focused).toBe(restored.windowId);
      expect(events.windowChanges).toContain(restored.windowId);
    }
  });
}

test('foreground wakes select the last of two independent tabs even if it was a background tab at capture', async ({
  app,
}) => {
  await app.command({ type: 'settings', patch: { wakeInBackground: false } });
  const urls = ['https://example.com/one', 'https://example.com/two'];
  const win = await app.createWindow(urls);
  const sources = (await app.tabs())
    .filter((t) => t.windowId === win.id)
    .sort((a, b) => a.index - b.index);
  await app.page.evaluate((id) => chrome.tabs.update(id, { active: true }), sources[0].id!);
  await app.command({
    type: 'capture',
    request: {
      scope: 'selected',
      windowId: win.id!,
      wakeAt: Date.now() + 3000,
      requestId: crypto.randomUUID(),
      selectedTabs: sources.map((t) => ({ id: t.id!, url: t.url! })),
    },
  });
  expect((await app.state()).jobs.map((j) => j.members[0].active)).toEqual([true, false]);
  await app.suspendWorker();
  await app.waitForUrls(urls);
  await expect.poll(async () => (await app.state()).history.length).toBe(2);
  const selected = await app.page.evaluate(
    async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url,
  );
  expect(selected).toBe(urls[1]);
});
