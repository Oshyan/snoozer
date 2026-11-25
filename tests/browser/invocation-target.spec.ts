import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExtensionHarness, expect, test as base } from './harness';

type Listeners = {
  invokeNotification: (id: string) => void;
  invokeMenu: (info: { menuItemId: string; linkUrl?: string }, tab: chrome.tabs.Tab) => void;
  invokeShortcut: (command: string, tab: chrome.tabs.Tab) => void;
};

// Chrome owns the OS menu and shortcut dispatch. Capture its registered callbacks
// in a disposable build so the test can deliver the original tab and switch focus
// before storage completes. The chooser, capture, and tab closures use Chrome.
const test = base.extend<{ app: ExtensionHarness }>({
  app: async ({}, use) => {
    const temp = await mkdtemp(join(tmpdir(), 'snoozer-event-test-'));
    const extension = join(temp, 'extension');
    const app = new ExtensionHarness(join(temp, 'profile'), 'default', false, false, extension);
    try {
      await cp(resolve('dist'), extension, { recursive: true });
      const path = join(extension, 'background.js');
      const worker = await readFile(path, 'utf8');
      const capture = `for (const [key, event] of [['invokeNotification', chrome.notifications.onClicked], ['invokeMenu', chrome.contextMenus.onClicked], ['invokeShortcut', chrome.commands.onCommand]]) {
        const register = event.addListener.bind(event);
        event.addListener = listener => { self[key] = listener; return register(listener); };
      }\n`;
      await writeFile(path, capture + worker);
      await app.launch();
      await use(app);
    } finally {
      await app.context?.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
});

async function chooser(app: ExtensionHarness, tab: chrome.tabs.Tab) {
  const opened = app.context.waitForEvent(
    'page',
    (p) => p.url().startsWith('chrome-extension://') || p.url() === 'about:blank',
  );
  await (
    await app.worker()
  ).evaluate(
    (tab) =>
      (globalThis as typeof globalThis & Listeners).invokeMenu({ menuItemId: 'choose' }, tab),
    tab,
  );
  const page = await opened;
  await expect(page.locator('.tab-context')).toHaveText(tab.title!);
  return page;
}

test('separate context choosers retain their own inactive tabs and cancel a missing target', async ({
  app,
}) => {
  const urls = ['target-a', 'target-b', 'active'].map((name) => 'https://example.com/' + name);
  for (const url of urls) {
    const page = await app.context.newPage();
    await page.goto(url);
    await page.evaluate((name) => {
      document.title = name;
    }, url);
  }
  const tabs = await app.tabs();
  const targets = urls.map((url) => tabs.find((t) => t.url === url)!);
  expect(targets[0].active).toBe(false);
  const first = await chooser(app, targets[0]);
  const second = await chooser(app, targets[1]);
  await first.locator('[data-preset="tomorrow"]').click();
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => j.members[0].url))
    .toEqual([urls[0]]);
  await app.page.evaluate((id) => chrome.tabs.remove(id), targets[1].id!);
  await second.locator('[data-preset="tomorrow"]').click();
  await expect(second.getByRole('status')).toContainText('closed or moved');
  await second.reload();
  await expect(second.getByRole('status')).toContainText('chooser expired');
  await expect(second.locator('[data-preset]')).toHaveCount(0);
  expect((await app.state()).jobs).toHaveLength(1);
  expect((await app.tabs()).some((t) => t.id === targets[2].id)).toBe(true);
});

for (const scope of ['tab', 'window'] as const) {
  test(
    'keyboard ' + scope + ' snooze retains the target supplied at invocation',
    async ({ app }) => {
      const urls = ['https://example.com/first', 'https://example.com/second'];
      const win = await app.createWindow(urls);
      const tabs = await app.tabs();
      const target = tabs.find((t) => t.url === urls[0])!;
      const unrelated = tabs.find((t) => t.id !== target.id && t.windowId !== win.id)!;
      await (
        await app.worker()
      ).evaluate(
        async ({ scope, target, unrelated }) => {
          (globalThis as typeof globalThis & Listeners).invokeShortcut(
            'snooze-' + scope + '-tomorrow',
            target,
          );
          await chrome.tabs.update(unrelated.id!, { active: true });
        },
        { scope, target, unrelated },
      );
      await expect
        .poll(async () => (await app.state()).jobs.map((j) => j.members.map((m) => m.url)))
        .toEqual([scope === 'tab' ? urls.slice(0, 1) : urls]);
      const remaining = await app.tabs();
      expect(remaining.some((t) => t.id === unrelated.id)).toBe(true);
      if (scope === 'tab') expect(remaining.some((t) => t.url === urls[1])).toBe(true);
    },
  );
}

test('a context chooser leaves a page that navigated after presentation open', async ({ app }) => {
  const source = await app.context.newPage();
  await source.goto('https://example.com/original');
  const tab = (await app.tabs()).find((tab) => tab.url === source.url())!;
  const popup = await chooser(app, tab);
  await source.goto('https://example.com/replacement');
  await popup.locator('[data-preset="tomorrow"]').click();
  await expect(popup.getByRole('status')).toContainText('selected page changed');
  expect((await app.state()).jobs).toEqual([]);
  expect((await app.tabs()).find((t) => t.id === tab.id)?.url).toBe(source.url());
});

test('Repeat last applies the displayed schedule after another chooser snoozes a tab', async ({
  app,
}) => {
  const open = async (name: string) => {
    const page = await app.context.newPage();
    await page.goto('https://example.com/' + name);
    return (await app.tabs()).find((tab) => tab.url === page.url())!;
  };
  const first = await open('first');
  await (await chooser(app, first)).locator('[data-preset="tomorrow"]').click();
  await expect.poll(async () => (await app.state()).lastSnooze?.preset).toBe('tomorrow');
  const target = await open('target');
  const stale = await chooser(app, target);
  const repeat = stale.getByRole('button', { name: 'Repeat last', exact: true });
  await expect(repeat).toHaveAttribute('title', /Tomorrow/);
  const other = await open('other');
  await (await chooser(app, other)).locator('[data-preset="next-month"]').click();
  await expect.poll(async () => (await app.state()).lastSnooze?.preset).toBe('next-month');
  await repeat.click();
  await expect(stale.getByRole('status')).toContainText('Last schedule applied');
  const { jobs } = await app.state();
  expect(jobs).toHaveLength(3);
  const wake = (url: string) => jobs.find((job) => job.members[0].url === url)!.wakeAt;
  expect(wake(target.url!)).toBe(wake(first.url!));
  expect(wake(target.url!)).not.toBe(wake(other.url!));
});

test('one chooser accepts one capture even when two different shortcuts are clicked together', async ({
  app,
}) => {
  const win = await app.createWindow(['https://example.com/once']);
  const tab = (await app.tabs()).find((t) => t.windowId === win.id)!;
  const popup = await chooser(app, tab);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const get = chrome.windows.get.bind(chrome.windows);
    chrome.windows.get = (async (...args: [number]) => {
      chrome.windows.get = get;
      await new Promise<void>((resolve) => {
        Object.assign(globalThis, { releaseCapture: resolve });
      });
      return get(...args);
    }) as typeof chrome.windows.get;
  });
  const tomorrow = popup.locator('[data-preset="tomorrow"]');
  await tomorrow.click();
  await expect.poll(() => worker.evaluate(() => 'releaseCapture' in globalThis)).toBe(true);
  await popup.locator('[data-preset="next-month"]').click();
  await worker.evaluate(() =>
    (globalThis as typeof globalThis & { releaseCapture: () => void }).releaseCapture(),
  );
  await expect(popup.getByRole('status')).toContainText('Saved for');
  await expect(tomorrow).toBeDisabled();
  await expect(popup.locator('[data-preset="next-month"]')).toBeDisabled();
  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.lastSnooze?.preset).toBe('tomorrow');
});

test('a rejected context-menu link reports the outcome and preserves the source tab', async ({
  app,
}) => {
  const page = await app.context.newPage();
  await page.goto('https://example.com/link-source');
  const tab = (await app.tabs()).find((t) => t.url === page.url())!;
  const worker = await app.worker();
  await worker.evaluate((tab) => {
    chrome.notifications.create = (async (options: chrome.notifications.NotificationOptions) => {
      Object.assign(globalThis, { reportedProblem: options.message });
      return 'notice';
    }) as typeof chrome.notifications.create;
    const trigger = (
      globalThis as unknown as {
        invokeMenu: (info: { menuItemId: string; linkUrl: string }, tab: chrome.tabs.Tab) => void;
      }
    ).invokeMenu;
    trigger({ menuItemId: 'tomorrow-link', linkUrl: 'about:blank' }, tab);
  }, tab);
  await expect
    .poll(() =>
      worker.evaluate(
        () => (globalThis as typeof globalThis & { reportedProblem?: string }).reportedProblem,
      ),
    )
    .toBe('Invalid link snooze');
  expect((await app.state()).jobs).toHaveLength(0);
  expect((await app.tabs()).some((t) => t.id === tab.id)).toBe(true);
});

test('first failure leads directly to Recovery from the alert and popup', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/one', 'https://example.com/two']);
  await app.command({ type: 'settings', patch: { notifications: true } });
  const worker = await app.worker();
  await worker.evaluate(() => {
    chrome.windows.create = (async () => {
      throw new Error('Example creation failed');
    }) as typeof chrome.windows.create;
    chrome.notifications.create = (async (id: string) => {
      (globalThis as typeof globalThis & { noticeIds: string[] }).noticeIds.push(id);
      return id;
    }) as unknown as typeof chrome.notifications.create;
    Object.assign(globalThis, { noticeIds: [] });
  });
  await app.command({ type: 'wake', ids: [job.id] });
  const attempt = (await app.state()).jobs[0].occurrence!;
  const noticeId = 'recovery:' + attempt.notice!.id;
  await app.command({ type: 'recover', id: job.id, action: 'resume' });
  await app.command({ type: 'reconcile' });
  expect(
    await worker.evaluate(
      () => (globalThis as typeof globalThis & { noticeIds: string[] }).noticeIds,
    ),
  ).toEqual([noticeId]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect((await app.state()).jobs[0].occurrence?.notice).toEqual(attempt.notice);
  const opened = app.context.waitForEvent('page');
  await (
    await app.worker()
  ).evaluate(
    (id) => (globalThis as typeof globalThis & Listeners).invokeNotification(id),
    noticeId,
  );
  const review = await opened;
  await expect(review).toHaveURL(/dashboard\.html#recovery$/);
  await review.getByRole('button', { name: 'Review recovery' }).click();
  await expect(review.locator('form ol.members li strong')).toHaveText([
    'Not opened yet',
    'Not opened yet',
  ]);
  const popup = await app.context.newPage();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  const link = popup.getByRole('link', { name: 'Review interrupted snoozes (1)' });
  await expect(link).toBeVisible();
  const viaPopup = app.context.waitForEvent('page');
  await link.click();
  await expect(await viaPopup).toHaveURL(/dashboard\.html#recovery$/);
});

for (const origin of ['History', 'link menu']) {
  test('Repeat last follows the newer snooze from ' + origin, async ({ app }) => {
    const source = await app.context.newPage();
    await source.goto('https://example.com/first-reading');
    const tab = (await app.tabs()).find((t) => t.url === source.url())!;
    const first = await chooser(app, tab);
    await first.getByText('More times', { exact: true }).click();
    await first.locator('[data-preset="next-month"]').click();
    await expect.poll(async () => (await app.state()).lastSnooze?.preset).toBe('next-month');
    const previous = (await app.state()).jobs[0];
    const targetPage = await app.context.newPage();
    await targetPage.goto('https://example.com/second-reading');
    const target = (await app.tabs()).find((t) => t.url === targetPage.url())!;
    if (origin === 'History') {
      await app.command({ type: 'wake', ids: [previous.id] });
      await app.page.goto('chrome-extension://' + app.id + '/dashboard.html#history');
      await app.page.getByRole('button', { name: 'Snooze again' }).click();
      await app.page.getByRole('button', { name: 'Create snooze' }).click();
      await expect(app.page.getByRole('status')).toContainText('New snooze created');
    } else {
      await (
        await app.worker()
      ).evaluate(
        (tab) =>
          (globalThis as typeof globalThis & Listeners).invokeMenu(
            { menuItemId: 'tomorrow-link', linkUrl: 'https://example.com/linked-reading' },
            tab,
          ),
        target,
      );
    }
    await expect
      .poll(async () => (await app.state()).jobs.some((j) => j.id !== previous.id))
      .toBe(true);
    const before = await app.state();
    const newest = before.jobs.find((j) => j.id !== previous.id)!;
    expect(newest.wakeAt).toBeLessThan(previous.wakeAt);
    if (origin === 'link menu') expect(before.lastSnooze?.preset).toBe('tomorrow');
    else expect(before.lastSnooze?.at).toBe(newest.wakeAt);
    const popup = await chooser(app, target);
    await popup.getByRole('button', { name: 'Repeat last', exact: true }).click();
    await expect
      .poll(
        async () => (await app.state()).jobs.find((j) => j.members[0].url === target.url)?.wakeAt,
      )
      .toBe(newest.wakeAt);
  });
}

test('a browser shortcut resolves pending edits before closing its original target', async ({
  app,
}) => {
  const page = app.page;
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const morning = page.getByLabel('Morning', { exact: true });
  const saved = await morning.inputValue();
  await morning.fill('14:15');
  const target = await app.context.newPage();
  await target.goto('https://example.com/invoked');
  const tab = (await app.tabs()).find((t) => t.url === target.url())!;
  const worker = await app.worker();
  const invoke = () =>
    worker.evaluate(
      (t) => (globalThis as typeof globalThis & Listeners).invokeShortcut('snooze-tab-tomorrow', t),
      tab,
    );
  await invoke();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  expect(await morning.inputValue()).toBe('14:15');
  expect((await app.tabs()).some((t) => t.id === tab.id)).toBe(true);
  await invoke();
  await page.getByRole('button', { name: 'Discard and continue' }).click();
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => j.members[0].url))
    .toEqual(['https://example.com/invoked']);
  expect((await app.state()).settings.morning).toBe(saved);
});
