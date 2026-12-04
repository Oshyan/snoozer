import { test, expect } from './harness';

// Headless Chrome can report two focused normal windows simultaneously.
test.use({ desktop: 'windowed' });

const notesUrl = 'https://example.com/notes';
const singleUrl = 'https://example.com/article';
const savedWindow = ['https://example.com/outline', 'https://example.com/chapter'];

for (const background of [true, false]) {
  test(
    'a switch while a saved window opens routes the next independent tab to the new working window, background=' +
      background,
    async ({ app }) => {
      await app.command({ type: 'settings', patch: { wakeInBackground: background } });
      const first = await app.createWindow([notesUrl, singleUrl]);
      const other = await app.createWindow(['https://example.com/other-work']);
      const bundle = await app.createWindow(savedWindow);
      const originals = await app.tabs();
      const selectedUrl = originals.find((t) => t.windowId === bundle.id && t.active)!.url;
      const tab = originals.find((t) => t.url === singleUrl)!;
      const wakeAt = Date.now() + 4000;
      for (const request of [
        { scope: 'window' as const, windowId: bundle.id! },
        { scope: 'tab' as const, windowId: first.id!, tabId: tab.id! },
      ])
        await app.command({
          type: 'capture',
          request: { ...request, wakeAt, requestId: crypto.randomUUID() },
        });
      await app.page.evaluate(
        async ({ before, after }) => {
          await chrome.windows.update(before, { focused: true });
          // Switch via Chrome as soon as the restored window appears, while its pages open.
          const onCreated = () => {
            chrome.windows.onCreated.removeListener(onCreated);
            void chrome.windows.update(after, { focused: true });
          };
          chrome.windows.onCreated.addListener(onCreated);
        },
        { before: first.id!, after: other.id! },
      );
      await expect
        .poll(async () => (await app.state()).history.filter((h) => h.action === 'woke').length)
        .toBe(2);
      const tabs = await app.tabs();
      expect(tabs.filter((t) => t.url === singleUrl).map((t) => t.windowId)).toEqual([other.id]);
      const restored = tabs.find((t) => t.url === selectedUrl)!;
      expect(restored.active).toBe(true);
      expect(tabs.filter((t) => t.windowId === restored.windowId).map((t) => t.url)).toEqual(
        savedWindow,
      );
      expect(await app.page.evaluate(async () => (await chrome.windows.getLastFocused()).id)).toBe(
        other.id,
      );
    },
  );
}

for (const background of [true, false]) {
  for (const windowFirst of [true, false]) {
    test(`${windowFirst ? 'Window then tab' : 'Tab then window'}: scheduled wakes ${background ? 'preserve typing' : 'focus each destination in wake order'}`, async ({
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
      const editor = (await app.tabs()).find((t) => t.url === notesUrl)!;
      const groupId = await app.page.evaluate((ids) => chrome.tabs.group({ tabIds: ids }), [
        editor.id!,
        source.id!,
      ] as [number, number]);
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
      const requests = [
        { scope: 'tab' as const, windowId: source.windowId, tabId: source.id! },
        { scope: 'window' as const, windowId: win.id! },
      ];
      if (windowFirst) requests.reverse();
      for (const request of requests)
        await app.command({
          type: 'capture',
          request: { ...request, wakeAt, requestId: crypto.randomUUID() },
        });
      const captures = (await app.state()).jobs;
      expect(captures.map((j) => j.members.find((m) => m.active)?.url)).toEqual(
        windowFirst ? [savedWindow[1], singleUrl] : [singleUrl, savedWindow[1]],
      );

      await notes.bringToFront();
      await app.page.evaluate(
        (id) => chrome.windows.update(id, { focused: true }),
        editor.windowId,
      );
      await notes.getByLabel('Notes').click();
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
      expect(returned.groupId).toBe(groupId);
      const restored = tabs.find((t) => t.url === savedWindow[1])!;
      expect(restored.windowId).not.toBe(editor.windowId);
      expect(restored.active).toBe(true);
      expect(tabs.filter((t) => t.windowId === restored.windowId).map((t) => t.url)).toEqual(
        savedWindow,
      );
      const events = await app.page.evaluate(
        () =>
          (
            window as unknown as {
              wakeFocusEvents: { windowChanges: number[]; tabChanges: number[] };
            }
          ).wakeFocusEvents,
      );
      const focused = await app.page.evaluate(async () =>
        (await chrome.windows.getAll()).filter((w) => w.focused).map((w) => w.id),
      );
      if (background) {
        expect(events).toEqual({ windowChanges: [], tabChanges: [] });
        expect(focused).toEqual([editor.windowId]);
        expect(tabs.find((t) => t.id === editor.id)?.active).toBe(true);
        await notes.keyboard.type('done');
        await expect(notes.getByLabel('Notes')).toHaveValue(typed + 'done');
      } else {
        expect(events.tabChanges).toContain(returned.id);
        expect(focused).toEqual([windowFirst ? returned.windowId : restored.windowId]);
        expect(returned.active).toBe(true);
        expect(events.windowChanges).toContain(restored.windowId);
      }
    });
  }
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

for (const background of [true, false]) {
  test(`a focused popup routes the tab to the last regular window; background=${background}`, async ({
    app,
  }) => {
    await app.command({ type: 'settings', patch: { wakeInBackground: background } });
    const source = await app.createWindow([notesUrl, singleUrl]);
    const tabs = (await app.tabs())
      .filter((t) => t.windowId === source.id)
      .sort((a, b) => a.index - b.index);
    const group = await app.page.evaluate(
      async ({ windowId, ids }) => {
        await chrome.windows.update(windowId, { focused: true });
        const group = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
        await chrome.tabs.update(ids[1], { active: true });
        return group;
      },
      { windowId: source.id!, ids: [tabs[0].id!, tabs[1].id!] as [number, number] },
    );
    await app.command({
      type: 'capture',
      request: {
        scope: 'tab',
        windowId: source.id!,
        tabId: tabs[1].id,
        wakeAt: Date.now() + 3500,
        requestId: crypto.randomUUID(),
      },
    });
    const popup = await app.page.evaluate(() =>
      chrome.windows.create({
        type: 'popup',
        focused: true,
        url: 'https://example.com/notes-popup',
      }),
    );
    const focused = () => app.page.evaluate(async () => (await chrome.windows.getLastFocused()).id);
    await expect.poll(focused).toBe(popup!.id);
    await expect.poll(async () => (await app.state()).history.length).toBe(1);
    const [returned] = (await app.tabs()).filter((t) => t.url === singleUrl);
    expect(returned).toMatchObject({ windowId: source.id, groupId: group, active: !background });
    expect(await focused()).toBe(background ? popup!.id : source.id);
  });
}
